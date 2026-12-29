import test from "node:test";
import assert from "node:assert/strict";
import {
  editable,
  exampleWorkflow,
  runSummary,
  requiredExceptions,
  type FlowRun,
} from "../../packages/protocol/src";
import { examplePlan, flowFixture, supply } from "../flow/flow-fixture";

/** 只核对当前报告时间，辅助函数不提供额外例外。 */
function sign(f: ReturnType<typeof flowFixture>, run: FlowRun) {
  return f.call({
    op: "flowSign",
    id: run.id,
    at: run.report!.time,
    by: "本人",
    reason: "检查范围与依据",
    exceptions: [],
  });
}
test("0.7.4 四条已结束试跑不挤出正式待办，进行中试跑另行标明", async (t) => {
  const f = flowFixture(t),
    run = await f.start(await f.preview(examplePlan(["web"])));
  assert.equal(runSummary(run).pending, 3);
  for (let i = 0; i < 4; i++) {
    f.advance(1000);
    const trial = await f.start(
      await f.preview(examplePlan(["web"]), undefined, "C.web"),
    );
    assert.equal(f.db.flowHome().rows[0].id, run.id);
    assert.equal(f.db.flowHome().rows[1].trial, "C.web");
    const end = await supply(trial, f.post);
    assert.equal(end.report?.partial, true);
    assert.equal(runSummary(end).action, undefined);
  }
  const home = f.db.snapshot(true).flowHome!;
  assert.equal(home.total, 5);
  assert.equal(home.waiting, 1);
  assert.equal(home.nodes, 3);
  assert.equal(home.rows[0].action?.node, "B.web");
  assert.equal((await f.call({ op: "flowIndex" })).runs.length, 5);
});
test("0.7.4 到期、手动归档与正式替代按父运行绑定，保留原报告", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web"]);
  plan.limits.minutes = 1;
  const old = await supply(await f.start(await f.preview(plan)), f.post);
  const independent = await f.start(await f.preview(examplePlan(["web"])));
  assert.equal(runSummary(old).action?.title, "签收报告");
  f.advance(61000);
  f.engine.tick();
  f.engine.tick();
  const expired = await f.read(old.id);
  assert.equal(expired.phase, "已超期");
  assert(!expired.steps.some((s) => s.grant));
  assert.equal(expired.report?.body, old.report?.body);
  assert.equal(expired.audit.filter((a) => a.action === "已超期").length, 1);
  await assert.rejects(sign(f, expired), /超期/);
  await assert.rejects(f.retry(old.id, "C.web"), /超期/);
  await f.call({ op: "flowControl", id: old.id, action: "归档" });
  assert.equal(f.db.flowHome().waiting, 1);
  const back = await f.call({
    op: "flowControl",
    id: old.id,
    action: "取消归档",
  });
  assert.equal(back.archived, undefined);
  assert.equal(back.phase, "已超期");
  const preview = await f.preview(editable(old.plan), old.id);
  assert.deepEqual(preview.reuse, []);
  const next = await supply(await f.start(preview), f.post);
  assert.equal((await f.read(old.id)).archived, undefined);
  const signed = await sign(f, next);
  const parent = await f.read(old.id);
  assert.equal(parent.archived?.replacement, signed.id);
  assert.equal(parent.report?.body, old.report?.body);
  await assert.rejects(
    f.call({ op: "flowControl", id: old.id, action: "取消归档" }),
    /替代/,
  );
  assert.deepEqual(
    f.db.flowHome().rows.map((r) => r.id),
    [independent.id],
  );
});
test("0.7.4 暂停和在途举证也检查预算；示例按动作统计，已签例外不遮挡", async (t) => {
  const f = flowFixture(t),
    p = exampleWorkflow();
  p.limits.minutes = 1;
  const a = await f.start(await f.preview(p));
  assert.equal(f.db.flowHome().nodes, 2);
  const b = await f.start(await f.preview({ ...p, version: 1 }));
  await f.call({ op: "flowControl", id: b.id, action: "暂停" });
  assert.equal((await f.read(b.id)).phase, "已暂停");
  f.advance(61000);
  f.engine.tick();
  for (const r of [a, b]) assert.equal((await f.read(r.id)).phase, "已超期");
  const run = await supply(
    await f.start(await f.preview(examplePlan(["web"]))),
    f.post,
    "C.web",
  );
  assert.equal(run.report?.grade, "不通过");
  const bad = requiredExceptions(run).map((n) => n.id);
  assert.deepEqual(bad, ["E"]);
  await assert.rejects(
    f.call({
      op: "flowSign",
      by: "本人",
      reason: "报告不是例外",
      exceptions: [...bad, "F"],
      id: run.id,
      at: run.report!.time,
    }),
    /例外节点/,
  );
  const accepted = await f.call({
    op: "flowSign",
    by: "本人",
    reason: "本人接受本版差异",
    exceptions: bad,
    id: run.id,
    at: run.report!.time,
  });
  assert.equal(accepted.report!.grade, "不通过");
  assert(!runSummary(accepted).action);
  // 非必需分支的历史失败不应使已通过的免签报告重新占位。
  const passed = {
    ...accepted,
    signed: undefined,
    report: { ...accepted.report!, grade: "通过" as const },
  };
  passed.steps[1].state = "受阻";
  assert(!runSummary(passed).action);
});
