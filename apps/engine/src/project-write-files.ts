import { createRequire } from "node:module";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { Problem, patchPath, redact } from "../../../packages/protocol/src";
import { sensitive, skip, stamp } from "./project-snapshot";
import { validateText } from "./patch-files";

export type WriteStep = (
  op: 0 | 1 | 2,
  dir: number,
  name: string,
  slot: string,
  target: number,
  temp: number,
  original: Buffer,
  other: Buffer,
) => boolean | bigint;
export type DiskFile = { object: string; text: string; stamp: string };
const conflict = "原件、临时文件或目录已变化，请刷新核对";

/** 只加载桌面进程指定的本机资源，不在缺少交换能力时回退为覆盖写入。 */
export function writeStep(path?: string): WriteStep | undefined {
  if (process.platform !== "darwin" || !path) return;
  try {
    const step = createRequire(path)(path).step;
    if (typeof step === "function") return step;
  } catch {
    /* 旧安装包保留审阅能力。 */
  }
}

/** 恢复记录也必须重新按当前边界校验，不能借助旧文件名修改说明或隐藏路径。 */
export function allowed(path: string, fallback: string[]) {
  const reserved = ["AGENTS.md", "AGENTS.override.md", ...fallback].map((p) =>
    p.normalize("NFC").toLowerCase(),
  );
  return (
    patchPath.safeParse(path).success &&
    redact(path) === path &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
    path
      .split("/")
      .every(
        (p) =>
          !skip.test(p) &&
          !sensitive.test(p) &&
          p.trim() === p &&
          !reserved.includes(p.normalize("NFC").toLowerCase()),
      )
  );
}

/** 父目录允许新增同级文件，因此只绑定设备、对象、出生时间和访问权限。 */
function identity(s: BigIntStats) {
  return [s.dev, s.ino, s.birthtimeNs, s.uid, s.gid, s.mode].join("/");
}

/** 逐级拒绝链接和挂载点，在用户打开确认框前固定同一父目录。 */
export function parentKey(root: string, path: string) {
  const device = lstatSync(root, { bigint: true }).dev;
  let current = root;
  const chain: string[] = [];
  for (const part of ["", ...path.split("/").slice(0, -1)]) {
    current = join(current, part);
    const s = lstatSync(current, { bigint: true });
    if (
      !s.isDirectory() ||
      s.dev !== device ||
      realpathSync.native(current) !== current
    )
      throw new Problem(conflict);
    chain.push(identity(s));
  }
  accessSync(current, constants.W_OK | constants.X_OK);
  return chain.join("|");
}

/** 在一次短同步调用内固定父目录及两件文件。原生层再以 openat 同目录名称核实。 */
export function withPair<T>(
  root: string,
  entry: { path: string; parent: string; slot: string },
  use: (
    current: DiskFile | undefined,
    temp: DiskFile | undefined,
    step: (writer: WriteStep, op: 0 | 1 | 2, text?: string) => boolean | bigint,
  ) => T,
  // 未知临时位只核对对象和时间戳，不能解码、认领或传入原生写入器。
  preserveSlot = false,
) {
  const { path, parent, slot } = entry,
    folder = dirname(join(root, path)),
    name = basename(path);
  const handles: number[] = [];
  try {
    if (parentKey(root, path) !== parent) throw new Problem(conflict);
    const dir = openSync(
      folder,
      constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY,
    );
    handles.push(dir);
    const d = fstatSync(dir, { bigint: true });
    if (identity(d) !== parent.split("|").at(-1)) throw new Problem(conflict);
    /** 区分空文本、路径不存在与不可核验，读取有硬上限且不跟随末端链接。 */
    function read(leaf: string) {
      const p = join(folder, leaf),
        s = lstatSync(p, { bigint: true, throwIfNoEntry: false });
      if (!s) return { fd: -1, file: undefined };
      if (
        !s.isFile() ||
        s.dev !== d.dev ||
        s.nlink !== 1n ||
        s.size > 131072n ||
        s.uid !== BigInt(process.getuid!()) ||
        !(s.mode & 0o200n) ||
        s.mode & 0o7000n ||
        realpathSync.native(p) !== p
      )
        throw new Problem(conflict);
      const fd = openSync(
        p,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      handles.push(fd);
      if (preserveSlot && leaf === slot) {
        if (
          stamp(s) !== stamp(fstatSync(fd, { bigint: true })) ||
          stamp(s) !== stamp(lstatSync(p, { bigint: true }))
        )
          throw new Problem(conflict);
        return { fd, file: { text: "", stamp: stamp(s), object: identity(s) } };
      }
      const data = Buffer.alloc(Number(s.size) + 1);
      if (
        stamp(s) !== stamp(fstatSync(fd, { bigint: true })) ||
        readSync(fd, data, 0, data.length, 0) !== data.length - 1 ||
        stamp(s) !== stamp(fstatSync(fd, { bigint: true })) ||
        stamp(s) !== stamp(lstatSync(p, { bigint: true }))
      )
        throw new Problem(conflict);
      const text = data.toString("utf8", 0, data.length - 1);
      validateText(text);
      if (!Buffer.from(text).equals(data.subarray(0, -1)))
        throw new Problem(conflict);
      // 交换会改变 ctime。恢复识别使用稳定身份、修改时间和完整字节。
      return {
        fd,
        file: { text, stamp: stamp(s), object: identity(s) + "/" + s.mtimeNs },
      };
    }
    const a = read(name),
      b = read(slot);
    return use(a.file, b.file, (writer, op, text) => {
      if (preserveSlot || parentKey(root, path) !== parent)
        throw new Problem(conflict);
      const result = writer(
        op,
        dir,
        name,
        slot,
        a.fd,
        b.fd,
        Buffer.from(a.file?.text ?? ""),
        Buffer.from(text ?? b.file?.text ?? ""),
      );
      if (!result) throw new Problem(conflict);
      return result;
    });
  } finally {
    for (const fd of handles) closeSync(fd);
  }
}
