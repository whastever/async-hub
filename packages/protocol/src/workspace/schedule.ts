import { z } from "zod";
import type { DailyAction, Queue } from "./actions";

// 与本机自然日使用相同的四位年份。严格校验日历，拒绝自动滚动到下月的无效日期。
const date = z.iso.date().refine((d) => d >= "1000-01-01");
const key = z.string().regex(/^[a-f0-9]{64}$/);
const period = z
  .strictObject({ start: date, end: date })
  .refine((r) => r.start <= r.end);
export const scheduleRequests = [
  z.strictObject({ op: z.literal("workSchedule") }),
  z.strictObject({
    op: z.literal("workScheduleSave"),
    key,
    expected: key,
    period: period.nullable(),
    before: z.array(key).max(256),
  }),
] as const;
export type SchedulePeriod = z.infer<typeof period>;
export type ScheduleChange = z.infer<(typeof scheduleRequests)[1]>;
export type ScheduleRow = {
  key: string;
  expected: string;
  title: string;
  category: DailyAction["category"] | "画布任务";
  projects: { id: string; name: string }[];
  queue: Queue | "已通过";
  status: string;
  reason: string;
  evidence?: string;
  blocked: string[];
  risks: string[];
  due?: string;
  period?: SchedulePeriod;
  // 正式依赖是原画布的只读投影，补充依赖只用于个人排期。
  dependencies: string[];
  before: string[];
  action?: string;
  canvas?: { id: string; node: string };
};
export type WorkSchedule = {
  today: string;
  rows: ScheduleRow[];
  unavailable: number;
};
export type ScheduleReplies = {
  workSchedule: WorkSchedule;
  workScheduleSave: WorkSchedule;
};

/** 日期偏移使用日历序号，不用两次本机午夜的毫秒差，避免夏令时切换挤掉一天。 */
export function scheduleOrdinal(day: string) {
  return Date.parse(day + "T00:00:00Z") / 86400000;
}
/** 只对有效日期作整数日运算，不允许跨出四位年份后截断。 */
export function moveDay(day: string, delta: number) {
  const result = new Date((scheduleOrdinal(day) + delta) * 86400000);
  const year = result.getUTCFullYear();
  if (
    !Number.isInteger(delta) ||
    !Number.isFinite(year) ||
    year < 1000 ||
    year > 9999
  )
    throw new Error("日期超出支持范围");
  return result.toISOString().slice(0, 10);
}
/** 周一为一周的起点，周日仍属于上一周一开始的这一周。 */
export function weekOf(day: string) {
  const n = new Date(day + "T00:00:00Z").getUTCDay();
  return moveDay(day, -((n + 6) % 7));
}
/** 来源截止日只作为标记，不会自动成为本机承诺的起止日期。 */
export function inScheduleWeek(row: ScheduleRow, first: string, last: string) {
  return !!(
    (row.period && row.period.start <= last && row.period.end >= first) ||
    (row.due && first <= row.due && row.due <= last)
  );
}
/** 跨周条仅裁剪显示范围。拖动时保留完整长度，交叠天数两端都计入。 */
export function weekBar(period: SchedulePeriod, start: string) {
  const a = scheduleOrdinal(period.start) - scheduleOrdinal(start);
  const b = scheduleOrdinal(period.end) - scheduleOrdinal(start);
  if (a > 6 || b < 0) return;
  const left = Math.max(0, a);
  return {
    left,
    days: Math.min(6, b) - left + 1,
    previous: a < 0,
    next: b > 6,
  };
}
