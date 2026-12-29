import { followActivity } from "../brief/activity";
import { randomUUID } from "node:crypto";
import {
  eventStamp,
  Problem,
  type Follow,
  type Reminder,
  type LocalTodo,
  type PendingItem,
} from "@orbit/protocol";
import type { Store } from "../store";
import { extraTodos } from "../workspace/workspace";

type RecordFollow = Follow & { key: string; settled?: boolean };
type Item = LocalTodo | PendingItem;
const prefix = "desk:todos:";
/** 仅用对象、事件版本及约定时间防重，备注和置顶不触发重发。 */
function reservation(f: RecordFollow) {
  return JSON.stringify([f.key, f.stamp, f.until]);
}
/** 仅保留便于人工核对的短标签，不复制备注、认证、响应或正文。 */
function describe(key: string, x?: Item) {
  if (x) return (x.repo + " · " + x.code).slice(0, 180);
  if (key.startsWith("ci:")) return "历史构建 · " + key.slice(3, 11);
  if (key.startsWith("task:")) return "历史任务 #" + key.split(":").at(-1);
  try {
    return "历史事项 · " + String(JSON.parse(key)[3]).slice(0, 120);
  } catch {
    return "历史事项";
  }
}
/** 一次预约只分配一个回执编号，迟到的回执无法覆盖新的预约。 */
function ensure(db: Store, f: RecordFollow, now: number, target?: Item) {
  const key = reservation(f);
  const id = db.record<string>("reminderKey", key);
  const known = id && db.record<Reminder>("reminder", id);
  if (known) return known;
  const entry: Reminder = {
    id: randomUUID(),
    key: f.key,
    label: describe(f.key, target),
    until: f.until!,
    time: now,
    phase: "待处理",
    reason: "已预约，到期时复核",
    events: [],
  };
  db.putRecord("reminderKey", key, entry.id);
  db.putRecord("reminder", entry.id, entry);
  return entry;
}
/** 同一策略延迟多轮只记录一次，实际动作和原因变化仍单独记时。 */
function move(
  db: Store,
  r: Reminder,
  phase: Reminder["phase"],
  reason: string,
  now: number,
) {
  if (r.phase === phase && r.reason === reason) return false;
  db.putRecord("reminder", r.id, {
    ...r,
    phase,
    reason,
    time: now,
    events: [...r.events, { at: now, message: phase + " · " + reason }],
  });
  return true;
}
/** 判断是否还允许本次预约进入投递决策。 */
function pending(r: Reminder) {
  return r.phase === "待处理" || r.phase === "已暂缓";
}
/** 已移出范围的监控项可能被物理移除，先留下未到期预约的终止原因。 */
export function invalidateReminder(
  db: Store,
  key: string,
  now: number,
  reason: string,
) {
  const f = db.record<RecordFollow>("follow", key);
  if (!f?.until || f.reminded || f.settled) return;
  const r = ensure(db, f, now);
  if (pending(r)) move(db, r, "已失效", reason, now);
}
/** 引擎自行确定事件版本和投递记录，渲染进程只能修改用户字段。 */
export function saveFollow(db: Store, x: Item, data: Follow, now: number) {
  const key = x.identity;
  const f: RecordFollow = {
    key,
    stamp: eventStamp(x),
    note: data.note,
    pinned: data.pinned,
    status: data.status,
    until: data.status === "已跟进" ? undefined : data.until,
    reminded: false,
  };
  const prev = db.record<RecordFollow>("follow", key);
  db.tx(() => {
    if (prev && reservation(prev) !== reservation(f))
      invalidateReminder(
        db,
        key,
        now,
        f.status === "已跟进" ? "事项已跟进" : "预约已取消、改期或事件已更新",
      );
    if (f.until) {
      const r = ensure(db, f, now, x);
      if (!pending(r)) {
        f.settled = true;
        f.reminded = ["已请求", "系统已接收"].includes(r.phase);
      }
    }
    if (f.status === "已跟进") followActivity(db, x, f.stamp, now);
    db.putRecord("follow", key, f);
  });
}
/** 旧数据只有提醒标记，不能认定已送达。进程中断的投递同样不重发。 */
export function recoverReminders(db: Store, now: number) {
  db.tx(() => {
    for (const r of db.records<Reminder>("reminderPending")) {
      const current = db.record<Reminder>("reminder", r.id);
      if (current?.phase === "已请求")
        move(
          db,
          current,
          "结果未知",
          "引擎重启前未收到系统回执，不自动重发",
          now,
        );
      db.dropRecord("reminderPending", r.id);
    }
    for (const f of db.records<RecordFollow>("follow")) {
      if (!f.key || !f.until || db.record("reminderKey", reservation(f)))
        continue;
      const target = f.key.startsWith("ci:")
        ? extraTodos(db, f.key)[0]
        : undefined;
      const r = ensure(db, f, now, target);
      if (f.reminded)
        move(
          db,
          { ...r, legacy: true },
          "结果未知",
          "旧版已标记，缺少系统回执。请核对，无自动补发",
          now,
        );
    }
  });
}
/** 列表优先保留全部未核对旧记录，指定事项可追查其历次预约。 */
export function reminderIndex(db: Store, key?: string) {
  const all = db
    .records<Reminder>("reminder")
    .filter((r) => !key || r.key === key)
    .sort((a, b) => b.time - a.time);
  if (key) return all;
  const todo = (r: Reminder) => r.legacy && !r.reviewed;
  return [...all.filter(todo), ...all.filter((r) => !todo(r)).slice(0, 100)];
}
/** 手工核对只清除旧版待核对标记，不产生新投递。 */
export function reviewReminder(db: Store, id: string) {
  const r = db.record<Reminder>("reminder", id);
  if (!r?.legacy) throw new Problem("未找到旧版提醒");
  db.putRecord("reminder", id, { ...r, reviewed: true });
}
/** 系统报告展示和未获确认分别记录。终态不能被重复或过期回执改写。 */
export function reminderReceipt(
  db: Store,
  id: string,
  ok: boolean,
  now: number,
) {
  if (!id.startsWith(prefix)) return false;
  const r = db.record<Reminder>("reminder", id.slice(prefix.length));
  if (r?.phase !== "已请求") return false;
  db.tx(() => {
    move(
      db,
      r,
      ok ? "系统已接收" : "结果未知",
      ok
        ? "收到系统展示回执，未确认用户是否看见"
        : "系统拒绝、失败或未确认，不自动重发",
      now,
    );
    db.dropRecord("reminderPending", r.id);
  });
  return true;
}
/** 每次出队都重新核实对象和策略。先在事务中占用预约，再调用不可回滚的通知接口。 */
export function flushReminders(
  db: Store,
  now: number,
  allowed: boolean,
  notify: (id: string, text: string) => void,
  refresh: () => void,
) {
  const due = db
    .records<RecordFollow>("follow")
    .filter((f) => f.until && f.until <= now && !f.reminded && !f.settled);
  if (!due.length) return;
  const items = new Map(
      [...db.checklist(), ...extraTodos(db)].map((x) => [x.identity, x]),
    ),
    alerts = db.settings().alerts;
  let changed = false;
  for (const f of due) {
    const x = items.get(f.key);
    const r = ensure(db, f, now, x);
    const missing = !x
      ? "事项已移出范围、已完成或构建不再失败"
      : f.status === "已跟进"
        ? "事项已跟进"
        : eventStamp(x) !== f.stamp
          ? "事件版本已变化"
          : x.s === 1 && x.status === "已关闭"
            ? "事项已关闭"
            : "";
    const muted = !alerts
      ? "系统通知已关闭"
      : x && "sources" in x && !x.sources.some((s) => db.task(s).notify)
        ? "来源任务均关闭通知"
        : "";
    if (!missing && !muted && !allowed && pending(r)) {
      changed =
        move(db, r, "已暂缓", "当前为免打扰或非工作时段，等候下次检查", now) ||
        changed;
      continue;
    }
    const request = pending(r) && !missing && !muted;
    db.tx(() => {
      if (pending(r)) {
        if (request) {
          move(db, r, "已请求", "请求本机系统通知，等待回执", now);
          db.putRecord("reminderPending", r.id, { id: r.id });
        } else
          move(db, r, missing ? "已失效" : "已抑制", missing || muted, now);
      }
      db.putRecord("follow", f.key, { ...f, settled: true, reminded: false });
    });
    changed = true;
    if (!request) continue;
    try {
      notify(prefix + r.id, "有一项个人待办已到提醒时间");
      db.putRecord("follow", f.key, { ...f, settled: true, reminded: true });
    } catch {
      reminderReceipt(db, prefix + r.id, false, now);
    }
  }
  if (changed) refresh();
}
