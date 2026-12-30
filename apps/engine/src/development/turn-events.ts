import { relative, resolve, sep } from "node:path";
import { z } from "zod";
import { redact } from "@orbit/protocol";
import { sensitive, skip, contains } from "./project-snapshot";

const change = z.object({
  path: z.string().min(1).max(4096),
  diff: z.string().max(384 * 1024),
  kind: z.object({
    type: z.enum(["update", "add", "delete"]),
    move_path: z.string().nullish(),
    movePath: z.string().nullish(),
  }),
});
type Edit = {
  from: string;
  to: string;
  kind: "update" | "add" | "delete";
  diff: string;
};
type Source = { items: Edit[]; done: boolean; failed: boolean };

/** 统一相对路径，忽略隐藏、敏感和越过真实工作树的文件名。 */
export function turnPath(root: string, path: string) {
  if (
    !path ||
    path.length > 4096 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u.test(path) ||
    path.split(/[\\/]/).includes("..")
  )
    return;
  const absolute = resolve(root, path);
  if (!contains(root, absolute)) return;
  const name = relative(root, absolute);
  if (
    !name ||
    name.split(sep).some((p) => skip.test(p) || sensitive.test(p)) ||
    redact(name) !== name
  )
    return;
  return name;
}

/** 逐段核对上下文、旧行号、新行号及真实末行换行，拒绝模糊应用或跳过未知块。 */
function applied(before: string, diff: string) {
  if (!diff) return before;
  const input = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let start = 0;
  while (
    start < lines.length &&
    /^(?:--- |\+\+\+ |diff --git |index )/.test(lines[start])
  )
    start++;
  const result: string[] = [];
  let cursor = 0,
    changed = false;
  while (start < lines.length) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(
      lines[start++],
    );
    if (!h) return;
    let old = Number(h[2] ?? 1),
      next = Number(h[4] ?? 1);
    const at = Number(h[1]) - (old ? 1 : 0);
    if (at < cursor || at > input.length) return;
    while (cursor < at) result.push(input[cursor++]);
    if (result.length !== Number(h[3]) - (next ? 1 : 0)) return;
    while (old || next) {
      const line = lines[start++];
      if (!line || !/^[-+ ]/.test(line)) return;
      const noEnd = lines[start] === "\\ No newline at end of file";
      if (noEnd) start++;
      const body = line.slice(1) + (noEnd ? "" : "\n");
      if (line[0] !== "+") {
        if (--old < 0 || input[cursor++] !== body) return;
      }
      if (line[0] !== "-") {
        if (--next < 0) return;
        result.push(body);
      }
      if (line[0] !== " ") changed = true;
    }
  }
  if (changed) return result.join("") + input.slice(cursor).join("");
}

/** 只消费已按原生线程和轮次过滤的事件。重复完成帧幂等，聚合补丁只提供观察线索。 */
export class TurnEvents {
  private sources = new Map<string, Source>();
  private budget = 2 * 1024 * 1024;
  readonly hints = new Set<string>();
  limited = false;
  /** 事件相对路径只在已核对的执行目录内解析。 */
  constructor(
    private root: string,
    private started?: (path: string) => void,
  ) {}
  /** 开始、更新和完成以同一项为准，保留丢失完成或失败的证据。 */
  receive(method: string, p: Record<string, unknown>) {
    if (method === "turn/diff/updated") {
      if (typeof p.diff !== "string" || p.diff.length > this.budget) {
        this.limited = true;
        return;
      }
      for (const hit of p.diff.matchAll(
        /^(?:--- a\/|\+\+\+ b\/)([^\n\t]+)(?:\t.*)?$/gm,
      )) {
        if (this.hints.size >= 256) {
          this.limited = true;
          break;
        }
        const name = turnPath(this.root, hit[1]);
        if (name) this.hints.add(name);
        else this.limited = true;
      }
      return;
    }
    const patch = method === "item/fileChange/patchUpdated";
    const data = patch ? p : (p.item as Record<string, unknown> | undefined);
    if (!data || (!patch && data.type !== "fileChange")) return;
    const id = patch ? p.itemId : data.id;
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 512 ||
      (this.sources.size >= 512 && !this.sources.has(id))
    ) {
      this.limited = true;
      return;
    }
    const prior = this.sources.get(id);
    if (prior?.done) return;
    const done = method === "item/completed";
    const event: Source = {
      done,
      failed: done && data.status !== "completed",
      items: [],
    };
    if (Array.isArray(data.changes) && data.changes.length) {
      if (data.changes.length > 256) this.limited = true;
      for (const v of data.changes.slice(0, 256)) {
        const parsed = change.safeParse(v).data;
        if (!parsed) {
          this.limited = true;
          continue;
        }
        const { path, diff, kind } = parsed;
        const moved = kind.move_path ?? kind.movePath;
        const from = turnPath(this.root, path),
          to = moved == null ? from : turnPath(this.root, moved);
        this.budget -=
          Buffer.byteLength(diff) + path.length + (moved?.length ?? 0);
        if (
          this.budget < 0 ||
          !from ||
          !to ||
          (moved != null && kind.type !== "update")
        ) {
          this.limited = true;
          continue;
        }
        if (!done && kind.type === "update") this.started?.(from);
        event.items.push({ from, to, kind: kind.type, diff });
      }
    } else if (prior) event.items = prior.items;
    if (done && !event.items.length) this.limited = true;
    this.sources.set(id, event);
  }
  /** 同路径多次编辑按事件首次出现次序组合，缺帧或重命名链不确定则不推断成功。 */
  files() {
    const map = new Map<string, { edits: Edit[]; failed: boolean }>();
    for (const { items, done, failed } of this.sources.values())
      for (const edit of items) {
        const row = map.get(edit.from) ?? { edits: [], failed: false };
        row.edits.push(edit);
        row.failed ||= failed || !done;
        map.set(edit.from, row);
      }
    return map;
  }
}

/** 只有事件可从实际前像精确产生后像才认定本轮改动，保留 Shell 和并发编辑的不确定性。 */
export function matchesEvents(
  edits: Edit[],
  before: string | undefined,
  after: string | undefined,
) {
  let value = before;
  for (const edit of edits) {
    if (edit.kind === "add") {
      if (value !== undefined) return false;
      value = edit.diff;
    } else if (edit.kind === "delete") {
      if (value !== edit.diff) return false;
      value = undefined;
    } else {
      if (value === undefined) return false;
      value = applied(value, edit.diff);
      if (value === undefined) return false;
    }
  }
  return value === after;
}
