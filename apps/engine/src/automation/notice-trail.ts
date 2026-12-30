import { randomUUID } from "node:crypto";
import {
  redact,
  type NoticeTrace,
  type Rule,
  type RuleEvent,
  type AutomationRequest,
} from "@orbit/protocol";
import type { Store } from "../store";
import { stamp } from "../flow/flow-read";
import { reminderIndex } from "./reminders";

export type Route = Pick<
  NoticeTrace,
  "key" | "event" | "run" | "range" | "rule" | "revision" | "channel" | "code" | "execution"
>;
/** 写入本机策略分支和编号，不接收通知正文、机器人收件人、服务原始响应。 */
export function trace(
  db: Store,
  route: Route,
  time: number,
  phase: string,
  reason: string,
) {
  const id = randomUUID();
  db.putRecord("noticeTrail", id, {
    ...route,
    id,
    time,
    phase,
    reason: redact(reason).slice(0, 240),
  });
}
/** 同一事件串起规则版本、排队和结果。原单身份只存不可直接展示的摘要。 */
export function forRule(r: Rule, e?: RuleEvent,execution?:string): Route {
  const key = e?.where.kind === "构建" ? "ci:" + e.where.id : e?.where.id;
  return {
    channel: "规则",execution,
    key: key ? stamp(key) : undefined,
    rule: r.id,
    revision: r.revision,
    event: e?.id,
    range: e?.range,
    run: e?.run,
    code: e?.code && redact(e.code).slice(0, 80),
  };
}
/** 在请求系统前记录已领取状态。进程中断时只标未知，不再自动重复展示。 */
export function requested(db: Store, id: string, routes: Route[], now: number) {
  if (!routes.length) return;
  db.putRecord("noticePending", id, { id, routes });
  for (const route of routes)
    trace(db, route, now, "已请求", "等待本机回执，无法推断用户已看见");
}
/** 同一次请求只消费一次回执。失败和缺少回执分开标记。 */
export function noticeReceipt(
  db: Store,
  id: string,
  ok: boolean | undefined,
  now: number,
) {
  const pending = db.record<{ routes: Route[] }>("noticePending", id);
  if (!pending) return false;
  for (const route of pending.routes)
    trace(
      db,
      route,
      now,
      ok === undefined ? "结果未知" : ok ? "系统已接收" : "投递失败",
      ok === undefined
        ? "未收到系统回执，未补发"
        : ok
          ? "系统报告已展示，未确认本人已读"
          : "系统未能展示通知",
    );
  db.dropRecord("noticePending", id);
  return true;
}
/** 恢复时只终结已领取请求。尚未领取的普通监控通知由原调度器继续处理。 */
export function recoverNotices(db: Store, now: number) {
  db.tx(() => {
    for (const { id, routes } of db.records<{ id: string; routes: Route[] }>(
      "noticePending",
    )) {
      noticeReceipt(db, id, undefined, now);
      for (const key of new Set(
        routes.filter((x) => x.channel === "基础通知").map((x) => x.run),
      )) {
        if (!key) continue;
        const run = db.run(key);
        if (run.delivery === "待投递")
          db.putRun({ ...run, delivery: "结果未知" });
      }
      db.dropRecord("noticeRoutes", id);
      db.dropRecord("batch", id);
    }
  });
}
/** 只读合并预约与事件轨迹。旧历史无证据时保持空白，禁止按当前配置推测当时已发送。 */
export function timeline(
  db: Store,
  m: Extract<AutomationRequest, { op: "noticeTrail" }>,
) {
  const rows = db.traces(m.by, m.by === "key" ? stamp(m.id) : m.id);
  if (m.by === "key")
    for (const r of reminderIndex(db, m.id)) {
      for (const [i, event] of r.events.entries()) {
        const [phase, ...text] = event.message.split(" · ");
        rows.push({
          id: r.id + "-" + i,
          time: event.at,
          channel: "到期提醒",
          phase,
          reason: text.join(" · ") || "本机预约",
        });
      }
    }
  if (m.by === "rule" && !rows.length) {
    const r = db.record<Rule>("rule", m.id);
    if (r)
      rows.push({
        channel: "规则",
        time: r.since,
        phase: "未采集",
        id: r.id,
        reason: r.enabled
          ? "本机还没有保留本规则的实际事件"
          : "规则未启用，未执行",
        revision: r.revision,
      });
  }
  return rows.sort((a, b) => b.time - a.time).slice(0, 300);
}
