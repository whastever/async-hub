import type { CodexRuntime } from "./codex";
import { chatSuggestion, type ChatStats, type ChatTurn, type ChatChoice } from "../../../packages/protocol/src";

/** 只供引擎使用，保存原生线程、最近确认的节点和授权的本地资料轮次。 */
export type NativeBinding = {
  owner: string;
  account: string;
  threadId: string;
  turnId: string;
  attachments: boolean;
  references: string[];
  files: number;
  // 新线程在首轮完成前也须保留身份。空字符串表示尚未写入任何历史。
  pending?: { through: string; choice: ChatChoice; attempt?: string };
};

/** 仅桌面对话接收公开进度。条目标识留在生成进程，界面和历史只保留有限的纯文本。 */
export class ChatUpdates {
  // 仅在本轮内存中绑定补充请求的本机账号，不写入对话或渲染进程。
  account?: string;
  // 按来源条目合并流式片段和最终全文，防止长对话随每个 token 反复传输全部过程。
  private lines = new Map<string, string>();

  /** 与正文共用本轮的变更通知和停止条件。 */
  constructor(
    private turn: ChatTurn,
    private changed: () => void,
    readonly runtime?: CodexRuntime,
    readonly owner?: string,
    readonly restore?: (account: string) => (NativeBinding & { through: string }) | undefined,
    private now: () => number = Date.now,
    readonly checkpoint?: (binding: NativeBinding) => void,
  ) {}

  // 只在本轮原生输入通道就绪期间接受补充消息。
  steer?: (text: string, done: (accepted: boolean) => void) => void;
  binding?: NativeBinding;

  // 只在终态复制数值到本轮。原生线程累计值和工具标识不随历史保存。
  private stats: ChatStats = { toolCalls: 0, toolMs: 0 };
  private lastTotal = -1;
  private activeTools = new Set<string>();
  private seenTools = new Set<string>();
  private toolStart = 0;

  /** 仅统计实际提交的普通对话，不含目录探测及后台追问。 */
  httpRequest() {
    this.stats.requests = 1;
  }

  /** HTTP 的多次用量报告是同一请求的累计快照，缺失字段不能覆盖已知数据。 */
  usageSnapshot(input: unknown, output: unknown, limit?: unknown) {
    if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0)
      this.stats.inputTokens = input;
    if (
      typeof output === "number" &&
      Number.isSafeInteger(output) &&
      output >= 0
    )
      this.stats.outputTokens = output;
    this.context(this.stats.inputTokens, this.stats.outputTokens, limit);
  }

  /** 只使用同一次请求的输入与输出，缺少窗口大小时不推算百分比。 */
  private context(input?: number, output?: number, limit?: unknown) {
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0)
      this.stats.contextWindow = limit;
    if (input !== undefined && output !== undefined && Number.isSafeInteger(input + output))
      this.stats.contextTokens = input + output;
  }

  /** 线程累计值仅用于去重。逐次累加本轮 last，不能把历史轮次算进来。 */
  codexUsage(input: number, output: number, total?: number, limit?: number) {
    if (total === undefined) {
      // 旧版没有累计游标，无法区分重复通知，只保留最近一次用量。
      if (this.lastTotal < 0) this.usageSnapshot(input, output, limit);
      return;
    }
    if (total <= this.lastTotal) return;
    const nextInput =
      (this.lastTotal < 0 ? 0 : (this.stats.inputTokens ?? 0)) + input;
    const nextOutput =
      (this.lastTotal < 0 ? 0 : (this.stats.outputTokens ?? 0)) + output;
    if (!Number.isSafeInteger(nextInput + nextOutput)) return;
    this.context(input, output, limit);
    this.lastTotal = total;
    this.stats.inputTokens = nextInput;
    this.stats.outputTokens = nextOutput;
    this.stats.requests = (this.stats.requests ?? 0) + 1;
  }

  /** 首次收到可见正文时计时，公开推理、工具消息和空分片不计入。 */
  firstText() {
    this.stats.firstTextMs ??= Math.max(0, this.now() - this.turn.time);
  }

  /** 并行工具按时间区间的并集计时，重复结束通知不重复计数。 */
  tool(key: string, started: boolean) {
    if (!this.seenTools.has(key)) {
      this.seenTools.add(key);
      this.stats.toolCalls++;
      if (!started) delete this.stats.toolMs;
    } else if (started || !this.activeTools.has(key)) return;
    if (started) {
      if (!this.activeTools.size) this.toolStart = this.now();
      this.activeTools.add(key);
    } else if (
      this.activeTools.delete(key) &&
      !this.activeTools.size &&
      this.stats.toolMs !== undefined
    ) {
      this.stats.toolMs += Math.max(0, this.now() - this.toolStart);
    }
  }

  /** 停止或失败时截断尚在运行的工具，晚到事件不修改已保存的统计。 */
  finishStats(elapsed: number): ChatStats {
    const stats = { ...this.stats };
    if (stats.toolMs !== undefined) {
      const pending = this.activeTools.size
        ? this.turn.time + elapsed - this.toolStart
        : 0;
      stats.toolMs = Math.min(elapsed, stats.toolMs + Math.max(0, pending));
    }
    return stats;
  }

  /** 按事件划分阶段，未收到推理开始事件时不猜测推理耗时。 */
  stage(stage: NonNullable<ChatTurn["progress"]>["stage"]) {
    const previous = this.turn.progress;
    if (previous?.stage === stage) return;
    const now = this.now();
    const reasoningMs =
      (previous?.reasoningMs ?? 0) +
      (previous?.stage === "推理中" ? Math.max(0, now - previous.since) : 0);
    const firstTextMs =
      previous?.firstTextMs ??
      (stage === "生成回复" ? Math.max(0, now - this.turn.time) : undefined);
    this.turn.progress = { stage, since: now, reasoningMs, firstTextMs };
    this.changed();
  }

  /** 保存原生定位，只有事务完成的轮次才可被复用。 */
  remember(binding: NativeBinding) {
    this.binding = binding;
    if (this.turn.input.files.some((f) => f.slot || f.mention)) {
      binding.references.push(this.turn.id);
      this.turn.retainedReferences = true;
    }
  }

  // 同一轮可能生成多张图片，全部完成才退出绘制状态。
  private drawing = new Set<string>();

  /** 只按 App Server 实际工具事件切换状态，普通文本不触发生图提示。 */
  imageStep(id: string, started: boolean) {
    this.tool("image:" + id, started);
    if (started) this.drawing.add(id);
    else this.drawing.delete(id);
    this.turn.imageGeneration = this.drawing.size > 0;
    this.step("image:" + id, started ? "已开始绘制图片" : "图片已生成");
  }

  /** 图片仅随终态持久化，避免重复传输。 */
  images(values: string[]) {
    this.turn.generatedImages = values;
  }

  /** 只接纳本轮已返回的预测，完成前不作为草稿展示。 */
  predict(value: unknown) {
    this.turn.prediction = chatSuggestion(value);
  }

  /** 同一条目增量追加，定稿原位替换。只保留最近的步骤，以免进度挤占回答空间。 */
  step(key: string, text: unknown, append = false) {
    if (typeof text !== "string" || !text) return;
    const previous = this.lines.get(key);
    const full = (append ? (previous ?? "") : "") + text;
    const next = full.length > 2000 ? full.slice(0, 1999) + "…" : full;
    if (previous === next) return;
    this.lines.set(key, next);
    if (this.lines.size > 24)
      this.lines.delete(this.lines.keys().next().value!);
    const visible = [...this.lines].filter(([, line]) => line.trim());
    this.turn.activity = visible.map(([, line]) => line);
    const tool = visible.findIndex(([id]) => id === "tool");
    if (tool < 0) delete this.turn.toolActivity;
    else this.turn.toolActivity = tool;
    this.changed();
  }

  /** 只解析协议明确标为公开摘要的片段，索引在每个独立条目中重新计数。 */
  summary(item: unknown, index: unknown, text: unknown, append = false) {
    if (
      typeof item === "string" &&
      item &&
      typeof index === "number" &&
      Number.isSafeInteger(index) &&
      index >= 0
    )
      this.step("summary:" + item + ":" + index, text, append);
  }

  /** 部分 Codex 版本直到消息完成才标注 commentary，须从已经流出的正文中移出。 */
  replaceReply(text: string) {
    if (!text) delete this.stats.firstTextMs;
    this.turn.reply = text;
    this.changed();
  }
}
