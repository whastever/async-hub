import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../../apps/engine/src/store";
import { deliveryEngine } from "./delivery-fixture";
import { scheduleFixture } from "./schedule-fixture";
import {
  request,
  weekOf,
  moveDay,
  weekBar,
  inScheduleWeek,
} from "../../packages/protocol/src";

/** 演练重启保留独立数据库，所有凭据和需求仅来自本次样本。 */
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-planning-")),
    file = join(dir, "hub.sqlite");
  const db = new Store(file);
  const f = await scheduleFixture(db);
  let engine = f.engine;
  t.after(() => {
    engine.close();
    rmSync(dir, { force: true, recursive: true });
  });
  /** 只读回已保存的排期，无进程缓存。 */
  function restart() {
    engine.close();
    const next = deliveryEngine(new Store(file));
    engine = next.engine;
    return next.call({ op: "workSchedule" });
  }
  return { ...f, restart };
}
test("09a 跨年跨周、周日、闰年和换时日均按本机自然日，拒绝不存在和颠倒的日期", () => {
  assert.equal(weekOf("2027-01-03"), "2026-12-28");
  assert.equal(moveDay("2024-02-28", 1), "2024-02-29");
  assert.equal(moveDay("2026-03-08", 1), "2026-03-09");
  assert.equal(moveDay("2026-11-01", -1), "2026-10-31");
  assert.deepEqual(
    weekBar({ start: "2026-12-26", end: "2027-01-01" }, "2026-12-28"),
    { left: 0, days: 5, previous: true, next: false },
  );
  assert.deepEqual(
    weekBar({ start: "2027-01-03", end: "2027-01-08" }, "2026-12-28"),
    { left: 6, days: 1, previous: false, next: true },
  );
  assert.equal(
    weekBar({ start: "2027-01-04", end: "2027-01-08" }, "2026-12-28"),
    undefined,
  );
  const x = {
    op: "workScheduleSave",
    key: "a".repeat(64),
    expected: "b".repeat(64),
    before: [],
  };
  for (const period of [
    { start: "2026-02-29", end: "2026-03-08" },
    { start: "2026-03-10", end: "2026-03-09" },
  ])
    assert.equal(request.safeParse({ ...x, period }).success, false);
  assert(!request.safeParse({ ...x, period: null, passed: true }).success);
});
test("09a 重复关联去重、无日期 Bug、等待他人的 MR、跨周日期落盘，未改原单与跟进", async (t) => {
  const { db, read, save, ticket, restart } = await setup(t);
  const before = [
    db.checklist(),
    db.records("follow"),
    db.records("workspace"),
    db.records("demand"),
  ];
  const { today, rows } = await read();
  const tickets = rows.filter((r) => r.action === ticket);
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].projects.length, 2);
  assert.equal(tickets[0].queue, "等别人");
  const bug = rows.find((r) => r.category === "Bug")!;
  assert(!bug.due && !bug.period);
  const first = weekOf(today);
  const period = { start: moveDay(first, -1), end: moveDay(first, 3) };
  const view = await save(bug, period, [tickets[0].key]);
  const edited = view.rows.find((r) => r.key === bug.key)!;
  assert(inScheduleWeek(edited, first, moveDay(first, 6)));
  assert.deepEqual(edited.period, period);
  assert.match(edited.risks.join(), /前置待核实/);
  await assert.rejects(save(bug), /已变化/);
  assert.deepEqual(
    [
      db.checklist(),
      db.records("follow"),
      db.records("workspace"),
      db.records("demand"),
    ],
    before,
  );
  assert.doesNotMatch(JSON.stringify(view), /不会传入排期|原始讨论/);
  assert.doesNotMatch(
    JSON.stringify(db.records("schedule")),
    /demo|测试|整理|排期|title|body|通过/,
  );
  const again = await restart();
  assert.deepEqual(
    again.rows.find((r) => r.key === bug.key),
    edited,
  );
});
test("09a 逾期前置、交叠和依赖环，拖动不代替原验收，真实验收释放依赖", async (t) => {
  const { db, read, save, accept } = await setup(t);
  const { today, rows } = await read();
  const first = rows.find((r) => r.title === "整理证据")!,
    second = rows.find((r) => r.title === "交叉复测")!;
  assert.equal(second.dependencies[0], first.key);
  assert.match(second.risks.join(), /前置已延期/);
  assert.match(second.blocked.join(), /前置/);
  await assert.rejects(save(first, first.period, [second.key]), /循环/);
  await assert.rejects(save(second, undefined, [first.key]), /已包含/);
  const old = db.records("demand");
  const v = await save(second, { start: moveDay(today, -1), end: today });
  const now = v.rows.find((r) => r.key === second.key)!;
  assert.deepEqual(db.records("demand"), old);
  assert.deepEqual(now.blocked, second.blocked);
  assert.match(now.risks.join(), /个人排期重叠/);
  await accept();
  const after = await read();
  const prior = after.rows.find((r) => r.key === first.key)!;
  assert.equal(prior.queue, "已通过");
  assert.match(prior.evidence!, /采纳 v1.*通过/);
  assert.doesNotMatch(JSON.stringify(after), /不可出现在排期/);
  const next = after.rows.find((r) => r.key === second.key)!;
  assert.deepEqual(next.blocked, []);
  assert.deepEqual(next.risks, []);
  assert.deepEqual(next.period, now.period);
  await assert.rejects(save(now), /已变化/);
});
test("09a 清除日期、来源变更与消失、停用画布，旧编辑不可覆盖，无失效前置正文", async (t) => {
  const { db, read, save, task, rows: entries, ticket } = await setup(t);
  const view = await read();
  const a = view.rows.find((r) => r.action === ticket)!,
    bug = view.rows.find((r) => r.category === "Bug")!;
  const dated = await save(bug, { start: view.today, end: view.today }, [
    a.key,
  ]);
  const row = dated.rows.find((r) => r.key === bug.key)!;
  const blank = await save(row, undefined, [a.key]);
  assert.equal(blank.rows.find((r) => r.key === row.key)?.period, undefined);
  await assert.rejects(save(bug), /变化/);
  db.replace(
    task.id,
    entries.filter((x) => x.code !== "!21"),
  );
  await assert.rejects(save(a), /变化/);
  db.putRecord("settings", "demandOff", true);
  const masked = await read();
  assert(!masked.rows.some((r) => r.canvas));
  assert(!JSON.stringify(masked).includes("交叉复测"));
  const item = masked.rows.find((r) => r.key === row.key)!;
  assert.match(item.risks.join(), /不可用/);
  assert.deepEqual(
    (await save(item, undefined, [])).rows.find((r) => r.key === row.key)
      ?.risks,
    [],
  );
});
