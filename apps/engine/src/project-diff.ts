import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  Problem,
  redact,
  snapshotBytes,
  type DevelopmentChange,
  type DevelopmentDetail,
  type DevelopmentFile,
  type DevelopmentList,
} from "../../../packages/protocol/src";
import { allowed, parentKey } from "./project-write-files";
import { bytes, contains, sensitive, skip, stamp } from "./project-snapshot";

export type FileMark = { hash: string; stamp: string; size: number };
type Tree = { root: string; files: Map<string, FileMark> };
export type Anchor = { path: string; hash?: string; stamp?: string };
type Compared = {
  change: DevelopmentChange;
  original?: FileMark;
  parent?: string;
};
const stale = "文件或开发版本已变化，请刷新差异";
const unsafe = "原件包含链接、特殊文件、目录占位或不可访问的路径";
const large = "原件超过本次核对的读取上限";
const ambiguous = "路径大小写或 Unicode 规范化存在歧义";
// 复用项目补丁文本上限，超出后仍比较内容摘要，不把原始字节交给页面。
const previewLimit = 128 * 1024;

/** 按原始字节比较，空文件、缺失、换行格式和末行换行均可区分。 */
export function markFile(data: Buffer, identity: string): FileMark {
  return {
    hash: createHash("sha256").update(data).digest("hex"),
    stamp: identity,
    size: data.length,
  };
}

/** 仅返回可完整往返的普通文本。疑似凭据整份隐藏，避免泄露邻近行。 */
export function preview(data: Buffer): DevelopmentFile {
  const size = data.length;
  if (size > previewLimit)
    return { size, reason: "超过 128 KiB，仅显示文件信息" };
  const text = data.toString("utf8");
  if (
    !Buffer.from(text).equals(data) ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(
      text,
    )
  )
    return { size, reason: "二进制、非 UTF-8 或含控制字符，未展开" };
  if (redact(text) !== text)
    return { size, reason: "检测到疑似敏感内容，已隐藏正文" };
  return { size, text };
}

/** 逐级核对根内真实路径。缺失和拒绝访问必须分开，禁止跟随父目录链接读取原件。 */
export async function inspect(
  root: string,
  name: string,
  remaining: number,
  signal: AbortSignal,
  detail = false,
) {
  signal.throwIfAborted();
  const parts = name.split(sep);
  if (
    !contains(root, join(root, name)) ||
    parts.some(
      (part) =>
        !part ||
        skip.test(part) ||
        sensitive.test(part) ||
        /[\p{Cc}\p{Cf}]/u.test(part),
    )
  )
    throw new Problem(unsafe);
  const base = await lstat(root, { bigint: true });
  if (!base.isDirectory() || (await realpath(root)) !== root)
    throw new Problem(unsafe);
  let path = root;
  for (const [i, part] of parts.entries()) {
    signal.throwIfAborted();
    path = join(path, part);
    const meta = await lstat(path, { bigint: true }).catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return undefined;
        throw new Problem(unsafe);
      },
    );
    if (!meta) return;
    if (
      meta.dev !== base.dev ||
      meta.isSymbolicLink() ||
      (await realpath(path)) !== path
    )
      throw new Problem(unsafe);
    if (i < parts.length - 1) {
      if (!meta.isDirectory()) throw new Problem(unsafe);
      continue;
    }
    if (!meta.isFile() || meta.nlink !== 1n) throw new Problem(unsafe);
    if (meta.size > BigInt(remaining)) throw new Problem(large);
    const identity = stamp(meta);
    const data = await bytes(path, identity, remaining, signal);
    return {
      mark: markFile(data, identity),
      file: detail ? preview(data) : undefined,
    };
  }
}

/** 仅比对副本改动过的相对路径，永不扫描原项目其他目录。 */
export class ProjectDiff {
  private readonly scan = randomUUID();
  private rows: Compared[] = [];
  /** 两份清单均来自已通过存储摘要校验的冻结版本。 */
  constructor(
    private baseline: Tree,
    private saved: Tree,
    private root: string,
    private anchors = new Map<string, Anchor>(),
    private fallback: string[] = [],
  ) {}

  /** 核对各路径的三方内容，同时识别唯一且非空的同内容移动候选。 */
  async list(signal: AbortSignal): Promise<DevelopmentList> {
    const b = this.baseline.files,
      w = this.saved.files;
    const names = new Set([...b.keys(), ...w.keys(), ...this.anchors.keys()]);
    const aliases = new Map<string, string | null>();
    const moved = new Map<string, DevelopmentChange[]>();
    for (const path of names) {
      const key = path.normalize("NFC").toLowerCase();
      aliases.set(key, aliases.has(key) ? null : path);
    }
    let remaining = snapshotBytes;
    for (const path of [...names].sort()) {
      signal.throwIfAborted();
      const before = b.get(path),
        after = w.get(path);
      const anchor = this.anchors.get(path);
      if (
        before?.hash === after?.hash &&
        (!anchor || anchor.hash === after?.hash)
      )
        continue;
      const change: DevelopmentChange = {
        path: redact(path),
        index: this.rows.length,
        kind: !(anchor && anchor.hash !== after?.hash ? anchor.hash : before)
          ? "新增"
          : !after
            ? "删除"
            : "修改",
        state: "待核实",
      };
      const row: Compared = { change };
      this.rows.push(row);
      if (change.path !== path) {
        change.path = "已隐藏的文件 " + (change.index + 1);
        change.issue = "疑似敏感路径，已隐藏";
        continue;
      }
      if (!aliases.get(path.normalize("NFC").toLowerCase())) {
        change.issue = ambiguous;
        continue;
      }
      if ((!before || !after) && !anchor) {
        const file = before ?? after!;
        if (file.size) {
          const group = moved.get(file.hash) ?? [];
          group.push(change);
          moved.set(file.hash, group);
        }
      }
      try {
        const source = await inspect(this.root, path, remaining, signal);
        row.original = source?.mark;
        remaining -= source?.mark.size ?? 0;
        change.state =
          row.original?.hash === after?.hash
            ? "已一致"
            : anchor
              ? row.original?.hash === anchor.hash &&
                row.original?.stamp === anchor.stamp
                ? "待审阅"
                : "冲突"
              : row.original?.hash === before?.hash
                ? "待审阅"
                : "冲突";
        if (change.state === "待审阅") {
          if (!allowed(path, this.fallback))
            change.blocked = "受保护的文件名或路径";
          else if (
            Math.max(
              before?.size ?? 0,
              after?.size ?? 0,
              source?.mark.size ?? 0,
            ) > previewLimit
          )
            change.blocked = "超过 128 KiB";
          else
            try {
              row.parent = parentKey(this.root, path);
            } catch {
              change.blocked = "需要已存在且可写的原目录";
            }
        }
      } catch (e) {
        signal.throwIfAborted();
        change.issue =
          e instanceof Problem && e.message === large ? large : unsafe;
      }
    }
    for (const pair of moved.values()) {
      if (pair.length !== 2 || pair[0].kind === pair[1].kind) continue;
      pair[0].peer = pair[1].index;
      pair[1].peer = pair[0].index;
    }
    return {
      kind: "list",
      scan: this.scan,
      checked: Date.now(),
      changes: this.rows.map((r) => r.change),
    };
  }

  /** 预览和批准时均复核三方内容，页面无权提供要写入的字节。 */
  async selection(scan: string, indices: number[], signal: AbortSignal) {
    const items = [];
    for (const index of indices) {
      const row = this.rows[index];
      if (!row?.parent || row.change.state !== "待审阅" || row.change.blocked)
        throw new Problem("所选文件存在冲突或不支持回写，请刷新");
      const { baseline, original, saved, issue } = await this.detail(
        { scan, index },
        signal,
      );
      if (
        issue ||
        [baseline, original, saved].some((f) => f && f.text === undefined)
      )
        throw new Problem("只能回写可完整查看的普通文本");
      items.push({
        path: row.change.path,
        parent: row.parent,
        stamp: row.original?.stamp,
        before: original?.text,
        after: saved?.text,
      });
    }
    // 可能改名按两项处理，避免先移走源文件。
    return items.sort(
      (a, b) => Number(a.after === undefined) - Number(b.after === undefined),
    );
  }
  /** 当前清单是否仍属于提交请求。 */
  accepts(scan: string) {
    return scan === this.scan;
  }

  /** 使用引擎本轮清单中的序号定位文件，拒绝客户端路径和旧清单。 */
  async detail(
    ticket: { scan: string; index: number },
    signal: AbortSignal,
  ): Promise<DevelopmentDetail> {
    const row = this.rows[ticket.index];
    if (ticket.scan !== this.scan || !row) throw new Problem(stale);
    const { path, issue } = row.change;
    if (issue && issue !== unsafe && issue !== large)
      return { kind: "detail", issue };
    /** 点开时复查内容和文件身份，不能把新原件配上旧清单的状态。 */
    async function load(root: string, expected?: FileMark) {
      const actual = await inspect(root, path, snapshotBytes, signal, true);
      if (
        actual?.mark.stamp !== expected?.stamp ||
        actual?.mark.hash !== expected?.hash
      )
        throw new Problem(stale);
      return actual?.file;
    }
    const baseline = !this.baseline.files.has(path)
      ? undefined
      : await load(this.baseline.root, this.baseline.files.get(path));
    const saved = !this.saved.files.has(path)
      ? undefined
      : await load(this.saved.root, this.saved.files.get(path));
    const original = issue ? undefined : await load(this.root, row.original);
    return { kind: "detail", baseline, saved, original, issue };
  }
}
