import { z } from "zod";
import { Problem, botToken } from "../../../packages/protocol/src";

const uid = z.number().int().positive();
const actor = z.object({ id: uid, is_bot: z.literal(false) });
const chat = z.object({ id: uid, type: z.literal("private") });
// 非私聊、编辑和不认识的事件只推进游标，不参与配对、引用或确认。
const incoming = z
  .object({
    from: actor,
    chat,
    text: z.string(),
    date: z.number().int(),
    reply_to_message: z.object({ message_id: uid }).optional(),
  })
  .refine((m) => m.from.id === m.chat.id);
const callback = z
  .object({
    id: z.string(),
    from: actor,
    data: z.string(),
    message: z.object({ message_id: uid, chat }),
  })
  .refine((q) => q.from.id === q.message.chat.id);
const updates = z.array(
  z.object({
    update_id: z.number().int().nonnegative(),
    message: incoming.optional().catch(undefined),
    callback_query: callback.optional().catch(undefined),
  }),
);
export type Update = z.infer<typeof updates>[number];
export const identity = z.object({
  id: uid,
  username: z.string().regex(/^[A-Za-z0-9_]{1,64}$/),
  is_bot: z.literal(true),
});
export const binding = z.object({ bot: identity, owner: uid, token: botToken });
export type Binding = z.infer<typeof binding>;
type Method =
  | "getMe"
  | "getWebhookInfo"
  | "getUpdates"
  | "sendMessage"
  | "answerCallbackQuery"
  | "editMessageReplyMarkup"
  | "editMessageText";
export type BotFetch = (url: string, init: RequestInit) => Promise<Response>;
export type Button = { text: string; callback_data: string };

/** 仅允许固定 Telegram API，禁用跳转、网页预览和缓存。任何原始网络错误都可能包含令牌。 */
export class BotApi {
  /** 生产环境由 Electron 提供系统网络栈，测试注入隔离响应。 */
  constructor(
    private token: string,
    private fetcher: BotFetch,
    private signal: AbortSignal,
  ) {}
  /** 不转发远端错误描述、请求路径或原始响应。 */
  private async call(method: Method, body: object = {}, signal = this.signal) {
    try {
      signal.throwIfAborted();
      const res = await this.fetcher(
        "https://api.telegram.org/bot" +
          botToken.parse(this.token) +
          "/" +
          method,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(method === "getUpdates" ? 35000 : 12000),
          ]),
        },
      );
      if (res.status === 401 || res.status === 404)
        throw new Problem("Telegram 令牌无效，请移除后重新绑定");
      if (res.status === 409)
        throw new Problem("机器人已有其他接收端，请先停止其他轮询或 Webhook");
      if (res.status === 429)
        throw new Problem("Telegram 请求过于频繁，请稍后再试");
      if (!res.ok)
        throw new Problem("Telegram 请求失败，请检查机器人和私聊权限");
      const data = z
        .object({ ok: z.literal(true), result: z.unknown() })
        .parse(await res.json());
      signal.throwIfAborted();
      return data.result;
    } catch (e) {
      if (e instanceof Problem) throw e;
      throw new Problem("无法连接 Telegram，请检查网络和系统代理");
    }
  }
  /** 确认机器人身份，不自动删除其他程序的 Webhook。 */
  async verify() {
    const bot = identity.safeParse(await this.call("getMe"));
    if (!bot.success || String(bot.data.id) !== this.token.split(":")[0])
      throw new Problem("无法核对机器人身份");
    if (
      !z
        .object({ url: z.literal("") })
        .safeParse(await this.call("getWebhookInfo")).success
    )
      throw new Problem("机器人已使用 Webhook 或状态未知，请使用专属机器人");
    return bot.data;
  }
  /** 保存前短查一次，常驻时一次只维持一个长轮询。 */
  async receive(offset: number, timeout = 20) {
    return updates.parse(
      await this.call("getUpdates", {
        offset,
        timeout,
        limit: 100,
        allowed_updates: ["message", "callback_query"],
      }),
    );
  }
  /** 只向绑定私聊发送纯文本，响应的会话与消息号必须可信。 */
  async send(
    owner: number,
    text: string,
    buttons: Button[] = [],
    signal = this.signal,
  ) {
    const data = await this.call(
      "sendMessage",
      {
        chat_id: owner,
        text,
        protect_content: true,
        link_preview_options: { is_disabled: true },
        ...(buttons.length
          ? { reply_markup: { inline_keyboard: [buttons] } }
          : {}),
      },
      signal,
    );
    return z
      .object({ chat: z.object({ id: z.literal(owner) }), message_id: uid })
      .parse(data).message_id;
  }
  /** 只更新已有卡片的按钮，不需要再次发送正文。 */
  async markRead(owner: number, id: number, signal: AbortSignal) {
    await this.call(
      "editMessageReplyMarkup",
      {
        chat_id: owner,
        message_id: id,
        reply_markup: {
          inline_keyboard: [[{ text: "✓ Orbit 已读", callback_data: "read" }]],
        },
      },
      signal,
    );
  }
  /** 结束客户端按钮的等待状态。 */
  async answer(id: string, text: string) {
    await this.call("answerCallbackQuery", { callback_query_id: id, text });
  }
  /** 将确认卡片替换为结果，防止用户重复点击。 */
  async finish(owner: number, id: number, text: string) {
    await this.call("editMessageText", {
      chat_id: owner,
      message_id: id,
      text,
      reply_markup: { inline_keyboard: [] },
      link_preview_options: { is_disabled: true },
    });
  }
}
