import { test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import {
  appendTask,
  freePlan,
  exampleWorkflow,
  insertFragment,
  detachFragment,
  bindingIssues,
  operationOf,
  copyFresh,
  dependency,
  moved,
  progress,
  skippedBy,
  layoutOf,
  lineage,
  decompose,
  mergeTasks,
  dropTask,
  stepOf,
  builtinAgents,
  inspectPlan,
  resolveSkills,
  skillFit,
  matchesFor,
  refOf,
  builtinSkills,
  editable,
  parseSkillFile,
  request,
  flowPlan,
  planChanges,
  agentSkillIssues,
  type FlowSkill,
  type FlowPlan,
} from "../../packages/protocol/src";
import {
  fit,
  zoom,
  route,
  world,
} from "../../apps/desktop/src/renderer/flow/flow-routes";
import { examplePlan, flowFixture } from "./flow-fixture";

/** 独立目标无需仓库与产品，仍以明确目标和节点证据为准。 */
function blank(): FlowPlan {
  return { ...freePlan(), goal: "核对本次交付范围" };
}
const proof = {
  citation: "验收记录",
  facts: "逐项核对一致",
  manual: "通过" as const,
};
const need = { id: "evidence", version: 1 };
/** 一份自定义技能只依赖证据核对，其他说明不进入计划。 */
function guide(): FlowSkill {
  return {
    id: randomUUID(),
    version: 0,
    name: "检查交付",
    description: "查看交付范围",
    instructions: "核对交付日期与清单",
    tools: ["人工举证", "模型"],
    needs: [need],
  };
}
test("画布 示例每次独立生成，两个手工分支交接四个字段，汇总通过不覆盖上游失败", async (t) => {
  const f = flowFixture(t);
  const plan = exampleWorkflow();
  assert.notEqual(exampleWorkflow().id, plan.id);
  const [a, b, c] = plan.nodes.filter((n) => n.kind === "补充验证");
  assert.deepEqual(c.deps, [a.id, b.id]);
  const view = await f.preview(plan);
  assert.deepEqual(view.issues, []);
  assert.ok(
    view.permissions.every(
      (p) => p.tool === "人工举证" || p.tool === "本机规则",
    ),
  );
  assert.equal(view.calls, 0);
  const run = await f.start(view);
  /** 通过当前节点的本人复核，已有的失败仍然保留。 */
  async function prove(id: string, ok: boolean) {
    const evidence = await f.post(run.id, id, {
      ...proof,
      manual: ok ? "通过" : "不通过",
      facts: ok ? "材料一致" : "评审未完成",
    });
    const step = stepOf(evidence, id);
    assert.equal(step.state, "待复核");
    return f.call({
      op: "flowReview",
      id: run.id,
      node: id,
      epoch: step.epoch,
      reviewer: "本人",
      decision: ok ? "通过" : "不通过",
      reason: "已核实证据和结论",
    });
  }
  assert.equal(stepOf(await prove(a.id, false), c.id).state, "等待依赖");
  const after = await prove(b.id, true);
  assert.deepEqual(
    stepOf(after, c.id).received?.map((x) => x.value),
    ["评审未完成", "不通过", "材料一致", "通过"],
  );
  const done = await prove(c.id, true);
  assert.equal(progress(done).percent, 100);
  assert.equal(done.report?.grade, "不通过");
  assert.match(done.report!.why.join(), /核对评审/);
});
test("画布 连线、断开、方向与上下游，断开同时撤销条件及字段映射", () => {
  const left = appendTask(blank(), "补充验证");
  const right = appendTask(left.plan, "补充验证");
  const a = left.node.id,
    b = right.node.id;
  const p = dependency(right.plan, a, b, true);
  assert.throws(() => dependency(p, b, a, true), /循环/);
  assert.throws(() => dependency(p, a, a, true), /自己/);
  assert.throws(() => dependency(p, a, b, true), /已存在/);
  assert.throws(() => dependency(p, "E", "F", false), /不可移除/);
  assert.throws(() => dependency(p, "F", b, true), /报告/);
  assert.deepEqual([...lineage(p, a).after].sort(), [b, "E", "F"].sort());
  assert.ok(lineage(p, b).before.has(a));
  const n = p.nodes.find((n) => n.id === b)!;
  n.when = { from: a, grade: "通过" };
  n.transfers = [
    { from: a, field: "facts", type: "文字" },
    { from: "A", field: "grade", type: "文字" },
  ];
  const after = dependency(p, a, b, false).nodes.find((n) => n.id === b)!;
  assert.equal(after.when, undefined);
  assert.deepEqual(after.transfers, [
    { from: "A", field: "grade", type: "文字" },
  ]);
  assert.equal(n.transfers.length, 2);
});
test("画布 串行分解、并行分解与合并保留依赖，空计划和悬空任务不能运行", () => {
  assert.ok(
    inspectPlan(blank(), builtinAgents).some((x) =>
      x.reason.includes("必需任务"),
    ),
  );
  const serial = decompose(blank(), "核对接口\n\n完成记录", true);
  const [one, two] = serial.plan.nodes.filter((n) => n.kind === "补充验证");
  assert.deepEqual(two.deps, [one.id]);
  assert.throws(() => mergeTasks(serial.plan, one, two), /独立/);
  assert.deepEqual(inspectPlan(serial.plan, builtinAgents), []);
  const base = decompose(blank(), "核对页面\n检查接口", false);
  const [a, b] = base.plan.nodes.filter((n) => n.kind === "补充验证");
  const downstream = appendTask(base.plan, "补充验证", { from: b });
  downstream.node.transfers = [{ from: b.id, field: "grade", type: "文字" }];
  const joined = mergeTasks(downstream.plan, a, b);
  assert.deepEqual(
    joined.nodes.find((x) => x.id === downstream.node.id)?.deps,
    [a.id],
  );
  assert.equal(
    joined.nodes.find((x) => x.id === downstream.node.id)?.transfers?.[0].from,
    a.id,
  );
  assert.deepEqual(inspectPlan(joined, builtinAgents), []);
  assert.ok(
    inspectPlan(dependency(base.plan, a.id, "E", false), builtinAgents).some(
      (x) => x.node === a.id && x.reason.includes("未进入"),
    ),
  );
  assert.deepEqual(inspectPlan(dropTask(base.plan, a), builtinAgents), []);
  assert.throws(() => appendTask(examplePlan(), "审核"), /目标与范围/);
});
test("画布 节点坐标独立保存，重排不污染执行依赖或复用期限", async (t) => {
  const f = flowFixture(t),
    base = decompose(blank(), "收集\n校验", true).plan;
  const n = base.nodes[1];
  const points = layoutOf(base);
  const next = moved(base, n.id, { x: -30, y: 200 });
  assert.deepEqual(layoutOf(next).get(n.id), { x: -30, y: 200 });
  assert.deepEqual(layoutOf(next, true), points);
  assert.deepEqual(base.nodes, next.nodes);
  assert.ok(
    !flowPlan.safeParse({ ...next, layout: [{ x: Infinity, y: 2, id: n.id }] })
      .success,
  );
  const start = await f.start(await f.preview(next));
  const saved = await f.call({ op: "flowPlan", id: base.id });
  assert.deepEqual(layoutOf(saved).get(n.id), { x: -30, y: 200 });
  const updated = await f.post(start.id, n.id, proof);
  const done = await f.post(start.id, base.nodes[2].id, proof);
  assert.equal(progress(updated).done, 2);
  assert.equal(progress(done).percent, 100);
  assert.equal(done.report?.grade, "通过");
  const view = await f.preview(
    moved(editable(saved), n.id, { x: 80, y: 144 }),
    done.id,
  );
  assert.deepEqual(view.reuse, [n.id, base.nodes[2].id]);
  const copy = await f.call({ op: "flowCopy", id: start.id });
  assert.ok(copy.free && !copy.goal);
  assert.deepEqual(layoutOf(copy).get(copy.nodes[1].id), { x: -30, y: 200 });
});
test("画布 后续任务只取得映射字段，重跑上游清除派生结果，不动并行分支", async (t) => {
  const f = flowFixture(t),
    base = decompose(blank(), "对照清单\n独立验证", false).plan;
  const [a, b] = base.nodes.filter((x) => x.kind === "补充验证");
  const c = appendTask(base, "补充验证", { from: a });
  c.node.transfers = [{ from: a.id, field: "facts", type: "文字" }];
  const run = await f.start(await f.preview(c.plan));
  assert.equal(stepOf(run, c.node.id).state, "等待依赖");
  assert.deepEqual(
    stepOf(await f.post(run.id, a.id, proof), c.node.id).received?.map(
      (x) => x.value,
    ),
    [proof.facts],
  );
  await f.post(run.id, b.id, proof);
  const done = await f.post(run.id, c.node.id, proof);
  assert.equal(done.report?.grade, "通过");
  const next = await f.retry(run.id, a.id);
  assert.ok(stepOf(next, b.id).current);
  assert.ok(
    !stepOf(next, c.node.id).current && !stepOf(next, c.node.id).received,
  );
  assert.ok(!next.report);
  assert.equal(next.history.length, 1);
});
test("画布 取消保持已完成比例，条件跳过计入进度，试跑范围外不作分母", async (t) => {
  const f = flowFixture(t);
  const plan = decompose(blank(), "第一项\n可选分支", true).plan;
  const [a, b] = plan.nodes.filter((n) => n.kind === "补充验证");
  b.when = { from: a.id, grade: "不通过" };
  b.required = false;
  plan.criteria.find((c) => c.id === b.id)!.required = false;
  const run = await f.start(await f.preview(plan));
  assert.equal(progress(run).percent, 20);
  const cancelled = await f.call({
    op: "flowControl",
    id: run.id,
    action: "取消",
  });
  assert.equal(progress(cancelled).percent, 20);
  assert.equal(progress(cancelled).cancelled, 4);
  assert.equal(progress(cancelled).skipped, 0);
  assert.equal(
    skippedBy({ ...stepOf(cancelled, a.id), skip: undefined }),
    "取消",
  );
  assert.deepEqual(await f.call({ op: "flowFeedback" }), []);
  const second = await f.start(await f.preview({ ...plan, id: randomUUID() }));
  const completed = await f.post(second.id, a.id, proof);
  assert.equal(skippedBy(stepOf(completed, b.id)), "条件");
  assert.equal(progress(completed).percent, 100);
  assert.equal(progress(completed).skipped, 1);
  const trial = await f.start(
    await f.preview({ ...plan, id: randomUUID() }, undefined, a.id),
  );
  assert.equal(progress(trial).total, 2);
  assert.equal(progress(trial).percent, 50);
  assert.equal(progress(await f.post(trial.id, a.id, proof)).percent, 100);
  assert.equal(
    (await f.call({ op: "flowFeedback" })).filter((x) => x.run === trial.id)
      .length,
    0,
  );
});
test("技能 解析 SKILL.md 只提取说明和正文，不接受额外执行参数或凭据", async (t) => {
  const f = flowFixture(t);
  const parsed = parseSkillFile(
    "---\nname: review\ndescription: >\n  核对接口\n  及字段\ncommand: 不执行\n---\n检查附件",
  );
  assert.deepEqual(parsed, {
    name: "review",
    description: "核对接口 及字段",
    instructions: "检查附件",
  });
  assert.throws(() => parseSkillFile("---\nname: 没有结束"), /未闭合/);
  assert.throws(() => parseSkillFile(""), /正文/);
  assert.ok(
    !request.safeParse({
      op: "flowSkillSave",
      data: { ...guide(), script: "anything" },
    }).success,
  );
  await assert.rejects(
    f.call({
      op: "flowSkillSave",
      data: { ...guide(), instructions: "password=example" },
    }),
    /凭据/,
  );
});
test("技能 依赖先行、菱形去重，缺项、循环、互斥版本和工具不兼容都要指出", async (t) => {
  const f = flowFixture(t),
    s = await f.call({ op: "flowSkillSave", data: guide() });
  const composite = { ...guide(), name: "组合", needs: [refOf(s), need] };
  const a = await f.call({ op: "flowSkillSave", data: composite });
  const book = await f.call({ op: "flowSkills" });
  assert.deepEqual(
    resolveSkills(book, [refOf(a)]).items.map((x) => x.id),
    ["evidence", s.id, a.id],
  );
  assert.ok(
    resolveSkills(book, [{ ...need, version: 2 }]).errors[0].includes("缺失"),
  );
  await assert.rejects(
    f.call({ op: "flowSkillSave", data: { ...s, needs: [refOf(a)] } }),
    /循环/,
  );
  await assert.rejects(
    f.call({
      op: "flowSkillSave",
      data: { ...guide(), tools: ["禅道"], needs: [refOf(s)] },
    }),
    /不适用/,
  );
  const v2 = await f.call({
    op: "flowSkillSave",
    data: { ...s, instructions: "第二版" },
  });
  await assert.rejects(f.call({ op: "flowSkillSave", data: s }), /版本/);
  await assert.rejects(
    f.call({
      op: "flowSkillSave",
      data: { ...guide(), needs: [refOf(v2), refOf(a)] },
    }),
    /不同版本/,
  );
  assert.ok(
    agentSkillIssues(
      { ...builtinAgents[1], tools: ["GitLab"], skills: [refOf(a)] },
      book,
    ).length,
  );
});
test("技能 只选节点所需子集，合适的智能体可复核，旧计划冻结说明，停用后拒绝旧授权", async (t) => {
  const f = flowFixture(t),
    s = await f.call({ op: "flowSkillSave", data: guide() });
  const book = await f.call({ op: "flowSkills" });
  const agent = {
    ...builtinAgents.find((a) => a.id === "person")!,
    id: randomUUID(),
    skills: [refOf(s), { id: "brief", version: 1 }],
  };
  await f.call({ op: "flowAgent", agent });
  const a = appendTask(blank(), "补充验证");
  a.node.skills = [refOf(s)];
  assert.match(skillFit(a.node, builtinAgents[1], book).join(), /未挂载/);
  assert.equal(
    matchesFor(a.node, [...builtinAgents, agent], book)[0].agent.id,
    agent.id,
  );
  const denied = await f.preview({ ...a.plan, id: randomUUID() });
  await assert.rejects(f.start(denied), /计划/);
  a.node.agent = agent.id;
  const view = await f.preview(a.plan);
  assert.deepEqual(view.issues, []);
  assert.deepEqual(
    view.plan.skillBook?.map((x) => x.id),
    ["evidence", s.id],
  );
  const run = await f.start(view);
  const manual = await f.post(run.id, a.node.id, proof);
  const step = stepOf(manual, a.node.id);
  assert.equal(step.state, "待复核");
  const done = await f.call({
    op: "flowReview",
    id: run.id,
    node: step.id,
    epoch: step.epoch,
    reviewer: "本人",
    decision: "通过",
    reason: "已核对",
  });
  assert.equal(done.report?.grade, "通过");
  assert.match(done.report!.body, /检查交付 v1/);
  assert.ok(
    (await f.call({ op: "flowFeedback" })).some(
      (x) => x.agent === agent.id && x.grade === "通过",
    ),
  );
  const feedback = await f.call({ op: "flowFeedback" });
  const item = feedback.find((x) => x.agent === agent.id)!;
  assert.equal(item.title, a.node.name);
  assert.deepEqual(item.skills, [refOf(s)]);
  assert.equal(matchesFor(a.node, [agent], book, feedback)[0].total, 1);
  assert.equal(
    matchesFor(
      { ...a.node, skills: [{ id: "brief", version: 1 }] },
      [agent],
      book,
      feedback,
    )[0].total,
    0,
  );
  assert.equal(
    matchesFor(a.node, [agent], book, [
      { ...item, skills: [{ id: s.id, version: 2 }] },
    ])[0].total,
    0,
  );
  await f.call({ op: "flowSkillSave", data: { ...s, instructions: "新说明" } });
  const p = await f.call({ op: "flowPreview", id: a.plan.id, version: 1 });
  assert.equal(p.plan.skillBook?.at(-1)?.instructions, s.instructions);
  await f.call({ op: "flowSkillToggle", id: "evidence", disabled: true });
  await assert.rejects(f.start(p), /授权对象无效/);
  const locked = await f.call({ op: "flowPreview", id: a.plan.id, version: 1 });
  assert.match(
    locked.permissions.find((x) => x.node === a.node.id)?.error ?? "",
    /停用/,
  );
  assert.equal((await f.read(run.id)).report?.grade, "通过");
  assert.equal(
    (await f.call({ op: "flowReplay", id: run.id })).result.grade,
    "通过",
  );
  assert.ok(builtinSkills.every((x) => !x.disabled));
});
test("技能 模型预览只包含本次选择及其依赖，停用后不能继续外发", async (t) => {
  const f = flowFixture(t),
    host = "http://127.0.0.1:13377/v1";
  await f.engine.handle({
    op: "chatSaveProvider",
    data: {
      name: "模拟",
      host,
      models: ["demo"],
      protocol: "chat",
      enabled: true,
    },
  });
  const p = f.db.chatProviders()[0];
  const analyst = builtinAgents.find((x) => x.id === "analyst")!;
  const agent = {
    ...analyst,
    choice: {
      providerId: p.id,
      host,
      model: "demo",
      protocol: "chat" as const,
      mode: "chat" as const,
      effort: "auto",
    },
  };
  await f.call({ op: "flowAgent", agent });
  const a = appendTask(blank(), "分析");
  a.node.skills = [{ id: "brief", version: 1 }];
  let sent = 0;
  t.mock.method(globalThis, "fetch", async () => {
    sent++;
    throw Error("不能发出请求");
  });
  const run = await f.start(await f.preview(a.plan)),
    pair = { id: run.id, node: a.node.id };
  const v = await f.call({ op: "flowModelPreview", ...pair });
  assert.match(v.text, /证据核对 v1/);
  assert.match(v.text, /结论整理 v1/);
  assert.doesNotMatch(v.text, /构建排障|缺陷核查|MR 评审/);
  await f.call({ op: "flowSkillToggle", id: "brief", disabled: true });
  await assert.rejects(f.call({ op: "flowModel", ...pair, ...v }), /停用/);
  assert.equal(sent, 0);
});

test("画布 坐标缩放保持鼠标锚点，回折和跨层连线绕过中间节点", () => {
  const left = { x: -220, y: 0 },
    middle = { x: 72, y: 0 },
    right = { x: 350, y: 0 };
  const points = [left, middle, right],
    view = fit(points, 720, 450);
  const anchor = { x: 274, y: 187 };
  const before = world(anchor, view),
    after = world(anchor, zoom(view, anchor, 1.4));
  assert(
    Math.abs(before.x - after.x) < 1e-8 && Math.abs(before.y - after.y) < 1e-8,
  );
  // 两种画布沿用各自的缩放下限，连续滚轮触底也必须满足位置协议。
  assert.equal(zoom(view, anchor, 0.01).k, 0.12);
  assert.equal(zoom(view, anchor, 0.01, 0.5).k, 0.5);
  assert.match(route(left, middle, points).path, / C/);
  for (const link of [
    route(left, right, points),
    route(right, left, points),
    route(middle, { ...middle, y: 183 }, points),
  ]) {
    assert.match(link.path, / Q/);
    assert.doesNotMatch(link.path, /NaN|Infinity/);
    assert(link.y < 0 || link.y > 110);
  }
});
test("通用子流程 两次放入隔离槽位和权限，复制保留绑定，解除只作用于选中实例", async (t) => {
  const f = flowFixture(t);
  const a = {
    ...operationOf("补充验证", "collect"),
    skills: [need],
    review: true,
  };
  const b = {
    ...operationOf("补充验证", "review"),
    deps: ["collect"],
    required: false,
    transfers: [
      { from: "collect", field: "facts" as const, type: "文字" as const },
    ],
    when: { from: "collect", grade: "通过" as const },
  };
  const data = {
    id: randomUUID(),
    title: "通用链路",
    version: 0,
    domain: "通用" as const,
    steps: [a, b],
    includes: [],
  };
  const saved = await f.call({ op: "recipeSave", data });
  const list = await f.call({ op: "recipeIndex" });
  const one = await f.call({
    op: "recipePlan",
    ref: { id: saved.id, version: 1 },
  });
  assert.ok(one.free);
  assert.equal(one.subjects.length, 0);
  const dual = insertFragment({ ...one, goal: "各自检查" }, saved, list);
  const [first, second] = dual.fragments!;
  const [head, tail] = first.nodes,
    [other, end] = second.nodes;
  assert.notEqual(head, other);
  assert.deepEqual(bindingIssues(dual, list), []);
  assert.deepEqual(
    inspectPlan(dual, builtinAgents, undefined, builtinSkills),
    [],
  );
  const check = dual.nodes.find((n) => n.id === end)!;
  assert.deepEqual(check.deps, [other]);
  assert.equal(check.transfers![0].from, other);
  assert.equal(check.when?.from, other);
  const broken = structuredClone(dual);
  broken.nodes.find((n) => n.id === head)!.skills = [];
  broken.nodes.find((n) => n.id === tail)!.transfers = [];
  assert.deepEqual(
    bindingIssues(broken, list).map((x) => x.node),
    [head, tail],
  );
  await assert.rejects(
    f.start(await f.preview({ ...broken, id: randomUUID() })),
    /计划/,
  );
  const start = await f.start(await f.preview(dual));
  const branch = await f.post(start.id, head, proof);
  const next = await f.call({
    op: "flowReview",
    id: start.id,
    node: head,
    epoch: stepOf(branch, head).epoch,
    reviewer: "人",
    decision: "通过",
    reason: "已确认本项",
  });
  assert.equal(stepOf(next, tail).received![0].value, proof.facts);
  assert.equal(stepOf(next, end).received, undefined);
  assert.equal(stepOf(next, end).state, "等待依赖");
  const fresh = copyFresh(next, list);
  assert.deepEqual(bindingIssues(fresh, list), []);
  assert.ok(!fresh.fragments![0].nodes.includes(head));
  assert.ok(!JSON.stringify(fresh).includes(proof.facts));
  const unbound = detachFragment(dual, tail);
  assert.equal(unbound.fragments!.length, 1);
  assert.equal(unbound.nodes.find((x) => x.id === head)!.recipe, undefined);
  assert.equal(unbound.nodes.find((x) => x.id === end)!.recipe!.id, saved.id);
  assert.deepEqual(bindingIssues(unbound, list), []);
  assert.deepEqual(unbound.nodes.find((x) => x.id === tail)!.transfers, [
    { from: head, field: "facts", type: "文字" },
  ]);
});
test("通用子流程 成功节点只提取映射与技能引用，拒绝缺少来源、伪造字段和失效说明", async (t) => {
  const f = flowFixture(t),
    plan = decompose(blank(), "内部表格\n内部判断", true).plan;
  plan.requireSignature = false;
  const [a, b] = plan.nodes.filter((x) => x.kind === "补充验证");
  a.skills = [need];
  b.transfers = [{ from: a.id, field: "facts", type: "文字" }];
  const start = await f.start(await f.preview(plan)),
    branch = await f.post(start.id, a.id, proof);
  await f.call({
    op: "flowReview",
    id: start.id,
    node: a.id,
    epoch: stepOf(branch, a.id).epoch,
    reviewer: "本人",
    decision: "通过",
    reason: "核对完成",
  });
  const after = await f.post(start.id, b.id, proof);
  assert.equal(after.report!.grade, "通过");
  const pick = {
    op: "recipeExtract" as const,
    run: start.id,
    subject: "",
    nodes: [a.id, b.id],
  };
  await assert.rejects(f.call({ ...pick, nodes: [b.id] }), /上游/);
  const data = await f.call(pick);
  assert.doesNotMatch(
    JSON.stringify(data),
    /内部|逐项核对一致|已核对|记录证据出处/,
  );
  assert.deepEqual(data.steps[0].skills, [need]);
  assert.equal(data.steps[1].transfers![0].from, data.steps[0].slot);
  const bad = structuredClone(data);
  bad.steps[1].transfers![0].field = "approved";
  await assert.rejects(f.call({ op: "recipeSave", data: bad }), /交接字段/);
  await f.call({ op: "flowSkillToggle", id: "evidence", disabled: true });
  await assert.rejects(f.call({ op: "recipeSave", data }), /停用/);
});

test("技能 等待举证后停用不能通过接管或复核绕过，人工处理不计入原角色", async (t) => {
  const f = flowFixture(t),
    x = appendTask(blank(), "补充验证");
  x.node.skills = [need];
  const run = await f.start(await f.preview(x.plan)),
    node = x.node.id;
  const action = {
    op: "flowStep" as const,
    action: "人工接管" as const,
    id: run.id,
    node,
    epoch: stepOf(run, node).epoch,
    reason: "人工确认",
  };
  const toggle = { op: "flowSkillToggle" as const, id: "evidence" };
  await f.call({ ...toggle, disabled: true });
  await assert.rejects(f.post(run.id, node, proof), /停用/);
  await assert.rejects(f.call(action), /停用/);
  assert.equal(stepOf(await f.read(run.id), node).state, "待举证");
  await f.call({ ...toggle, disabled: false });
  await f.call(action);
  const reported = await f.post(run.id, node, proof);
  const review = {
    op: "flowReview" as const,
    id: run.id,
    node,
    epoch: stepOf(reported, node).epoch,
    reviewer: "本人",
    decision: "通过" as const,
    reason: "已核对",
  };
  await f.call({ ...toggle, disabled: true });
  await assert.rejects(f.call(review), /停用/);
  await f.call({ ...toggle, disabled: false });
  const done = await f.call(review);
  assert.equal(stepOf(done, node).current?.actor, "本人接管");
  assert.equal(done.report?.grade, "通过");
  assert.equal(
    (await f.call({ op: "flowFeedback" })).filter((x) => x.agent === "person")
      .length,
    0,
  );
});
test("画布 保存新版之前明确列出智能体、技能、交接和依赖变更，报告能追溯到具体任务", async (t) => {
  const f = flowFixture(t),
    p = decompose(blank(), "收集证据\n汇总反馈", false).plan;
  const [a, b] = p.nodes.slice(1, 3);
  const q = dependency(p, a.id, b.id, true),
    node = q.nodes.find((x) => x.id === b.id)!;
  node.transfers = [{ from: a.id, field: "facts", type: "文字" }];
  const result = await f.start(await f.preview(q));
  await f.post(result.id, a.id, proof);
  const done = await f.post(result.id, b.id, proof);
  assert.match(done.report!.body, /收集证据 → 事实摘要/);
  const newer = structuredClone(q);
  newer.nodes[2].agent = "reviewer";
  newer.nodes[2].skills = [{ id: "review", version: 1 }];
  const diff = planChanges(p, newer, builtinSkills, builtinAgents).join();
  assert.match(diff, /本人 → 代码评审/);
  assert.match(diff, /新增依赖 收集证据/);
  assert.match(diff, /MR 评审 v1/);
  assert.match(diff, /交接 无 → 收集证据 · 事实摘要/);
});

test("0.9 B3 主动重查和改变交接都排除依赖项复用，独立分支保留，试跑不转正", async (t) => {
  const f = flowFixture(t),
    base = decompose(blank(), "上游资料\n独立验证", false).plan;
  const [a, b] = base.nodes.filter((x) => x.kind === "补充验证");
  const c = appendTask(base, "补充验证", { from: a });
  c.node.transfers = [{ from: a.id, field: "facts", type: "文字" }];
  const first = await f.start(await f.preview(c.plan));
  for (const n of [a, b, c.node]) await f.post(first.id, n.id, proof);
  const same = await f.preview(editable(first.plan), first.id);
  assert.equal(same.reuse.length, 3);
  const update = await f.call({
    op: "flowStart",
    token: same.token,
    grants: same.permissions.map((x) => ({
      id: x.node,
      logs: false,
      refresh: x.node === a.id,
    })),
  });
  assert.equal(stepOf(update, a.id).state, "待举证");
  assert.equal(stepOf(update, c.node.id).state, "等待依赖");
  assert.equal(stepOf(update, b.id).reused, first.id);
  const plan = editable(update.plan);
  plan.nodes.find((x) => x.id === a.id)!.input = "更新材料与核查要求";
  const next = await f.preview(plan, first.id);
  assert.deepEqual(next.reuse, [b.id]);
  assert.match(
    next.reuseDetails!.find((x) => x.node === c.node.id)!.reason,
    /上游需补验/,
  );
  const trial = await f.start(
    await f.call({
      op: "flowPreview",
      id: plan.id,
      version: next.plan.version,
      branch: b.id,
    }),
  );
  await f.post(trial.id, b.id, proof);
  const real = await f.preview(editable(trial.plan), trial.id);
  assert.deepEqual(real.reuse, []);
  assert.match(real.reuseDetails!.find((x) => x.node === b.id)!.reason, /试跑/);
});
