import { setTimeout as delay } from "node:timers/promises";
import {
  type ChatChoice,
  Problem,
  sameDestination,
} from "../../../packages/protocol/src";
import type { Chat } from "./chat";
import type { Store } from "./store";
import type { BotApi, Update } from "./telegram-api";

// 保守分段发送纯文本，避免在 UTF-16 代理对中间切断表情。
const chunkSize = 4000;

/** 一份绑定只允许其配对私聊发起生成。模型请求与长轮询分离，生成时仍能处理停止和钉钉确认。 */
export class TelegramChat {
  private active?: AbortController;
  enabled: boolean;

  /** 本机绑定编号与远端机器人、私聊编号分离，重新配对不会继承授权。 */
  constructor(
    private bot: string,
    private db: Store,
    private chat: Chat,
    private now: () => number,
  ) {
    this.enabled = !!db.telegramChat(bot);
  }

  /** 校验、保存成功后才停止旧回复。重复选择同一目标不打断正在生成的对话。 */
  configure(choice: ChatChoice | null) {
    if (choice) {
      this.chat.checkChoice(choice);
      const current = this.db.telegramChat(this.bot)?.choice;
      if (
        current &&
        current.model === choice.model &&
        sameDestination(current, choice)
      )
        return;
    }
    this.db.setTelegramChat(this.bot, choice, this.now());
    this.stop();
    this.enabled = !!choice;
  }

  /** 中止发给模型的请求和后续回复分段，不影响其他机器人或桌面对话。 */
  stop() {
    this.active?.abort();
    this.active = undefined;
  }

  /** 这里只接收已核验身份、无引用的新私聊文字。命令、配对口令和历史重投不交给模型。 */
  async receive(
    api: BotApi,
    owner: number,
    label: string,
    message: NonNullable<Update["message"]>,
    update: number,
    failed: () => void,
  ) {
    const { date, text } = message;
    if (!this.enabled || !this.db.claimTelegramChat(this.bot, date, update))
      return;
    const input = text.trim();
    if (!input) return;
    if (input === "/stop") {
      const running = !!this.active;
      this.stop();
      await api.send(
        owner,
        running ? "已停止当前回复。" : "没有正在生成的回复。",
      );
      return;
    }
    if (input === "/new") {
      this.stop();
      this.db.setTelegramThread(this.bot, null);
      await api.send(owner, "下一条消息将开始新对话，原记录保留在 Orbit。");
      return;
    }
    if (input.startsWith("/")) {
      await api.send(
        owner,
        "直接发送文字提问。/new 开始新对话，/stop 停止回复。",
      );
      return;
    }
    if (this.active) {
      await api.send(owner, "上一条还在回复中。请稍后再发，或用 /stop 停止。");
      return;
    }
    const job = new AbortController();
    this.active = job;
    void this.reply(api, owner, label, text, job.signal)
      .catch(() => {
        if (!job.signal.aborted) failed();
      })
      .finally(() => {
        if (this.active === job) this.active = undefined;
      });
  }

  /** 仅回传完整回答或固定提示，避免把密钥、请求地址、供应商错误和中断内容带回私聊。 */
  private async reply(
    api: BotApi,
    owner: number,
    label: string,
    text: string,
    signal: AbortSignal,
  ) {
    let answer: string;
    try {
      const turn = await this.chat.fromTelegram(this.bot, label, text, signal);
      answer =
        turn.status === "已完成"
          ? turn.reply
          : turn.status === "已停止"
            ? "已停止当前回复。"
            : "模型未能完成回复，请到 Orbit「对话」查看详情。";
    } catch (e) {
      answer =
        e instanceof Problem
          ? "当前对话或模型不可用，请在 Orbit 检查模型与机器人的对话设置。"
          : "无法开始对话，请检查 Orbit。";
    }
    for (let start = 0; start < answer.length && !signal.aborted;) {
      let end = Math.min(start + chunkSize, answer.length);
      if (end < answer.length && /[\uD800-\uDBFF]/.test(answer[end - 1])) end--;
      await api.send(owner, answer.slice(start, end), [], signal);
      start = end;
      // 与钉钉预览采用相同的私聊发送间隔，避免长回答连续投递触发限流。
      if (start < answer.length) await delay(1000, undefined, { signal });
    }
  }
}
