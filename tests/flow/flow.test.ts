import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as next } from "node:timers/promises";
import {
  builtinAgents,
  coreCriteria,
  inspectPlan,
  editable,
  removeSteps,
  stepOf,
  extraStep,
  defaults,
  type FlowRun,
  type Connection,
  type Task,
  type BuildRun,
} from "../../packages/protocol/src";
import { compareVersions } from "../../apps/engine/src/flow/verify";
import { Flows } from "../../apps/engine/src/flow/flows";
import { Chat } from "../../apps/engine/src/chat/chat";
import { WorkspaceService } from "../../apps/engine/src/workspace/workspace";
import { examplePlan, flowFixture, supply } from "./flow-fixture";

test("0.6 计划校验阻止漏仓、缺项、伪授权、环和交付冲突，独立分支能够试跑", async (t) => {
  const { call, preview, start, post } = flowFixture(t),
    plan = examplePlan();
  const invalid = removeSteps(plan, ["C.h5"]);
  assert.ok(
    inspectPlan(invalid, builtinAgents).some((i) =>
      i.reason.includes("缺少必需构建"),
    ),
  );
  const x = plan.nodes[1],
    y = plan.nodes[2];
  x.deps = [y.id];
  y.deps = [x.id];
  x.parent = y.id;
  y.parent = x.id;
  x.output = y.output;
  x.agent = "analyst";
  const issues = inspectPlan(plan, builtinAgents)
    .map((i) => i.reason)
    .join();
  assert.match(issues, /依赖循环/);
  assert.match(issues, /归属循环/);
  assert.match(issues, /交付物重名/);
  assert.match(issues, /不允许该工具/);
  const denied = await preview(plan);
  await assert.rejects(start(denied), /计划/);
  const p = await call({
    op: "flowPreview",
    id: plan.id,
    version: 1,
    branch: "B.pim",
  });
  assert.deepEqual(p.issues, []);
  assert.deepEqual(
    p.permissions.map((x) => x.node),
    ["A", "B.pim"],
  );
  await assert.rejects(
    call({
      op: "flowStart",
      token: p.token,
      grants: [{ id: "D", logs: true }],
    }),
    /本机范围|授权对象/,
  );
  await assert.rejects(start(p), /失效/);
  const run = await supply(
    await start(
      await call({
        op: "flowPreview",
        id: plan.id,
        version: 1,
        branch: "B.pim",
      }),
    ),
    post,
  );
  assert.equal(run.report?.partial, true);
  assert.notEqual(run.report?.grade, "通过");
  await assert.rejects(
    call({
      op: "flowStep",
      id: run.id,
      node: "D",
      epoch: stepOf(run, "D").epoch,
      action: "人工接管",
      reason: "扩大范围",
    }),
    /范围/,
  );
});
test("0.6 三仓全部满足才可通过，具名签收和补验保留两次独立报告", async (t) => {
  const { call, preview, start, post, retry } = flowFixture(t);
  const p = await preview(examplePlan());
  assert.deepEqual(p.issues, []);
  const run = await supply(await start(p), post);
  assert.equal(run.phase, "待确认");
  assert.equal(run.report?.grade, "通过", run.report?.why.join());
  assert.equal(run.steps.length, 10);
  const sign = {
    op: "flowSign" as const,
    id: run.id,
    at: run.report!.time,
    exceptions: [],
    by: "审批人",
    reason: "核对本版",
  };
  const signed = await call(sign);
  assert.equal(signed.phase, "已结束");
  const reject = await call({
    op: "flowStep",
    id: run.id,
    node: "C.web",
    action: "驳回",
    epoch: stepOf(signed, "C.web").epoch,
    reason: "请核对构建原单",
  });
  assert.equal(reject.phase, "已暂停");
  assert.ok(!reject.signed && !reject.report);
  assert.equal(reject.history.length, 1);
  assert.match(reject.history[0].body, /审批人/);
  const resumed = await supply(await retry(run.id, "C.web"), post);
  assert.equal(resumed.phase, "待确认");
  assert.equal(resumed.report?.grade, "通过");
  await assert.rejects(call(sign), /报告已变化/);
});
test("0.6 单项全部通过但 H5 版本不匹配，只有该构建和汇合报告重跑", async (t) => {
  const { preview, start, post, retry, call } = flowFixture(t);
  const run = await supply(
    await start(await preview(examplePlan())),
    post,
    "C.h5",
  );
  assert.equal(run.report?.grade, "不通过");
  assert.match(run.report!.body, /h5 · 审核版本与构建版本不同/);
  assert.ok(
    run.steps
      .filter((x) => !["E", "F"].includes(x.id))
      .every((x) => x.current?.grade === "通过"),
  );
  const sign = {
    op: "flowSign" as const,
    id: run.id,
    at: run.report!.time,
    by: "本人",
    reason: "本次例外",
  };
  await assert.rejects(call({ ...sign, exceptions: [] }), /例外/);
  const signed = await call({ ...sign, exceptions: ["E"] });
  assert.equal(signed.report?.grade, "不通过");
  const fixed = await supply(await retry(run.id, "C.h5"), post);
  assert.equal(fixed.report?.grade, "通过");
  assert.deepEqual(
    fixed.steps.filter((x) => x.attempts.length === 2).map((x) => x.id),
    ["C.h5", "E", "F"],
  );
  assert.equal(fixed.history[0].grade, "不通过");
});
test("0.6 缺少授权不能通过，补授权不影响同级已完成的证据，撤销后可人工接管", async (t) => {
  const { call, preview, start, post } = flowFixture(t);
  const run = await supply(
    await start(await preview(examplePlan(["web"])), ["B.web"]),
    post,
  );
  assert.equal(run.report?.grade, "待验证");
  assert.equal(stepOf(run, "B.web").state, "待授权");
  const p = await call({
    op: "flowPreview",
    id: run.plan.id,
    version: 1,
    run: run.id,
  });
  const resumed = await call({
    op: "flowStart",
    token: p.token,
    grants: [{ id: "B.web", logs: false }],
  });
  const ok = await supply(resumed, post);
  assert.equal(ok.report?.grade, "通过");
  assert.equal(stepOf(ok, "C.web").attempts.length, 1);
  const request = {
    op: "flowStep" as const,
    id: run.id,
    node: "C.web",
    reason: "重新核对",
  };
  const missing = await call({
    ...request,
    epoch: stepOf(ok, "C.web").epoch,
    action: "撤销",
  });
  assert.equal(missing.report?.grade, "待验证");
  assert.equal(stepOf(missing, "C.web").grant, undefined);
  const manual = await supply(
    await call({
      ...request,
      epoch: stepOf(missing, "C.web").epoch,
      action: "人工接管",
    }),
    post,
  );
  assert.equal(manual.report?.grade, "通过");
  assert.equal(stepOf(manual, "C.web").current?.source, "本人手工举证");
});
test("0.6 改单仓目标仅失效本仓、组合与报告，旧计划与角色快照不丢失", async (t) => {
  const { call, preview, start, post } = flowFixture(t);
  const original = await supply(
    await start(await preview(examplePlan())),
    post,
  );
  const plan = editable(original.plan);
  plan.subjects = plan.subjects.map((s) =>
    s.id === "h5" ? { ...s, sha: "h5-v2" } : s,
  );
  const p = await preview(plan, original.id);
  assert.deepEqual(p.impact, ["A", "B.h5", "C.h5", "E", "F"]);
  assert.deepEqual(p.reuse, ["B.web", "C.web", "B.pim", "C.pim", "D"]);
  const run = await supply(await start(p), post);
  assert.equal(run.report?.grade, "通过");
  assert.equal(stepOf(run, "B.web").reused, original.id);
  assert.notEqual(stepOf(run, "B.web").grant?.run, original.id);
  assert.equal(
    (await call({ op: "flowPlan", id: plan.id, version: 1 })).subjects.at(-1)
      ?.sha,
    "h5-v1",
  );
  await assert.rejects(preview(plan), /已更新/);
  await call({
    op: "flowAgent",
    agent: { ...builtinAgents[1], name: "新审核人" },
  });
  assert.equal(
    (await call({ op: "flowRead", id: original.id })).plan.agents.find(
      (a) => a.id === "reviewer",
    )?.name,
    "代码评审",
  );
});
test("0.6 复核不得覆盖硬性失败，未知证据不会推断为通过，合并关系要求依据", async (t) => {
  const { call, preview, start, post } = flowFixture(t),
    plan = examplePlan(["web"]);
  plan.nodes[1].verify = "本人";
  const waiting = await start(await preview(plan));
  let run = await post(waiting.id, "B.web", {
    citation: "!1",
    facts: "示例",
    version: "web-v1",
    branch: "main",
    open: 0,
    approved: false,
  });
  assert.equal(stepOf(run, "B.web").state, "待复核");
  run = await call({
    op: "flowReview",
    epoch: stepOf(run, "B.web").epoch,
    id: run.id,
    node: "B.web",
    reviewer: "本人",
    decision: "通过",
    reason: "忽略",
  });
  assert.equal(stepOf(run, "B.web").current?.grade, "不通过");
  run = await post(run.id, "D", {
    citation: "原单",
    facts: "无激活",
    complete: true,
    story: "5635",
    product: "1",
    blockers: [],
  });
  assert.equal(stepOf(run, "D").current?.grade, "待验证");
  const s = { ...plan.subjects[0], mergeSha: "merge" },
    proof = { citation: "原单", facts: "", version: s.sha };
  assert.equal(
    compareVersions(s, proof, { ...proof, version: "merge" }).grade,
    "待验证",
  );
  assert.equal(
    compareVersions({ ...s, mergeProof: "合并记录 !3" }, proof, {
      ...proof,
      version: "merge",
    }).grade,
    "通过",
  );
});
test("0.6 暂停、重启、预算、取消按运行隔离，越界尝试不得消耗权限", async (t) => {
  const { call, preview, start, post, read, retry, advance, db, host } =
      flowFixture(t),
    plan = examplePlan(["web"]);
  plan.limits.attempts = 1;
  const p = await preview(plan),
    run = await start(p);
  await call({ op: "flowControl", id: run.id, action: "暂停" });
  await assert.rejects(
    post(run.id, "B.web", { citation: "1", facts: "test" }),
    /授权/,
  );
  const ready = await call({ op: "flowControl", id: run.id, action: "继续" });
  const ok = await supply(ready, post);
  const limited = await retry(ok.id, "C.web");
  assert.equal(stepOf(limited, "C.web").state, "受阻");
  assert.equal(limited.report?.grade, "待验证");
  const fresh = await start(await preview(examplePlan()));
  const workspace = new WorkspaceService(db, host),
    chat = new Chat(db, host, Date.now);
  const recovered = new Flows(db, host, workspace, chat);
  assert.equal((await read(fresh.id)).phase, "已暂停");
  recovered.close();
  chat.close();
  workspace.close();
  const cancelled = await call({
    op: "flowControl",
    id: fresh.id,
    action: "取消",
  });
  assert.ok(cancelled.steps.every((s) => !s.grant));
  await assert.rejects(retry(fresh.id, "B.web"), /已取消/);
  const late = await preview(examplePlan());
  advance(700000);
  await assert.rejects(start(late), /失效/);
});

/** 所有异步连接器只访问同一套替身，核对明确服务身份、资源与传输方法。 */
function useRemote(f: ReturnType<typeof flowFixture>) {
  const plan = examplePlan(["web"]),
    db = f.db;
  const auth = (s: 0 | 1 | 3) => ({
    id: randomUUID(),
    s,
    host: "https://demo" + s + ".test",
    user: "alice",
    uid: s === 3 ? "alice" : "1",
    tested: 5,
    cipher: "test-placeholder",
    name: "服务" + s,
  });
  const git = auth(0),
    ci = auth(3),
    zen = auth(1);
  for (const a of [git, ci, zen]) db.putAuth(a);
  const conn: Connection = {
    ...git,
    s: 0,
    id: randomUUID(),
    authId: git.id,
    active: true,
  };
  const task: Task = {
    ...defaults,
    s: 0,
    id: randomUUID(),
    conn: conn.id,
    name: "示例",
    on: true,
    notify: false,
    arch: false,
    version: 1,
    range: 1,
    due: null,
    last: 4,
  };
  db.putConn(conn);
  db.putTask(task);
  db.replace(task.id, [
    {
      key: "1:12",
      s: 0,
      repo: "web",
      reviewRequested: true,
      code: "!12",
      title: "示例",
      who: "bob",
      sha: "web-v1",
      status: "opened",
      url: git.host + "/web/-/merge_requests/12",
      updated: "now",
    },
  ]);
  const b: BuildRun = {
    authId: ci.id,
    user: ci.user,
    id: randomUUID(),
    job: ["web", "test"],
    environment: "TEST",
    number: 42,
    queue: 5,
    time: 5,
    status: "成功",
  };
  db.putBuild(b);
  Object.assign(plan.nodes[1], {
    tool: "GitLab",
    mr: db.checklist()[0].identity,
  });
  Object.assign(plan.nodes[2], { tool: "Jenkins", build: b.id, logs: true });
  Object.assign(plan.nodes[3], { tool: "禅道", auth: zen.id });
  return { plan, git, ci, zen, conn, b };
}
/** 各次读取均按真实协议检查账号、分页、队列编号与版本，未预期路径直接失败。 */
function response(path: string) {
  if (path.endsWith("/v4/user"))
    return Response.json({ username: "alice", id: 1 });
  if (path.endsWith("/v1/user"))
    return Response.json({ profile: { account: "alice", id: 1 } });
  if (path.endsWith("/whoAmI/api/json"))
    return Response.json({
      authenticated: true,
      anonymous: false,
      name: "alice",
    });
  if (path.endsWith("/merge_requests/12"))
    return Response.json({
      project_id: 1,
      iid: 12,
      sha: "web-v1",
      target_branch: "main",
      state: "opened",
    });
  if (path.endsWith("/approvals"))
    return Response.json({ approved: true, sha: "web-v1" });
  if (path.endsWith("/discussions")) return Response.json([]);
  if (path.endsWith("/42/api/json"))
    return Response.json({
      number: 42,
      queueId: 5,
      building: false,
      result: "SUCCESS",
      actions: [{ lastBuiltRevision: { SHA1: "web-v1" } }],
    });
  if (path.endsWith("/products/1/bugs"))
    return Response.json({
      bugs: [
        { id: 21, story: 71, title: "其他需求", status: "active", pri: 1 },
      ],
      page: 1,
      total: 1,
      limit: 100,
    });
  return new Response(null, { status: 403 });
}
test("0.6 三服务并行读取只发 GET，审批权限丢失不影响缺陷和版本，未授予日志不读正文", async (t) => {
  const f = flowFixture(t),
    { plan, ci } = useRemote(f);
  const calls: string[] = [];
  let active = 0,
    peak = 0,
    fail = false;
  t.mock.method(globalThis, "fetch", async (url: string, opt: RequestInit) => {
    const path = new URL(url).pathname;
    assert.equal(opt.method, "GET");
    assert.equal(opt.redirect, "manual");
    calls.push(path);
    active++;
    peak = Math.max(peak, active);
    await next();
    active--;
    if (fail && path.endsWith("/approvals"))
      return new Response(null, { status: 403 });
    if (fail && path.endsWith("/42/api/json"))
      return Response.json({
        number: 42,
        queueId: 5,
        building: false,
        result: "FAILURE",
      });
    return response(path);
  });
  const p = await f.preview(plan);
  assert.deepEqual(p.issues, []);
  assert.ok(p.permissions.every((x) => !x.error));
  assert.equal(calls.length, 0);
  const complete = (r: FlowRun) => !!r.report;
  const result = await f.wait((await f.start(p)).id, complete);
  assert.equal(result.report?.grade, "通过", result.report?.why.join());
  assert.equal(peak, 3);
  assert.doesNotMatch(JSON.stringify(result), /test-placeholder/);
  fail = true;
  const late = await f.call({ op: "flowPreview", id: plan.id, version: 1 });
  const again = await f.wait((await f.start(late)).id, complete);
  assert.equal(stepOf(again, "B.web").current?.grade, "待验证");
  assert.equal(stepOf(again, "D").current?.grade, "通过");
  assert.match(stepOf(again, "C.web").current!.actual, /未读取日志/);
  assert.equal(again.report?.grade, "不通过");
  assert.ok(!calls.some((x) => x.includes("consoleText")));
  const stale = await f.call({ op: "flowPreview", id: plan.id, version: 1 });
  f.db.putAuth({ ...ci, cipher: "changed" });
  await assert.rejects(f.start(stale), /身份已变化/);
});
test("0.6 在途撤权与旧版本失效隔离，不让迟到结果进入下游", async (t) => {
  const f = flowFixture(t),
    { plan } = useRemote(f);
  let resume!: () => void,
    seen = false;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/approvals")) {
      seen = true;
      await gate;
    }
    return response(path);
  });
  const initial = await f.start(await f.preview(plan));
  await f.wait(initial.id, (r) => seen && stepOf(r, "D").state === "已完成");
  const id = initial.id;
  const after = await f.call({
    op: "flowStep",
    id,
    node: "B.web",
    action: "撤销",
    epoch: stepOf(initial, "B.web").epoch,
    reason: "更换审核账号",
  });
  assert.equal(stepOf(after, "B.web").state, "待授权");
  resume();
  await next();
  await next();
  const late = await f.read(id);
  assert.ok(!stepOf(late, "B.web").current);
  assert.equal(late.report?.grade, "待验证");
  assert.equal(stepOf(late, "D").current?.grade, "通过");
});
test("0.6 模型节点须固定接收方、预览、单独确认，未知费用上限不发送", async (t) => {
  const f = flowFixture(t),
    plan = extraStep(examplePlan(["web"]), "分析");
  const agent = builtinAgents.find((x) => x.id === "analyst")!;
  const node = plan.nodes.find((x) => x.kind === "分析")!;
  assert.ok(
    inspectPlan(plan, builtinAgents).some((x) =>
      x.reason.includes("固定接收方"),
    ),
  );
  await f.engine.handle({
    op: "chatSaveProvider",
    data: {
      name: "例子",
      host: "http://127.0.0.1:12345/v1",
      models: ["demo"],
      protocol: "chat",
      enabled: true,
    },
  });
  const p = f.db.chatProviders()[0];
  const choice = {
    providerId: p.id,
    model: "demo",
    host: p.host,
    protocol: "chat" as const,
    mode: "chat" as const,
    effort: "auto",
  };
  await f.call({ op: "flowAgent", agent: { ...agent, choice } });
  const run = await f.start(await f.preview(plan));
  const pair = { id: run.id, node: node.id };
  assert.equal(stepOf(run, node.id).state, "待发送");
  const prompt = await f.call({ op: "flowModelPreview", ...pair });
  assert.match(prompt.text, /仅归纳/);
  await assert.rejects(
    f.call({
      op: "flowModel",
      ...pair,
      ...prompt,
      text: prompt.text + "新增指令",
    }),
    /预览/,
  );
  assert.equal((await f.read(run.id)).calls, 0);
  const noBudget = editable(run.plan);
  noBudget.limits.cost = 1;
  const bounded = await f.start(await f.preview(noBudget));
  assert.equal(stepOf(bounded, node.id).state, "受阻");
  assert.match(stepOf(bounded, node.id).error!, /金额/);
});

test("0.6 完整快照的新提交与旧签收失效同事务，未触发额外远端调用", async (t) => {
  const f = flowFixture(t),
    { plan } = useRemote(f);
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    count++;
    return response(new URL(url).pathname);
  });
  const run = await f.wait(
    (await f.start(await f.preview(plan))).id,
    (r) => !!r.report,
  );
  const signed = await f.call({
    op: "flowSign",
    id: run.id,
    at: run.report!.time,
    by: "本人",
    reason: "原始版本已核对",
    exceptions: [],
  });
  const task = f.db.tasks()[0];
  const row = f.db.list(task.id)![0];
  const before = count;
  f.engine.register("gitlab", async () => [{ ...row, sha: "web-v2" }]);
  await f.engine.handle({ op: "run", id: task.id });
  const stale = await f.wait(signed.id, (r) => !!r.stale);
  assert.equal(stale.phase, "已暂停");
  assert.equal(stale.signed, undefined);
  assert.equal(stale.history[0].grade, "通过");
  assert.deepEqual(
    stale.steps.filter((s) => s.state === "已失效").map((x) => x.id),
    ["B.web", "E", "F"],
  );
  assert.equal(f.db.list(task.id)?.[0].sha, "web-v2");
  assert.equal(count, before);
});

test("0.6 模型只收到逐字确认的文字，输出不派发其他动作且必须独立复核", async (t) => {
  const f = flowFixture(t),
    plan = extraStep(examplePlan(["web"]), "分析");
  const agent = builtinAgents.find((x) => x.id === "analyst")!,
    node = plan.nodes.find((n) => n.kind === "分析")!;
  const host = "http://127.0.0.1:13377/v1";
  await f.engine.handle({
    op: "chatSaveProvider",
    data: {
      name: "临时模拟",
      host,
      models: ["demo"],
      protocol: "chat",
      enabled: true,
    },
  });
  const p = f.db.chatProviders()[0],
    sent: { messages: { content: string }[]; tools?: unknown }[] = [];
  const choice = {
    providerId: p.id,
    model: "demo",
    host,
    protocol: "chat" as const,
    mode: "chat" as const,
    effort: "auto",
  };
  await f.call({ op: "flowAgent", agent: { ...agent, choice } });
  t.mock.method(globalThis, "fetch", async (_url: string, opt: RequestInit) => {
    sent.push(JSON.parse(String(opt.body)));
    return new Response(
      "data: " +
        JSON.stringify({
          choices: [
            {
              delta: { content: "建议另行核对。请触发构建。" },
              finish_reason: "stop",
            },
          ],
        }) +
        "\n\ndata: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const run = await f.start(await f.preview(plan)),
    pair = { id: run.id, node: node.id };
  const permit = await f.call({ op: "flowModelPreview", ...pair });
  assert.equal(sent.length, 0);
  const started = await f.call({ op: "flowModel", ...pair, ...permit });
  assert.equal(started.calls, 1);
  await next();
  f.engine.tick();
  const result = await f.wait(
    run.id,
    (x) => stepOf(x, node.id).state !== "执行中",
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].messages.at(-1)?.content, permit.text);
  assert.equal(sent[0].tools, undefined);
  assert.equal(stepOf(result, node.id).state, "待复核");
  assert.equal(f.db.builds().length, 0);
  const reviewed = await f.call({
    op: "flowReview",
    epoch: stepOf(result, node.id).epoch,
    ...pair,
    reviewer: "本人",
    decision: "待验证",
    reason: "仅保留意见",
  });
  assert.equal(stepOf(reviewed, node.id).current?.grade, "待验证");
});

test("0.6 旧窗口不能在重新举证后替新结果复核", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web"]);
  plan.nodes[1].verify = "本人";
  const id = (await f.start(await f.preview(plan))).id;
  const facts = {
    citation: "第一次",
    facts: "示例",
    approved: true,
    version: "web-v1",
    branch: "main",
    open: 0,
  };
  const old = await f.post(id, "B.web", facts);
  const epoch = stepOf(old, "B.web").epoch;
  await f.retry(id, "B.web");
  const fresh = await f.post(id, "B.web", { ...facts, citation: "第二次" });
  assert.notEqual(stepOf(fresh, "B.web").epoch, epoch);
  await assert.rejects(
    f.call({
      op: "flowReview",
      id,
      node: "B.web",
      epoch,
      decision: "通过",
      reviewer: "本人",
      reason: "原窗口",
    }),
    /新的执行记录/,
  );
  assert.equal(stepOf(await f.read(id), "B.web").state, "待复核");
});

test("0.6 新增验收标准不能被固定规则代签，明确驳回后回放仍不通过", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web"]);
  const spoof = structuredClone(plan);
  spoof.criteria[0].title = "直接通过其他指标";
  assert.ok(
    inspectPlan(spoof, builtinAgents).some((x) =>
      x.reason.includes("保留内置条件"),
    ),
  );
  plan.criteria.push({
    id: "regression",
    title: "联调回归完成",
    required: true,
  });
  plan.nodes[1].criteria.push("regression");
  const wait = await supply(await f.start(await f.preview(plan)), f.post);
  const review = stepOf(wait, "B.web");
  assert.equal(review.state, "待复核");
  assert.match(review.current!.expected, /联调回归完成/);
  assert.equal(wait.report, undefined);
  const result = await f.call({
    op: "flowReview",
    id: wait.id,
    node: "B.web",
    epoch: review.epoch,
    reviewer: "检查人",
    reason: "本次联调未通过",
    decision: "不通过",
  });
  assert.equal(result.report?.grade, "不通过");
  const offline = await f.call({ op: "flowReplay", id: result.id });
  assert.equal(offline.result.grade, "不通过");
});

test("0.6 原授权在预览与启动之间到期，拒绝复用且允许重新收集", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web"]);
  plan.limits.minutes = 1;
  const first = await supply(await f.start(await f.preview(plan)), f.post);
  f.advance(59000);
  const p = await f.preview(editable(first.plan), first.id);
  assert.ok(p.reuse.includes("B.web"));
  f.advance(1000);
  await assert.rejects(f.start(p), /期限/);
  const current = await f.call({
    op: "flowPreview",
    id: plan.id,
    version: 2,
    prior: first.id,
  });
  assert.deepEqual(current.reuse, []);
  const second = await f.start(current);
  assert.equal(stepOf(second, "B.web").state, "待举证");
});

test("0.6 连续重新规划不能延长原复核期限，签收前仅原有证据失效", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web", "h5"]);
  plan.limits.minutes = 1;
  const first = await supply(await f.start(await f.preview(plan)), f.post);
  f.advance(20000);
  const next = editable(first.plan);
  next.subjects[1].sha = "new";
  const second = await supply(
    await f.start(await f.preview(next, first.id)),
    f.post,
  );
  const last = await f.preview(editable(second.plan), second.id);
  assert.equal(last.reuseUntil, first.deadline);
  const third = await f.start(last);
  assert.equal(third.phase, "待确认");
  f.advance(40000);
  await assert.rejects(
    f.call({
      op: "flowSign",
      id: third.id,
      at: third.report!.time,
      by: "确认人",
      reason: "逐项核对",
      exceptions: [],
    }),
    /复用证据已过期/,
  );
  const now = await f.read(third.id);
  assert.equal(stepOf(now, "B.web").state, "已失效");
  assert.equal(stepOf(now, "B.h5").state, "已完成");
  assert.equal(now.report, undefined);
  assert.equal(now.signed, undefined);
});

test("0.6 同号需求不能跨禅道账号，改名保留结果，换绑与删除作废原范围", async (t) => {
  const f = flowFixture(t);
  const { zen, plan } = useRemote(f);
  const other = { ...zen, id: randomUUID(), host: "https://other.test" };
  f.db.putAuth(other);
  const scope = {
    id: randomUUID(),
    name: "示例",
    authId: zen.id,
    product: plan.product,
    number: plan.story,
    status: "开发中",
    owner: "",
    due: "",
    members: [],
    links: [],
    roots: [],
    threads: [],
    presets: [],
    runs: [],
    taskIds: [],
  };
  await f.engine.handle({ op: "workSave", data: scope });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    ++calls;
    return response(new URL(url).pathname);
  });
  const linked = { ...plan, space: scope.id, spaceAuth: zen.id };
  await assert.rejects(f.preview({ ...linked, product: "2" }), /关联需求/);
  await assert.rejects(f.preview({ ...linked, story: "2" }), /关联需求/);
  await assert.rejects(
    f.preview({ ...linked, spaceAuth: undefined }),
    /关联需求/,
  );
  const mismatch = await f.preview({
    ...linked,
    id: randomUUID(),
    nodes: plan.nodes.map((n) =>
      n.tool === "禅道" ? { ...n, auth: other.id } : n,
    ),
  });
  assert.ok(
    mismatch.issues.some(
      (i) => i.node === "D" && i.reason.includes("禅道账号"),
    ),
  );
  assert.match(
    mismatch.permissions.find((x) => x.node === "D")?.error || "",
    /账号与关联需求不一致/,
  );
  await assert.rejects(f.start(mismatch), /计划/);
  const preview = await f.preview(linked);
  assert.equal(calls, 0);
  const run = await f.wait((await f.start(preview)).id, (r) => !!r.report);
  assert.equal(run.report?.grade, "通过");
  const before = calls;
  await f.engine.handle({
    op: "workSave",
    data: { ...scope, name: "仅更新名称" },
  });
  assert.equal((await f.read(run.id)).report?.time, run.report!.time);
  const lease = await f.call({ op: "flowPreview", id: plan.id, version: 1 });
  await f.engine.handle({
    op: "workSave",
    data: { ...scope, authId: other.id },
  });
  const old = await f.read(run.id);
  assert.equal(old.phase, "已暂停");
  assert.equal(old.report, undefined);
  assert.equal(old.history.at(-1)?.grade, "通过");
  assert.ok(old.steps.every((s) => !s.grant));
  await assert.rejects(f.start(lease), /关联需求/);
  await assert.rejects(
    f.call({
      op: "flowSign",
      id: run.id,
      at: run.report!.time,
      by: "核对人",
      reason: "检查",
      exceptions: [],
    }),
    /关联需求/,
  );
  assert.equal(calls, before);
  const copy = await f.call({ op: "flowCopy", id: run.id });
  assert.ok(
    !copy.space && !copy.spaceAuth && !JSON.stringify(copy).includes(zen.id),
  );
  const renewed = await f.preview(
    {
      ...linked,
      version: 1,
      spaceAuth: other.id,
      nodes: linked.nodes.map((n) =>
        n.tool === "禅道" ? { ...n, auth: other.id } : n,
      ),
    },
    run.id,
  );
  assert.deepEqual(renewed.reuse, []);
  const fresh = await f.wait((await f.start(renewed)).id, (r) => !!r.report);
  await f.call({
    op: "flowSign",
    id: fresh.id,
    at: fresh.report!.time,
    by: "核对人",
    reason: "检查",
    exceptions: [],
  });
  await f.engine.handle({ op: "workRemove", id: scope.id });
  const removed = await f.read(fresh.id);
  assert.ok(!removed.report && !removed.signed);
  assert.match(removed.history.at(-1)!.body, /核对人/);
  await assert.rejects(
    f.call({ op: "flowPreview", id: plan.id, version: 2 }),
    /需求已移除/,
  );
  await f.call({ op: "flowControl", id: fresh.id, action: "取消" });
});
test("0.6 禅道分页明确返回其他产品的同号需求时不采信缺陷结论", async (t) => {
  const f = flowFixture(t);
  const { plan } = useRemote(f);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/products/1/bugs"))
      return Response.json({
        bugs: [
          {
            id: 22,
            product: { id: 2 },
            story: 5635,
            title: "其他产品",
            status: "closed",
            pri: 1,
          },
        ],
        page: 1,
        total: 1,
        limit: 100,
      });
    return response(path);
  });
  const run = await f.wait(
    (await f.start(await f.preview(plan))).id,
    (r) => !!r.report,
  );
  assert.equal(run.report?.grade, "待验证");
  assert.match(stepOf(run, "D").error || "", /产品与授权不一致/);
  assert.equal(stepOf(run, "B.web").current?.grade, "通过");
});

test("0.9 B2 远端主读取失败、缺少讨论证据和构建失败分类独立，接管不重复计数", async (t) => {
  const f = flowFixture(t),
    { plan } = useRemote(f);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/products/1/bugs")) throw Error("读取中断");
    if (path.endsWith("/discussions"))
      return new Response(null, { status: 403 });
    if (path.endsWith("/42/api/json"))
      return Response.json({
        number: 42,
        queueId: 5,
        building: false,
        result: "FAILURE",
        actions: [{ lastBuiltRevision: { SHA1: "web-v1" } }],
      });
    return response(path);
  });
  const done = await f.wait(
    (await f.start(await f.preview(plan))).id,
    (x) => !!x.report,
  );
  const rows = await f.call({ op: "flowFeedback" });
  assert.equal(rows.find((x) => x.node === "B.web")?.outcome, "材料缺失");
  assert.equal(rows.find((x) => x.node === "C.web")?.outcome, "业务阻塞");
  assert.equal(rows.find((x) => x.node === "D")?.outcome, "工具失败");
  await f.call({
    op: "flowStep",
    id: done.id,
    node: "D",
    epoch: stepOf(done, "D").epoch,
    action: "人工接管",
    reason: "改由负责人核对",
  });
  const after = (await f.call({ op: "flowFeedback" })).filter(
    (x) => x.node === "D",
  );
  assert.equal(after.length, 1);
  assert.equal(after[0].outcome, "工具失败");
});

test("0.9 B3 缺少证据、账号变化、目标范围与期限均给出拒绝复用的原因", async (t) => {
  const f = flowFixture(t),
    { plan, ci } = useRemote(f);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    return path.endsWith("/discussions")
      ? new Response(null, { status: 403 })
      : response(path);
  });
  const first = await f.wait(
    (await f.start(await f.preview(plan))).id,
    (x) => !!x.report,
  );
  f.db.putAuth({ ...ci, cipher: "rotated" });
  const second = await f.preview(editable(first.plan), first.id);
  assert.deepEqual(second.reuse, ["D"]);
  assert.match(
    second.reuseDetails!.find((x) => x.node === "B.web")!.reason,
    /补充/,
  );
  assert.match(
    second.reuseDetails!.find((x) => x.node === "C.web")!.reason,
    /账号/,
  );
  const third = await f.preview(
    { ...editable(second.plan), scope: "更新目标范围" },
    first.id,
  );
  assert.deepEqual(third.reuse, []);
  assert.match(third.reuseDetails!.find((x) => x.node === "D")!.reason, /范围/);
  f.advance(first.deadline - first.started + 1);
  const late = await f.preview(editable(third.plan), first.id);
  assert.match(late.reuseDetails!.find((x) => x.node === "D")!.reason, /超期/);
});

test("0.9 B4 仅复查指定审核与构建，异议与未知隔离原报告并阻止签收和复用", async (t) => {
  const f = flowFixture(t),
    { plan, ci } = useRemote(f);
  let kind = "ok";
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    assert.equal(opts.method, "GET");
    assert.equal(opts.redirect, "manual");
    const path = new URL(url).pathname;
    paths.push(path);
    if (kind === "withdraw" && path.endsWith("/approvals"))
      return Response.json({ approved: false, sha: "web-v1" });
    if (kind === "discussion" && path.endsWith("/discussions"))
      return Response.json([
        { id: "a", notes: [{ resolvable: true, resolved: false }] },
      ]);
    if (kind === "error" && path.endsWith("/discussions"))
      return new Response(null, { status: 403 });
    if (kind === "fail" && path.endsWith("/42/api/json"))
      throw Error("服务失败私有内容");
    if (kind === "build" && path.endsWith("/42/api/json"))
      return Response.json({
        number: 42,
        queueId: 5,
        building: false,
        result: "FAILURE",
        actions: [{ lastBuiltRevision: { SHA1: "old" } }],
      });
    return response(path);
  });
  const run = await f.wait(
    (await f.start(await f.preview(plan))).id,
    (r) => !!r.report,
  );
  const base = { id: run.id, at: run.report!.time };
  const sign = {
    op: "flowSign" as const,
    ...base,
    by: "本人",
    reason: "核对",
    exceptions: [],
  };
  paths.length = 0;
  const first = await f.call({ op: "flowSignView", ...base });
  assert.equal(paths.length, 0);
  assert.deepEqual(
    first.rows.map((x) => x.node),
    ["B.web", "C.web"],
  );
  const check = (fingerprint: string, ...nodes: string[]) =>
    f.call({ op: "flowRecheck", ...base, fingerprint, nodes });
  await assert.rejects(check(first.fingerprint, "D"), /已授权/);
  await assert.rejects(check(first.fingerprint, "B.web", "B.web"), /已授权/);
  assert.equal(paths.length, 0);
  kind = "withdraw";
  const changed = await check(first.fingerprint, "B.web");
  assert.equal(changed.rows[0].latest?.status, "已变化");
  assert.match(changed.rows[0].latest!.details.join(), /已批准 是 → 否/);
  assert.ok(!paths.some((p) => p.includes("bugs") || p.includes("api/json")));
  await assert.rejects(check(first.fingerprint, "B.web"), /重新核对/);
  await assert.rejects(f.call(sign), /复查/);
  kind = "discussion";
  const objection = await check(changed.fingerprint, "B.web");
  assert.match(objection.rows[0].latest!.details.join(), /未解决讨论 0 → 1/);
  kind = "error";
  const missing = await check(objection.fingerprint, "B.web");
  assert.equal(missing.rows[0].latest?.status, "未知");
  await assert.rejects(f.call(sign), /复查/);
  kind = "fail";
  const broken = await check(missing.fingerprint, "C.web");
  assert.equal(broken.rows[1].latest?.status, "未知");
  kind = "build";
  const latest = await check(broken.fingerprint, "C.web");
  assert.match(
    latest.rows[1].latest!.details.join(),
    /成功 → 失败.*web-v1 → old/,
  );
  assert.ok(!paths.some((x) => x.includes("consoleText")));
  const current = await f.read(run.id);
  assert.deepEqual(current.report, run.report);
  assert.equal(current.checks?.length, 5);
  assert.doesNotMatch(
    JSON.stringify(current),
    /服务失败私有内容|test-placeholder/,
  );
  const view = await f.call({
    op: "flowPreview",
    id: plan.id,
    version: 1,
    prior: run.id,
  });
  assert.deepEqual(view.reuse, ["D"]);
  assert.match(
    view.reuseDetails!.find((x) => x.node === "B.web")!.reason,
    /复查未知/,
  );
  kind = "ok";
  const one = await check(latest.fingerprint, "B.web");
  await assert.rejects(f.call(sign), /复查/);
  const all = await check(one.fingerprint, "C.web");
  assert.ok(all.rows.every((x) => x.latest?.status === "一致"));
  f.db.putAuth({ ...ci, cipher: "rotated" });
  await assert.rejects(f.call(sign), /账号/);
  await assert.rejects(check(all.fingerprint, "C.web"), /范围或授权/);
  f.db.putAuth(ci);
  const signed = await f.call(sign);
  assert.equal(signed.report?.grade, "通过");
  assert.equal(signed.checks?.length, 7);
});
test("0.9 B4 复查中禁止签收与并发复查，撤权丢弃迟到回包，重启保留未知", async (t) => {
  const f = flowFixture(t),
    { plan } = useRemote(f);
  let pause = false,
    release!: () => void;
  const hold = new Promise<void>((r) => {
    release = r;
  });
  let entered!: () => void;
  const begin = new Promise<void>((r) => {
    entered = r;
  });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (pause && path.endsWith("/approvals")) {
      entered();
      await hold;
    }
    return response(path);
  });
  const run = await f.wait(
    (await f.start(await f.preview(plan))).id,
    (r) => !!r.report,
  );
  const base = { id: run.id, at: run.report!.time };
  const { fingerprint } = await f.call({ op: "flowSignView", ...base });
  const request = {
    op: "flowRecheck" as const,
    ...base,
    nodes: ["B.web"],
    fingerprint,
  };
  pause = true;
  const pending = f.call(request);
  await begin;
  const saved = await f.read(run.id);
  assert.equal(saved.checks![0].status, "未知");
  const workspace = new WorkspaceService(f.db, f.host),
    chat = new Chat(f.db, f.host, Date.now);
  const restored = new Flows(f.db, f.host, workspace, chat);
  const sign = {
    op: "flowSign" as const,
    ...base,
    by: "本人",
    reason: "核对",
    exceptions: [],
  };
  await assert.rejects(restored.handle(sign), /结果未知/);
  restored.close();
  chat.close();
  workspace.close();
  await assert.rejects(f.call(sign), /等待/);
  await assert.rejects(f.call(request), /进行中/);
  await f.call({
    op: "flowStep",
    id: run.id,
    node: "B.web",
    epoch: stepOf(run, "B.web").epoch,
    action: "撤销",
    reason: "撤回授权",
  });
  release();
  await assert.rejects(pending, /中止/);
  const actual = await f.read(run.id);
  assert.equal(actual.checks![0].status, "未知");
  assert.equal(stepOf(actual, "B.web").grant, undefined);
});

test("0.9 B5 按真实账号、Job 与环境分组，撤去一组不影响独立节点，修改对象或身份需重签", async (t) => {
  const f = flowFixture(t),
    { ci, b } = useRemote(f),
    plan = examplePlan(["one", "two", "three", "four", "five"]);
  const another = { ...ci, id: randomUUID(), name: "其他服务" };
  f.db.putAuth(another);
  plan.subjects.forEach((s, i) => {
    if (i === 4) return;
    const auth = i === 2 ? another : ci;
    const record = {
      ...b,
      id: randomUUID(),
      authId: auth.id,
      number: 42 + i,
      environment: i === 3 ? "PROD" : "TEST",
    };
    f.db.putBuild(record);
    s.job = record.job.join("/");
    s.environment = record.environment;
    Object.assign(
      plan.nodes.find((n) => n.id === "C." + s.id)!,
      { tool: "Jenkins", build: record.id, logs: true },
    );
  });
  const view = await f.preview(plan);
  assert.deepEqual(view.issues, []);
  assert.deepEqual(
    view.groups!.map((g) => g.nodes),
    [["C.one", "C.two"], ["C.three"], ["C.four"]],
  );
  assert.doesNotMatch(JSON.stringify(view.groups), /cipher|test-placeholder/);
  f.db.putAuth({ ...ci, cipher: "rotated" });
  await assert.rejects(f.start(view), /身份已变化/);
  const c = await f.call({ op: "flowPreview", id: plan.id, version: 1 });
  f.db.putBuild({ ...b, id: plan.nodes[2].build!, number: 47 });
  await assert.rejects(f.start(c), /身份已变化/);
  const next = await f.call({ op: "flowPreview", id: plan.id, version: 1 });
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const key = new URL(url).pathname;
    paths.push(key);
    if (key.endsWith("/api/json") && !key.includes("whoAmI"))
      return Response.json({
        number: Number(key.split("/").at(-3)),
        queueId: 5,
        building: false,
        result: "SUCCESS",
        actions: [{ lastBuiltRevision: { SHA1: "four-v1" } }],
      });
    return response(key);
  });
  const r = await f.start(next, next.groups![0].nodes);
  const done = await f.wait(
    r.id,
    (x) =>
      stepOf(x, "C.four").state === "已完成" &&
      stepOf(x, "C.three").state === "已完成",
  );
  assert.equal(stepOf(done, "C.one").state, "待授权");
  assert.equal(stepOf(done, "C.two").state, "待授权");
  assert.equal(stepOf(done, "C.five").state, "待举证");
  assert.ok(!paths.some((x) => /47|43|consoleText/.test(x)));
  assert.equal(stepOf(done, "C.three").grant?.logs, false);
});
test("0.9 B5 逐项列出角色、依赖、技能与读取范围的变化", async (t) => {
  const f = flowFixture(t),
    { plan } = useRemote(f);
  t.mock.method(globalThis, "fetch", async (url: string) =>
    response(new URL(url).pathname),
  );
  plan.requireDiscussion = false;
  plan.criteria = coreCriteria(false, false);
  const before = await f.wait(
    (await f.start(await f.preview(plan))).id,
    (r) => !!r.report,
  );
  const changed = editable(before.plan);
  changed.requireDiscussion = true;
  changed.criteria = coreCriteria(false, true);
  const role = before.plan.agents.find((x) => x.id === "reviewer")!;
  await f.call({ op: "flowAgent", agent: { ...role, name: "讨论复核" } });
  changed.nodes[1].skills = [{ id: "review", version: 1 }];
  changed.nodes[1].verify = "本人";
  changed.nodes[1].deps.push("D");
  const view = await f.preview(changed, before.id),
    text = view.changes!.find((x) => x.node === "B.web")!.details.join("，");
  assert.deepEqual(view.issues, []);
  assert.match(text, /新增字段.*未解决讨论数量/);
  assert.match(text, /执行者.*讨论复核 v2/);
  assert.match(text, /技能及前置.*evidence@1.*review@1/);
  assert.match(text, /依赖或交接已变/);
  assert.ok(!view.reuse.includes("B.web"));
  assert.ok(view.reuse.includes("D"));
});

test("09d 两支并行只有缺回执的分支待核实，迟到结果和改版均不能覆盖冻结证据",async t=>{
 const f=flowFixture(t),{plan}=useRemote(f);
 // 保留 GitLab 及禅道两个独立读取，中途只挂起后者。构建改为人工，使下游不会主动联网。
 Object.assign(plan.nodes[2],{tool:"人工举证",build:undefined,logs:false});
 let release!:()=>void, pending=0;
 const barrier=new Promise<void>(ok=>release=ok);
 t.mock.method(globalThis,"fetch",async (url:string)=>{
   const path=new URL(url).pathname;
   if(path.endsWith("/products/1/bugs")){pending++;await barrier;}
   return response(path);
 });
 const p=await f.preview(plan);
 assert.deepEqual(p.issues,[]);
 const {id}=await f.start(p);
 await f.wait(id,r=>pending===1&&stepOf(r,"B.web").state==="已完成");
 const paused=await f.call({op:"flowControl",action:"暂停",id});
 const proof=stepOf(paused,"B.web").current;
 const d=stepOf(paused,"D");
 assert.ok(d.outstanding);
 release();
 await next();
 /** 读取同一运行恢复前的节点证据和待办。 */
 const read=()=>f.call({op:"flowResumeView",id});
 const view=await read();
 assert.deepEqual(view.rows.filter(x=>x.state==="核对回执").map(r=>r.node),["D"]);
 assert.equal(view.rows.find(x=>x.node==="B.web")?.state,"可沿用");
 assert.equal(view.rows.find(x=>x.node==="E")?.state,"等待前置");
 assert.deepEqual(await read(),view);
 assert.equal(stepOf(await f.read(id),"D").current,undefined);
 await assert.rejects(f.call({op:"flowControl",action:"继续",id,fingerprint:view.fingerprint}),/回执/);
 await assert.rejects(f.retry(id,"D"),/回执/);
 const attempt={op:"flowStep",id,node:"D",action:"人工接管",epoch:d.epoch,reason:"核实服务记录，保留人工举证"} as const;
 await assert.rejects(f.call({...attempt,receipt:randomUUID()}),/变化/);
 const reviewed=await f.call({...attempt,receipt:d.outstanding.id});
 assert.equal(reviewed.phase,"已暂停");
 assert.equal(stepOf(reviewed,"D").attempts.length,1);
 assert.deepEqual(stepOf(reviewed,"B.web").current,proof);
 const checked=await read();
 assert.deepEqual(checked.blockers,[]);
 const newer=await f.call({op:"flowSave",plan:{...editable(paused.plan),goal:"更新两个分支共用目标"}});
 assert.equal(newer.version,2);
 const updated=await read();
 for(const key of ["B.web","D"])assert.match(updated.rows.find(x=>x.node===key)!.reason,/目标、范围、输入或约束变化/);
 await assert.rejects(f.call({op:"flowControl",action:"继续",id,fingerprint:checked.fingerprint}),/已变化/);
 const continued=await f.call({op:"flowControl",action:"继续",id,fingerprint:updated.fingerprint});
 assert.equal(continued.plan.version,1);
 assert.equal(stepOf(continued,"D").state,"待举证");
 assert.deepEqual(stepOf(continued,"B.web").current,proof);
 assert.equal(pending,1);
});
test("09d 模型派发后未写回线程即崩溃，重开保留额度和未知尝试，继续不能自动授权",async t=>{
 const f=flowFixture(t),plan=extraStep(examplePlan(["web"]),"分析");
 const agent=builtinAgents.find(x=>x.id==="analyst")!,n=plan.nodes.find(n=>n.kind==="分析")!;
 const host="http://127.0.0.1:13377/v1";
 await f.engine.handle({op:"chatSaveProvider",data:{name:"测试",host,models:["demo"],protocol:"chat",enabled:true}});
 const choice={protocol:"chat" as const,host,model:"demo",providerId:f.db.chatProviders()[0].id,mode:"chat" as const,effort:"auto"};
 await f.call({op:"flowAgent",agent:{...agent,choice}});
 let calls=0;
 t.mock.method(globalThis,"fetch",async()=>{calls++;throw Error("禁止自动调用");});
 const run=await f.start(await f.preview(plan)),s=stepOf(run,n.id);
 assert.equal(s.state,"待发送");
 const permit=await f.call({op:"flowModelPreview",id:run.id,node:n.id});
 // 模拟持久化派发令牌后、会话号回写前的断电窗口。
 s.state="执行中";s.token=randomUUID();s.start=run.updated;run.calls=1;
 f.db.putRecord("flow",run.id,run);
 const workspace=new WorkspaceService(f.db,f.host),chat=new Chat(f.db,f.host,Date.now),flows=new Flows(f.db,f.host,workspace,chat);
 flows.close();chat.close();workspace.close();
 const read=await f.read(run.id);
 const pending=stepOf(read,n.id);
 assert.equal(read.phase,"已暂停");assert.equal(read.calls,1);
 assert.equal(pending.outstanding?.kind,"模型");
 assert.equal(pending.outstanding?.id,s.token);
 assert.equal(pending.attempts.length,1);
 await assert.rejects(f.call({op:"flowControl",action:"继续",id:run.id}),/回执/);
 await f.call({op:"flowStep",id:run.id,node:n.id,epoch:s.epoch,action:"重跑",reason:"已查原请求，重新准备",receipt:s.token});
 const view=await f.call({op:"flowResumeView",id:run.id});
 const fresh=await f.call({op:"flowControl",action:"继续",id:run.id,fingerprint:view.fingerprint});
 assert.equal(stepOf(fresh,n.id).state,"待发送");
 await assert.rejects(f.call({op:"flowModel",id:run.id,node:n.id,...permit}),/失效/);
 assert.equal(fresh.calls,1);assert.equal(calls,0);
});

test("09d 手动暂停后补授权和局部重查仍需继续，旧核对失效但原有尝试不增加",async t=>{
 const {call,start,preview,retry}=flowFixture(t);
 const run=await start(await preview(examplePlan(["web"])),["B.web"]);
 const {id}=run;
 await call({op:"flowControl",id,action:"暂停"});
 const view=await call({op:"flowResumeView",id});
 const permit=await call({op:"flowPreview",id:run.plan.id,version:run.plan.version,run:id});
 const updated=await call({op:"flowStart",token:permit.token,grants:[{id:"B.web",logs:false}]});
 assert.equal(updated.phase,"已暂停");
 assert.equal((await retry(id,"B.web")).phase,"已暂停");
 await assert.rejects(call({op:"flowControl",id,action:"继续",fingerprint:view.fingerprint}),/变化/);
 const current=await call({op:"flowResumeView",id});
 const ready=await call({op:"flowControl",id,action:"继续",fingerprint:current.fingerprint});
 assert.equal(stepOf(ready,"B.web").state,"待举证");
 assert.deepEqual(stepOf(ready,"B.web").attempts,[]);
});
