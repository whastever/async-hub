import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ImageFailure } from "../models/model-error";
import { Problem, type ChatStats, type ChatTurn } from "@orbit/protocol";
import { randomUUID } from "node:crypto";
import { fingerprint } from "../agent/agent-access";
import { checkOffset, contentChunk, excerpt, inlineText } from "../chat/chat-content";
import type { CodexAccounts } from "./codex-accounts";
import type { Store } from "../store";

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
  return readRollout(root, thread, (lines) => readTurns(lines, thread, wanted));
}

/** 按真实失败尝试匹配，不能用上一轮成功的 turnId 或相邻轮的工具输出。 */
export async function readImageError(
  root: string,
  thread: string,
  attempt: string,
) {
  if (!uuid.safeParse(attempt).success) return;
  return readRollout(root, thread, async (lines) => {
    const failure = new ImageFailure();
    let verified = false,
      active = false;
    for await (const line of lines) {
      if (!line.trim()) continue;
      const { type, payload } = JSON.parse(line);
      if (!verified) {
        if (type !== "session_meta" || payload?.id !== thread) return;
        verified = true;
        continue;
      }
      if (
        type === "session_meta" ||
        (payload.thread_id && payload.thread_id !== thread)
      )
        break;
      if (type === "event_msg" && payload.type === "task_started") {
        if (active) break;
        active = payload.turn_id === attempt;
      }
      if (!active || (payload.turn_id && payload.turn_id !== attempt)) continue;
      if (type === "response_item") failure.observe(payload);
      if (type === "event_msg" && payload.turn_id === attempt) {
        if (payload.type === "task_complete" || payload.type === "turn_aborted")
          break;
        const item = payload.item;
        if (
          payload.type === "item_completed" &&
          payload.thread_id === thread &&
          item?.kind === "image_gen.generation" &&
          item.status === "failed"
        )
          failure.fail(item.failure);
      }
      if (failure.message) return failure.message;
    }
  });
}

/** 旧版本提前中断了生图。只在原独立账号仍匹配时补显错误，不修改历史或重发。 */
export async function restoreImageErrors(
  db: Store,
  accounts: CodexAccounts,
  thread: string,
  turns: ChatTurn[],
) {
  for (const turn of turns) {
    if (turn.status === "生成中" || !turn.choice.codexAuthId || turn.imageError)
      continue;
    const missing =
      turn.status === "失败" &&
      (turn.error === "Codex 生图未完成，请检查图片额度和提示词" ||
        turn.error === "Codex 生图未完成");
    // 旧版在后续成图或停止后不保存单次错误，回看时只补操作原因，不改变整轮状态。
    if (!missing && turn.status === "失败") continue;
    if (
      !missing &&
      !Object.values(turn.operations ?? {}).some(
        (op) => op.kind === "draw" && op.state === "failed",
      )
    )
      continue;
    if (missing) turn.error = "Codex 生图未完成";
    const binding = db.nativeBinding(thread, turn.id);
    if (!binding?.homeKey) continue;
    const attempt =
      turn.status === "已完成" ? binding.turnId : binding.pending?.attempt;
    if (!attempt) continue;
    try {
      const scope = accounts.resolve(turn.choice.codexAuthId);
      if (!scope.root || scope.homeKey !== binding.homeKey) continue;
      const message = await readImageError(
        scope.root,
        binding.threadId,
        attempt,
      );
      if (!message || message === turn.error) continue;
      if (missing) turn.error = message;
      else turn.imageError = message;
    } catch {
      // 失效账号不影响历史可读性。
    }
  }
}

/** 统计和生图诊断共用文件边界，拒绝链接、替换文件和无界读取。 */
async function readRollout<T>(
  root: string,
  thread: string,
  read: (lines: AsyncIterable<string>) => Promise<T>,
) {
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
      return await read(handle.readLines({ end: current.size - 1 }));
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
  turns?: string[],
) {
  const missing = db.missingChatStats(id,turns);
  const groups = new Map<string, typeof missing>();
  for (const row of missing) {
    const key = JSON.stringify([row.auth, row.homeKey, row.thread]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const result: { id: string; stats: ChatStats }[] = [];
  for (const rows of groups.values()) {
    const { auth, homeKey, thread } = rows[0];
    try {
      const scope = auth ? accounts.resolve(auth) : undefined;
      // 换过目录的记录不在当前目录猜测匹配，也不回退到本机查找独立线程。
      if (homeKey ? homeKey !== scope?.homeKey : scope?.changedHome) continue;
      const root = scope?.root || process.env.CODEX_HOME || join(homedir(), ".codex");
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

/** 仅采信原线程原轮次的明确完成回执，不能用过程消息、邻轮内容或推理替代。 */
export async function readDeliveredReply(root:string,thread:string,turn:string){
  if(!uuid.safeParse(turn).success)return;
  return readRollout(root,thread,async lines=>{
    let verified=false,active=false;
    for await(const line of lines){
      if(!line.trim())continue;
      const {type,payload}=JSON.parse(line);
      if(!verified){
        if(type!=="session_meta"||payload?.id!==thread)return;
        verified=true;
        continue;
      }
      if(type==="session_meta" || (payload?.thread_id && payload.thread_id!==thread))return;
      if(type!=="event_msg")continue;
      if(payload.type==="task_started"){
        if(active)return;
        active=payload.turn_id===turn;
      }
      if(!active||payload.turn_id!==turn)continue;
      if(payload.type==="turn_aborted")return;
      if(payload.type==="task_complete"){
        const text=payload.last_agent_message;
        if(typeof text==="string" && text.trim() && text.length<=100000)return text;
        return;
      }
    }
  });
}

/** 仅在本次引擎进程保留短期编号和版本摘要，不复制原生正文到数据库或备份。 */
export class DeliveredReplies {
  private grants = new Map<
    string,
    { thread: string; turn: string; revision: string; expires: number; bytes: number }
  >();

  /** 各引擎独立维护核对权限，测试可使用独立时钟。 */
  constructor(
    private db: Store,
    private accounts: CodexAccounts,
    private now: () => number,
  ) {}

  /** 每片读取前后都核对原生绑定、登录和末轮状态，不能从失效账号回退到默认目录。 */
  private async lookup(thread: string, turn: ChatTurn) {
    const auth = turn.choice.codexAuthId;
    if (
      !auth ||
      turn.choice.protocol !== "codex" ||
      turn.input.files.length ||
      turn.delivery !== "已送达，答复未完整"
    )
      return;
    const binding = this.db.nativeBinding(thread, turn.id);
    if (
      !binding?.pending?.attempt ||
      !binding.identityKey ||
      !binding.homeKey ||
      binding.owner !== thread ||
      binding.pending.choice.codexAuthId !== auth ||
      !this.db.isLastChatTurn(thread, turn.id)
    )
      return;
    const scope = this.accounts.resolve(auth);
    if (
      !scope.root ||
      scope.homeKey !== binding.homeKey ||
      scope.identityKey !== binding.identityKey
    )
      return;
    const reply = await readDeliveredReply(scope.root, binding.threadId, binding.pending.attempt);
    const current = this.accounts.resolve(auth);
    if (
      !reply ||
      current.identityKey !== scope.identityKey ||
      current.homeKey !== scope.homeKey ||
      !this.db.isLastChatTurn(thread, turn.id) ||
      fingerprint(this.db.nativeBinding(thread, turn.id) ?? null) !== fingerprint(binding)
    )
      return;
    return { reply, revision: fingerprint([auth, binding, reply]) };
  }

  /** 短回复仍直接展示，长回复只附预览。同版刷新复用有效编号，避免打断阅读。 */
  async preview(thread: string, turn?: ChatTurn) {
    if (!turn || turn.delivery !== "已送达，答复未完整") return;
    try {
      const result = await this.lookup(thread, turn);
      if (!result) return;
      const { reply, revision } = result;
      const bytes = Buffer.byteLength(reply);
      if (bytes <= inlineText && !/data:image\//i.test(reply)) {
        turn.receiptReply = reply;
        return;
      }
      const now = this.now();
      let key: string | undefined;
      for (const [id, item] of this.grants) {
        if (item.expires <= now) this.grants.delete(id);
        else if (item.thread === thread && item.turn === turn.id && item.revision === revision)
          key = id;
      }
      if (!key && this.grants.size >= 64) this.grants.delete(this.grants.keys().next().value!);
      key ??= randomUUID();
      if (!this.grants.has(key))
        this.grants.set(key, { thread, turn: turn.id, revision, bytes, expires: now + 5 * 60_000 });
      turn.receiptReply = excerpt(reply, 640);
      turn.content = [...(turn.content ?? []), { key, kind: "receipt", bytes }];
    } catch {
      // 核对失败保持原来的未完整状态，既不修改历史也不触发发送。
    }
  }

  /** 未签发的编号交回普通历史读取。已签发的编号不能跨会话、轮次或版本使用。 */
  read(thread: string, id: string, key: string, offset: number) {
    const grant = this.grants.get(key);
    if (!grant) return;
    checkOffset(offset, grant.bytes);
    const invalid = new Problem("原生答复已失效，请重新打开对话核对");
    if (grant.thread !== thread || grant.turn !== id || grant.expires <= this.now()) throw invalid;
    if (!this.db.isLastChatTurn(thread, id)) throw invalid;
    const turn = this.db.linkedChatTurn(thread, id);
    if (!turn) throw invalid;
    this.db.delivery.annotate(thread, [turn]);
    return this.lookup(thread, turn)
      .catch(() => undefined)
      .then((result) => {
        if (
          !result ||
          result.revision !== grant.revision ||
          this.grants.get(key) !== grant ||
          grant.expires <= this.now()
        )
          throw invalid;
        return contentChunk(Buffer.from(result.reply), offset);
      });
  }
}
