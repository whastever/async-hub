import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ChatStats } from "../../../packages/protocol/src";
import type { CodexAccounts } from "./codex-accounts";
import type { Store } from "./store";

// 只接受原生绑定中的 UUID，禁止由窗口传入会话路径。按线程创建日定位，不遍历整个 Codex 目录。
const uuid = z.uuid();
const usage = z.object({
  input_tokens: z.int().nonnegative(),
  output_tokens: z.int().nonnegative(),
});
const maxBytes = 32 * 1024 * 1024;
type Interval = [start: number, end: number];

/** 合并重叠区间。只有收到完整起止时间时才显示工具耗时。 */
function combinedTime(intervals: Interval[]) {
  let end = 0,
    sum = 0;
  for (const [a, b] of intervals.sort((x, y) => x[0] - y[0])) {
    sum += Math.max(0, b - Math.max(end, a));
    end = Math.max(end, b);
  }
  return sum;
}

/** 从 UUIDv7 的时间戳计算本地与 UTC 日期，仅允许普通目录和唯一的同名线程文件。 */
async function locate(root: string, thread: string) {
  if (!uuid.safeParse(thread).success || thread[14] !== "7") return;
  const date = new Date(parseInt(thread.replaceAll("-", "").slice(0, 12), 16));
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  const days = new Set([
    local.toISOString().slice(0, 10),
    date.toISOString().slice(0, 10),
  ]);
  candidate: for (const day of days) {
    let dir = root;
    for (const part of ["sessions", ...day.split("-")]) {
      dir = join(dir, part);
      const entry = await lstat(dir).catch(() => undefined);
      if (!entry?.isDirectory()) continue candidate;
    }
    const match = new RegExp(
      "^rollout-" + day + "T[0-9]{2}-[0-9]{2}-[0-9]{2}-" + thread + "[.]jsonl$",
    );
    const files = (await readdir(dir)).filter((name) => match.test(name));
    if (files.length === 1) return join(dir, files[0]);
  }
}

/** 在配对的开始和结束事件之间读取快照，不把相邻轮次、线程累计或 token_count 重复算入。 */
async function readTurns(
  lines: AsyncIterable<string>,
  thread: string,
  wanted: Set<string>,
) {
  const found = new Map<string, ChatStats>();
  let verified = false;
  let active: string | undefined;
  const replies = new Set<string>();
  const tools = new Map<string, Interval>();
  let completeTiming = true,
    hasAnswer = false;
  let tokens: z.infer<typeof usage> | undefined;
  let contextWindow: number | undefined, contextTokens: number | undefined;
  for await (const row of lines) {
    if (!row.trim()) continue;
    const { type, payload: q } = JSON.parse(row);
    if (!verified) {
      if (type !== "session_meta" || q?.id !== thread) break;
      verified = true;
      continue;
    }
    if (type === "session_meta") break;
    if (q?.thread_id !== undefined && q.thread_id !== thread) continue;
    if (type === "event_msg" && q.type === "task_started") {
      active = wanted.has(q.turn_id) ? q.turn_id : undefined;
      tokens = undefined;
      contextTokens = undefined;
      contextWindow = z.int().positive().safeParse(q.model_context_window).data;
      replies.clear();
      tools.clear();
      completeTiming = true;
      hasAnswer = false;
      continue;
    }
    if (!active || q?.turn_id !== active) continue;
    if (type === "event_msg" && q.type === "turn_aborted") {
      active = undefined;
      continue;
    }
    // turn_token_usage 为本轮累计值，取最新快照。相同 response_id 只算一次。
    if (type === "token_usage_record" && q.thread_id === thread) {
      tokens = usage.safeParse(q.turn_token_usage).data;
      // usage 仅对应最后一个请求，turn_token_usage 可能合计了多次搜索。
      const last = usage.safeParse(q.usage).data;
      contextTokens = last && Number.isSafeInteger(last.input_tokens + last.output_tokens)
        ? last.input_tokens + last.output_tokens : undefined;
      if (typeof q.response_id === "string" && q.response_id)
        replies.add(q.response_id);
    }
    if (type !== "event_msg") continue;

    if (q.type === "item_completed" && q.thread_id === thread) {
      const item = q.item;
      if (item?.type === "AgentMessage") hasAnswer = true;
      else if (!["UserMessage", "Reasoning", "Plan"].includes(item?.type)) {
        const { started_at_ms: a, completed_at_ms: b } = q;
        if (
          ![
            "WebSearch",
            "WebSearchCall",
            "ImageGeneration",
            "ImageGenerationCall",
            "DynamicToolCall",
            "McpToolCall",
          ].includes(item?.type) ||
          typeof item.id !== "string" ||
          !Number.isSafeInteger(a) ||
          !Number.isSafeInteger(b) ||
          a < 0 ||
          b < a
        )
          completeTiming = false;
        else tools.set(item.id, [a, b]);
      }
    }
    if (q.type === "task_complete") {
      if (tokens)
        found.set(active, {
          ...(contextWindow !== undefined && { contextWindow }),
          ...(contextTokens !== undefined && { contextTokens }),
          inputTokens: tokens.input_tokens,
          outputTokens: tokens.output_tokens,
          requests: replies.size || undefined,
          toolCalls: tools.size,
          toolMs:
            completeTiming && hasAnswer
              ? combinedTime([...tools.values()])
              : undefined,
        });
      active = undefined;
      if (found.size === wanted.size) break;
    }
  }
  return found;
}

/** 只读关联线程。文件缺失、格式变化或超限时保留原有历史展示，不向界面传递原文或路径。 */
export async function readCodexStats(
  root: string,
  thread: string,
  turns: string[],
) {
  const wanted = new Set(turns.filter((id) => uuid.safeParse(id).success));
  if (!wanted.size) return;
  try {
    const file = await locate(root, thread);
    if (!file) return;
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) return;
    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const current = await handle.stat();
      if (
        current.ino !== info.ino ||
        current.dev !== info.dev ||
        current.size > maxBytes ||
        !current.size
      )
        return;
      return await readTurns(
        handle.readLines({ end: current.size - 1 }),
        thread,
        wanted,
      );
    } finally {
      await handle.close();
    }
  } catch {
    return;
  }
}

/** 一个会话内的多轮共用一次读取，认证失效时不回退到其他账号的目录。 */
export async function historyStats(
  db: Store,
  accounts: CodexAccounts,
  id: string,
) {
  const missing = db.missingChatStats(id);
  const groups = new Map<string, typeof missing>();
  for (const row of missing) {
    const key = JSON.stringify([row.auth, row.thread]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const result: { id: string; stats: ChatStats }[] = [];
  for (const rows of groups.values()) {
    const { auth, thread } = rows[0];
    try {
      const root =
        (auth ? accounts.resolve(auth).root : undefined) ||
        process.env.CODEX_HOME ||
        join(homedir(), ".codex");
      const recovered = await readCodexStats(
        root,
        thread,
        rows.map((row) => row.turn),
      );
      for (const row of rows) {
        const stats = recovered?.get(row.turn);
        if (!stats) continue;
        // 与本地总耗时矛盾的时段不能用于计算速率或占比。
        result.push({
          id: row.id,
          stats:
            stats.toolMs !== undefined && stats.toolMs > row.elapsed
              ? { ...stats, toolMs: undefined }
              : stats,
        });
      }
    } catch {
      continue;
    }
  }
  return result;
}
