import type { CodexRuntime } from "./codex";
import { chatSuggestion, type ChatTurn } from "../../../packages/protocol/src";

/** 只供引擎使用，保存已成功提交的原生节点和授权的本地资料轮次。 */
export type NativeBinding = {
  owner: string;
  account: string;
  threadId: string;
  turnId: string;
  attachments: boolean;
  references: string[];
  files: number;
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
    readonly restore?: (account: string) => NativeBinding | undefined,
    private now: () => number = Date.now,
  ) {}

  // 只在本轮原生输入通道就绪期间接受补充消息。
  steer?: (text: string, done: (accepted: boolean) => void) => void;
  binding?: NativeBinding;

  /** 按事件划分阶段，未收到推理开始事件时不猜测推理耗时。 */
  stage(stage: NonNullable<ChatTurn["progress"]>["stage"]) {
    const previous = this.turn.progress;
    if (previous?.stage === stage) return;
    const now = this.now();
    const reasoningMs = (previous?.reasoningMs ?? 0) +
      (previous?.stage === "推理中" ? Math.max(0, now - previous.since) : 0);
    const firstTextMs = previous?.firstTextMs ??
      (stage === "生成回复" ? Math.max(0, now - this.turn.time) : undefined);
    this.turn.progress = { stage, since: now, reasoningMs, firstTextMs };
    this.changed();
  }

  /** 保存原生定位，只有事务完成的轮次才可被复用。 */
  remember(binding: NativeBinding) {
    this.binding = binding;
    if (this.turn.input.files.some(f => f.slot || f.mention)) {
      binding.references.push(this.turn.id);
      this.turn.retainedReferences = true;
    }
  }

  // 同一轮可能生成多张图片，全部完成才退出绘制状态。
  private drawing = new Set<string>();

  /** 只按 App Server 实际工具事件切换状态，普通文本不触发生图提示。 */
  imageStep(id: string, started: boolean) {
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
    const visible = [...this.lines].filter(([,line]) => line.trim());
    this.turn.activity = visible.map(([,line]) => line);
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
    this.turn.reply = text;
    this.changed();
  }
}
