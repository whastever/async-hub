import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSeed,
  applySeed,
  releasePlan,
  setRequirement,
  requirementGaps,
  removeSteps,
  editable,
  documentText,
  briefPrompt,
  redact,
  seedLimits,
  seedSections,
  seedWarnings,
  seedRequirements,
  reviseSeed,
  type TaskSeed,
} from "../../packages/protocol/src";
import { examplePlan, supply, flowFixture } from "./flow-fixture";

/** 同一个验收词可以重复。后续清单行的真实位置用于报告溯源。 */
function sample() {
  return {
    id: randomUUID(),
    time: 1,
    ...parseSeed(
      "默认",
      "目标：验证退款\n范围：Web、H5\n约束：不能写远端\n验收：Web 必填\n验收：H5 必填",
    ),
  };
}
test("0.7.2 重复标题、同义词、原文行号、空段和未识别段", () => {
  const seed = sample();
  assert.equal(seed.scope, "Web、H5");
  assert.equal(seed.constraints, "不能写远端");
  assert.equal(seed.criteria, "Web 必填\nH5 必填");
  assert.deepEqual(
    seedRequirements(seed).map((r) => r.origin),
    [4, 5],
  );
  assert.deepEqual(seedWarnings(seed), []);
  const another = {
    ...seed,
    ...parseSeed(
      "目标保底",
      "说明待核\n## 范围\n前台\n**限制**：不能发布\n约束：只读\n材料：\n【验收条件】\n- [ ] 字段 #1\n2. 字段 #1\n验收标准：版本 *2*\n## 其他\n密码：test",
    ),
  };
  assert.equal(another.goal, "目标保底");
  assert.equal(another.constraints, "不能发布\n只读");
  assert.deepEqual(
    seedRequirements(another).map((r) => [r.text, r.origin]),
    [
      ["字段 #1", 8],
      ["字段 #1", 9],
      ["版本 *2*", 10],
    ],
  );
  assert.equal(seedSections(another.original)[0].line, 1);
  assert.deepEqual(seedWarnings(another), [
    "原文第 1 行起未归类",
    "原文第 6 行的材料为空",
    "原文第 11 行起未归类",
  ]);
  assert(!another.original.includes("test"));
  const data = "密钥：演示值\n密码：\n验收：保留";
  assert.match(redact(data), /验收：保留/);
  assert(
    !briefPrompt("日报", [{ label: "样例", text: data }]).includes("演示值"),
  );
  assert(
    !documentText({ title: "测试", text: data, sections: [] }).includes(
      "演示值",
    ),
  );
});
test("0.7.2 超长和总容量分别提示，不限制草稿原容量", async (t) => {
  const { db, engine } = flowFixture(t);
  const seed = sample();
  for (const k of [
    "goal",
    "scope",
    "constraints",
    "inputs",
    "output",
    "criteria",
  ] as const) {
    assert.deepEqual(seedLimits({ ...seed, [k]: "字".repeat(4000) }), []);
    assert.match(seedLimits({ ...seed, [k]: "字".repeat(4001) })[0], /4001/);
  }
  assert.match(
    seedLimits({ ...seed, criteria: "x\n".repeat(100) }, 85)[0],
    /185/,
  );
  const criteria = "甲".repeat(4000) + "这是需要完整保留的尾句呀";
  await engine.handle({ op: "taskSeed", data: { ...seed, criteria } });
  const saved = db.record<TaskSeed>("seed", seed.id)!;
  assert.equal(saved.criteria.length, 4012);
  assert.equal(saved.criteria, criteria);
  assert.match(seedLimits(saved)[0], /4012/);
});
test("0.7.2 草稿增改顺序沿用稳定编号，旧版静态读取不回写", async (t) => {
  const { db, engine } = flowFixture(t),
    s = sample();
  db.putRecord("seed", s.id, s);
  await engine.handle({ op: "taskSeeds" });
  assert.deepEqual(db.record("seed", s.id), s);
  await engine.handle({
    op: "taskSeed",
    data: {
      ...s,
      criteria: "H5 必填\n新的条件\nWeb 必填",
      original: "尝试覆盖",
    },
  });
  const saved = db.record<TaskSeed>("seed", s.id)!;
  assert.equal(saved.original, s.original);
  assert.deepEqual(saved.ids, [2, 3, 1]);
  await assert.rejects(engine.handle({ op: "taskSeed", data: s }), /已更新/);
  const next = reviseSeed({ ...s, criteria: "新的条件\n手工改写" }, saved);
  assert.deepEqual(next.ids, [3, 4]);
  assert.equal(next.revision, 2);
});

test("1.0 逐条读取刚保存的草稿，其他版本和已删除内容不带入", async (t) => {
  const { engine, db } = flowFixture(t);
  const mine = sample(),
    other = sample();
  await engine.handle({ op: "taskSeed", data: mine });
  await engine.handle({ op: "taskSeed", data: other });
  const latest = db.record<TaskSeed>("seed", mine.id)!;
  await engine.handle({
    op: "taskSeed",
    data: { ...latest, criteria: "验".repeat(4001) },
  });
  assert.deepEqual(await engine.handle({ op: "taskSeeds", id: mine.id }), [
    db.record("seed", mine.id),
  ]);
  assert.equal(
    ((await engine.handle({ op: "taskSeeds" })) as TaskSeed[]).length,
    2,
  );
  await engine.handle({ op: "seedRemove", id: mine.id });
  assert.deepEqual(await engine.handle({ op: "taskSeeds", id: mine.id }), []);
  assert.deepEqual(await engine.handle({ op: "taskSeeds" }), [
    db.record("seed", other.id),
  ]);
});
test("0.7.2 草稿逐条生成可验证条件，报告保留来源和目标", async (t) => {
  const f = flowFixture(t),
    s = sample();
  await f.engine.handle({ op: "taskSeed", data: s });
  const seed = f.db.record<TaskSeed>("seed", s.id)!;
  const plan = applySeed(examplePlan(["web", "h5"]), seed);
  assert.equal(plan.nodes.length, 10);
  assert.equal(plan.seedTrace?.constraints, "不能写远端");
  for (const n of plan.nodes.filter((n) => n.kind === "补充验证"))
    n.subject = n.id === "proof.R1" ? "web" : "h5";
  const preview = await f.preview(plan);
  assert.deepEqual(preview.issues, []);
  const run = await supply(await f.start(preview), f.post);
  assert.equal(run.report?.grade, "通过", run.report?.why.join());
  assert.match(run.report!.body, /R1 · 原文第 4 行 · Web 必填/);
  assert.match(run.report!.body, /R2 · 原文第 5 行 · H5 必填/);
  assert.match(run.report!.body, /不能写远端/);
  const old = editable(run.plan);
  const damaged = removeSteps(old, ["proof.R1"]);
  damaged.criteria = damaged.criteria.filter((c) => c.id !== "R1");
  const invalid = await f.preview(damaged);
  assert(invalid.issues.some((i) => i.reason.includes("R1")));
  await assert.rejects(f.start(invalid));
  assert.match((await f.read(run.id)).report!.body, /Web 必填/);
  const plan2 = await f.call({ op: "flowPlan", id: plan.id });
  const replaced = editable(plan2);
  replaced.seedTrace!.items.shift();
  await assert.rejects(f.call({ op: "flowSave", plan: replaced }), /不能覆盖/);
});
test("0.7.2 本版排除需要依据，撤销排除必须重新纳入组合", async (t) => {
  const f = flowFixture(t),
    s = sample();
  await f.engine.handle({ op: "taskSeed", data: s });
  const p = applySeed(examplePlan(), f.db.record<TaskSeed>("seed", s.id)!);
  const empty = setRequirement(p, "R2", "");
  assert.match(requirementGaps(empty)[0].reason, /排除依据/);
  const excluded = setRequirement(p, "R2", "本次只验 Web，H5 在第二期验收");
  const back = setRequirement(excluded, "R2");
  assert.deepEqual(requirementGaps(back), []);
  assert(
    back.nodes.find((n) => n.kind === "组合验收")?.deps.includes("proof.R2"),
  );
  const report = (
    await supply(await f.start(await f.preview(excluded)), f.post)
  ).report!;
  assert.match(report.body, /本版排除 · 本次只验 Web/);
  assert(report.warnings.some((x) => x.includes("R2")));
});
test("0.7.2 新计划不能伪造来源或以模型结论替代人工证据，长度不截断", async (t) => {
  const f = flowFixture(t),
    s = sample();
  await f.engine.handle({ op: "taskSeed", data: s });
  const p = applySeed(examplePlan(), f.db.record<TaskSeed>("seed", s.id)!);
  p.nodes.find((n) => n.id === "proof.R2")!.tool = "模型";
  assert.match(requirementGaps(p)[0].reason, /R2/);
  p.seedTrace!.items.pop();
  await assert.rejects(f.call({ op: "flowSave", plan: p }), /清单不完整/);
  const manual = {
    ...s,
    original: undefined,
    criteria: "字".repeat(3999) + "尾",
  };
  assert.equal(
    releasePlan([], manual).nodes.find((n) => n.id === "proof.R1")?.check,
    manual.criteria,
  );
  assert.throws(
    () => releasePlan([], { ...manual, criteria: manual.criteria + "!" }),
    /4001/,
  );
  assert.throws(
    () => releasePlan([], { ...manual, criteria: "一条\n".repeat(97) }),
    /101/,
  );
  assert.throws(
    () => releasePlan([], { ...s, criteria: "新的内容" }),
    /处理说明/,
  );
});
