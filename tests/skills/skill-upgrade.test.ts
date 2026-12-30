import test from "node:test";
import assert from "node:assert/strict";
import {
  builtinSkills,
  inspectGuide,
  skillPaths,
  refOf,
} from "../../packages/protocol/src";
import { flowFixture, examplePlan } from "../flow/flow-fixture";

test("0.9 B2 技能对照显示共享前置、循环、缺失、停用与逐项原词来源，不替代规则", async (t) => {
  const f = flowFixture(t),
    [e, r, b] = builtinSkills,
    tree = { ...b, id: "all", name: "交付", needs: [refOf(r), refOf(b)] };
  const paths = skillPaths([...builtinSkills, tree], [tree]);
  assert.deepEqual(paths, [
    "交付 v1 → MR 评审 v1 → 证据核对 v1",
    "交付 v1 → 构建排障 v1 → 证据核对 v1 → 已展开",
  ]);
  const loop = { ...tree, needs: [refOf(tree), { id: "lost", version: 1 }] };
  assert.match(skillPaths([loop], [loop]).join(), /循环.*缺失 lost@1/);
  const before = inspectGuide(builtinSkills, r, "GitLab", "证据出处、讨论数量");
  assert.deepEqual(
    before.checks.map((x) => x.found),
    [["证据核对 v1"], []],
  );
  const draft = { ...r, version: 2, instructions: "展示讨论数量" };
  const view = inspectGuide(
    [{ ...e, disabled: true }, r],
    draft,
    "禅道",
    "证据出处、讨论数量",
  );
  assert.match(view.errors.join(), /不适用/);
  assert.match(view.errors.join(), /已停用/);
  assert.deepEqual(view.checks[1].found, ["MR 评审 v2"]);
  for (const [task, sample, grade] of [
    ["审核", "阻塞", "不通过"],
    ["构建", "缺证", "待验证"],
    ["组合验收", "阻塞", "不通过"],
  ] as const) {
    const x = await f.call({ op: "flowSkillTrial", task, sample });
    assert.equal(x.result.grade, grade);
  }
  assert.equal(f.db.records("skill").length, 0);
  assert.equal(f.db.records("flow").length, 0);
});

/** 用旧的一次执行和两份计划检查升级只写明确选择的最新对象。 */
async function setup(f: ReturnType<typeof flowFixture>) {
  const old = builtinSkills[1],
    source = refOf(old);
  const plan = examplePlan(["web"]);
  plan.nodes[1].skills = [source];
  plan.nodes[1].verify = "本人";
  const original = await f.start(await f.preview(plan));
  const other = await f.call({
    op: "flowSave",
    plan: { ...plan, id: crypto.randomUUID(), name: "不升级" },
  });
  const next = await f.call({
    op: "flowSkillSave",
    data: { ...old, instructions: "检查发布说明和讨论数量" },
  });
  const check = () => f.call({ op: "flowSkillImpact", source });
  const view = await check();
  const submit = {
    op: "flowSkillUpgrade" as const,
    source,
    fingerprint: view.fingerprint,
    roles: ["reviewer"],
    plans: [plan.id],
  };
  return { plan, next, original, other, source, check, view, submit };
}
test("0.9 B2 反向引用逐项升级，只保存勾选计划和角色，撤销选择、未知对象和重复提交不生效", async (t) => {
  const f = flowFixture(t),
    { plan, next, original, other, view, submit } = await setup(f);
  const ref = view.plans.find((x) => x.id === plan.id)!;
  assert.equal(ref.error, undefined);
  assert.deepEqual(ref.requires, ["reviewer"]);
  assert.equal(view.plans.length, 2);
  assert.ok(view.roles.some((x) => x.id === "analyst"));
  await assert.rejects(f.call({ ...submit, roles: [] }), /明确勾选/);
  await assert.rejects(
    f.call({ ...submit, plans: [plan.id, crypto.randomUUID()] }),
    /不能批量/,
  );
  assert.equal(
    (await f.call({ op: "flowAgentRead", id: "reviewer" })).revision,
    undefined,
  );
  assert.equal((await f.call({ op: "flowPlan", id: plan.id })).version, 1);
  assert.deepEqual(await f.call(submit), { roles: 1, plans: 1 });
  assert.equal(
    (await f.call({ op: "flowAgentRead", id: "reviewer" })).revision,
    2,
  );
  assert.equal(
    (await f.call({ op: "flowAgentRead", id: "reviewer", revision: 1 }))
      .skills![0].version,
    1,
  );
  const p = await f.call({ op: "flowPlan", id: plan.id });
  assert.equal(p.version, 2);
  assert.equal(p.skillBook?.at(-1)?.instructions, next.instructions);
  assert.equal((await f.call({ op: "flowPlan", id: other.id })).version, 1);
  assert.equal(
    (await f.call({ op: "flowPreview", id: plan.id, version: 2 })).issues
      .length,
    0,
  );
  assert.equal((await f.read(original.id)).plan.skillBook?.at(-1)?.version, 1);
  assert.equal(
    (await f.call({ op: "flowPlan", id: plan.id, version: 1 })).skillBook?.at(
      -1,
    )?.version,
    1,
  );
  await assert.rejects(f.call(submit), /范围已变化/);
  assert.equal(f.db.records("flow").length, 1);
});
test("0.9 B2 依赖间接引用、停用与预览后角色变化不能批量带入", async (t) => {
  const f = flowFixture(t),
    { check, submit } = await setup(f);
  const a = await f.call({ op: "flowAgentRead", id: "reviewer" });
  await f.call({ op: "flowAgent", agent: { ...a, tools: ["人工举证"] } });
  await assert.rejects(f.call(submit), /范围已变化/);
  assert.match((await check()).plans[0].error ?? "", /另行修改/);
  const guide = builtinSkills[0];
  await f.call({
    op: "flowSkillSave",
    data: { ...guide, description: "依据" },
  });
  const indirect = await f.call({
    op: "flowSkillImpact",
    source: refOf(guide),
  });
  assert.ok(
    indirect.mentions.some((s) => s.includes("MR 评审 v1 → 证据核对 v1")),
  );
  assert.match(indirect.plans[0].error ?? "", /前置/);
  await f.call({ op: "flowSkillToggle", id: "review", disabled: true });
  assert.match((await check()).plans[0].error ?? "", /停用/);
});

test("09c 升级对照检查间接适用范围，预览后停用子技能必须整组取消", async (t) => {
  const f = flowFixture(t),
    { submit, view, check, plan, next } = await setup(f);
  assert.equal(view.comparison.textChanged, true);
  assert.match(view.comparison.dependencies.join(), /evidence@1/);
  await f.call({ op: "flowSkillToggle", id: "evidence", disabled: true });
  await assert.rejects(f.call(submit), /范围已变化/);
  const invalid = await check();
  assert.match(invalid.comparison.errors.join(), /证据核对.*停用/);
  assert.ok(
    invalid.roles.every((r) => r.error) && invalid.plans.every((p) => p.error),
  );
  assert.equal((await f.call({ op: "flowPlan", id: plan.id })).version, 1);
  await f.call({ op: "flowSkillToggle", id: "evidence", disabled: false });
  await f.call({
    op: "flowSkillSave",
    data: { ...next, needs: [], tools: ["模型", "Jenkins"] },
  });
  const newer = await check();
  assert.deepEqual(newer.comparison.added, ["Jenkins"]);
  assert.ok(newer.comparison.removed.includes("GitLab"));
  assert.match(newer.comparison.removedNeeds.join(), /evidence@1/);
});
