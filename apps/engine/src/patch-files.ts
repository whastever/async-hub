import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import {
  Problem,
  redact,
  patchPath,
  type PatchFile,
} from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";

const execute = promisify(execFile);
export type FrozenFile = PatchFile & { object: string; parent: string };
export type Snapshot = { head: string; git: string; files: FrozenFile[] };
export type Publisher = (
  dir: number,
  fd: number,
  name: string,
  slot: string,
  source: Buffer,
  target: Buffer,
) => number;
/** 从应用资源目录装载专用写入器。缺少原生实现时保持只读。 */
export function publisher(path?: string): Publisher | undefined {
  if (process.platform !== "darwin" || !path) return;
  try {
    return createRequire(path)(path).apply;
  } catch {
    return;
  }
}
/** 所有输入按大小写不敏感、规范化后的相对路径去重，避免不同卷解释不一致。 */
export function distinct(paths: string[]) {
  const keys = paths.map((p) =>
    patchPath.parse(p).normalize("NFC").toLowerCase(),
  );
  if (new Set(keys).size !== keys.length)
    throw new Problem("选择中存在重名或规范化冲突");
}
/** 只支持能逐字还原的普通文本，禁止把脱敏结果反写项目。 */
export function validateText(text: string) {
  if (
    Buffer.from(text).toString() !== text ||
    Buffer.byteLength(text) > 131072 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text) ||
    redact(text) !== text
  )
    throw new Problem(
      "存在非文本、敏感字段或超过 128 KiB 的文件，只能提供建议",
    );
}
/** 固定的本机 Git 元数据查询，没有 status、外部过滤器、子模块递归或索引刷新。 */
async function metadata(root: string, args: string[]) {
  try {
    const { stdout } = await execute(
      "git",
      [
        "--no-optional-locks",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_NO_REPLACE_OBJECTS: "1",
        },
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    );
    return stdout;
  } catch {
    throw new Problem(
      "缺少可信 Git 基线，请在项目根目录核对提交和索引。当前仅可提供建议",
    );
  }
}
/** 不从工作树重新计算暂存状态，直接对比 HEAD 与暂存对象。 */
async function index(root: string, paths: string[]) {
  const top = await metadata(root, [
    "rev-parse",
    "--show-toplevel",
    "--verify",
    "HEAD",
  ]);
  const [base, head] = top.trimEnd().split(/\r?\n/);
  if (
    realpathSync.native(base) !== root ||
    !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(head)
  )
    throw new Problem("请使用有提交的独立仓库根目录");
  const tree = await metadata(root, ["ls-tree", "-z", head, "--", ...paths]);
  const stage = await metadata(root, [
    "ls-files",
    "-z",
    "--stage",
    "--",
    ...paths,
  ]);
  const others = await metadata(root, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    "--",
    ...paths,
  ]);
  /** 非普通对象与未合并索引不能作为补丁基线。 */
  function entries(rows: string) {
    const out = new Map<string, string>();
    for (const row of rows.split("\0").filter(Boolean)) {
      const [info, path] = row.split("\t");
      if (
        !paths.includes(path) ||
        out.has(path) ||
        !/^100(644|755) (blob [0-9a-f]+|[0-9a-f]+ 0)$/.test(info)
      )
        throw new Problem("存在链接、子模块、目录或未合并文件，请单独核实");
      out.set(path, info.replace("blob ", "").replace(/ 0$/, ""));
    }
    return out;
  }
  return {
    head,
    git: fingerprint([root, head, tree, stage, others]),
    tree: entries(tree),
    index: entries(stage),
    others: others.split("\0"),
  };
}
/** 不把跨设备移动降级成复制覆盖，保留 L1 建议路径。 */
export function sameVolume(root: bigint, entry: bigint) {
  if (root !== entry) throw new Problem("跨卷文件无法安全应用，请分别选择仓库");
}
/** 逐层检查真实目录身份，子模块必须在单独登记的仓库范围处理。 */
function parentIdentity(root: string, relative: string) {
  const ids: string[] = [];
  const device = lstatSync(root, { bigint: true }).dev;
  let current = root;
  for (const name of ["", ...relative.split("/").slice(0, -1)]) {
    current = join(current, name);
    const info = lstatSync(current, { bigint: true });
    sameVolume(device, info.dev);
    if (
      !info.isDirectory() ||
      realpathSync.native(current) !== current ||
      (name && existsSync(join(current, ".git")))
    )
      throw new Problem("父目录、链接、卷或子模块不符合所选范围");
    ids.push([info.dev, info.ino, info.birthtimeNs].join(":"));
  }
  return fingerprint(ids);
}
/** 同一描述符完成读入与版本检查，写入器另持父目录描述符。 */
export function accessFile(
  root: string,
  path: string,
  write?: (
    file: { object: string; parent: string; text: string },
    dir: number,
    fd: number,
  ) => number,
) {
  const full = join(root, path);
  const parent = parentIdentity(root, path);
  const initial = lstatSync(full, { bigint: true });
  sameVolume(lstatSync(root, { bigint: true }).dev, initial.dev);
  if (
    !initial.isFile() ||
    initial.nlink !== 1n ||
    initial.size > 131072n ||
    realpathSync.native(full) !== full
  )
    throw new Problem("只接受同卷、无链接的普通文件");
  const fd = openSync(
    full,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const buf = Buffer.alloc(Number(initial.size) + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const actual = fstatSync(fd, { bigint: true });
    if (
      initial.ino !== actual.ino ||
      initial.dev !== actual.dev ||
      initial.ctimeNs !== actual.ctimeNs ||
      actual.nlink !== 1n ||
      BigInt(n) !== initial.size ||
      parentIdentity(root, path) !== parent ||
      realpathSync.native(full) !== full
    )
      throw new Problem("读入期间对象已变化");
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(buf.subarray(0, n));
    validateText(text);
    const object = fingerprint(
      [actual.dev, actual.ino, actual.ctimeNs, actual.mode].map(String),
    );
    if (!write) return { text, object, parent };
    const dir = openSync(
      dirname(full),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const bound = fstatSync(dir, { bigint: true }),
        live = lstatSync(dirname(full), { bigint: true });
      if (
        bound.ino !== live.ino ||
        bound.dev !== live.dev ||
        parentIdentity(root, path) !== parent
      )
        throw new Problem("父目录已替换");
      const result = write({ text, object, parent }, dir, fd);
      return { text, object, parent, result };
    } finally {
      closeSync(dir);
    }
  } finally {
    closeSync(fd);
  }
}
/** 冻结实际工作树字节，索引仅用于说明来源及重检，绝不替换已有编辑。 */
export async function snapshot(
  root: string,
  paths: string[],
): Promise<Snapshot> {
  distinct(paths);
  try {
    const state = await index(root, paths);
    const files = paths.map((path) => {
      const staged = state.index.get(path),
        head = state.tree.get(path);
      if (!staged && !state.others.includes(path))
        throw new Problem("忽略文件、子模块或无基线文件不能作为输入");
      const { text, object, parent } = accessFile(root, path);
      const digest = fingerprint(text);
      const blob = createHash(state.head.length === 40 ? "sha1" : "sha256")
        .update("blob " + Buffer.byteLength(text) + "\0")
        .update(text)
        .digest("hex");
      return {
        path,
        text,
        object,
        parent,
        digest,
        tracked: !!staged,
        staged: head !== staged,
        dirty: !!staged && staged.split(" ")[1] !== blob,
      };
    });
    return { head: state.head, git: state.git, files };
  } catch (e) {
    throw e instanceof Problem
      ? e
      : new Problem("读取失败或文件发生变化，请重新选择普通 UTF-8 文本");
  }
}
/** 限定到预览时锁定的目录与文件对象，任何不一致都不发布。 */
export function publish(
  root: string,
  file: FrozenFile,
  target: string,
  slot: string,
  apply: Publisher,
) {
  return accessFile(root, file.path, (live, dir, fd) => {
    if (
      live.parent !== file.parent ||
      live.object !== file.object ||
      live.text !== file.text
    )
      throw new Problem("文件或父目录已变化");
    return apply(
      dir,
      fd,
      basename(file.path),
      slot,
      Buffer.from(file.text),
      Buffer.from(target),
    );
  }).result;
}
