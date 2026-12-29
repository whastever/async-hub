#include <node_api.h>
#include <copyfile.h>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#include <cstdio>
#include <cerrno>
#include <cstring>
#include <string>
#include <vector>

namespace {
// 仅接受同一目录中的单个文件名，不能传路径或 NUL。
bool leaf(napi_env env, napi_value value, std::string &out) {
  char buf[NAME_MAX + 1];
  size_t size = 0, n = 0;
  if (napi_get_value_string_utf8(env,value,nullptr,0,&size)!=napi_ok ||
      !size || size>NAME_MAX ||
      napi_get_value_string_utf8(env,value,buf,sizeof buf,&n)!=napi_ok ||
      size!=n || n!=strlen(buf)) return false;
  out.assign(buf,n);
  return out!="." && out!=".." && out.find('/')==std::string::npos;
}

// 文件名与已锁定文件描述符必须指向同一常规对象。
bool same(int dir, const char *name, int fd) {
  struct stat a{}, b{};
  return !fstatat(dir,name,&a,AT_SYMLINK_NOFOLLOW) && !fstat(fd,&b) &&
    S_ISREG(a.st_mode) && a.st_nlink==1 && a.st_dev==b.st_dev && a.st_ino==b.st_ino;
}

// 内容在独占移入备份位后再次逐字节核对，防止回写覆盖并发修改。
bool matches(int fd, void *expected, size_t n) {
  std::vector<char> data(n+1);
  return pread(fd,data.data(),n+1,0)==static_cast<ssize_t>(n) &&
    (!n || !memcmp(data.data(),expected,n));
}

// 保持父目录描述符不变。拒绝已占用的目标，不用普通 rename 覆盖竞争者。
// 返回 0 表示冲突，1 表示完成，2 表示需人工核实隐藏暂存文件。
int publish(int dir,int source,const std::string &file,const std::string &slot,
            void *before,size_t n,void *after,size_t len) {
  const auto old=slot+".old", fresh=slot+".new";
  const char *path=file.c_str();
  struct stat st{},parent{};
  if (fstat(source,&st) || fstat(dir,&parent) || st.st_dev!=parent.st_dev ||
      st.st_uid!=geteuid() || !(st.st_mode&S_IWUSR) || (st.st_mode&07000) || !same(dir,path,source) ||
      flock(source,LOCK_EX|LOCK_NB) || !matches(source,before,n)) return 0;
  int fd=openat(dir,fresh.c_str(),O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW,0600);
  if (fd<0) return 0;
  int result=0;
  if ((!len || write(fd,after,len)==static_cast<ssize_t>(len)) &&
      !fcopyfile(source,fd,nullptr,COPYFILE_ACL|COPYFILE_XATTR) &&
      !fchmod(fd,st.st_mode&0777) && !fsync(fd) && same(dir,path,source) &&
      !renameatx_np(dir,path,dir,old.c_str(),RENAME_EXCL)) {
    if (same(dir,old.c_str(),source) && matches(source,before,n) &&
        same(dir,fresh.c_str(),fd) && matches(fd,after,len) &&
        !renameatx_np(dir,fresh.c_str(),dir,path,RENAME_EXCL)) {
      result=same(dir,path,fd) && matches(fd,after,len) && same(dir,old.c_str(),source) &&
        matches(source,before,n) && !unlinkat(dir,old.c_str(),0) ? 1 : 2;
    } else if (!same(dir,old.c_str(),source) ||
               renameatx_np(dir,old.c_str(),dir,path,RENAME_EXCL)) result=2;
  }
  if (!result && (!same(dir,fresh.c_str(),fd) || unlinkat(dir,fresh.c_str(),0))) result=2;
  close(fd);
  return result;
}

// 仅供引擎调用。文件描述符由引擎打开并负责关闭。
napi_value apply(napi_env env, napi_callback_info info) {
  size_t count=6,n=0,len=0;
  napi_value args[6],out;
  int32_t dir=-1,source=-1;
  void *before=nullptr,*after=nullptr;
  std::string path,slot;
  if (napi_get_cb_info(env,info,&count,args,nullptr,nullptr)!=napi_ok || count!=6 ||
      napi_get_value_int32(env,args[0],&dir)!=napi_ok ||
      napi_get_value_int32(env,args[1],&source)!=napi_ok ||
      !leaf(env,args[2],path) || !leaf(env,args[3],slot) ||
      slot.rfind(".orbit-",0)!=0 || slot.size()>80 ||
      napi_get_buffer_info(env,args[4],&before,&n)!=napi_ok ||
      napi_get_buffer_info(env,args[5],&after,&len)!=napi_ok ||
      n>131072 || len>131072) {
    napi_throw_error(env,nullptr,"补丁参数不合法");
    return nullptr;
  }
  napi_create_int32(env,publish(dir,source,path,slot,before,n,after,len),&out);
  return out;
}

// M2.4 只接受已由引擎按身份打开的单文件和固定父目录。缺失用 -1 表示，
// 不允许把目的位意外出现的文件当作可覆盖的旧件。
bool checked(int dir,const std::string &name,int fd,void *data,size_t n) {
  struct stat file{},parent{};
  if (fd<0) return fd==-1 && !n &&
    fstatat(dir,name.c_str(),&file,AT_SYMLINK_NOFOLLOW)<0 && errno==ENOENT;
  return !fstat(fd,&file) && !fstat(dir,&parent) && file.st_dev==parent.st_dev &&
    file.st_uid==geteuid() && (file.st_mode&S_IWUSR) && !(file.st_mode&07000) &&
    !flock(fd,LOCK_EX|LOCK_NB) && same(dir,name.c_str(),fd) && matches(fd,data,n);
}

// 分开准备、发布和收尾，让引擎能在交换之前持久化两个对象的身份。
bool transition(int op,int dir,const std::string &name,const std::string &slot,
                int file,int temp,void *a,size_t n,void *b,size_t len,uint64_t &created) {
  if (!checked(dir,name,file,a,n)) return false;
  if (op==0) {
    if (temp!=-1) return false;
    int fd=openat(dir,slot.c_str(),O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW,0600);
    if (fd<0) return false;
    struct stat st{};
    bool ok=(!len || write(fd,b,len)==static_cast<ssize_t>(len)) &&
      (file<0 || (!fstat(file,&st) && !fcopyfile(file,fd,nullptr,COPYFILE_ACL|COPYFILE_XATTR) &&
        !fchmod(fd,st.st_mode&0777))) && !fsync(fd) && same(dir,slot.c_str(),fd) &&
        matches(fd,b,len) && !fsync(dir);
    // 返回由创建描述符取得的身份，防止登记间隙被同内容替换。
    if (ok && !fstat(fd,&st)) created=st.st_ino;
    close(fd);
    return ok && created;
  }
  if (!checked(dir,slot,temp,b,len)) return false;
  if (op==2) return temp>=0 && !unlinkat(dir,slot.c_str(),0) && !fsync(dir);
  if (op!=1 || (file<0 && temp<0)) return false;
  const char *from=temp<0 ? name.c_str() : slot.c_str();
  const char *to=temp<0 ? slot.c_str() : name.c_str();
  if (renameatx_np(dir,from,dir,to,file>=0 && temp>=0 ? RENAME_SWAP : RENAME_EXCL))
    return false;
  return !fsync(dir) && checked(dir,name,temp,b,len) && checked(dir,slot,file,a,n);
}

// 本机引擎私有的三种操作，限制临时位前缀和文本长度，文件描述符仍归调用方。
napi_value step(napi_env env,napi_callback_info info) {
  size_t count=8,n=0,len=0;
  napi_value args[8],out;
  int32_t op,dir,file,temp;
  uint64_t created=0;
  void *a=nullptr,*b=nullptr;
  std::string name,slot;
  bool ok=napi_get_cb_info(env,info,&count,args,nullptr,nullptr)==napi_ok && count==8 &&
    napi_get_value_int32(env,args[0],&op)==napi_ok &&
    napi_get_value_int32(env,args[1],&dir)==napi_ok &&
    leaf(env,args[2],name) && name.front()!='.' && leaf(env,args[3],slot) &&
    slot.rfind(".orbit-write-",0)==0 && slot.size()<=80 &&
    napi_get_value_int32(env,args[4],&file)==napi_ok &&
    napi_get_value_int32(env,args[5],&temp)==napi_ok &&
    napi_get_buffer_info(env,args[6],&a,&n)==napi_ok && n<=131072 &&
    napi_get_buffer_info(env,args[7],&b,&len)==napi_ok && len<=131072 &&
    transition(op,dir,name,slot,file,temp,a,n,b,len,created);
  if (ok && created) napi_create_bigint_uint64(env,created,&out);
  else napi_get_boolean(env,ok,&out);
  return out;
}

// 只公开单文件排他写入，不提供通用文件系统接口。
napi_value init(napi_env env,napi_value exports) {
  napi_value fn;
  napi_create_function(env,"apply",NAPI_AUTO_LENGTH,apply,nullptr,&fn);
  napi_set_named_property(env,exports,"apply",fn);
  napi_create_function(env,"step",NAPI_AUTO_LENGTH,step,nullptr,&fn);
  napi_set_named_property(env,exports,"step",fn);
  return exports;
}
}
NAPI_MODULE(patch,init)
