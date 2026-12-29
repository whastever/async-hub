import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  type PendingBuild,
  type AgentConfig,
  type SavedPlan,
  type Rule,
  type Workspace,
  categories,
  asInput,
  editable,
} from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { capturePortable } from "../../apps/engine/src/data/portable-history";
import { RestoreDesk } from "../../apps/engine/src/data/restore";
import { flowFixture } from "../flow/flow-fixture";
import { migrationFixture } from "./portable-fixture";

test("1.0 试恢复后分离身份、重映射引用、保留版本，不激活任务规则或构建", async (t) => {
  const source = flowFixture(t),
    { plan, ci, space, role } = migrationFixture(source.db);
  const old = await source.call({ op: "flowSave", plan });
  await source.call({
    op: "flowSave",
    plan: { ...editable(old), scope: "调整范围" },
  });
  const pack = capturePortable(source.db, [...categories], "1.0.0", 1);
  const f = flowFixture(t),
    db = f.db,
    desk = new RestoreDesk(db);
  const preview = desk.inspect(pack);
  assert.deepEqual(
    preview.lines.filter((x) => x.action === "跳过"),
    [],
  );
  assert.equal(
    db.tasks().length + db.connections().length + db.archiveIds().length,
    0,
  );
  desk.apply(preview.ticket);
  assert.throws(() => desk.apply(preview.ticket), /已失效/);
  assert.equal(db.auths().length, 0);
  assert.equal(db.tasks().length, 2);
  assert(
    db
      .tasks()
      .every(
        (x) => !x.on && !x.due && !db.list(x.id) && !db.conn(x.conn).active,
      ),
  );
  const rules = db.records<Rule>("rule");
  assert.equal(rules.length, 2);
  assert(rules.every((x) => !x.enabled && !x.relay && !x.logs));
  const review = rules.find((x) => x.task)!;
  assert.equal(db.task(review.task!).s, 1);
  const w = db.record<Workspace>("workspace", review.space!)!;
  assert.notEqual(w.id, space.id);
  assert(!w.authId && !w.roots.length && !w.members.length && !w.runs.length);
  const build = rules.find((x) => x.job)!;
  assert(!build.job!.includes(ci.id));
  await assert.rejects(
    f.engine.handle({
      op: "ruleSave",
      enabled: true,
      data: {
        id: build.id,
        kind: build.kind,
        name: build.name,
        hours: build.hours,
        quietFrom: build.quietFrom,
        quietTo: build.quietTo,
        at: build.at,
        days: build.days,
        logs: false,
        notify: true,
        job: build.job,
      },
    }),
    /有效的 Job/,
  );
  assert.equal(
    db.builds().length +
      db.buildPresets().length +
      db.chatThreads().length +
      db.pending().length +
      db.records("flow").length +
      db.records("follow").length,
    0,
  );
  assert.equal(db.records<PendingBuild>("pendingBuild").length, 1);
  assert.ok(db.archiveIds().length >= 6);
  assert.equal(db.record<AgentConfig>("agent", role.id)!.revision, 2);
  assert.equal(
    db.record<AgentConfig>("agentHistory", role.id + ":1")!.revision,
    1,
  );
  assert(!db.record<AgentConfig>("agent", role.id)!.choice);
  const restored = db.records<SavedPlan>("plan");
  assert.equal(restored.length, 2);
  assert(
    restored.every((p) => p.space === w.id && p.id !== plan.id && !p.spaceAuth),
  );
  const current = restored.find((p) => p.version === 2)!;
  await assert.rejects(
    f.call({ op: "flowPreview", id: current.id, version: 2 }),
    /换机计划/,
  );
  const saved = await f.call({ op: "flowSave", plan: editable(current) });
  assert.equal(saved.version, 3);
  const rows = desk.inspect(pack);
  assert.equal(rows.imported, 0);
  assert.throws(() => desk.apply(rows.ticket), /没有可新增/);
});
test("1.0 恢复取消、超时、冲突变化、缺少关联和重复编号不写入原库", async (t) => {
  const source = flowFixture(t),
    { plan } = migrationFixture(source.db);
  await source.call({ op: "flowSave", plan });
  const db = flowFixture(t).db;
  let now = 100;
  const desk = new RestoreDesk(db, () => now);
  const partial = capturePortable(
    source.db,
    ["people", "plans", "automation"],
    "1.0.0",
    10,
  );
  const missing = desk.inspect(partial);
  for (const issue of ["缺少关联", "缺少所属需求", "缺失技能"])
    assert(missing.lines.some((x) => x.detail.includes(issue)));
  desk.clear(missing.ticket);
  assert.throws(() => desk.apply(missing.ticket), /已失效/);
  const pack = capturePortable(source.db, ["monitor", "work"], "1.0.0", 10);
  const early = desk.inspect(pack);
  now += 600000;
  assert.throws(() => desk.apply(early.ticket), /已过期/);
  const stale = desk.inspect(pack),
    conn = pack.data.monitor!.connections[0];
  const local = randomUUID();
  db.putConn({ ...conn, id: local, authId: "" });
  assert.throws(() => desk.apply(stale.ticket), /已变化/);
  assert.equal(db.connections().length, 1);
  assert.equal(db.records("workspace").length, 0);
  const conflict = desk.inspect(pack);
  assert.equal(conflict.skipped, 2);
  pack.data.monitor!.connections.push(conn);
  assert.throws(() => desk.inspect(pack), /重复编号/);
  assert.equal(db.tasks().length, 0);
});
test("1.0 同机保护副本可开库，恢复事务中断整批回滚，保护失败阻止应用", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-restore-")),
    path = join(dir, "hub.sqlite");
  const db = new Store(path),
    source = flowFixture(t);
  let dbOpen = true;
  t.after(() => {
    if (dbOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  migrationFixture(source.db);
  const pack = capturePortable(source.db, ["monitor", "work"], "1.0.0", 10);
  const desk = new RestoreDesk(db);
  db.putRecord("kept", "mine", { saved: true });
  const ticket = desk.inspect(pack).ticket;
  assert.equal(
    readdirSync(dir).filter((x) => x.includes(".backup-")).length,
    0,
  );
  const stop = t.mock.method(db, "putTask", () => {
    throw Error("故障注入");
  });
  assert.throws(() => desk.apply(ticket), /回滚/);
  stop.mock.restore();
  assert.equal(db.connections().length, 0);
  const file = readdirSync(dir).find((x) => x.includes(".backup-"))!;
  const original = new Store(join(dir, file));
  assert.deepEqual(original.record("kept", "mine"), { saved: true });
  original.close();
  const reject = t.mock.method(db, "protect", () => {
    throw Error("无法保护");
  });
  assert.throws(() => desk.apply(desk.inspect(pack).ticket), /无法保护/);
  reject.mock.restore();
  assert.equal(db.tasks().length, 0);
  const applied = desk.apply(desk.inspect(pack).ticket);
  assert(applied.protectedAt);
  db.close();
  dbOpen = false;
  const reopened = new Store(path);
  assert.equal(reopened.tasks().length, 2);
  assert.deepEqual(reopened.record("kept", "mine"), { saved: true });
  reopened.close();
});

test("1.0 重绑任务与需求前验收提醒可保存但不能启用，未授权时不写规则范围", async (t) => {
  const source = flowFixture(t),
    { zen } = migrationFixture(source.db);
  const dest = flowFixture(t),
    db = dest.db,
    desk = new RestoreDesk(db);
  const pack = capturePortable(
    source.db,
    ["monitor", "work", "automation"],
    "1.0.0",
    10,
  );
  desk.apply(desk.inspect(pack).ticket);
  const rule = db.records<Rule>("rule").find((r) => r.task)!;
  const space = db.record<Workspace>("workspace", rule.space!)!,
    task = db.task(rule.task!),
    conn = db.conn(task.conn);
  const data = asInput(rule);
  const enable = () =>
    dest.engine.handle({ op: "ruleSave", data, enabled: true });
  await dest.engine.handle({ op: "ruleSave", data, enabled: false });
  await assert.rejects(enable(), /绑定监控任务/);
  const authId = randomUUID();
  db.putAuth({ ...zen, id: authId });
  db.putConn({ ...conn, authId });
  await assert.rejects(enable(), /同一禅道账号/);
  db.putRecord("workspace", space.id, { ...space, authId, updated: 20 });
  await assert.rejects(enable(), /全部状态和全部优先级/);
  assert.equal(db.record("ruleScope", data.id), undefined);
  assert.equal(db.record<Rule>("rule", data.id)?.enabled, false);
  db.putTask({
    ...task,
    scope: 1,
    target: space.number,
    status: "全部状态",
    priority: "全部优先级",
  });
  await enable();
  assert.ok(db.record("ruleScope", data.id));
  assert.equal(db.record<Rule>("rule", data.id)?.enabled, true);
  assert.equal(db.task(task.id).on, false);
  assert.deepEqual(db.records("ruleQueue"), []);
});
