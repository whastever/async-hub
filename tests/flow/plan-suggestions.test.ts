import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  builtinAgents,
  localSuggestion,
  readSuggestions,
  reviewSuggestions,
  suggestionPrompt,
  suggestionLines,
  moved,
  layoutOf,
  parseSeed,
  planModes,
  planFromSource,
  proposalBasis,
  requirementGaps,
  removeSteps,
  type TaskSeed,
} from "../../packages/protocol/src";
import { flowFixture, examplePlan, supply } from "./flow-fixture";
import { seedDelivery } from "../engine/iteration-fixture";
test("0.9 B1 模板保留原文映射和独立检查，漏项定位，双端缺口待补，拒绝不落库", async (t) => {
  const f = flowFixture(t);
  const raw = {
    ...parseSeed(
      "示例",
      "目标：验证退款\n约束：不外发\n验收：Web 必填\n验收：H5 必填",
    ),
    id: randomUUID(),
    time: 1,
  };
  await f.engine.handle({ op: "taskSeed", data: raw });
  const seed = f.db.record<TaskSeed>("seed", raw.id)!;
  const release = examplePlan(["web", "h5"]);
  const old = structuredClone(release);
  const [free, multi, dual] = planModes.map((x) =>
    planFromSource(x, release, seed),
  );
  assert.equal(f.db.records("plan").length, 0);
  assert.deepEqual(release, old);
  assert.equal(free.subjects.length, 0);
  assert.equal(multi.nodes.filter((n) => n.kind === "审核").length, 2);
  assert.equal(dual.nodes.filter((n) => n.kind === "单端检查").length, 2);
  for (const p of [free, multi, dual]) {
    assert.deepEqual(requirementGaps(p), []);
    assert.ok(p.nodes.find((n) => n.id === "E")?.deps.includes("proof.R2"));
    assert.match(
      proposalBasis(
        p,
        p.nodes.find((x) => x.id === "proof.R1")!,
      ),
      /原文第 3 行/,
    );
    assert.match(requirementGaps(removeSteps(p, ["proof.R2"]))[0].reason, /R2/);
  }
  const missing = await f.preview(dual);
  assert.ok(missing.issues.some((i) => i.reason.includes("共同业务条件")));
  await assert.rejects(f.start(missing));
  const p = await f.preview(free);
  assert.deepEqual(p.issues, []);
  const ready = await supply(await f.start(p), f.post);
  assert.match(ready.report!.body, /Web 必填/);
  assert.equal(ready.calls, 0);
});
test("0.9 B1 需求自由与双端模板保留绑定，不套用猜测的仓库、MR 与构建权限", async (t) => {
  const f = flowFixture(t),
    { plan, space } = seedDelivery(f.db);
  for (const mode of ["自由编排", "双端一致性"] as const) {
    const x = planFromSource(mode, plan);
    assert.equal(x.space, space.id);
    assert.equal(x.spaceAuth, space.authId);
    assert.ok(x.nodes.every((n) => !n.mr && !n.build && !n.auth));
    assert.ok(x.subjects.every((s) => !s.sha));
    const saved = await f.call({ op: "flowSave", plan: x });
    assert.equal(saved.story, space.number);
  }
  assert.equal(f.db.records("flow").length, 0);
});

test("0.9 B1 建议逐项采纳，拒绝保留手工位移与输入，必需验证、循环和不合法交接受保护", () => {
  const s = {
    ...parseSeed("检查", "目标：退款证据\n验收：场景一\n验收：场景二"),
    id: randomUUID(),
    time: 1,
  };
  const original = planFromSource("自由编排", examplePlan(), s);
  const p = moved(original, "proof.R1", { x: 201, y: 501 });
  p.nodes.find((n) => n.id === "proof.R2")!.input = "本人整理的原文";
  const sample = localSuggestion(p);
  const [add, edit] = readSuggestions(
    JSON.stringify([
      sample,
      {
        op: "edit",
        id: "proof.R2",
        basis: "R2",
        why: "前置证据",
        deps: [sample.id],
      },
    ]),
  );
  const declined = reviewSuggestions(p, [], builtinAgents, []);
  assert.equal(declined.plan, p);
  const view = reviewSuggestions(p, [add, edit], builtinAgents, []);
  assert.deepEqual(view.blockers, []);
  assert.deepEqual(layoutOf(view.plan).get("proof.R1"), { x: 201, y: 501 });
  assert.equal(
    view.plan.nodes.find((x) => x.id === "proof.R2")!.input,
    "本人整理的原文",
  );
  assert.match(suggestionLines(p, edit).join(), /依赖/);
  assert.equal(p.nodes.length, 5);
  const invalid = reviewSuggestions(p, [edit], builtinAgents, []);
  assert.ok(invalid.blockers.some((x) => x.node === "proof.R2"));
  const circular = reviewSuggestions(
    p,
    [{ ...sample, deps: ["proof.R2"], transfers: [] }, edit],
    builtinAgents,
    [],
  );
  assert.match(circular.blockers.map((x) => x.reason).join(), /循环/);
  const mistake = reviewSuggestions(
    p,
    [
      {
        ...sample,
        transfers: [{ from: "proof.R1", field: "facts", type: "是非" }],
      },
    ],
    builtinAgents,
    [],
  );
  assert.match(mistake.blockers.map((x) => x.reason).join(), /类型不匹配/);
  assert.throws(
    () =>
      reviewSuggestions(
        p,
        [{ op: "remove", id: "proof.R1", basis: "R1", why: "建议删除" }],
        builtinAgents,
        [],
      ),
    /必需项/,
  );
  const extra = reviewSuggestions(p, [sample], builtinAgents, []).plan;
  const drop = reviewSuggestions(
    extra,
    [{ op: "remove", why: "撤销参考项", basis: "R1", id: sample.id }],
    builtinAgents,
    [],
  );
  assert.deepEqual(drop.blockers, []);
  assert.ok(!drop.plan.nodes.some((x) => x.id === sample.id));
  assert.throws(
    () =>
      readSuggestions(
        JSON.stringify([{ ...sample, tool: "Jenkins", auth: randomUUID() }]),
      ),
    /格式错误/,
  );
  assert.throws(
    () => readSuggestions(JSON.stringify([sample, sample])),
    /多条建议/,
  );
  p.spaceAuth = randomUUID();
  const request = suggestionPrompt(p, builtinAgents);
  assert.equal(request.includes(p.spaceAuth), false);
  assert.match(request, /本人整理的原文/);
});
