import { extraTodos } from "./workspace";
import {
  clock,
  defaultPolicy,
  eventStamp,
  noticeTypes,
  type Policy,
  type Change,
  type Connection,
  type Run,
  type Follow,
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
  if (r.delivery !== "待投递" || !rows.length) return;
  const policy = db.record<Policy>("settings", "policy") ?? defaultPolicy;
  const direct = new Set<string>(),
    later = new Set<string>();
  let merged = false,
    delayed = false;
  for (const x of rows) {
    for (const reason of x.type.split(" · ")) {
      const mode =
        policy.modes[noticeTypes.find((t) => t === reason) ?? "其他"] ?? "即时";
      if (mode === "静音") continue;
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
  for (const k of direct) later.delete(k);
  if (later.size) {
    const date = new Date(now);
    if (delayed) {
      const [h, m] = policy.digest.split(":").map(Number);
      date.setHours(h, m, 0, 0);
      if (date.getTime() <= now) date.setDate(date.getDate() + 1);
    }
    db.putRecord("digest", r.id, {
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
}
/** 统一结算到时摘要及暂缓事项。独立入口提醒不冒充查询执行。 */
export function flushNotices(
  db: Store,
  now: number,
  notify: (id: string, text: string) => void,
  refresh: () => void,
) {
  const p = db.record<Policy>("settings", "policy") ?? defaultPolicy;
  if (!available(p, now)) return;
  const alerts = db.settings().alerts;
  const due = db
    .records<Deferred & { count: number }>("digest")
    .filter((x) => x.due <= now);
  if (due.length) {
    let count = 0;
    let first = "";
    const group: string[] = [];
    db.tx(() => {
      for (const x of due) {
        const t = db.task(x.task),
          run = db.run(x.id);
        const send = alerts && !t.arch && t.notify && t.range === x.range;
        if (send) {
          count += x.count;
          first ||= x.id;
        }
        if (run.delivery === "待汇总") {
          if (send) group.push(x.id);
          db.putRun({ ...run, delivery: send ? "待投递" : "静音" });
        }
        db.dropRecord("digest", x.id);
      }
      if (first) db.putRecord("batch", first, group);
    });
    if (count) notify(first, "待办汇总 · " + count + " 条变化");
    refresh();
  }
  const follows = db
    .records<Follow & { key: string }>("follow")
    .filter((x) => x.until && x.until <= now && !x.reminded);
  if (!follows.length) return;
  const active = db.checklist(),
    extra = extraTodos(db);
  for (const f of follows) {
    db.putRecord("follow", f.key, { ...f, reminded: true });
    const x = active.find((x) => x.identity === f.key),
      other = extra.find((x) => x.identity === f.key);
    if (other && alerts && eventStamp(other) === f.stamp)
      notify("desk:todos", "有一项个人待办已到提醒时间");
    if (
      x &&
      alerts &&
      (!x.s || x.status !== "已关闭") &&
      eventStamp(x) === f.stamp &&
      x.sources.some((s) => db.task(s).notify)
    )
      notify("desk:" + x.task, "有一项暂缓事项已到期");
  }
  refresh();
}
