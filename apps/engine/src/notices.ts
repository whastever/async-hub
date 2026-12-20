import { requested, trace, type Route } from "./notice-trail";
import { stamp } from "./flow-read";
import { flushReminders } from "./reminders";
import {
  clock,
  defaultPolicy,
  noticeTypes,
  type Policy,
  type Change,
  type Connection,
  type Run,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
type Deferred = { id: string; task: string; due: number; range: number };
/** 时间段按本地半开区间处理，支持跨午夜。 */
function inside(time: string, from: string, to: string) {
  return from < to ? time >= from && time < to : time >= from || time < to;
}
/** 工作时段首尾相同表示全天，免打扰首尾相同表示关闭。 */
export function available(p: Policy, ts: number) {
  const t = clock(ts);
  return (
    (!p.weekdays || ![0, 6].includes(new Date(ts).getDay())) &&
    inside(t, p.from, p.to) &&
    (p.quietFrom === p.quietTo || !inside(t, p.quietFrom, p.quietTo))
  );
}
/** 每个实际账号、对象与事件版本只发一次。相同任务再次出现同一关系属于重新指派。 */
export function prepareNotices(
  db: Store,
  c: Connection,
  r: Run,
  rows: Change[],
  now: number,
) {
  const covered = new Set<string>();
  if (!rows.length) return covered;
  const targets = new Map<string, Route>();
  const policy = db.record<Policy>("settings", "policy") ?? defaultPolicy;
  const direct = new Set<string>(),
    later = new Set<string>();
  let merged = false,
    delayed = false;
  for (const x of rows) {
    const route: Route = {
      channel: "基础通知",
      key: stamp(JSON.stringify([c.s, c.host, c.uid, x.key])),
      event: x.id,
      run: r.id,
      range: r.range,
      code: x.code,
    };
    targets.set(x.key, route);
    trace(db, route, now, "已采集", x.type);
    if (r.delivery !== "待投递") {
      trace(
        db,
        route,
        now,
        "静音",
        db.settings().alerts ? "任务未开启通知" : "全局提醒已关闭",
      );
      continue;
    }
    for (const reason of x.type.split(" · ")) {
      const mode =
        policy.modes[noticeTypes.find((t) => t === reason) ?? "其他"] ?? "即时";
      if (mode === "静音") {
        trace(db, route, now, "静音", reason + " 按通知类型静音");
        continue;
      }
      covered.add(x.key);
      const id = JSON.stringify([c.s, c.host, c.uid, x.key, reason]);
      const tag =
        reason === "新提交"
          ? x.sha
          : JSON.stringify([
              x.sha,
              x.activations,
              x.status,
              x.priority,
              x.s ? x.who : null,
              x.updated,
            ]);
      const seen = db.record<{ tag?: string; tasks: string[] }>("event", id);
      if (seen && seen.tag === tag && !seen.tasks.includes(r.task)) {
        db.putRecord("event", id, { tag, tasks: [...seen.tasks, r.task] });
        trace(db, route, now, "已合并", reason + " 与其他监控任务命中同一版本");
        merged = true;
        continue;
      }
      db.putRecord("event", id, { tag, tasks: [r.task] });
      if (mode === "即时" && available(policy, now)) direct.add(x.key);
      else {
        later.add(x.key);
        delayed ||= mode === "定时汇总";
      }
    }
  }
  if (r.delivery !== "待投递") return covered;
  for (const k of direct) {
    if (later.delete(k))
      trace(
        db,
        targets.get(k)!,
        now,
        "已合并",
        "该事项另有即时变化，合并为一条",
      );
    trace(db, targets.get(k)!, now, "待投递", "符合即时提醒时段");
  }
  const routes = (keys: Set<string>) => [...keys].map((k) => targets.get(k)!);
  if (direct.size) db.putRecord("noticeRoutes", r.id, routes(direct));
  if (later.size) {
    const date = new Date(now);
    if (delayed) {
      const [h, m] = policy.digest.split(":").map(Number);
      date.setHours(h, m, 0, 0);
      if (date.getTime() <= now) date.setDate(date.getDate() + 1);
    }
    for (const k of later)
      trace(
        db,
        targets.get(k)!,
        now,
        delayed ? "定时汇总" : "免打扰",
        delayed
          ? "最早于 " + policy.digest + " 汇总，仍须满足工作时段"
          : "等待进入可提醒时段",
      );
    db.putRecord("digest", r.id, {
      routes: routes(later),
      id: r.id,
      task: r.task,
      range: r.range,
      due: date.getTime(),
      count: later.size,
    });
  }
  if (!direct.size)
    r.delivery = later.size ? "待汇总" : merged ? "已合并" : "静音";
  else if (direct.size !== rows.length)
    r.summary = (c.s ? "禅道" : "GitLab") + " · " + direct.size + " 条新变化";
  return covered;
}
/** 统一结算到时摘要及暂缓事项。独立入口提醒不冒充查询执行。 */
export function flushNotices(
  db: Store,
  now: number,
  notify: (id: string, text: string) => void,
  refresh: () => void,
) {
  const p = db.record<Policy>("settings", "policy") ?? defaultPolicy;
  const allowed = available(p, now);
  flushReminders(db, now, allowed, notify, refresh);
  if (!allowed) return;
  const alerts = db.settings().alerts;
  const due = db
    .records<Deferred & { count: number; routes?: Route[] }>("digest")
    .filter((x) => x.due <= now);
  if (due.length) {
    let count = 0;
    let first = "";
    const group: string[] = [];
    const routes: Route[] = [];
    db.tx(() => {
      for (const x of due) {
        const t = db.task(x.task),
          run = db.run(x.id);
        const send = alerts && !t.arch && t.notify && t.range === x.range;
        if (send) {
          count += x.count;
          first ||= "desk:digest:" + x.id;
          routes.push(
            ...(x.routes ?? [
              { channel: "基础通知" as const, run: x.id, range: x.range },
            ]),
          );
        } else
          for (const route of x.routes ?? [])
            trace(
              db,
              route,
              now,
              "已失效",
              "通知开关、归档状态或任务范围已变化",
            );
        if (run.delivery === "待汇总") {
          if (send) group.push(x.id);
          db.putRun({ ...run, delivery: send ? "待投递" : "静音" });
        }
        db.dropRecord("digest", x.id);
      }
      if (first) {
        db.putRecord("batch", first, group);
        requested(db, first, routes, now);
      }
    });
    if (count) notify(first, "待办汇总 · " + count + " 条变化");
    refresh();
  }
}
