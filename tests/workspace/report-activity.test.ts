import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendReport, stepOf, briefDraft } from "../../packages/protocol/src";
import { facts, dailyDraft, handleBrief } from "../../apps/engine/src/brief/brief";
import { flowFixture, supply, examplePlan } from "../flow/flow-fixture";
import { seedDelivery } from "../engine/iteration-fixture";
import { saveFollow } from "../../apps/engine/src/automation/reminders";
test("0.8 A5 本人举证、复核和驳回按实际发生计，系统另列，试跑和原始备注不入报", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web"]);
  plan.nodes[1].verify = "本人";
  const r = await f.start(await f.preview(plan));
  f.advance(120000);
  const ready = await supply(r, f.post);
  const reviewed = await f.call({
    op: "flowReview",
    id: r.id,
    node: "B.web",
    epoch: stepOf(ready, "B.web").epoch,
    reviewer: "本人",
    decision: "通过",
    reason: "原始审批文本",
  });
  const rejected = await f.call({
    op: "flowStep",
    id: r.id,
    node: "C.web",
    epoch: stepOf(reviewed, "C.web").epoch,
    action: "驳回",
    reason: "原始审批文本",
  });
  const retried = await f.retry(rejected.id, "C.web");
  await supply(retried, f.post);
  const trial = await f.start(
    await f.preview(examplePlan(["web"]), undefined, "C.web"),
  );
  await supply(trial, f.post);
  const query = {
    kind: "日报" as const,
    from: r.started,
    to: r.started + 150000,
  };
  const report = await facts(f.db, query);
  const person = report.items.filter((x) => x.owner === "本人");
  assert.ok(person.some((x) => x.label.includes("独立复核")));
  assert.equal(person.filter((x) => x.label.includes("驳回")).length, 1);
  assert.ok(person.every((x) => x.source?.id === r.id));
  assert.ok(report.items.some((x) => x.owner === "系统"));
  assert.doesNotMatch(JSON.stringify(report), /原始审批文本/);
  assert.equal(
    (await facts(f.db, { ...query, to: r.started + 1 })).items.filter(
      (x) => x.owner === "本人",
    ).length,
    0,
  );
  const stats = (await facts(f.db, { ...query, kind: "研发统计" })).stats!;
  assert.match(
    stats.find((x) => x.name === "平均补证等待")!.value,
    /1\.5 分钟/,
  );
  assert.match(stats.find((x) => x.name === "重查与失效")!.hint, /重跑/);
  assert.equal(
    stats.find((x) => x.name === "本人处理")!.value,
    String(person.length),
  );
});
test("0.8 A5 同一 MR 反复跟进只计一次，定时草稿不主动认领，选择、保存、重开和追加保留本人修改", async (t) => {
  const f = flowFixture(t),
    { space, plan } = seedDelivery(f.db);
  const r = await f.start(await f.preview(plan));
  const ready = await supply(r, f.post);
  await f.call({
    op: "flowSign",
    id: ready.id,
    at: ready.report!.time,
    by: "测试",
    reason: "核对",
    exceptions: [],
  });
  const item = f.db.checklist().find((x) => x.code === "!21")!;
  for (const note of ["原始处理文本", "已修改的原始处理文本"])
    saveFollow(f.db, item, { status: "已跟进", note }, r.started);
  const query = {
    kind: "日报" as const,
    space: space.id,
    from: r.started,
    to: r.started + 10,
  };
  const report = await facts(f.db, query);
  const chosen = report.items.filter((x) => x.owner === "本人");
  assert.equal(chosen.filter((x) => x.label.includes("跟进")).length, 1);
  assert.equal(chosen.filter((x) => x.label.includes("签收")).length, 1);
  assert.doesNotMatch(JSON.stringify(chosen), /原始处理文本/);
  const other = randomUUID();
  f.db.putRecord("workspace", other, { ...space, id: other });
  assert.equal(
    (await facts(f.db, { ...query, space: other })).items.filter((x) => x.owner)
      .length,
    0,
  );
  const rule = randomUUID();
  const draft = await dailyDraft(f.db, r.started, rule, space.id);
  assert.doesNotMatch(draft.text, /本人 ·|系统 ·/);
  const updated = briefDraft.parse({
    ...draft,
    ...appendReport(draft, query, chosen, [], "已确认会议"),
  });
  assert.match(updated.text, /本人 · 签收/);
  assert.doesNotMatch(updated.text, /系统 ·/);
  updated.text = "手改\n" + updated.text;
  await handleBrief(
    f.db,
    { op: "briefSave", data: updated },
    r.started + 1,
    () => {},
  );
  const saved = f.db.record<typeof updated>("brief", updated.id)!;
  assert.equal(appendReport(saved, query, chosen, [], ""), undefined);
  assert.match(saved.text, /手改/);
  assert.equal(
    saved.sources.filter((x) => x.kind === "运行" && x.key === undefined)
      .length,
    1,
  );
});
