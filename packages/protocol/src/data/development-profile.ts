// 仅供主进程和引擎按子路径引用，不从渲染端使用的协议入口导出文件系统能力。
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { developmentId } from "./development-mode";

const marker = ".orbit-development.json";
const invalid =
  "开发数据目录归属不明或已被替换。请保留原目录，核对 orbit-development 的位置、权限和链接。";

/** 只允许应用数据目录下的固定兄弟目录，不从 shell、页面或数据库接受开发根。 */
export function developmentPaths(appData: string) {
  if (!isAbsolute(appData)) throw Error(invalid);
  const root = join(appData, "orbit-development");
  const profile = join(root, "profile");
  return {
    root,
    profile,
    database: join(profile, "hub.sqlite"),
    sessions: join(profile, "sessions"),
    worktrees: profile + " Worktrees",
    accounts: join(profile, "codex", "accounts"),
    home: join(root, "home"),
    codex: join(root, "home", ".codex"),
    sessionData: join(root, "chromium"),
    logs: join(root, "logs"),
    crashDumps: join(root, "crashes"),
    temp: join(root, "temp"),
    files: join(root, "files"),
    downloads: join(root, "files", "Downloads"),
  };
}

type Paths = ReturnType<typeof developmentPaths>;
export type DevelopmentProfile = Paths & { id: string; filesStamp: string };

/** 对大小写不敏感的卷保守比较，不能仅用前缀判断父子目录。 */
function inside(parent: string, child: string) {
  /** 比较时同时覆盖 macOS 上的 Unicode 等价名称。 */
  const key = (path: string) =>
    process.platform === "linux" ? path : path.normalize("NFC").toLowerCase();
  const part = relative(key(parent), key(child));
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

/** 未创建的末段也继承最近已存在父目录的真实位置，断链、权限错误不能当作空目录。 */
function physical(path: string) {
  const target = resolve(path);
  let base = target;
  while (!lstatSync(base, { throwIfNoEntry: false })) {
    if (base === dirname(base)) throw Error(invalid);
    base = dirname(base);
  }
  return join(realpathSync.native(base), relative(base, target));
}

/** 在创建任何子目录前排除旧数据根、本机账号目录及其别名。 */
export function checkDevelopmentRoot(appData: string, protectedPaths: string[]) {
  const paths = developmentPaths(appData);
  if (physical(paths.root) !== paths.root) throw Error(invalid);
  for (const other of [
    join(appData, "async-hub"),
    join(appData, "async-hub", "hub.sqlite"),
    join(appData, "async-hub Worktrees"),
    join(appData, "orbit"),
    join(appData, "Orbit"),
    ...protectedPaths,
  ]) {
    const path = physical(other);
    if (inside(paths.root, path) || inside(path, paths.root)) throw Error(invalid);
  }
  return paths;
}

/** 普通实例也不能通过显式用户目录或选择器接管开发工作区，含其实际路径别名。 */
export function checkDailyPath(appData: string, target: string) {
  const root = developmentPaths(appData).root;
  if (inside(root, resolve(target)) || inside(root, physical(target)))
    throw Error("该位置属于 Orbit Dev，请选择其他目录");
}

/** 关键目录以卷、文件编号和创建时间共同绑定，不能用同名新盘继续旧授权。 */
function directoryStamp(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    realpathSync.native(path) !== path ||
    (process.getuid && stat.uid !== BigInt(process.getuid()))
  )
    throw Error(invalid);
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}

/** 必须保持稳定的目录。自选工作区和具体会话继续由各业务模块检查自己的目录身份。 */
function directories(p: Paths) {
  return [
    p.root,
    p.profile,
    p.sessions,
    p.worktrees,
    dirname(p.accounts),
    p.accounts,
    p.home,
    p.codex,
    p.sessionData,
    p.logs,
    p.crashDumps,
    p.temp,
    p.files,
    p.downloads,
  ];
}

/** 对外部进程直接读写的索引、凭据和缓存做同一层检查，不跟随链接向外扫描。 */
function checkChildren(dir: string, profile?: Paths) {
  directoryStamp(dir);
  for (const name of readdirSync(dir)) {
    // Chromium 在运行中持有专用链接，二次启动必须继续交给单实例锁判断。
    if (
      (dir === profile?.profile || dir === profile?.sessionData) &&
      /^Singleton(?:Cookie|Lock|Socket)$/.test(name)
    )
      continue;
    const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw Error(invalid);
    if (
      dir === profile?.profile &&
      /^(hub\.sqlite(?:$|[-.])|window-size\.json$|orbit-browser\.bin$)/i.test(name) &&
      !stat.isFile()
    )
      throw Error(invalid);
  }
}

/** 仅检查指定的受管账号。CLI 使用的索引库与 MCP 凭据也不能指向日用文件。 */
export function checkDevelopmentAccount(profile: Paths, path: string) {
  if (dirname(path) !== profile.accounts) throw Error(invalid);
  checkChildren(path);
}

/** SQLite 及其旁文件、浏览配置、窗口尺寸不能共享到别的用户目录。 */
function checkEntries(p: Paths) {
  checkChildren(p.profile, p);
  if (
    !lstatSync(p.database, { throwIfNoEntry: false }) &&
    ["-wal", "-shm", "-journal"].some((suffix) =>
      lstatSync(p.database + suffix, { throwIfNoEntry: false }),
    )
  )
    throw Error(invalid);
  // 登录、索引与缓存可能由 CLI 或 Chromium 在启动时直接使用，不能跟随移植过来的链接。
  for (const dir of [
    p.home,
    p.codex,
    p.accounts,
    p.sessionData,
    p.logs,
    p.crashDumps,
    join(p.sessionData, "Network"),
    join(p.sessionData, "Local Storage"),
    join(p.sessionData, "Cache"),
    join(p.sessionData, "Local Storage", "leveldb"),
    join(p.sessionData, "Session Storage"),
  ]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
    checkChildren(dir, p);
  }
  for (const account of readdirSync(p.accounts, { withFileTypes: true }))
    if (account.isDirectory()) checkDevelopmentAccount(p, join(p.accounts, account.name));
}

/** 主进程在锁之前、引擎在 SQLite 之前独立复核，拒绝数据根被搬移或跨进程串用。 */
export function verifyDevelopment(root: string, expectedId?: string): DevelopmentProfile {
  const paths = developmentPaths(dirname(root));
  if (root !== paths.root) throw Error(invalid);
  const stamps = directories(paths).map(directoryStamp);
  const file = join(root, marker);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) throw Error(invalid);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (
    saved?.version !== 1 ||
    saved.app !== developmentId ||
    saved.root !== root ||
    typeof saved.id !== "string" ||
    !/^[0-9a-f-]{36}$/.test(saved.id) ||
    (expectedId !== undefined && saved.id !== expectedId) ||
    JSON.stringify(saved.stamps) !== JSON.stringify(stamps)
  )
    throw Error(invalid);
  checkEntries(paths);
  return { ...paths, id: saved.id, filesStamp: directoryStamp(paths.files) };
}

/** 只认领新目录或空目录。已有内容缺少标记时拒绝自动修补、迁移或删除。 */
export function prepareDevelopment(appData: string, protectedPaths: string[]) {
  const p = checkDevelopmentRoot(appData, protectedPaths);
  if (lstatSync(p.root, { throwIfNoEntry: false })) {
    directoryStamp(p.root);
    if (readdirSync(p.root).length) {
      try {
        return verifyDevelopment(p.root);
      } catch {
        throw Error(invalid);
      }
    }
  } else mkdirSync(p.root, { recursive: true, mode: 0o700 });
  for (const path of directories(p).slice(1)) mkdirSync(path, { mode: 0o700 });
  const id = randomUUID();
  writeFileSync(
    join(p.root, marker),
    JSON.stringify({
      version: 1,
      app: developmentId,
      root: p.root,
      id,
      stamps: directories(p).map(directoryStamp),
    }),
    { flag: "wx", mode: 0o600 },
  );
  return verifyDevelopment(p.root, id);
}

/** 开发版的自选存储仅可落在自己的 files 下。先检查实际父目录，再创建目标。 */
export function checkDevelopmentFile(profile: DevelopmentProfile, path: string) {
  if (
    directoryStamp(profile.files) !== profile.filesStamp ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    !(path === profile.files || path.startsWith(profile.files + sep)) ||
    physical(path) !== path
  )
    throw Error("隔离开发版只能选择 " + profile.files + " 内的真实路径");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) throw Error(invalid);
}
