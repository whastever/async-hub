import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { Problem } from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";

/** 随写前记录一次发布的本机索引，旧版日志允许没有 owner。 */
const binding = z.strictObject({
  root: z.strictObject({
    id: z.uuid(),
    path: z.string(),
    identity: z.string(),
  }),
  id: z.uuid(),
  projectId: z.uuid(),
  revision: z.int().nonnegative(),
  fallback: z.array(z.string()),
  // 仅轮次操作使用尝试 ID 定位独立日志，权限和正文仍需由原件单独校验。
  operation:z.strictObject({turn:z.uuid(),attempt:z.uuid(),direction:z.enum(["undo","redo"]),repo:z.string().optional(),entry:z.string().optional()}).optional(),
});
export type Binding = z.infer<typeof binding>;
export const witness = z.strictObject({
  batch: z.uuid(),
  owner: binding,
  scope: z.string(),
  token: z.uuid(),
});
const disk = z.strictObject({
  object: z.string(),
  text: z.string(),
  stamp: z.string(),
});
const item = z.strictObject({
  path: z.string(),
  parent: z.string(),
  slot: z.string().regex(/^\.orbit-write-[0-9a-f-]{36}$/),
  before: disk.optional(),
  after: z.string().optional(),
  prepared: disk.optional(),
  started: z.boolean().optional(),
  moved: z.boolean().optional(),
});
export const journal = z.strictObject({
  scope: z.string(),
  completed: z.uuid().optional(),
  kept: z
    .array(
      z.strictObject({
        batch: z.uuid(),
        reviewed: z.literal(true).optional(),
        root: z.string(),
        path: z.string(),
        slot: z.string().regex(/^\.orbit-write-[0-9a-f-]{36}$/),
      }),
    )
    .optional(),
  anchors: z.array(
    z.strictObject({
      path: z.string(),
      hash: z.string().optional(),
      stamp: z.string().optional(),
    }),
  ),
  pending: z
    .strictObject({
      batch: z.uuid(),
      token: z.uuid(),
      owner: binding.optional(),
      // 仅原授权补登记旧记录时存在。普通已开始的批次丢失凭据必须继续封存。
      migrating: z.literal(true).optional(),
      skipping: z.array(z.string()).optional(),
      items: z.array(item).min(1).max(24),
      finish: z.enum(["continue", "restore"]).optional(),
    })
    .optional(),
});
export type RecordBook = z.infer<typeof journal>;
export type Entry = z.infer<typeof item>;

const invalid = "回写记录损坏或权限异常，请保留原件、隐藏临时文件和开发副本";

/** 私有文件逐项检查，禁止沿链接读取宿主路径。 */
export function readPrivate(file: string, max = 96 * 1024 * 1024) {
  const s = lstatSync(file, { throwIfNoEntry: false });
  if (!s) return;
  if (
    !s.isFile() ||
    s.nlink !== 1 ||
    s.uid !== process.getuid!() ||
    s.mode & 0o077 ||
    s.size > max ||
    realpathSync.native(file) !== file
  )
    throw new Problem(invalid);
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd);
    if (
      opened.dev !== s.dev ||
      opened.ino !== s.ino ||
      opened.size !== s.size ||
      opened.nlink !== 1
    )
      throw new Problem(invalid);
    return JSON.parse(readFileSync(fd, "utf8")) as unknown;
  } finally {
    closeSync(fd);
  }
}

/** 版本目录必须是本用户独占的真实目录。 */
export function privateDirectory(path: string) {
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return false;
  if (
    !s.isDirectory() ||
    realpathSync.native(path) !== path ||
    s.uid !== process.getuid!() ||
    s.mode & 0o077
  )
    throw new Problem("开发成果或目录身份已变化，请保留原副本并重新核对");
  return true;
}

/** 先按原始字段顺序复核摘要，再解析可选的旧版字段。 */
export function readJournal(dir: string) {
  if (!privateDirectory(dir)) return;
  const raw = readPrivate(join(dir, "write-v1.json"));
  if (raw === undefined) return;
  const row = z
    .strictObject({ book: z.unknown(), digest: z.string() })
    .parse(raw);
  if (row.digest !== fingerprint(row.book)) throw new Problem(invalid);
  return journal.parse(row.book);
}

/** 父目录同步成功后，才允许执行下一步磁盘操作。 */
export function syncDir(path: string) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** 私有记录排他创建并同步内容，可用于发布前的临时指针。 */
export function createPrivate(file: string, value: unknown) {
  const fd = openSync(file, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** 同卷替换整份记录，避免索引与批次进度分别提交。 */
export function savePrivate(file: string, value: unknown) {
  const dir = dirname(file),
    tmp = join(dir, randomUUID() + ".journal");
  createPrivate(tmp, value);
  renameSync(tmp, file);
  syncDir(dir);
}

/** 目录之外另存一份无正文的占用凭据，日志或整个版本目录丢失时继续阻断。 */
export function witnessPath(dir: string) {
  return join(
    dirname(dir),
    "orbit-pending-" + basename(dir).slice("orbit-dev-v1-".length) + ".json",
  );
}

/** 按尝试绑定恢复日志，避免直接开发与同一对话的副本版本相互覆盖。 */
export function turnJournal(base:string,owner:Pick<Binding,"id"|"projectId"|"root"|"operation">) {
 const operation=owner.operation!;
 const scope=fingerprint(["turn-change-v1",owner.projectId,owner.id,owner.root.id,owner.root.identity,operation.turn,operation.attempt]);
 return {dir:join(base,"orbit-dev-v1-"+scope),token:operation.attempt,scope,revision:0};
}
