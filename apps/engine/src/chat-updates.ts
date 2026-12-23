import { chatSuggestion, type ChatTurn } from "../../../packages/protocol/src";

/** 仅桌面对话接收公开进度。条目标识留在生成进程，界面和历史只保留有限的纯文本。 */
export class ChatUpdates {
  // 按来源条目合并流式片段和最终全文，防止长对话随每个 token 反复传输全部过程。
  private lines = new Map<string, string>();

  /** 与正文共用本轮的变更通知和停止条件。 */
  constructor(
    private turn: ChatTurn,
    private changed: () => void,
  ) {}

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
    this.turn.activity = [...this.lines.values()].filter((line) => line.trim());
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
