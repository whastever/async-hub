import type { CodexRuntime } from "./codex";
import { chatSuggestion, type ChatTurn } from "../../../packages/protocol/src";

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
  ) {}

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
