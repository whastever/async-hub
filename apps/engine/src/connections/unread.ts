import { z } from "zod";
import { Problem, type DwsOptions } from "@orbit/protocol";

const id = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[^-\s\x00-\x1f][^\s\x00-\x1f]*$/);
const conversation = z.object({
  openConversationId: id,
  singleChat: z.boolean(),
  unreadPoint: z.number().int().nonnegative(),
  lastMsgCreateAt: z.number().int().positive(),
});
const unread = z.object({
  success: z.literal(true),
  result: z.object({ conversations: z.array(conversation) }),
});
const reference = z.object({ openConversationId: id, messageId: id });
const mentions = z.object({
  success: z.literal(true),
  hits: z.array(reference),
});
const tail = z.object({
  success: z.literal(true),
  messages: z.array(
    reference.extend({
      createTime: z.string(),
      senderOpenDingTalkId: id,
      sender: z.string().nullish(),
      text: z.string().nullish(),
      truncated: z.boolean().optional(),
    }),
  ),
});
export type Recovered = {
  conversation: string;
  message: string;
  senderId: string;
  title?: string;
  truncated?: boolean;
  sender: string;
  text: string;
  time: number;
  kind: "direct" | "mention";
};
type Read = (args: string[], signal: AbortSignal) => Promise<unknown>;
/** 消息列表使用上海本地时间，未读会话提供毫秒时间。仅最新一条可以用会话时间补齐精度。 */
function messageTime(value: string) {
  const time = Date.parse(
    /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
      ? value.replace(" ", "T") + "+08:00"
      : value,
  );
  if (!Number.isFinite(time)) throw new Problem("无法核对消息时间");
  return time;
}
/** 仅取未读尾部。群聊按同一会话的 @我 消息 ID 精确交集筛选，普通群消息正文不传给引擎。 */
async function readTail(
  read: Read,
  profile: string,
  signal: AbortSignal,
  row: z.infer<typeof conversation>,
  hits: Set<string>,
) {
  const {
    openConversationId: cid,
    unreadPoint,
    lastMsgCreateAt,
    singleChat,
  } = row;
  const count = Math.min(100, unreadPoint);
  const filter = singleChat
    ? ""
    : "|select(.messageId as $id | " +
      JSON.stringify([...hits]) +
      " | index($id) != null)";
  const page = tail.parse(
    await read(
      [
        "chat",
        "message",
        "list",
        "--conversation-id",
        cid,
        "--limit",
        String(count),
        "--profile",
        profile,
        "--jq",
        "{success,messages:[.messages[]" +
          filter +
          '|{openConversationId,messageId,senderOpenDingTalkId,createTime,sender,text:((.text // "")[:160]),truncated:(((.text // "")|length)>160)}]}',
      ],
      signal,
    ),
  );
  const rows: Recovered[] = [];
  for (const m of page.messages) {
    if (m.openConversationId !== cid || (!singleChat && !hits.has(m.messageId)))
      throw new Problem("会话不匹配");
    rows.push({
      conversation: cid,
      message: m.messageId,
      senderId: m.senderOpenDingTalkId,
      sender: m.sender ?? "",
      text: m.text ?? "",
      ...(m.truncated && { truncated: true }),
      time: messageTime(m.createTime),
      kind: singleChat ? "direct" : "mention",
    });
  }
  rows.sort((a, b) => b.time - a.time);
  const latest = rows[0];
  // 会话索引和消息尾部可能跨越新消息到达的时刻，下一轮重新取数，不能将未核实的记录对外转发。
  if (
    rows.length > count ||
    (singleChat &&
      (!latest ||
        Math.floor(latest.time / 1000) !==
          Math.floor(lastMsgCreateAt / 1000))) ||
    (latest && latest.time > lastMsgCreateAt)
  )
    throw new Problem("未读会话已变化");
  if (singleChat) latest.time = lastMsgCreateAt;
  return rows;
}
/** 按账号只读查询未读会话，仅为有变化的私聊或有 @我 命中的群补查最近消息。失败的会话不更新缓存。 */
export async function recoverUnread(
  read: Read,
  profile: string,
  options: DwsOptions,
  signal: AbortSignal,
  previous: Map<string, string>,
) {
  const data = unread.parse(
    await read(
      [
        "chat",
        "message",
        "list-unread-conversations",
        "--count",
        "100",
        "--profile",
        profile,
        "--jq",
        "{success,result:{conversations:[.result.conversations[]|{openConversationId,singleChat,unreadPoint,lastMsgCreateAt}]}}",
      ],
      signal,
    ),
  );
  const pending = data.result.conversations.filter(
    (c) =>
      c.unreadPoint > 0 && (c.singleChat ? options.direct : options.mention),
  );
  const byGroup = new Map<string, Set<string>>();
  const versions = new Map<string, string>();
  const messages: Recovered[] = [];
  let failed = false;
  if (pending.some((c) => !c.singleChat)) {
    try {
      const result = mentions.parse(
        await read(
          [
            "chat",
            "message",
            "list-mentions",
            "--limit",
            "100",
            "--profile",
            profile,
            "--jq",
            "{success,hits:[.result.conversationMessagesList[]|.messages[]|{openConversationId,messageId}]}",
          ],
          signal,
        ),
      );
      for (const m of result.hits) {
        const hits = byGroup.get(m.openConversationId) ?? new Set<string>();
        hits.add(m.messageId);
        byGroup.set(m.openConversationId, hits);
      }
    } catch {
      signal.throwIfAborted();
      failed = true;
    }
  }
  for (const c of pending) {
    signal.throwIfAborted();
    const cid = c.openConversationId;
    const hits = byGroup.get(cid) ?? new Set<string>();
    if (!c.singleChat && !hits.size) continue;
    const stamp = JSON.stringify([
      c.lastMsgCreateAt,
      c.unreadPoint,
      c.singleChat,
      ...hits,
    ]);
    if (previous.get(cid) !== stamp) {
      try {
        messages.push(...(await readTail(read, profile, signal, c, hits)));
      } catch {
        signal.throwIfAborted();
        failed = true;
        continue;
      }
    }
    versions.set(cid, stamp);
  }
  return { messages, versions, failed };
}
