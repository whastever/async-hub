import { z } from "zod";
import type { Change, Run, Prefs } from "../index";
const id = z.string().uuid();
const at = z.number().int().nonnegative();
export const follow = z.strictObject({
  pinned: z.boolean().optional(),
  until: at.optional(),
  note: z.string().max(2000).optional(),
  status: z.enum(["待跟进", "等待他人", "已跟进"]).optional(),
  stamp: z.string().max(500).optional(),
  reminded: z.boolean().optional(),
});
export type Follow = z.infer<typeof follow>;
/** 本机预约和回执的事实，系统回执不能推断用户已看见。 */
export type Reminder = {
  id: string;
  key: string;
  label: string;
  until: number;
  time: number;
  phase:
    | "待处理"
    | "已暂缓"
    | "已请求"
    | "系统已接收"
    | "已抑制"
    | "已失效"
    | "结果未知";
  reason: string;
  legacy?: boolean;
  reviewed?: boolean;
  events: { at: number; message: string }[];
};
export const deliveryModes = ["即时", "定时汇总", "静音"] as const;
export const noticeTypes = [
  "新增审核",
  "新增指派",
  "新提交",
  "转为正式",
  "新增关注",
  "新进入列表",
  "重新激活",
  "指派变化",
  "优先级变化",
  "待验证",
  "其他",
] as const;
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const policy = z.strictObject({
  modes: z.partialRecord(z.enum(noticeTypes), z.enum(deliveryModes)),
  from: clock,
  to: clock,
  quietFrom: clock,
  quietTo: clock,
  digest: clock,
  weekdays: z.boolean(),
});
export type Policy = z.infer<typeof policy>;
export const defaultPolicy: Policy = {
  modes: {},
  from: "00:00",
  to: "00:00",
  quietFrom: "00:00",
  quietTo: "00:00",
  digest: "17:30",
  weekdays: false,
};
export const historyQuery = z.strictObject({
  op: z.literal("history"),
  kind: z.enum(["logs", "changes"]),
  source: z.number().int().min(0).max(2).optional(),
  unread: z.boolean().optional(),
  // 全局搜索只需返回可展示的记录数，避免对整段历史计数。
  topOnly: z.boolean().optional(),
  needle: z.string().max(500).optional(),
  status: z.number().int().min(0).max(3).optional(),
  since: at.optional(),
  task: id.optional(),
  run: id.optional(),
  before: at.optional(),
  offset: at,
  limit: z.number().int().min(1).max(100),
});
export type HistoryQuery = z.infer<typeof historyQuery>;
export type DeskSummary = {
  unread: number[];
  changes: number;
  logs: number;
  changeMax: number;
  logMax: number;
  trend: number[];
  busy: string[];
};
export type TraySummary = { unread: number; prefs: Prefs };
export const deskRequests = [
  historyQuery,
  z.strictObject({
    op: z.literal("detail"),
    kind: z.enum(["log", "item"]),
    id,
  }),
  z.strictObject({ op: z.literal("monitor") }),
  z.strictObject({ op: z.literal("trayState") }),
  z.strictObject({
    op: z.literal("readScope"),
    source: z.number().int().min(0).max(2),
    through: at,
  }),
  z.strictObject({
    op: z.literal("follow"),
    key: z.string().min(1).max(2048),
    data: follow,
  }),
  z.strictObject({
    op: z.literal("reminderIndex"),
    key: z.string().min(1).max(2048).optional(),
  }),
  z.strictObject({ op: z.literal("reminderReview"), id }),
  z.strictObject({ op: z.literal("noticePolicy"), data: policy }),
] as const;
export type DeskReplies = {
  reminderIndex: Reminder[];
  history: { logs: Run[]; items: Change[]; total: number };
  detail: { log?: Run; item?: Change };
  monitor: { today: number; failed: number; logs: Run[]; deliveries: Run[] };
  trayState: TraySummary;
};
/** 每次有重要变化都可打破暂缓或等待，纯标题修改不打断。 */
export function eventStamp(x: {
  sha?: string;
  assigned?: boolean;
  reviewRequested?: boolean;
  activations?: number;
  status: string;
  priority?: string;
  who?: string;
  s: number;
}) {
  return JSON.stringify([
    x.sha,
    x.assigned,
    x.reviewRequested,
    x.activations,
    x.status,
    x.priority,
    x.s ? x.who : null,
  ]);
}

/** 时间段按本地半开区间处理，支持跨午夜。 */
function inside(time: string, from: string, to: string) {
  return from < to ? time >= from && time < to : time >= from || time < to;
}
/** 工作时段首尾相同表示全天，免打扰首尾相同表示关闭。 */
export function noticeAvailable(p: Policy, ts: number) {
  const t = new Date(ts).toTimeString().slice(0, 5);
  return (
    (!p.weekdays || ![0, 6].includes(new Date(ts).getDay())) &&
    inside(t, p.from, p.to) &&
    (p.quietFrom === p.quietTo || !inside(t, p.quietFrom, p.quietTo))
  );
}
