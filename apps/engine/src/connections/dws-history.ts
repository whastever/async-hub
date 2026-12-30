import { z } from "zod";
import { Problem, type DwsOptions } from "@orbit/protocol";
import type { Recovered } from "./unread";

// 与未读补查共用身份约束。逗号是 DWS --chat-id 的多选分隔符，不能让单个会话扩大查询范围。
const stable = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^-\s,\x00-\x1f][^\s,\x00-\x1f]*$/);
const directory = z.object({
  complete: z.boolean(),
  conversations: z.array(
    z.object({
      conversationId: stable,
      name: z.string().optional(),
      type: z.string(),
    }),
  ),
});
const hit = z.object({
  conversationId: stable,
  messageId: stable,
  senderId: stable,
  sender: z.string().nullish(),
  text: z.string().nullish(),
  truncated: z.boolean().nullish(),
  createTime: z.string().nullish(),
  time: z.string().nullish(),
  atAll: z.boolean().nullish(),
  isRobot: z.boolean().nullish(),
});
const page = z.object({
  complete: z.boolean(),
  messages: z.array(z.unknown()),
  hasMore: z.boolean().optional(),
  failures: z.array(z.unknown()).nullish(),
});
type Read = (args: string[], signal: AbortSignal) => Promise<unknown>;

/** 仅根据已识别的失败类别给出操作提示，不传递 CLI 的输出或外部消息。 */
export function dwsDenied(e: unknown) {
  return (
    e instanceof Problem &&
    /权限不足|身份|账号与绑定不符|需重新登录/.test(e.message)
  );
}

/** 手动一次只查指定半小时。会话目录只提供身份和类型，正文限已开启的私聊或群内提及。 */
export async function historyWindow(
  read: Read,
  profile: string,
  self: string,
  options: DwsOptions,
  start: number,
  end: number,
  signal: AbortSignal,
) {
  const args = [
    "--profile",
    profile,
    "--start",
    new Date(start).toISOString().replace(".000Z", "Z"),
    "--end",
    new Date(end).toISOString().replace(".000Z", "Z"),
  ];
  const recent = directory.parse(
    await read(
      [
        "chat",
        "+recent-conversations",
        ...args,
        "--jq",
        "select(.success != false) | (.data // .) | {complete,conversations:[.conversations[]|{conversationId,name,type}]}",
      ],
      signal,
    ),
  );
  signal.throwIfAborted();
  const known = new Map(
    recent.conversations.map((row) => [row.conversationId, row]),
  );
  if (known.size !== recent.conversations.length)
    throw new Problem("历史会话目录重复");
  const direct = options.direct
    ? recent.conversations.filter((c) => c.type === "direct")
    : [];
  const results: Recovered[] = [];
  const gaps = new Set<string>();
  if (!recent.complete) gaps.add("会话目录未查全");
  if (recent.conversations.some((c) => !["direct", "group"].includes(c.type)))
    gaps.add("部分会话类型无法核实");
  let denied = false;
  /** 单次失败保留其他会话已核实的结果。禁止把普通群聊或未确认会话作为私聊导入。 */
  async function search(id?: string) {
    signal.throwIfAborted();
    try {
      const result = page.parse(
        await read(
          [
            "chat",
            "+search-msg",
            ...args,
            ...(id ? ["--chat-id", id] : ["--at-me"]),
            "--no-enrich",
            "--no-reactions",
            "--page-all",
            "--jq",
            'select(.success != false) | (.data // .) | {complete,hasMore,failures:((.failures // [])|map(true)),messages:[.messages[]|{conversationId,messageId,senderId,sender,createTime,time,isRobot,atAll,text:((.text // "")[:160]),truncated:(((.text // "")|length)>160)}]}',
          ],
          signal,
        ),
      );
      if (!result.complete || result.hasMore || result.failures?.length)
        gaps.add("部分搜索页未返回");
      for (const row of result.messages) {
        const parsed = hit.safeParse(row);
        if (!parsed.success) {
          gaps.add("部分消息身份不完整");
          continue;
        }
        const m = parsed.data,
          c = known.get(m.conversationId);
        if ((id && id !== m.conversationId) || !c) {
          gaps.add("部分消息会话无法核实");
          continue;
        }
        if (!id && (c.type !== "group" || m.atAll)) continue;
        if (
          m.isRobot ||
          m.senderId === self ||
          m.senderId === profile.split(":")[1]
        )
          continue;
        const v = m.createTime ?? m.time ?? "";
        const time = Date.parse(
          /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v)
            ? v.replace(" ", "T") + "+08:00"
            : v,
        );
        if (!Number.isFinite(time)) {
          gaps.add("部分消息时间无法核实");
          continue;
        }
        if (time < start || time >= end) continue;
        results.push({
          kind: id ? "direct" : "mention",
          conversation: m.conversationId,
          title: c.name,
          message: m.messageId,
          sender: m.sender ?? "",
          senderId: m.senderId,
          time,
          text: m.text ?? "",
          truncated: !!m.truncated,
        });
      }
    } catch (e) {
      signal.throwIfAborted();
      if (dwsDenied(e)) denied = true;
      else gaps.add("会话查询未完成");
    }
  }
  if (options.mention) await search();
  for (const c of direct) {
    if (denied) break;
    await search(c.conversationId);
  }
  signal.throwIfAborted();
  if (denied) gaps.add("请检查本机登录与消息读取授权");
  if (results.length > 100) gaps.add("只保留最近 100 条预览");
  return {
    messages: results.sort((a, b) => a.time - b.time).slice(-100),
    reason: [...gaps].join("、"),
    denied,
  };
}
