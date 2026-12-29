import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  type CleanupKind,
  type CleanupPreview,
  type Run,
} from "../../packages/protocol/src";
import { flowFixture, examplePlan, supply } from "../flow/flow-fixture";
import { migrationFixture } from "./portable-fixture";
import type { Store } from "../../apps/engine/src/store";

/** 以固定保留边界分别操作六类复制数据，不访问主配置。 */
function fixture(db: Store) {
  const now = Date.now();
  const inspect = (kind: CleanupKind) =>
    db.retention.handle(
      { op: "cleanupInspect", kind, days: 30 },
      db,
      now,
    ) as CleanupPreview;
  const apply = (x: CleanupPreview) =>
    db.retention.handle({ op: "cleanupApply", ticket: x.ticket }, db, now + 1);
  return { now, inspect, apply };
}
test("1.0 清理预览保护未读、基准、通知回执与引用，取消、变更和过期均不删除", (t) => {
  const { db } = flowFixture(t),
    { now, inspect, apply } = fixture(db);
  const { task, rows } = migrationFixture(db);
  const prior = db.list(task.id);
  const r: Run = {
    id: randomUUID(),
    time: 10,
    task: task.id,
    name: task.name,
    s: 0,
    version: 1,
    range: 1,
    scope: "本人",
    way: "手动",
    result: "成功",
    n: 1,
    tries: 1,
    pages: 1,
    end: 15,
    note: "不进入预览",
  };
  db.putRun(r);
  const kept = { ...r, id: randomUUID(), delivery: "待投递" as const };
  db.putRun(kept);
  db.putRun({ ...r, id: randomUUID(), time: 16, end: 17 });
  const change = {
    ...rows[0],
    id: randomUUID(),
    time: 16,
    run: r.id,
    task: task.id,
    identity: "独立跟进标识",
    type: "新增审核",
    read: true,
  };
  const unread = { ...change, run: kept.id, id: randomUUID(), read: false };
  db.add(change);
  db.add(unread);
  db.putRecord("event", "stable", { tag: "去重", tasks: [task.id] });
  assert.equal(inspect("checks").count, 0);
  const before = inspect("updates");
  assert.equal(before.count, 1);
  assert(before.bytes > 0);
  db.retention.handle({ op: "cleanupCancel", ticket: before.ticket }, db, now);
  assert.throws(() => apply(before), /失效/);
  const stale = inspect("updates");
  db.putRecord("brief", "x", { sources: [{ kind: "变化", id: change.id }] });
  assert.throws(() => apply(stale), /关联已变化/);
  assert.equal(db.change(change.id).read, true);
  assert.equal(inspect("updates").count, 0);
  db.dropRecord("brief", "x");
  db.putRecord("follow", change.identity, { key: change.identity });
  assert.equal(inspect("updates").count, 0);
  db.dropRecord("follow", change.identity);
  const expired = inspect("updates");
  assert.throws(
    () =>
      db.retention.handle(
        { op: "cleanupApply", ticket: expired.ticket },
        db,
        expired.expires,
      ),
    /过期/,
  );
  apply(inspect("updates"));
  assert.throws(() => db.change(change.id), /找不到/);
  assert(!db.change(unread.id).read);
  const checks = inspect("checks");
  assert.equal(checks.count, 1);
  assert.doesNotMatch(JSON.stringify(checks), /不进入预览/);
  apply(checks);
  assert.throws(() => db.run(r.id), /不存在/);
  assert.equal(db.pending()[0].id, kept.id);
  assert.deepEqual(db.list(task.id), prior);
  assert(db.record("event", "stable"));
});
test("1.0 清理构建保留工作区、跟进与全部异常，归档附件保留提问正文与正在生成的其他轮次", (t) => {
  const { db } = flowFixture(t),
    { inspect, apply } = fixture(db);
  const { thread, turn } = migrationFixture(db);
  const job = db.builds()[0];
  for (const status of [
    "提交未确认",
    "构建中",
    "失败",
    "不稳定",
    "排队中",
    "提交中",
  ] as const)
    db.putBuild({ ...job, id: randomUUID(), status });
  const pinned = randomUUID(),
    remove = randomUUID();
  db.putBuild({ ...job, id: pinned });
  db.putRecord("follow", "ci:" + pinned, { key: "ci:" + pinned, pinned: true });
  db.putBuild({ ...job, id: remove });
  const list = inspect("ci");
  assert.equal(list.count, 1);
  apply(list);
  assert(!db.build(remove));
  assert(db.build(pinned));
  assert.equal(db.builds().length, 9);
  const item = db.chatThread(thread),
    msg = db.chatTurns(thread)[0];
  db.putChatThread({ ...item, archived: true });
  assert.equal(inspect("attachments").count, 0);
  db.putChatTurn(thread, { ...msg, status: "已完成" });
  const other = randomUUID();
  db.putChatTurn(thread, {
    ...msg,
    id: other,
    input: { ...msg.input, text: "" },
    status: "已完成",
  });
  assert.equal(inspect("attachments").count, 0);
  for (const row of db.records<{ id: string }>("seed"))
    db.dropRecord("seed", row.id);
  const p = inspect("attachments");
  assert.equal(p.count, 1);
  assert.doesNotMatch(JSON.stringify(p), /仅附件|独立消息/);
  apply(p);
  const rows = db.chatTurns(thread);
  assert.equal(rows.find((x) => x.id === turn)!.input.files.length, 0);
  assert.equal(rows.find((x) => x.id === turn)!.input.text, msg.input.text);
  assert.equal(rows.find((x) => x.id === other)!.input.files.length, 1);
});
test("1.0 清理试跑同步移除索引，保留正式执行和被依赖版本，旧归档按时间清理", async (t) => {
  const f = flowFixture(t),
    { db } = f,
    { inspect, apply } = fixture(db);
  const r = await supply(
    await f.start(await f.preview(examplePlan(["web"]), undefined, "C.web")),
    f.post,
  );
  const trial = { ...r, phase: "已结束", updated: 3 };
  db.putRecord("flow", r.id, trial);
  const kept = randomUUID(),
    formal = randomUUID();
  // 复制步骤会同时复制证据来源，先验证来源被保护，再给独立试跑换成自己的完整标识。
  db.putRecord("flow", kept, { ...trial, id: kept });
  assert.equal(inspect("trials").kept[0].reason, "编排证据或后续运行引用");
  const independent = JSON.parse(JSON.stringify(trial).replaceAll(r.id, kept));
  db.putRecord("flow", kept, independent);
  db.putRecord("flow", formal, {
    ...independent,
    id: formal,
    trial: undefined,
    selected: undefined,
    parent: kept,
  });
  const planned = inspect("trials");
  assert.equal(planned.count, 1);
  apply(planned);
  for (const kind of ["flow", "flowSummary", "flowSources", "flowUse"])
    assert.equal(db.record(kind, r.id), undefined);
  assert(db.record("flow", formal) && db.record("flow", kept));
  for (const time of [5, Date.now()]) {
    const id = randomUUID();
    db.putRecord("archive", id, {
      id,
      category: "history",
      item: { key: "demo", time, title: "过往", body: "已归档" },
    });
  }
  const archive = inspect("archive");
  assert.equal(archive.count, 1);
  apply(archive);
  assert.equal(db.archiveIds().length, 1);
});
