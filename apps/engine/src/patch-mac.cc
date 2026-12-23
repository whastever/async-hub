#include <node_api.h>
#include <copyfile.h>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#include <cstdio>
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

// 只公开单文件排他写入，不提供通用文件系统接口。
napi_value init(napi_env env,napi_value exports) {
  napi_value fn;
  napi_create_function(env,"apply",NAPI_AUTO_LENGTH,apply,nullptr,&fn);
  napi_set_named_property(env,exports,"apply",fn);
  return exports;
}
}
NAPI_MODULE(patch,init)
