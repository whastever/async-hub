import { coverageOf } from "../../apps/engine/src/demand/demand-coverage";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DemandBoard } from "../../packages/protocol/src";
import { addNode, inspectDemand } from "../../apps/engine/src/demand/demand-graph";
import {
  advanceAttempt,
  artifactState,
  transitionDemand,
  demandStates,
  type NodeFacts,
} from "../../apps/engine/src/demand/demand-state";

/** 模拟已采纳的任务树，所有事实都由内存替身提供。 */
function sample() {
  const b: DemandBoard = {
    id: randomUUID(),
    revision: 1,
    main: 1,
    original: "目标",
    nodes: [],
    rooms: [],
    marks: [],
  };
  const root = addNode(b, "根", undefined, b.id);
  root.goal = b.original;
  const p = addNode(b, "P", b.id),
    c = addNode(b, "C", p.id),
    x = addNode(b, "X", b.id);
  const facts = new Map<string, NodeFacts>(
    b.nodes.map((n) => [n.id, { revision: 1, accepted: true }]),
  );
  const ok: NodeFacts = {
    revision: 1,
    accepted: true,
    attempt: "结束",
    output: 1,
    verified: 1,
    result: "通过",
  };
  return { b, p, c, x, facts, ok };
}
test("T6.17 分别无环的归属和依赖组合后互等，精确指出阻塞边", () => {
  const { b, p, c, x } = sample();
  p.sign = true;
  c.deps = [x.id];
  x.deps = [p.id];
  assert.throws(
    () => inspectDemand(b),
    /依赖环.*P.*签收.*必需子项 C.*前置 X.*前置 P|依赖环.*P.*必需子项 C.*前置 X.*前置 P.*签收/,
  );
  x.deps = [];
  inspectDemand(b);
});
test("T6.17 独立验证等待指定产出版本，签收与改版分别控制下游", () => {
  const { b, p, c, x, facts, ok } = sample();
  p.sign = true;
  c.verify = { node: p.id, version: 1 };
  x.deps = [p.id];
  inspectDemand(b);
  const read = () => demandStates(b, facts);
  assert.equal(read().get(c.id)?.ready, false);
  assert.equal(read().get(p.id)?.ready, true);
  facts.set(p.id, { ...ok, result: undefined, verified: undefined });
  assert.equal(read().get(c.id)?.ready, true);
  facts.set(c.id, ok);
  assert.equal(read().get(p.id)?.passed, false);
  facts.set(p.id, ok);
  assert.equal(read().get(p.id)?.review, "待签收");
  assert.equal(read().get(x.id)?.ready, false);
  facts.set(p.id, { ...ok, signed: 1 });
  assert.equal(read().get(x.id)?.ready, true);
  facts.set(p.id, { ...ok, signed: 1, output: 2 });
  assert.equal(read().get(x.id)?.ready, false);
  assert.equal(read().get(c.id)?.passed, false);
  assert.equal(read().get(p.id)?.review, "需重验");
  c.deps = [p.id];
  assert.throws(() => inspectDemand(b), /依赖环/);
});
test("T6.17 新增必需项、跳过、硬失败、取消和未知结果均不能替代通过", () => {
  const { b, p, c, facts, ok } = sample();
  facts.set(p.id, ok);
  for (const change of [
    { skipped: true },
    { cancelled: true },
    { result: "不通过" as const },
    { result: "缺证" as const },
    { attempt: "待核实" as const },
    { revision: 2 },
  ]) {
    facts.set(c.id, { ...ok, ...change });
    const state = demandStates(b, facts);
    assert.equal(state.get(p.id)?.stage, "等待子任务");
    assert.equal(state.get(c.id)?.passed, false);
  }
  facts.set(c.id, ok);
  assert.equal(demandStates(b, facts).get(p.id)?.passed, true);
  facts.set(p.id, { accepted: true, revision: 1 });
  assert.equal(demandStates(b, facts).get(p.id)?.stage, "待开始");
  assert.equal(facts.get(p.id)?.attempt, undefined);
});
test("T6.17 条件未决先阻塞，互斥路径分别检查，条件命中后重算循环", () => {
  const { b, p, c, x, facts, ok } = sample();
  c.when = { from: x.id, grade: "通过" };
  c.deps = [x.id, p.id];
  const y = addNode(b, "Y", p.id);
  y.required = false;
  y.deps = [x.id];
  y.when = { from: x.id, grade: "不通过" };
  facts.set(y.id, { accepted: true, revision: 1 });
  assert.ok(inspectDemand(b).some((i) => i.includes("条件待定")));
  assert.equal(demandStates(b, facts).get(c.id)?.ready, false);
  facts.set(x.id, { ...ok, result: "不通过" });
  const state = demandStates(b, facts);
  assert.equal(state.get(y.id)?.ready, true);
  assert.equal(state.get(c.id)?.ready, false);
  facts.set(x.id, ok);
  assert.throws(() => demandStates(b, facts), /依赖环/);
});

test("T6.17 未知执行须核账，验收不能跨成果版本，归档与重开不能继承签收", () => {
  const { ok } = sample();
  assert.equal(advanceAttempt("运行", "待核实"), "待核实");
  assert.throws(() => advanceAttempt("待核实", "结束"));
  assert.throws(() => advanceAttempt("待核实", "运行", true));
  assert.equal(advanceAttempt("待核实", "结束", true), "结束");
  assert.throws(() => advanceAttempt("结束", "排队"));
  assert.equal(artifactState(1, ok), "已验证");
  assert.equal(artifactState(2, { ...ok, output: 2 }), "待验证");
  const pending = transitionDemand(
    { phase: "推进中", version: 1 },
    "准备交付",
    true,
  );
  assert.throws(() => transitionDemand(pending, "交付"));
  assert.equal(
    transitionDemand(transitionDemand(pending, "暂停"), "恢复").phase,
    "推进中",
  );
  const v1 = transitionDemand(pending, "交付", true);
  assert.throws(() =>
    transitionDemand(transitionDemand(v1, "归档"), "重新打开"),
  );
  assert.deepEqual(transitionDemand(v1, "重新打开"), {
    phase: "推进中",
    version: 2,
  });
  assert.equal(v1.phase, "已交付");
});

test("T6.22 四条要求只拆三条，即使 3/3 仍拒交付，补齐后复核证据和签收", () => {
  const { b, p, c, x, facts, ok } = sample();
  const y = addNode(b, "Y", b.id);
  b.requirements = ["A", "B", "C", "D"].map((id) => ({ id, title: id, required: true }));
  c.requirements = ["A"];
  x.requirements = ["B"];
  y.requirements = ["C"];
  for (const n of b.nodes) {
    n.check = "可核对";
    facts.set(n.id, { ...ok, evidence: ["E-" + n.id] });
  }
  const report = coverageOf(b, facts);
  assert.deepEqual([report.completed, report.total], [3, 3]);
  assert.deepEqual(report.gaps, ["D · 未覆盖"]);
  assert(!report.releasable);
  y.requirements.push("D");
  assert(coverageOf(b, facts).releasable);
  p.required = false;
  assert.equal(coverageOf(b, facts).rows[0].state, "未覆盖");
  p.required = true;
  x.sign = true;
  assert(!coverageOf(b, facts).releasable);
  facts.get(x.id)!.signed = 1;
  assert(coverageOf(b, facts).releasable);
  facts.get(y.id)!.evidence = [];
  assert(!coverageOf(b, facts).releasable);
});
