import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { flowFixture, examplePlan, supply } from "./flow-fixture";
import {
  bindingIssues,
  applySeed,
  parseSeed,
  type TaskSeed,
  requirementGaps,
  planChanges,
  bindRecipe,
  builtins,
  builtinAgents,
  differences,
  editable,
  extraStep,
  flattenRecipe,
  freshRecipe,
  inspectPlan,
  newNode,
  flowPlan,
  newSubject,
  operationOf,
  recipe,
  request,
  requiredExceptions,
  rerunImpact,
  stepOf,
  withSubjects,
  type FlowPlan,
  type FlowRun,
  type Proof,
} from "../../packages/protocol/src";
import { exceptionPoints, traceEvidence } from "../../packages/protocol/src";
import { replay } from "../../apps/engine/src/flow/templates";
type Fixture = ReturnType<typeof flowFixture>;
/** 两端由同一个子流程创建，只有实例的名称、版本和实测证据不同。 */
async function prepare(f: Fixture) {
  const plan = await f.call({
    op: "recipePlan",
    ref: { id: "component", version: 1 },
  });
  plan.parity!.condition = "审批 P03，自采，退回后重提";
  plan.parity!.fields = ["举证", "备注"];
  plan.subjects.forEach((x) => (x.sha = x.id + "-v1"));
  return plan;
}
/** 双端各自的人工测试都可以通过，父任务必须独立核对实际表现。 */
function side(plan: FlowPlan, id: string, required = true): Proof {
  const s = plan.subjects.find((x) => x.id === id)!;
  return {
    citation: s.name + "测试报告",
    component: s.name,
    version: s.sha,
    environment: s.environment,
    submission: "保存并提交成功",
    condition: plan.parity!.condition,
    fields: [
      { name: "举证", visible: true, initial: "", required },
      { name: "备注", visible: true, initial: "", required: false },
    ],
    facts: "对应版本实测",
    complete: true,
    manual: "通过",
  };
}
/** 提交仍在等待举证的目标，已复用分支不得收到重复提交。 */
async function both(f: Fixture, run: FlowRun, h5 = true) {
  for (const x of run.plan.subjects)
    if (stepOf(run, "S." + x.id).state === "待举证")
      run = await f.post(
        run.id,
        "S." + x.id,
        side(run.plan, x.id, x.id === "h5" ? h5 : true),
      );
  return run;
}
test("0.7 同一单端子流程使用独立材料，两端单项通过但必填不同必须阻塞，改 H5 复用 Web", async (t) => {
  const f = flowFixture(t),
    plan = await prepare(f);
  const first = await f.preview(plan);
  assert.deepEqual(first.issues, []);
  assert.ok(first.permissions.every((x) => !x.error));
  const result = await both(f, await f.start(first), false);
  assert.equal(stepOf(result, "S.h5").current!.grade, "通过");
  assert.equal(stepOf(result, "S.web").current!.grade, "通过");
  assert.equal(result.report?.grade, "不通过");
  assert.match(result.report!.body, /举证 · 必填不同，Web 是，H5 否/);
  const update = editable(result.plan);
  update.subjects = update.subjects.map((x) =>
    x.id === "h5" ? { ...x, sha: "h5-v2" } : x,
  );
  const preview = await f.preview(update, result.id);
  assert.deepEqual(preview.reuse, ["S.web"]);
  assert.deepEqual(preview.impact, ["A", "S.h5", "E", "F"]);
  const rerun = await f.start(preview);
  assert.equal(stepOf(rerun, "S.web").reused, result.id);
  await assert.rejects(f.post(rerun.id, "S.web", side(update, "web")), /授权/);
  const fixed = await both(f, rerun);
  assert.equal(fixed.report?.grade, "通过");
  assert.equal(stepOf(fixed, "S.web").current?.version, 1);
  assert.equal(stepOf(fixed, "S.h5").current?.version, 2);
  assert.equal((await f.read(result.id)).report?.grade, "不通过");
});
test("0.7 顺序、显隐、默认值、提交与版本按场景复核，跨环境或少字段绝不判通过", async (t) => {
  const f = flowFixture(t),
    plan = await prepare(f);
  const p = await f.preview(plan),
    run = await f.start(p);
  await f.post(run.id, "S.web", side(plan, "web"));
  const other = side(plan, "h5");
  other.fields![0].visible = false;
  other.fields![0].initial = "旧值";
  other.submission = "拦截输入";
  other.fields!.reverse();
  const failed = await f.post(run.id, "S.h5", other);
  assert.deepEqual(
    differences(plan, failed.steps).map((x) => x.dimension),
    ["字段顺序", "显隐", "默认值", "提交结果"],
  );
  assert.equal(failed.report?.grade, "不通过");
  for (const [key, value] of [
    ["environment", "PROD"],
    ["condition", "不同审批节点"],
    ["component", "Web"],
    ["version", "other"],
  ] as const) {
    await f.retry(run.id, "S.h5");
    const changed = await f.post(run.id, "S.h5", {
      ...side(plan, "h5"),
      [key]: value,
    });
    assert.equal(changed.report?.grade, "不通过");
    assert.equal(differences(plan, changed.steps).length, 0);
  }
  const missing = await f.start(await f.preview(await prepare(f)));
  await f.post(missing.id, "S.web", side(missing.plan, "web"));
  const gap = await f.post(missing.id, "S.h5", {
    ...side(missing.plan, "h5"),
    fields: [],
  });
  assert.equal(gap.report?.grade, "待验证");
  assert.match(gap.report!.body, /未记录字段/);
});
test("0.7 允许差异需引用依据且限当前版本，历史签收和约定不得跨版本放行", async (t) => {
  const f = flowFixture(t),
    plan = await prepare(f);
  const original = await both(f, await f.start(await f.preview(plan)), false);
  const diff = differences(original.plan, original.steps)[0];
  const changed = editable(original.plan);
  changed.parity = {
    ...changed.parity!,
    exceptions: [
      { match: diff.match, basis: "产品约定 #18 · 仅该 Web 和 H5 版本" },
    ],
  };
  const ok = await f.start(await f.preview(changed, original.id));
  assert.equal(ok.report?.grade, "通过");
  assert.match(ok.report!.warnings.join(" "), /产品约定/);
  const signed = await f.call({
    op: "flowSign",
    id: ok.id,
    at: ok.report!.time,
    by: "本人",
    reason: "核对产品约定",
    exceptions: [],
  });
  const next = editable(signed.plan);
  next.subjects = next.subjects.map((s) =>
    s.id === "h5" ? { ...s, sha: "h5-v3" } : s,
  );
  const failed = await both(
    f,
    await f.start(await f.preview(next, signed.id)),
    false,
  );
  assert.equal(failed.signed, undefined);
  assert.equal(failed.report?.grade, "不通过");
});
test("0.7 提取与复制不保留私有文字、身份、证据或签收，版本变更需要重新选择", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["alpha"]);
  plan.name = "私有项目";
  plan.goal = "私有目标";
  plan.inputs = "私有输入";
  plan.subjects[0].mergeProof = "隐私原单";
  plan.nodes[1].check = "自定义内部审核规范";
  plan.requireSignature = false;
  const before = await supply(await f.start(await f.preview(plan)), f.post);
  assert.equal(stepOf(before, "B.alpha").state, "待复核");
  const original = await f.call({
    op: "flowReview",
    id: before.id,
    node: "B.alpha",
    epoch: stepOf(before, "B.alpha").epoch,
    reviewer: "示例复核人",
    reason: "按内部标准核对原始证据",
    decision: "通过",
  });
  const data = await f.call({
    op: "recipeExtract",
    run: original.id,
    subject: "alpha",
    nodes: ["B.alpha", "C.alpha"],
  });
  assert.doesNotMatch(
    JSON.stringify(data),
    /alpha|私有|隐私|内部审核|测试证据|本人|5635/,
  );
  assert.equal(data.version, 0);
  assert.equal(
    recipe.safeParse({ ...data, auth: randomUUID() }).success,
    false,
  );
  const v1 = await f.call({ op: "recipeSave", data });
  const v2 = await f.call({
    op: "recipeSave",
    data: { ...v1, steps: v1.steps.map((x) => ({ ...x, review: !x.review })) },
  });
  assert.equal(v2.version, 2);
  await assert.rejects(f.call({ op: "recipeSave", data: v1 }), /新版本/);
  const fresh = await f.call({
    op: "recipePlan",
    ref: { id: v1.id, version: 1 },
  });
  assert.equal(fresh.nodes[1].verify, "本人");
  assert.ok(data.steps[0].review);
  assert.equal(
    (await f.call({ op: "recipePlan", ref: { id: v1.id, version: 2 } }))
      .nodes[1].verify,
    "规则",
  );
  const copy = await f.call({ op: "flowCopy", id: original.id });
  assert.notEqual(copy.id, plan.id);
  assert.doesNotMatch(
    JSON.stringify(copy),
    /alpha|私有|隐私|内部审核|测试证据|5635|grant|signed/,
  );
  assert.equal(copy.story, "");
  const other = await f.call({
    op: "flowSave",
    plan: { ...examplePlan(["other"]), id: copy.id },
  });
  const pre = await f.call({
    op: "flowPreview",
    id: other.id,
    version: other.version,
    baseline: original.id,
  });
  assert.deepEqual(pre.reuse, []);
  assert.ok(pre.permissions.every((x) => x.changed));
});

test("0.7 嵌套版本和资源按节点独立授权，缺少新增服务只阻塞相关部分", async (t) => {
  const f = flowFixture(t);
  const sub = await f.call({
    op: "recipeSave",
    data: {
      id: randomUUID(),
      title: "补核缺陷",
      domain: "通用",
      version: 0,
      steps: [{ ...operationOf("缺陷", "bug"), tool: "禅道" }],
      includes: [],
    },
  });
  const ref = { id: sub.id, version: sub.version };
  const parent = await f.call({
    op: "recipeSave",
    data: { ...builtins[0], includes: [ref] },
  });
  const list = await f.call({ op: "recipeIndex" });
  const base = examplePlan(["web", "h5"]),
    plan = bindRecipe(base, "web", parent, list);
  const node = plan.nodes.find((x) => x.recipe?.id === sub.id)!;
  assert.equal(node.auth, undefined);
  const preview = await f.preview(plan);
  assert.deepEqual(preview.issues, []);
  assert.match(
    preview.permissions.find((x) => x.node === node.id)!.error!,
    /账号/,
  );
  const result = await supply(await f.start(preview), f.post);
  assert.equal(result.report?.grade, "待验证");
  assert.equal(stepOf(result, node.id).state, "待授权");
  assert.equal(stepOf(result, "C.h5").current?.grade, "通过");
  const modified = structuredClone(plan);
  modified.nodes.find((x) => x.id === node.id)!.tool = "人工举证";
  assert.match(
    bindingIssues(modified, list)
      .map((x) => x.reason)
      .join(),
    /不符/,
  );
  assert.ok(
    (await f.preview({ ...modified, id: randomUUID() })).issues.length > 0,
  );
  const circle = { ...sub, includes: [ref] };
  assert.ok(
    flattenRecipe(circle, list).problems.some((s) => s.includes("循环")),
  );
  await assert.rejects(f.call({ op: "recipeSave", data: circle }), /循环/);
  const older = freshRecipe(builtins[0], list);
  assert.equal(older.subjects[0].recipe?.version, 1);
  assert.ok(!older.nodes.some((n) => n.recipe?.id === sub.id));
});
test("0.7 三个仓库从固定模板并行实例化，缺少任一必需检查不得成功", async (t) => {
  const f = flowFixture(t),
    template = builtins[0];
  let plan = freshRecipe(template, builtins);
  const subjects = [
    { ...plan.subjects[0], name: "web" },
    newSubject("h5"),
    newSubject("pim"),
  ].map((s) => ({ ...s, branch: "main", job: s.name, sha: s.name + "1" }));
  plan = withSubjects(plan, subjects);
  for (const s of subjects) plan = bindRecipe(plan, s.id, template, builtins);
  plan.product = "1";
  plan.story = "5635";
  const p = await f.preview(plan);
  assert.deepEqual(p.issues, []);
  const missing = await supply(
    await f.start(p, ["C." + subjects[1].id]),
    f.post,
  );
  assert.equal(missing.report?.grade, "待验证");
  const done = await supply(
    await f.start(await f.call({ op: "flowPreview", id: plan.id, version: 1 })),
    f.post,
  );
  assert.equal(done.report?.grade, "通过");
  assert.equal(done.steps.filter((s) => s.current?.proof?.job).length, 3);
});
test("0.7 等价人工证据只要一项通过，条件未命中保留跳过理由，重查后重新开放备选", async (t) => {
  const f = flowFixture(t),
    plan = extraStep(examplePlan(["web"]), "补充验证");
  const item = plan.nodes.find((x) => x.kind === "补充验证")!;
  const alt = newNode(
    "alt",
    "补充验证",
    "person",
    "人工举证",
    ["A"],
    "备选证据",
  );
  alt.criteria = [...item.criteria];
  const optional = newNode(
    "follow",
    "补充验证",
    "person",
    "人工举证",
    ["C.web"],
    "构建错误排查",
  );
  optional.required = false;
  optional.when = { from: "C.web", grade: "不通过" };
  optional.criteria = ["build"];
  plan.nodes.find((x) => x.id === "E")!.deps.push(alt.id, optional.id);
  plan.nodes.push(alt, optional);
  plan.alternatives = [
    {
      id: "choice",
      nodes: [item.id, alt.id],
      reason: "联调记录与自动化报告覆盖相同版本和场景",
    },
  ];
  const preview = await f.preview(plan);
  assert.deepEqual(preview.issues, []);
  const ok = await supply(await f.start(preview), f.post);
  assert.equal(stepOf(ok, "alt").state, "已跳过");
  assert.match(stepOf(ok, "alt").error!, /已有等价/);
  assert.equal(stepOf(ok, "follow").state, "已跳过");
  assert.match(stepOf(ok, "follow").error!, /未命中条件/);
  assert.equal(ok.report?.grade, "通过");
  assert.deepEqual(requiredExceptions(ok), []);
  // 预览和实际失效必须一致，未命中的独立分支不应重新打开。
  assert.deepEqual(
    new Set(rerunImpact(ok, [item.id])),
    new Set([item.id, "alt", "E", "F"]),
  );
  await f.retry(ok.id, item.id);
  const after = await f.post(ok.id, item.id, {
    citation: "A",
    facts: "联调失败",
    manual: "不通过",
  });
  assert.equal(stepOf(after, "alt").state, "待举证");
  const backup = await f.post(ok.id, "alt", {
    citation: "B",
    facts: "自动化覆盖",
    manual: "通过",
  });
  assert.equal(backup.report?.grade, "通过");
  assert.match(backup.report!.warnings.join(), /人工验证未通过/);
  const invalid = structuredClone(plan);
  invalid.alternatives![0].nodes = [item.id, "B.web"];
  assert.ok(
    inspectPlan(invalid, builtinAgents).some((x) => x.reason.includes("等价")),
  );
  const bad = structuredClone(plan);
  bad.alternatives![0].reason = "";
  assert.equal(request.safeParse({ op: "flowSave", plan: bad }).success, false);
});
test("0.7 前置交接只给选中字段，错类型、跨主体与旧构建被拦截", async (t) => {
  const f = flowFixture(t),
    plan = extraStep(examplePlan(["web", "h5"]), "补充验证");
  const n = plan.nodes.find((x) => x.kind === "补充验证")!;
  n.subject = "web";
  n.deps = ["C.web"];
  n.transfers = [{ from: "C.web", field: "number", type: "文字" }];
  const preview = await f.preview(plan);
  assert.deepEqual(preview.issues, []);
  const ok = await supply(await f.start(preview), f.post);
  assert.equal(ok.report?.grade, "通过");
  const received = stepOf(ok, n.id).received!;
  assert.deepEqual(
    received.map((x) => x.value),
    ["8"],
  );
  assert.doesNotMatch(JSON.stringify(received), /web-v1|web\/test|已核对|授权/);
  const invalid = structuredClone(plan),
    other = invalid.nodes.find((x) => x.id === n.id)!;
  other.transfers![0].type = "数量";
  assert.ok(
    inspectPlan(invalid, builtinAgents).some((x) =>
      x.reason.includes("类型不匹配"),
    ),
  );
  other.transfers![0].type = "文字";
  other.subject = "h5";
  assert.ok(
    inspectPlan(invalid, builtinAgents).some((x) =>
      x.reason.includes("不同目标"),
    ),
  );
  const changed = await supply(
    await f.start(await f.call({ op: "flowPreview", id: plan.id, version: 1 })),
    f.post,
    "C.web",
  );
  assert.equal(stepOf(changed, n.id).state, "受阻");
  assert.match(stepOf(changed, n.id).error!, /交接被拦截/);
  assert.equal(changed.report?.grade, "不通过");
});
test("0.7 离线回放不联网、不调用模型、不改原报告，缺少材料时明确无法复核", async (t) => {
  const f = flowFixture(t),
    plan = await prepare(f);
  const old = await both(f, await f.start(await f.preview(plan)), false);
  const next = editable(old.plan);
  next.subjects = next.subjects.map((x) =>
    x.id === "h5" ? { ...x, sha: "h5-v3" } : x,
  );
  const run = await both(f, await f.start(await f.preview(next, old.id)));
  let sent = 0;
  t.mock.method(globalThis, "fetch", () => {
    sent++;
    throw Error("回放禁止网络");
  });
  t.mock.method(f.host, "unlock", async () => {
    sent++;
    throw Error("回放不接触凭据");
  });
  const view = await f.call({ op: "flowReplay", id: run.id, compare: old.id });
  assert.equal(view.result.grade, "通过");
  assert.match(view.changes.join(), /h5-v3/);
  assert.match(view.changes.join(), /不通过 → 通过/);
  assert.deepEqual(await f.read(run.id), run);
  const original = await f.call({ op: "flowReplay", id: old.id });
  assert.equal(original.result.grade, "不通过");
  assert.match(original.result.body, /必填不同/);
  const damaged = structuredClone(run);
  delete damaged.report!.rows.find((x) => x.id === "S.h5")!.proof;
  const partial = replay(damaged, Date.now());
  assert.equal(partial.result.grade, "待验证");
  assert.match(partial.unavailable.join(), /H5/);
  assert.equal(sent, 0);
  const prior = await f.retry(run.id, "S.h5");
  assert.equal(prior.history.length, 1);
  assert.equal(
    (
      await f.call({
        op: "flowReplay",
        id: run.id,
        time: prior.history[0].time,
      })
    ).result.grade,
    "通过",
  );
});

test("0.7 复制保留依赖、条件分支和字段映射，私有规范和等价理由需要重新确认", async (t) => {
  const f = flowFixture(t);
  const input = extraStep(
    extraStep(examplePlan(["privateProject"]), "补充验证"),
    "补充验证",
  );
  const [a, b] = input.nodes.filter((x) => x.kind === "补充验证");
  input.criteria.at(-2)!.title = "旧项目验收文案";
  input.criteria.pop();
  b.criteria = [...a.criteria];
  a.check = b.check = "旧项目联调标准";
  a.deps = b.deps = ["C.privateProject"];
  a.transfers = [{ from: "C.privateProject", field: "version", type: "文字" }];
  b.when = { from: "C.privateProject", grade: "不通过" };
  input.alternatives = [
    { id: "privateGroup", nodes: [a.id, b.id], reason: "旧项目的评审约定" },
  ];
  input.requireSignature = false;
  const original = await f.start(await f.preview(input));
  const next = await f.call({ op: "flowCopy", id: original.id });
  assert.ok(flowPlan.safeParse(next).success);
  assert.equal(next.requireSignature, true);
  assert.equal(next.nodes.length, input.nodes.length);
  assert.doesNotMatch(
    JSON.stringify(next),
    /旧项目|privateProject|privateGroup/,
  );
  const [c, d] = next.nodes.filter((n) => n.kind === "补充验证");
  const build = next.nodes.find((x) => x.kind === "构建")!;
  assert.deepEqual(c.deps, [build.id]);
  assert.deepEqual(c.transfers, [
    { from: build.id, field: "version", type: "文字" },
  ]);
  assert.deepEqual(d.when, { from: build.id, grade: "不通过" });
  assert.deepEqual(next.alternatives?.[0].nodes, [c.id, d.id]);
  assert.equal(next.alternatives?.[0].reason, "");
  const issues = inspectPlan(next, builtinAgents)
    .map((x) => x.reason)
    .join();
  assert.match(issues, /补齐自定义条件/);
  assert.match(issues, /明确等价依据/);
  next.product = "2";
  next.story = "535";
  Object.assign(next.subjects[0], {
    name: "app",
    branch: "main",
    job: "app/test",
    sha: "v2",
    environment: "TEST",
  });
  next.alternatives![0].reason = "新项目依据";
  delete next.alternatives![0].pending;
  next.criteria.at(-1)!.title = "新项目验收标准";
  c.check = d.check = "重新核实结果";
  assert.deepEqual(inspectPlan(next, builtinAgents), []);
});

test("0.9 B3 追溯差异时保留两端实测值、历史与补验路径，不触发新运行", async (t) => {
  const f = flowFixture(t),
    plan = await prepare(f);
  const a = await both(f, await f.start(await f.preview(plan)), false);
  const review = traceEvidence(a, "S.h5")!;
  assert.deepEqual(review.affected, ["S.h5", "E", "F"]);
  assert.deepEqual(review.separate, ["S.web"]);
  assert.match(
    review.fields.find((x) => x.key.includes("举证"))!.current!,
    /选填.*默认 ""/,
  );
  assert.deepEqual(traceEvidence(a, "F")!.upstream.sort(), [
    "A",
    "E",
    "S.h5",
    "S.web",
  ]);
  const next = editable(a.plan);
  next.subjects[1].sha = "h5-v2";
  const b = await both(f, await f.start(await f.preview(next, a.id)));
  const after = traceEvidence(b, "S.h5", a)!;
  assert.equal(after.history?.version, 1);
  assert.deepEqual(
    after.fields
      .filter((x) => x.changed)
      .map((x) => x.key)
      .sort(),
    ["字段 1 · 举证", "实际版本"].sort(),
  );
  assert.equal(
    after.fields.find((x) => x.key === "实际版本")?.current,
    "h5-v2",
  );
  const invalid = await f.retry(b.id, "S.h5");
  const gone = traceEvidence(invalid, "S.h5")!;
  assert.equal(gone.s.current, undefined);
  assert.equal(gone.history?.proof?.version, "h5-v2");
  assert.ok(gone.fields.every((x) => x.current === undefined));
  assert.equal(f.db.records("flow").length, 2);
});

test("0.9 B4 例外逐字段签收，拒绝漏项、过期和伪造，补验保留原意见", async (t) => {
  const f = flowFixture(t),
    plan = await prepare(f);
  const run = await f.start(await f.preview(plan));
  await f.post(run.id, "S.web", side(plan, "web"));
  const h5 = side(plan, "h5", false);
  h5.fields![0].initial = "选项";
  const ready = await f.post(run.id, "S.h5", h5);
  const points = exceptionPoints(ready);
  assert.equal(points.length, 2);
  assert.ok(
    points.every(
      (x) => x.node === "E" && x.match && x.description.includes("h5-v1"),
    ),
  );
  const sign = {
    op: "flowSign" as const,
    id: run.id,
    at: ready.report!.time,
    exceptions: ["E"],
    by: "验收人",
    reason: "仅本次试点",
  };
  const remarks = points.map((x, i) => ({
    key: x.key,
    reason: "逐项意见" + i,
  }));
  await assert.rejects(f.call(sign), /明细/);
  await assert.rejects(f.call({ ...sign, remarks: remarks.slice(1) }), /明细/);
  await assert.rejects(
    f.call({ ...sign, remarks: [remarks[0], remarks[0]] }),
    /明细/,
  );
  const signed = await f.call({ ...sign, remarks });
  assert.equal(signed.report?.grade, "不通过");
  assert.equal(signed.report?.accepted?.[1].reason, "逐项意见1");
  assert.match(signed.report!.body, /仅本版.*逐项意见0/);
  const again = await f.retry(signed.id, "S.h5");
  assert.equal(again.signed, undefined);
  const next = await f.post(run.id, "S.h5", h5);
  await assert.rejects(
    f.call({ ...sign, remarks, at: next.report!.time }),
    /明细/,
  );
  assert.equal(next.report!.accepted, undefined);
  assert.equal(next.history.at(-1)?.accepted?.length, 2);
});

test("1.0 双端差异只追溯明确关联的要求，整体目标、字段和版本变更均重新核对", async (t) => {
  const f = flowFixture(t);
  const data = {
    id: randomUUID(),
    time: 1,
    ...parseSeed(
      "举证",
      "目标：两端核对\n验收：两端举证规则相同\n验收：Web 备注验证",
    ),
  };
  await f.engine.handle({ op: "taskSeed", data });
  const plan = applySeed(
    await prepare(f),
    f.db.record<TaskSeed>("seed", data.id)!,
  );
  plan.criteria.find((x) => x.id === "R1")!.fields = ["举证"];
  plan.criteria.find((x) => x.id === "R2")!.fields = ["备注"];
  plan.nodes.find((n) => n.id === "proof.R2")!.subject = "web";
  const missing = structuredClone(plan);
  missing.parity!.fields = ["凭证", "备注"];
  assert.match(requirementGaps(missing)[0].reason, /R1.*关联字段/);
  const invalid = structuredClone(plan);
  invalid.criteria.find((c) => c.id === "R2")!.fields = ["备注", "备注"];
  assert.match(requirementGaps(invalid)[0].reason, /R2.*关联字段/);
  const start = await f.preview(plan);
  assert.deepEqual(start.issues, []);
  const run = await supply(await both(f, await f.start(start), false), f.post);
  const diffs = differences(plan, run.steps);
  assert.deepEqual(diffs[0].requirements, ["R1"]);
  assert.match(run.report!.body, /必填不同，Web 是，H5 否 · 关联要求 R1/);
  assert.match(run.report!.body, /R2 .* 关联字段 备注/);
  assert.match(exceptionPoints(run)[0].description, /关联要求 R1/);
  const changed = structuredClone(plan);
  changed.parity!.exceptions.push({
    match: diffs[0].match,
    basis: "此约定仅适用于原要求",
  });
  changed.criteria.find((x) => x.id === "R2")!.fields = ["备注", "举证"];
  assert.deepEqual(differences(changed, run.steps)[0].requirements, [
    "R1",
    "R2",
  ]);
  assert.equal(differences(changed, run.steps)[0].basis, undefined);
  assert(planChanges(plan, changed).some((x) => x.includes("R2 关联字段")));
  const edit = editable(run.plan);
  edit.subjects[1].sha = "h5-v2";
  const next = await f.preview(edit, run.id);
  assert.ok(next.reuse.includes("proof.R2"));
  assert.ok(!next.reuse.includes("proof.R1"));
  assert.match(
    next.reuseDetails!.find((x) => x.node === "proof.R1")!.reason,
    /整体验收/,
  );
  const redo = await f.start(next);
  const pass = await supply(await both(f, redo, true), f.post);
  assert.equal(pass.report?.grade, "通过");
  assert.equal(stepOf(pass, "proof.R2").reused, run.id);
  assert.equal(stepOf(pass, "proof.R1").reused, undefined);
});
