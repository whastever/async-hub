import type { PendingItem } from "../index";
import type { SourceRef } from "../brief/brief";
import { localDay } from "../brief/brief";
import type { RunSummary } from "../flow/flow";
import type { LocalTodo } from "./workspace";
export const queues = ["轮到我", "等别人", "稍后处理"] as const;
export type Queue = (typeof queues)[number];
export type DailyAction = {
  id: string;
  category: "MR" | "Bug" | "禅道任务" | "构建" | "编排";
  queue: Queue;
  title: string;
  next: string;
  why: string;
  time?: number;
  due?: string;
  late?: boolean;
  reminder?: number;
  repo?: string;
  source: SourceRef;
  space?: string;
  order: number;
};
export type ActionHome = {
  count: number;
  groups: { name: Queue; total: number; rows: DailyAction[] }[];
};
/** 责任来自审核、指派与本人跟进。没有范围的普通关注项仍可在原清单查看。 */
export function ticketAction(
  x: PendingItem | LocalTodo,
  now: number,
): DailyAction | undefined {
  const f = x.follow,
    local = "time" in x;
  if (f?.status === "已跟进") return;
  const mine = local
    ? x.s === 3 || (!!x.who && x.account === x.who)
    : !x.draft && !!(x.reviewRequested || x.assigned);
  if (!local && !mine && !f?.status && !f?.until && !f?.pinned && !f?.note)
    return;
  const reminder = f?.until;
  const later = !!reminder && reminder > now;
  const arrived = !!reminder && !later;
  const waiting =
    !arrived && (f?.status === "等待他人" || (!mine && f?.status !== "待跟进"));
  const queue: Queue = later ? "稍后处理" : waiting ? "等别人" : "轮到我";
  const category = local
    ? x.s === 3
      ? "构建"
      : "禅道任务"
    : x.s === 1
      ? "Bug"
      : "MR";
  const date = (local ? x.due : x.deadline)?.slice(0, 10);
  const due =
    date && /^\d{4}-\d\d-\d\d$/.test(date) && date !== "0000-00-00"
      ? date
      : undefined;
  const late = !!due && due < localDay(now);
  const cause = local
    ? x.s === 3
      ? x.status === "提交未确认"
        ? "提交结果未知，勿重复提交"
        : "构建" + x.status
      : x.who
        ? "负责人 " + x.who
        : "负责人未同步"
    : x.draft
      ? "草稿尚未就绪"
      : x.assigned
        ? "已指派给我"
        : x.reviewRequested
          ? "已请求我评审"
          : "本人关注";
  const suggestion =
    category === "MR"
      ? x.status === "draft" || !mine
        ? "核对 MR 进展"
        : "评审 MR"
      : category === "Bug"
        ? x.status === "已解决"
          ? "验证修复"
          : "处理 Bug"
        : category === "构建"
          ? x.status === "提交未确认"
            ? "核对提交结果"
            : "排查构建"
          : "跟进任务";
  return {
    id: x.identity,
    category,
    queue,
    repo: x.repo,
    title: [x.repo, x.code, x.title].join(" "),
    next: later
      ? "等待提醒"
      : waiting
        ? "等待反馈"
        : arrived
          ? "到期跟进"
          : suggestion,
    why: (f?.status === "等待他人" ? "已标记等待他人 · " : "") + cause,
    reminder,
    time: local ? x.time : (x.reviewSince ?? x.discovered),
    due,
    late,
    order: f?.pinned
      ? -10
      : late || arrived
        ? 0
        : !local && x.priority === "P1"
          ? 1
          : 3,
    source: local
      ? x.s === 3
        ? { kind: "构建", id: x.key }
        : { kind: "任务", id: x.space!, key: x.key }
      : { kind: "原单", id: x.identity, version: x.sha },
    space: local ? x.space : undefined,
  };
}
/** 同一运行只计一个下一步。节点数量单独标记，试跑不能遮住正式检查。 */
export function runAction(x: RunSummary, now: number): DailyAction | undefined {
  if (!x.action || x.unavailable) return;
  return {
    id: "flow:" + x.id,
    category: "编排",
    title: x.name + " v" + x.version + (x.trial ? " · 分支试跑" : ""),
    queue: "轮到我",
    next: x.action.title,
    why: x.action.reason,
    time: x.updated,
    due: new Date(x.deadline).toLocaleString("zh-CN", { hour12: false }),
    late: x.deadline <= now,
    order: 2 + x.action.rank,
    source: {
      kind: "运行",
      id: x.id,
      key: x.action.node,
      version: String(x.version),
    },
    space: x.space,
  };
}
/** 按稳定业务身份合并。同一禅道任务在多个需求中出现时，显示最近同步的状态。 */
export function dailyActions(
  tickets: (LocalTodo | PendingItem)[],
  runs: RunSummary[],
  now: number,
) {
  const seen = new Map<string, DailyAction>();
  for (const x of [
    ...tickets.map((t) => ticketAction(t, now)),
    ...runs.map((r) => runAction(r, now)),
  ]) {
    if (!x) continue;
    const old = seen.get(x.id);
    if (!old || (old.time ?? 0) < (x.time ?? 0)) seen.set(x.id, x);
  }
  return [...seen.values()].sort(
    (a, b) =>
      queues.indexOf(a.queue) - queues.indexOf(b.queue) ||
      a.order - b.order ||
      Number(a.category !== "编排") - Number(b.category !== "编排") ||
      (a.category === "编排" ? 0 : (a.time ?? Infinity) - (b.time ?? Infinity)),
  );
}
/** 首屏只保留每类前四项。未取回的运行只进入总数且不重复计入节点数。 */
export function actionHome(rows: DailyAction[], moreRuns: number): ActionHome {
  return {
    count: rows.length + moreRuns,
    groups: queues.map((name) => {
      const list = rows.filter((x) => x.queue === name);
      return {
        name,
        total: list.length + (name === "轮到我" ? moreRuns : 0),
        rows: list.slice(0, 4),
      };
    }),
  };
}
/** 行动列表与今日重点共用截止、跟进和信息来源说明，不把人工备注当作待发送材料。 */
export function actionReason(x: DailyAction) {
  return [
    x.why,
    x.due && (x.late ? "已超期 " : "截止 ") + x.due,
    x.reminder &&
      "提醒 " + new Date(x.reminder).toLocaleString("zh-CN", { hour12: false }),
  ]
    .filter(Boolean)
    .join(" · ");
}
