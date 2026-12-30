import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { discussionAction } from "../../../packages/protocol/src/discussion/discussion.ts";
import { exampleWorkflow } from "../../../packages/protocol/src/flow/canvas.ts";
import { capturePortable } from "../../../apps/engine/src/data/portable-history.ts";
import { RestoreDesk } from "../../../apps/engine/src/data/restore.ts";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";
let desktop;
const errors = [],
  sent = [];
const items = [
  { kind: "目标", text: "消息中心", refs: [1] },
  { kind: "功能", text: "消息管理", refs: [1] },
  { kind: "功能", text: "系统通知、审批消息、业务提醒", refs: [1], parent: 2 },
  { kind: "功能", text: "实时提醒", refs: [2] },
  { kind: "功能", text: "已读管理", refs: [2] },
  { kind: "功能", text: "未读数、全部已读", refs: [2], parent: 5 },
  { kind: "待讨论", text: "SSE 或 WebSocket", refs: [2, 3] },
  { kind: "约束", text: "只做 Web", refs: [3] },
  { kind: "暂缓", text: "移动端", refs: [3] },
];
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  const { messages, stream } = JSON.parse(data);
  if (
    stream &&
    !data.includes("接下来要检查什么") &&
    !data.includes("独立核对新实例") &&
    !messages[0].content.startsWith("仅整理需求") &&
    !messages[0].content.startsWith("仅讨论需求草稿")
  ) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      'data: {"choices":[{"delta":{"content":"可比较 SSE 与 WebSocket"}}]}\n\n',
    );
    return res.end("data: [DONE]\n\n");
  }
  sent.push(messages.at(-1).content);
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      model: "gpt-4o",
      usage: { prompt_tokens: 33, completion_tokens: 7 },
      choices: [
        {
          index: 0,
          message: {
            content: data.includes("独立核对新实例")
              ? "新实例仅收到本次任务"
              : data.includes("接下来要检查什么")
                ? data.includes("生成偏题摘要")
                  ? "SKIP_SUMMARY"
                  : "核对断线样本"
                : messages[0].content.startsWith("仅讨论需求草稿")
                  ? JSON.stringify({
                      reply: "请核对标题和范围",
                      add: [],
                      moves: [],
                      changes: [
                        { item: 1, text: "全平台消息中心" },
                        { item: 8, text: "Web 和移动端" },
                      ],
                    })
                  : JSON.stringify({ items }),
          },
          finish_reason: "stop",
        },
      ],
    }),
  );
});
let app, page, sheet;
/** 后台进入普通聊天，复用本次测试自己的独立库。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(5500);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("button", { name: "对话", exact: true }).click();
  sheet = page.getByRole("region", { name: "需求画布", exact: true });
}
/** 只点击指定画布中的明确动作。 */
async function click(name) {
  if (["本机记录", "识别操作"].includes(name) && !(await sheet.locator(".dm-extra").isVisible()))
    await sheet.getByRole("button", { name: "更多操作", exact: true }).click();
  const area = ["本机调整","预览与 AI 讨论","关闭"].includes(name) && await page.locator(".chat-demand").count() ? page.locator(".chat-workspace:has(.chat-demand)") : sheet;
  await area.getByRole("button", { name, exact: true }).first().click();
}
/** 从正式业务入口回读身份和修订。 */
async function boards() {
  return page.evaluate(() => window.hub.call({ op: "demandIndex" }));
}
/** 沿用刚才界面生成的同一份需求。后续动作逐条经过桌面协议预览与采纳。 */
async function deliver(saved, step, drift) {
  const canvas = saved.id;
  let revision = saved.revision;
  /** 使用隔离窗口内的正式预加载接口。 */
  const call = (m) => page.evaluate((request) => window.hub.call(request), m);
  /** 读回冻结版或当前修订。 */
  const read = (release) =>
    call({ op: "demandRead", canvas, room: canvas, release });
  /** 每次确认都绑定真实预览，不向数据库补录状态。 */
  async function apply(action) {
    const m = { canvas, revision, action, requestId: randomUUID() };
    const p = await call({ ...m, op: "demandPreview" });
    const r = await call({
      ...m,
      op: "demandDecide",
      ticket: p.ticket,
      accept: true,
    });
    revision = r.revision;
    if (action.kind === "咨询") assert.equal(sent.at(-1), p.input.text);
    return r;
  }
  /** 推进指定任务，不能自动跳过上一项验收。 */
  const move = (node, move) => apply({ kind: "推进任务", node, move });
  /** 记录真实的本机讨论轮次。 */
  const note = (room, question, answer = "") =>
    apply({ kind: "记录", room, question, answer });
  /** 同一证明从统计回到对应原话，再从画布与验收面板核对状态。 */
  async function checkReport(node, proof, status) {
    const current = await read(),
      row = current.progress.states.find((x) => x.id === node);
    assert.equal(row.review, status);
    const samples = (await call({ op: "demandMetrics" })).filter(
      (x) => x.group === "正式" && x.kind === "画布 · 人工",
    );
    const metric = samples.find((x) => x.node === node);
    assert.equal(metric.turn, proof);
    const ratio =
      samples.filter((x) => x.passed).length +
      " / " +
      samples.filter((x) => x.passed !== undefined).length;
    await page.getByRole("button", { name: "需求画布", exact: true }).click();
    if (await sheet.getByText("全部需求", { exact: true }).count())
      await click("全部需求");
    await sheet.getByRole("button", { name: "运行统计", exact: true }).click();
    const group = sheet.locator("summary").filter({ hasText: "画布 · 人工" });
    await group.waitFor();
    assert((await group.innerText()).includes("业务通过 " + ratio));
    await group.click();
    const target = sheet
      .locator("article")
      .filter({ hasText: metric.id.slice(0, 8) });
    assert((await target.innerText()).includes(metric.status));
    await target.getByRole("button", { name: /定位样本/ }).click();
    await sheet.locator('.dm-quote[data-turn="' + proof + '"] mark').waitFor();
    await sheet
      .locator(".dm-tile")
      .filter({ hasText: "推送接口" })
      .filter({ hasText: status })
      .first()
      .waitFor();
    await sheet.getByLabel("讨论输入").fill("这一版可以交付，帮我验一下");
    await click("识别操作");
    const guide = sheet.getByLabel("操作建议");
    assert((await guide.innerText()).includes("成果 V" + row.output));
    await guide.getByRole("button", { name: /查看 推送接口/ }).click();
    assert.equal((await read()).revision, current.revision);
    await sheet
      .getByLabel("任务推进")
      .locator("strong")
      .filter({ hasText: status })
      .first()
      .waitFor();
    await click("关闭");
    console.log("PASS A87", status, ratio);
  }
  const nodes = [...saved.nodes];
  const signed = new Set([canvas]);
  const transfers = [];
  const [primary, secondary] = (
    await call({ op: "reviewList" })
  ).discussions.filter((x) => x.model === "gpt-4o");
  assert.notEqual(primary.providerId, secondary.providerId);
  /** 逐轮对照预览和回环接收端收到的真实正文。 */
  async function consult(room, what, choice = primary) {
    const before = sent.length;
    await apply({
      kind: "咨询",
      room,
      question: "接下来要检查什么 · " + what,
      choice,
      library: { picks: [], directions: [], recall: true },
      files: [],
      omit: [],
    });
    assert.equal(sent.length, before + 1);
    const text = sent.at(-1);
    assert.doesNotMatch(text, /PRIVATE_SKIP|SKIP_FILE/);
    return text;
  }
  /** 对新子项绑定唯一的显式交接字段。 */
  async function configure(n, from) {
    await apply({
      kind: "编辑",
      node: n.id,
      parent: n.parent,
      details: {
        name: n.name,
        goal: n.goal || n.name,
        scope: n.scope || "",
        kind: "人工",
        required: true,
        check: n.check || "按原始要求核对",
        delivery: n.delivery || "核验报告",
        deps: from ? [from] : n.deps,
        inputs: from ? [{ from, field: "facts", type: "文字" }] : [],
      },
    });
  }
  for (const n of nodes) await configure(n);
  const req = saved.coverage.rows.find((x) => x.title === "实时提醒");
  assert(saved.coverage.extra.includes(step.id));
  /** 只改变要求与任务的分配，不自动验收。 */
  const assign = (title, ids, requirement) =>
    apply({
      kind: "调整要求",
      requirement,
      title,
      nodes: ids,
      required: true,
      reason: "核对本期交付关联",
    });
  await assign(req.title, [step.parent, step.id], req.id);
  await move(canvas, { op: "验收设置", sign: true, automatic: false });
  const push = randomUUID(),
    front = randomUUID(),
    verify = randomUUID(),
    copy = randomUUID();
  /** 每次重做都由人明确开始。每版只接受本次采纳后新写入的证据。 */
  async function finish(
    id,
    { fail = false, until, replace = false, expiry = false } = {},
  ) {
    const v = await read();
    const retry = v.work.attempts.some((x) => x.node === id);
    if (!replace) await move(id, { op: retry ? "重试" : "开始" });
    for (const reject of fail ? [true, false] : [false]) {
      const version =
        v.work.outputs.filter((x) => x.node === id).length +
        1 +
        (fail && !reject ? 1 : 0);
      const value = id === push ? "SSE_TOPIC_" + version : "PAGE_" + version;
      await move(id, {
        op: "保存成果",
        name: "核验报告",
        body: reject
          ? "缺重连样本"
          : id === step.id
            ? "SSE 单向推送支持浏览器重连，WebSocket 适合双向。Web 消息中心只需单向，已比较延迟、兼容和断线恢复"
            : id === push
              ? "推送接口实现 " + version
              : id === copy
                ? "独立提醒文案"
                : retry
                  ? "调整重连策略并复核"
                  : "含断线和恢复样本",
        fields: [push, front].includes(id)
          ? [
              { key: "facts", value },
              { key: "grade", value: "UNSELECTED_" + version },
            ]
          : [],
      });
      await move(id, { op: "采纳版本", version });
      if (reject) {
        await assert.rejects(
          move(id, { op: "验收", version, result: "通过", reason: "缺证" }),
        );
        await move(id, {
          op: "验收",
          version,
          result: "不通过",
          reason: "缺重连样本",
        });
        continue;
      }
      if (replace) {
        const old = v.work.checks.findLast((x) => x.node === id);
        await assert.rejects(
          move(id, {
            op: "验收",
            version,
            result: "通过",
            reason: "旧证据",
            proof: old.proof,
          }),
        );
        await assert.rejects(move(id, { op: "签收" }));
      }
      const proof = await note(id, "已按当前版本核对 V" + version);
      const deadline = expiry ? Date.now() + 6500 : until;
      await move(id, {
        op: "验收",
        version,
        result: "通过",
        reason: "逐项核实",
        proof: { turn: proof.turn, part: "提问" },
        until: deadline,
      });
      if (expiry) await checkReport(id, proof.turn, "待签收");
      if (signed.has(id) && id !== canvas) await move(id, { op: "签收" });
      if (expiry) {
        await checkReport(id, proof.turn, "已签收");
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, deadline - Date.now() + 15)),
        );
        await checkReport(id, proof.turn, "需重验");
      }
    }
  }
  await finish(step.id, { fail: true });
  const q = await note(canvas, "确认接口", "A 使用 SSE / B 使用 WebSocket");
  const d = await note(canvas, "D1 只做 Web，选择 SSE");
  await apply({
    kind: "决定",
    room: canvas,
    turn: d.turn,
    question: q.turn,
    part: "提问",
    reason: "网页单向通知，沿用浏览器重连",
  });
  const reconnect = "断线后自动重连并补齐未读";
  if (drift) {
    const stray = await note(canvas, "讨论通信模块重构", "SKIP_REFACTOR");
    await apply({
      kind: "成果",
      room: canvas,
      turn: stray.turn,
      part: "回复",
      name: "SKIP_ARTIFACT",
    });
    assert.match(await consult(canvas, "生成偏题摘要"), /SKIP_REFACTOR/);
    const fork = await apply({
      kind: "探索",
      room: canvas,
      turn: d.turn,
      before: false,
      name: "连接策略",
    });
    const branch = await call({ op: "demandRead", canvas, room: fork.room });
    assert(branch.rooms.find((x) => x.id === fork.room).turns.includes(d.turn));
    await note(fork.room, "SKIP_FORK");
    const chosen = await note(fork.room, "断线要求", reconnect);
    await apply({
      kind: "采纳",
      room: fork.room,
      turn: chosen.turn,
      part: "回复",
    });
    await apply({ kind: "恢复主线", room: canvas, turn: d.turn, path: 0 });
    assert((await read()).messages.some((x) => x.answer === "SKIP_SUMMARY"));
  } else {
    const chosen = await note(canvas, "断线要求", reconnect);
    await apply({
      kind: "决定",
      room: canvas,
      turn: chosen.turn,
      question: chosen.turn,
      part: "回复",
      reason: "防止丢失未读提醒",
    });
  }
  for (const i of [1, 2, 3, 4]) {
    if (i === 4) {
      await app.close();
      app = undefined;
      await launch();
    }
    const text = await consult(
      canvas,
      "连续追问" + i,
      i < 3 ? primary : secondary,
    );
    assert.match(text, /D1 只做 Web，选择 SSE/);
    assert(text.includes(reconnect));
    assert.doesNotMatch(text, /SKIP_/);
    if (i > 1) assert(text.includes("连续追问" + (i - 1)));
  }
  const extra = [
    [push, "推送接口"],
    [front, "提醒页面"],
    [verify, "断线验证"],
    [copy, "独立提醒文案"],
  ];
  await apply({
    kind: "改计划",
    changes: extra.map(([id, name]) => ({
      op: "新增",
      id,
      name,
      parent: step.parent,
      goal: name,
      delivery: "核验报告",
      check: "逐项验证",
      required: true,
      deps: [],
      why: "按需细分",
    })),
  });
  const expanded = await read();
  for (const [id] of extra) {
    const n = expanded.nodes.find((x) => x.id === id);
    nodes.push(n);
    await configure(n, id === front ? push : id === verify ? front : undefined);
  }
  await assign(
    req.title,
    [step.parent, step.id, push, front, verify, copy],
    req.id,
  );
  for (const id of [push, copy]) {
    await move(id, { op: "验收设置", sign: true, automatic: false });
    signed.add(id);
  }
  await move(push, { op: "暂缓" });
  await app.close();
  app = undefined;
  await launch();
  assert((await read()).work.deferred.includes(push));
  await move(push, { op: "改选" });
  await finish(push);
  const deadline = Date.now() + 86400000;
  await finish(copy, { until: deadline });
  /** 页面以接收端实际收到的字段为准。 */
  async function transfer(version) {
    const text = await consult(front, "页面校验" + version);
    assert(text.includes("SSE_TOPIC_" + version));
    assert.doesNotMatch(text, /UNSELECTED_|SKIP_/);
    transfers.push(text.match(/SSE_TOPIC_\d+/g));
  }
  await transfer(1);
  await finish(front);
  await finish(verify);
  const stale = {
    canvas,
    revision,
    requestId: randomUUID(),
    action: {
      kind: "推进任务",
      node: canvas,
      move: { op: "需求状态", action: "暂停" },
    },
  };
  const previous = await call({ ...stale, op: "demandPreview" });
  const staleRevision = revision;
  await finish(push, { replace: true, expiry: true });
  await assert.rejects(
    call({
      ...stale,
      op: "demandDecide",
      ticket: previous.ticket,
      accept: true,
    }),
  );
  const changed = await read();
  assert(changed.revision > staleRevision);
  for (const id of [front, verify])
    assert(changed.work.attempts.findLast((x) => x.node === id).invalid);
  assert.equal(
    changed.work.checks.find((x) => x.node === copy).until,
    deadline,
  );
  assert(changed.progress.states.find((x) => x.id === copy).passed);
  await finish(push);
  await transfer(3);
  await finish(front);
  await finish(verify);
  await release(canvas);
  await move(canvas, { op: "签收" });
  await assign("控制资源消耗", []);
  const missing = (await read()).coverage.rows.find(
    (x) => x.title === "控制资源消耗",
  );
  assert(!missing.tasks.length);
  await assert.rejects(
    move(canvas, { op: "需求状态", action: "准备交付" }),
    /控制资源消耗/,
  );
  await assign(missing.title, [verify], missing.id);
  /** 先验子项，再回父项。独立已通过项沿用原证据。 */
  async function release(id) {
    for (const child of nodes.filter((n) => n.parent === id))
      await release(child.id);
    const row = (await read()).progress.states.find((x) => x.id === id);
    if (row.review === "待签收" && id !== canvas)
      await move(id, { op: "签收" });
    else if (!row.passed) await finish(id);
  }
  /** 待签收期间禁止交付，签收后才能冻结当前版本。 */
  async function publish() {
    await release(canvas);
    assert.equal(
      (await read()).progress.states.find((x) => x.id === canvas).review,
      "待签收",
    );
    await assert.rejects(move(canvas, { op: "需求状态", action: "准备交付" }));
    await move(canvas, { op: "签收" });
    for (const action of ["准备交付", "交付"])
      await move(canvas, { op: "需求状态", action });
  }
  await publish();
  await move(canvas, { op: "需求状态", action: "重新打开" });
  await apply({
    kind: "改计划",
    changes: [
      {
        op: "调整",
        node: step.id,
        goal: "明确重连退避策略",
        why: "修订断线处理",
      },
    ],
  });
  await move(canvas, { op: "确认范围" });
  for (const action of ["暂停", "恢复"])
    await move(canvas, { op: "需求状态", action });
  await publish();
  const end = await read();
  assert.equal(end.work.attempts.filter((a) => a.node === copy).length, 1);
  assert.equal(end.work.checks.find((c) => c.node === copy).until, deadline);
  await app.close();
  app = undefined;
  await launch();
  const reports = [];
  for (const version of [1, 2]) {
    const b = await read(version);
    assert(b.coverage.releasable);
    assert.equal(b.work.checks.at(-1).signed, version);
    assert.equal(
      b.work.checks.findLast((c) => c.node === copy).signed,
      version,
    );
    assert.equal(
      b.work.checks.findLast((c) => c.node === copy).until,
      deadline,
    );
    assert.equal(b.messages.filter((x) => x.source).length, 3);
    assert(b.marks.some((m) => m.turn === d.turn && m.question === q.turn));
    const decisions = [];
    for (const mark of b.marks.filter((m) => !m.name)) {
      const view = await call({
        op: "demandRead",
        canvas,
        release: version,
        room: mark.from || mark.room,
        around: mark.turn,
      });
      const msg = view.messages.find((x) => x.id === mark.turn);
      decisions.push(mark.part === "提问" ? msg.question : msg.answer);
    }
    assert.deepEqual(decisions, ["D1 只做 Web，选择 SSE", reconnect]);
    for (const check of b.work.checks.filter((x) => x.result === "通过")) {
      assert(
        b.work.outputs.some(
          (o) => o.node === check.node && o.version === check.version,
        ),
      );
      const proof = await call({
        op: "demandRead",
        canvas,
        release: version,
        room: check.node,
        around: check.proof.turn,
      });
      assert(
        proof.messages.some(
          (x) =>
            x.id === check.proof.turn &&
            x.question.includes("已按当前版本核对"),
        ),
      );
    }
    const metrics = await call({ op: "demandMetrics" });
    const formal = metrics.filter(
      (x) =>
        x.canvas === canvas && x.group === "正式" && x.kind === "画布 · 人工",
    );
    assert.equal(formal.length, (await read()).work.attempts.length);
    assert.equal(
      formal.reduce((s, x) => s + (x.actions ?? 0), 0),
      0,
    );
    assert(!b.nodes.some((n) => /移动端|重构/.test(n.name)));
    reports.push({
      version,
      decisions,
      transfers,
      scope: b.nodes.map((n) => n.scope),
      starts: b.work.attempts.map((x) => [x.mode, x.generation]),
      goals: b.nodes.map((n) => n.goal),
      attempts: b.work.attempts.length,
      checks: b.work.checks.map((c) => [c.version, c.result, c.signed]),
      requirements: b.coverage.rows.map((r) => [r.title, r.state]),
    });
  }
  assert.notDeepEqual(reports[0].goals, reports[1].goals);
  await apply({ kind: "提取路径", nodes: nodes.slice(1).map((n) => n.id) });
  const templates = await call({ op: "demandPatterns" });
  assert.equal(templates.length, 1);
  assert.doesNotMatch(JSON.stringify(templates), /重连|消息中心|SKIP_/);
  const metrics = await call({ op: "demandMetrics" });
  const usage = metrics.filter(
    (x) => x.canvas === canvas && x.group === "讨论",
  );
  assert.equal(usage.length, drift ? 7 : 6);
  assert.equal(sent.length, usage.length + 2);
  console.log(
    "咨询",
    usage.length,
    "已知微单位",
    usage.reduce((a, x) => a + (x.cost ?? 0), 0),
    "未知",
    usage.filter((x) => x.unknown).length,
    "探索",
    metrics.filter((x) => x.canvas === canvas && x.group === "探索").length,
  );
  const destination = randomUUID();
  /** 独立需求不继承原批准，即使复用同一个名称。 */
  async function install(revision, action) {
    const args = {
      canvas: destination,
      revision,
      action,
      requestId: randomUUID(),
    };
    const p = await call({ ...args, op: "demandPreview" });
    const submit = {
      ...args,
      op: "demandDecide",
      accept: true,
      ticket: p.ticket,
    };
    const receipt = await call(submit);
    assert.deepEqual(await call(submit), receipt);
  }
  await install(0, { kind: "新建", goal: "Web 消息中心", scope: "独立测试" });
  const [pattern] = templates;
  const bindings = pattern.steps.map(({ slot }) => ({
    slot,
    name: "新步骤" + slot,
    goal: "重新绑定",
    delivery: "记录",
    check: "复核",
  }));
  await install(1, {
    kind: "套用路径",
    parent: destination,
    pattern: pattern.id,
    version: pattern.version,
    bindings,
  });
  /** 每次回读复用实例的真实状态。 */
  const fresh = () => call({ op: "demandRead", canvas: destination });
  const next = await fresh();
  assert.equal(
    next.marks.length +
      next.messages.length +
      next.work.attempts.length +
      next.work.checks.length,
    0,
  );
  const base = { op: "demandTrial", canvas: destination, revision: 2 };
  let trial = await call({ ...base, serial: 0, move: { op: "建立" } });
  const node = next.progress.states.find((x) => x.ready).id;
  for (const move of [
    {
      op: "模拟",
      node,
      required: true,
      result: "不通过",
      body: "PRIVATE_TRIAL",
      fields: [],
    },
    { op: "单步" },
  ]) {
    trial = await call({
      ...base,
      trial: trial.id,
      serial: trial.serial,
      move,
    });
  }
  assert.equal(trial.trace[0].result, "不通过");
  assert.equal((await fresh()).work.attempts.length, 0);
  await install(2, { kind: "推进任务", node, move: { op: "开始" } });
  const official = await fresh();
  assert.equal(official.work.attempts.length, 1);
  assert.doesNotMatch(
    JSON.stringify(official),
    /PRIVATE_TRIAL|SKIP_|SSE_TOPIC_|重连策略/,
  );
  const roleData = await call({
    op: "reviewRole",
    base: 0,
    profile: {
      name: "独立核对",
      choice: primary,
      instruction: "只读",
      fields: [],
    },
  });
  const role = { id: roleData.id, version: roleData.version },
    child = randomUUID();
  const task = official.nodes.find((x) => x.id === node);
  /** 每个委派动作单独授权。 */
  const delegate = (r, move) => install(r, { kind: "推进任务", node, move });
  const grant = {
    op: "授权委派",
    roles: [role],
    inputs: [],
    parallel: 1,
    depth: 1,
    calls: 1,
  };
  const plan = {
    op: "委派清单",
    children: [
      {
        id: child,
        parent: official.work.attempts[0].id,
        role,
        goal: "独立核对新实例",
        delivery: "报告",
        inputs: [],
        acceptance: [node, ...(task.requirements ?? [])],
        required: true,
      },
    ],
  };
  await assert.rejects(delegate(3, plan));
  await delegate(3, grant);
  await delegate(4, plan);
  await delegate(5, { op: "派发协作", ids: [child] });
  assert.equal((await fresh()).deliveries[0].state, "待复核");
  assert.match(sent.at(-1), /独立核对新实例/);
  assert.doesNotMatch(sent.at(-1), /PRIVATE_TRIAL|SKIP_|SSE_TOPIC_|重连策略/);
  const old = await call({ op: "flowSave", plan: exampleWorkflow() });
  const preview = await call({
    op: "flowPreview",
    id: old.id,
    version: old.version,
  });
  const flow = await call({
    op: "flowStart",
    token: preview.token,
    grants: preview.permissions
      .filter((x) => ["人工举证", "本机规则"].includes(x.tool))
      .map((x) => ({ id: x.node, logs: false })),
  });
  assert(flow.steps.length);
  assert.doesNotMatch(JSON.stringify(flow), /PRIVATE_TRIAL|SKIP_|SSE_TOPIC_/);
  assert.equal((await read()).revision, revision);
  assert.equal(sent.length, usage.length + 3);
  console.log(
    "PASS",
    drift ? "A94 恢复" : "A93 正常",
    reports.map((r) => [r.version, r.attempts, r.checks.length]),
  );
  return reports;
}
/** 联合交付结束后在同一临时库核对旧版落点，再建独立的跨页定位样本。 */
async function verifyLocations(saved, step) {
  const call = (m) => page.evaluate((x) => window.hub.call(x), m);
  /** 同名时保留最早创建且已完成的原样本。 */
  const showBoard = async (name) => {
    await page.getByRole("button", { name: "需求画布", exact: true }).click();
    await sheet.locator(".dm-result").filter({ hasText: name }).last().click();
    await click("查找节点或原话");
    await sheet.getByLabel("查找位置").waitFor();
  };
  await showBoard("Web 消息中心");
  const last = await call({ op: "demandRead", canvas: saved.id });
  const query = sheet.getByLabel("查找位置");
  await query.fill("缺重连样本");
  await sheet.getByRole("button", { name: /方案比较 · 成果 V1/ }).click();
  const match = sheet.locator(
    "article[data-version='1'][aria-current=true] p[aria-current=true]",
  );
  await match.waitFor();
  assert.match(await match.innerText(), /缺重连样本/);
  assert(await match.evaluate((e) => e === document.activeElement));
  await query.fill("V2");
  await sheet.getByRole("button", { name: /方案比较 · 成果 V2/ }).click();
  await sheet.locator("article[data-version='2'][aria-current=true]").waitFor();
  const after = await call({
    op: "demandRead",
    canvas: saved.id,
    room: step.id,
  });
  assert.equal(after.revision, last.revision);
  assert.deepEqual(after.marks, last.marks);
  await click("关闭");
  const input = page.getByLabel("输入消息");
  for (const [i, text] of [
    "引用「生成需求画布」",
    "讨论推送",
    "选 SSE",
  ].entries()) {
    await input.fill(text);
    await input.press("Enter");
    await page.locator(".chat-turn").nth(i).locator(".chat-answer").waitFor();
    await page
      .getByRole("button", { name: "停止生成" })
      .waitFor({ state: "hidden" });
  }
  const origin = (await call({ op: "chatList" })).threads.find((x) =>
    x.title.includes("引用"),
  );
  assert(origin);
  const source = await call({ op: "chatRead", id: origin.id });
  assert.equal(source.turns.length, 3);
  await verifyManualDraft();
  const canvas = randomUUID();
  let revision = 0;
  /** 使用预览和确认建立历史，保留真实翻页和位置存储。 */
  async function change(action) {
    const m = { canvas, revision, action, requestId: randomUUID() };
    const p = await call({ ...m, op: "demandPreview" });
    revision = (
      await call({ ...m, op: "demandDecide", ticket: p.ticket, accept: true })
    ).revision;
  }
  await change({
    kind: "新建",
    goal: "跨页核对",
    scope: "测试",
    source: { thread: origin.id, turns: source.turns.map((x) => x.id) },
  });
  await change({
    kind: "拆解",
    parent: canvas,
    names: ["同号房间", "第二个模块"],
    chain: false,
  });
  const state = await call({ op: "demandRead", canvas });
  const expected = state.messages[2].id;
  await change({
    kind: "编辑",
    parent: canvas,
    node: state.nodes[1].id,
    details: {
      name: "同号房间",
      goal: "核对",
      check: "三轮",
      delivery: "报告",
      kind: "人工",
      scope: "Web",
      required: true,
      deps: [],
      inputs: [],
    },
  });
  for (let i = 0; i < 3; i++)
    await change({
      kind: "记录",
      room: state.nodes[1].id,
      question: "另一房间" + i,
      answer: "其他",
    });
  for (let i = 0; i < 82; i++)
    await change({
      kind: "记录",
      room: canvas,
      question: i === 81 ? "确认接口" : "翻页" + i,
      answer: "",
    });
  assert(
    !(await call({ op: "demandRead", canvas, room: canvas })).messages.some(
      (x) => x.id === expected,
    ),
  );
  await app.close();
  app = undefined;
  await launch();
  await showBoard("跨页核对");
  /** 只认可本房间指定一侧的高亮。 */
  const find = async () => {
    if(!(await sheet.getByLabel("查找位置").isVisible()))await click("查找节点或原话");
    await sheet.getByLabel("查找位置").fill("回到第 3 轮");
    await sheet
      .getByRole("button", { name: /跨页核对 · 第 3 轮 · 提问/ })
      .click();
    const mark = sheet.locator(
      '.dm-quote[data-part="提问"][data-turn="' +
        expected +
        '"][data-room="' +
        canvas +
        '"] mark',
    );
    await mark.waitFor();
    assert.equal(await mark.innerText(), "选 SSE");
    assert.equal(await mark.locator("..").getAttribute("aria-label"), "提问 · 选 SSE");
  };
  await find();
  await app.close();
  app = undefined;
  await launch();
  await showBoard("跨页核对");
  await find();
  /** 只识别操作，后续须单独确认才可落库。 */
  const identify = async (text) => {
    await sheet.getByLabel("讨论输入").fill(text);
    await click("识别操作");
  };
  const guide = sheet.getByLabel("操作建议");
  await identify("先不按这个做了");
  assert.match(await guide.innerText(), /暂缓选项[\s\S]*替换方案/);
  await click("放弃本次建议");
  await identify("接下来做什么");
  await guide.getByText(/查看下一步/).waitFor();
  assert.match(await guide.innerText(), /输入[\s\S]*前置[\s\S]*验收/);
  await identify("这一版可以交付，帮我验一下");
  assert.match(await guide.innerText(), /缺少已采纳/);
  await identify("把第二项再拆开，接口先做");
  assert.equal(
    await guide.getByRole("button", { name: /第二项 第二个模块/ }).count(),
    1,
  );
  await identify("帮我看看还有什么没做");
  await guide.getByRole("button", { name: /同号房间/ }).click();
  await sheet.getByLabel("定位正式任务").waitFor();
  assert.equal(
    await sheet.getByLabel("定位正式任务").inputValue(),
    state.nodes[1].id,
  );
  await identify("从没有这句话那轮继续");
  await sheet.getByText("没有匹配原话，请调整关键词").waitFor();
  await identify("从确认接口那轮继续");
  await sheet
    .getByRole("button", { name: /跨页核对 .*确认接口/ })
    .first()
    .click();
  await sheet
    .locator(".dm-quote mark")
    .filter({ hasText: "确认接口" })
    .waitFor();
  await sheet
    .getByRole("button", { name: "从这里探索", exact: true })
    .first()
    .waitFor();
  await sheet
    .getByRole("button", { name: "恢复主线", exact: true })
    .first()
    .waitFor();
  assert.equal((await call({ op: "demandRead", canvas })).revision, revision);
  await find();
  await identify("这一点定下来");
  await sheet.getByLabel("关联问题").waitFor();
  await sheet.getByPlaceholder("决定理由").fill("保持 Web 约束");
  await click("更新预览");
  await click("采纳");
  await sheet
    .locator("nav strong")
    .filter({ hasText: "r" + (revision + 1) })
    .waitFor();
  const confirmed = await call({ op: "demandRead", canvas });
  assert.deepEqual(
    confirmed.marks.map((x) => x.turn),
    [expected],
  );
  assert.equal(confirmed.work?.attempts.length ?? 0, 0);
  await find();
  await call({ op: "chatDelete", id: origin.id });
  await sheet.locator(".dm-quote mark").waitFor({ state: "hidden" });
  const remaining = await call({
    op: "demandSearch",
    canvas,
    query: "回到第 3 轮",
  });
  assert.deepEqual(
    remaining.hits.map((x) => x.room),
    [state.nodes[1].id],
  );
  assert.equal(
    (await call({ op: "demandSearch", canvas, query: "选 SSE" })).total,
    0,
  );
  await click("全部需求");
  await click("需求管理");
  /** 按指定身份打开影响清单。 */
  const impact = (name) =>
    sheet
      .locator(".dm-management article")
      .filter({ hasText: name })
      .getByText("查看删除影响")
      .first()
      .click();
  await impact(saved.id.slice(0, 8));
  await sheet
    .getByLabel("删除影响")
    .getByText(/已签收报告/)
    .waitFor();
  assert.equal(await sheet.getByText("确认永久删除此需求").count(), 0);
  await click("取消删除");
  await impact("跨页核对");
  await click("取消删除");
  assert((await boards()).some((x) => x.id === canvas));
  await impact("跨页核对");
  await click("确认永久删除此需求");
  await sheet.getByText("需求已删除", { exact: true }).waitFor();
  assert(!(await boards()).some((x) => x.id === canvas));
  assert((await boards()).some((x) => x.id === saved.id));
  console.log(
    "PASS A104 A105 七句话逐项定位，取消保留，确认只删临时样本，签收报告受保护",
  );
  console.log(
    "PASS A81 A96 A109 引用和框选不发送，跨页重启定位原侧，删除后无替代高亮，按验收理由定位版本",
  );
}
/** 在同一对话核对本地草稿、未发送输入、窄窗和同名草稿的隔离。 */
async function verifyManualDraft(expected="选 SSE") {
  const input=page.getByLabel("输入消息");
  await input.fill("SKIP_UNSENT");
  await page.getByRole("button", { name: "整理为需求", exact: true }).click();
  assert.equal(await sheet.locator(".dm-turns input:checked").count(),1);
  await click("预览所选讨论 · 1 轮");
  await sheet.locator(".draft-question").filter({hasText:expected}).waitFor();
  assert(
    !(await sheet.locator(".draft-panel").innerText()).includes("SKIP_UNSENT"),
  );
  await click("取消");
  await sheet.getByText("手动填写目标").click();
  await sheet.getByPlaceholder(/用一句话概括需求目标/).fill("同名草稿");
  await click("只用目标保存草稿");
  await sheet.getByText("草稿已保存 · r1").waitFor();
  await sheet.getByText("添加条目",{exact:true}).click();
  const kinds = ["功能", "约束", "决定", "待讨论", "暂缓", "下一步"];
  for (const [i, kind] of kinds.entries()) {
    await sheet.getByLabel("新增类别").selectOption({ label: kind });
    await sheet.getByLabel("新条目").fill(kind + "样本");
    await click("添加");
    await sheet.getByText("草稿已保存 · r" + (i + 2)).waitFor();
  }
  await page.getByLabel("调整需求草稿").fill("本地未发");
  for (const width of [1360, 920, 1360]) {
    await app.evaluate(
      ({ BrowserWindow }, w) =>
        BrowserWindow.getAllWindows()[0].setSize(w, 780),
      width,
    );
    await page.getByLabel("调整需求草稿").waitFor();
    assert(await sheet.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    const row = sheet.locator(".draft-row").first();
    await row.locator("summary").press("Enter");
    await row.getByLabel("条目 同名草稿").waitFor();
    await row.locator("summary").press("Enter");
    assert.equal(
      await page.getByLabel("调整需求草稿").inputValue(),
      "本地未发",
    );
    assert.equal(await sheet.locator(".draft-row").count(), 7);
  }
  await click("返回草稿列表");
  await sheet.getByText("手动填写目标").click();
  await click("只用目标保存草稿");
  await sheet.getByText("草稿已保存 · r1").waitFor();
  assert.equal(await page.getByLabel("调整需求草稿").inputValue(), "");
  await click("返回草稿列表");
  await click("同名草稿 · 编辑中 · r7");
  await sheet.getByText("草稿已保存 · r7").waitFor();
  assert.equal(await page.getByLabel("调整需求草稿").inputValue(), "本地未发");
  assert.equal(await sheet.locator(".draft-row").count(), 7);
  await click("关闭");
  assert.equal(await input.inputValue(), "SKIP_UNSENT");
}
const reports = [];
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  for (const drift of [false, true]) {
    desktop = desktopTest();
    sent.length = 0;
    const db = new Store(join(desktop.profile, "hub.sqlite"));
    for (const name of ["讨论测试", "切换接收方"])
      db.putChatProvider({
        id: randomUUID(),
        protocol: "chat",
        host: "http://127.0.0.1:" + server.address().port,
        name,
        enabled: true,
        models: ["gpt-4o"],
        preferred: "gpt-4o",
      });
    db.close();
    await launch();
    const input = page.getByLabel("输入消息");
    for (const text of [
      "我想做消息中心，收系统通知、审批消息和业务提醒",
      "临时排期 PRIVATE_SKIP",
      "要实时提醒，有未读数，支持全部已读",
      "只做 Web，技术先不定，移动端以后再说",
    ]) {
      const i = await page.locator(".chat-turn").count();
      if (i === 2)
        await page.getByRole("button", { name: "不再提示整理" }).click();
      if (i === 1) {
        await page.locator('.chat-controls input[type="file"]').setInputFiles({
          name: "排期.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("SKIP_FILE"),
        });
        await page.getByRole("button", { name: "移除 排期.txt" }).waitFor();
      }
      await input.fill(text);
      await input.press("Enter");
      await page.locator(".chat-turn").nth(i).locator(".chat-answer").waitFor();
      await page
        .getByRole("button", { name: "停止生成" })
        .waitFor({ state: "hidden" });
    }
    assert.equal(sent.length, 0);
    assert.equal(
      await page.getByRole("button", { name: "不再提示整理" }).count(),
      0,
    );
    assert.equal((await boards()).length, 0);
    await input.fill(
      drift
        ? "把刚才这部分建成需求，先解决推送方案。"
        : "按这些内容生成需求画布。",
    );
    await input.press("Enter");
    await sheet.waitFor();
    assert(await sheet.getByLabel(/第 4 轮/).isChecked());
    assert.equal(await sheet.locator(".dm-turns input:checked").count(), 1);
    assert(await page.locator(".chat-main").isVisible());
    await page.getByRole("separator",{name:"调整需求面板宽度"}).press("ArrowLeft");
    await page.getByLabel("展开需求面板").click();
    await page.getByLabel("恢复分屏").click();
    // 两个入口都应使用主题菜单，Esc 收起时保留原选择和当前面板。
    for (const label of ["关联已有需求", "提炼模型"]) {
      const picker = sheet.getByLabel(label, { exact: true });
      const value = await picker.inputValue();
      await picker.click();
      // 构建时可能仅保留 base-select，仍需核对弹层本身的主题和高度限制。
      assert(await picker.evaluate((el) => {
        const menu = getComputedStyle(el, "::picker(select)");
        return el.matches(":open") && getComputedStyle(el).appearance === "base-select" &&
          menu.appearance === "base-select" && menu.borderRadius === "13px" &&
          menu.paddingLeft === "6px" && menu.maxHeight !== "none" && menu.boxShadow !== "none";
      }), label);
      await page.keyboard.press("Escape");
      assert.equal(await picker.inputValue(), value);
      assert.equal(await picker.evaluate((el) => el.matches(":open")), false);
    }
    for (const n of [1, 3, 4])
      await sheet.getByLabel(new RegExp("第 " + n + " 轮")).check();
    // 重启后从当前窗口重新定位步骤。
    const currentStep=()=>sheet.locator('[aria-current="step"]');
    assert.match(await currentStep().innerText(),/选择讨论/);
    await click("预览所选讨论 · 3 轮");
    await sheet.locator(".draft-review").waitFor();
    assert.match(await currentStep().innerText(),/核对发送/);
    assert.equal(await sheet.locator(".draft-exchange").count(),3);
    assert.equal(await sheet.locator(".draft-exchange .chat-answer").count(),3);
    assert.doesNotMatch(await sheet.locator(".draft-preview").innerText(),/PRIVATE_SKIP|SKIP_FILE|"编号":/);
    await click("确认发送并生成草稿");
    await sheet.getByText("草稿已保存 · r1").waitFor();
    assert.match(await currentStep().innerText(),/审阅草稿/);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0], /PRIVATE_SKIP|SKIP_FILE|排期\.txt/);
    assert(sent[0].includes("未读数"));
    if(process.env.DOCK_SHOTS) await page.screenshot({path:"draft.png"});
    await page.getByText("返回普通对话",{exact:true}).click();
    assert(await input.isVisible());
    await page.getByText("切换到调整草稿",{exact:true}).click();
    await sheet.locator(".draft-meta summary").click();
    await sheet
      .getByRole("button", { name: "第 3 轮", exact: true })
      .first()
      .press("Enter");
    await sheet.getByText("收起原话").waitFor();
    await click("收起原话");
    await page
      .getByLabel("调整需求草稿")
      .fill("已读管理放进消息管理，再加消息设置，允许按类型关闭提醒。");
    await click("本机调整");
    await sheet.getByText("草稿已保存 · r2").waitFor();
    await sheet.getByText("调整与版本",{exact:true}).click();
    await click("撤销本次调整");
    await sheet.getByText("草稿已保存 · r3").waitFor();
    await sheet.getByText("查看差异与历史").click();
    await click("还原此版");
    await sheet.getByText("草稿已保存 · r4").waitFor();
    const title = sheet.locator(".draft-row").first();
    await title.locator("summary").click();
    await title.getByLabel("条目 消息中心").fill("Web 消息中心");
    await click("保存修改");
    await sheet.getByText("草稿已保存 · r5").waitFor();
    await page.getByLabel("调整需求草稿").fill("移动端这期也做");
    await click("本机调整");
    await sheet.getByText(/尚未调整/).waitFor();
    await page.getByLabel("调整需求草稿").fill("请改标题，移动端也纳入本期");
    await click("预览与 AI 讨论");
    await sheet.locator(".draft-scope").first().waitFor();
    assert.equal(sent.length, 1);
    await click("确认发送本轮");
    await sheet.getByText("草稿已保存 · r6").waitFor();
    assert.equal(sent.length, 2);
    assert.equal(
      await sheet.getByRole("button", { name: "拒绝此建议" }).count(),
      2,
    );
    await click("拒绝此建议");
    await sheet.getByText("草稿已保存 · r7").waitFor();
    await click("拒绝此建议");
    await sheet.getByText("草稿已保存 · r8").waitFor();
    assert.equal((await boards()).length, 0);
    await app.close();
    app = undefined;
    await launch();
    await page.getByText("我想做消息中心", { exact: false }).first().click();
    await page.getByRole("button", { name: "整理为需求", exact: true }).click();
    await click("Web 消息中心 · 编辑中 · r8");
    await sheet.getByText("草稿已保存 · r8").waitFor();
    assert.equal(
      await sheet
        .locator("article strong")
        .filter({ hasText: "已拒绝" })
        .count(),
      2,
    );
    await sheet.locator(".draft-meta summary").click();
    await click("第 3 轮");
    await sheet.getByText("收起原话").waitFor();
    await click("收起原话");
    const call = (m) => page.evaluate((request) => window.hub.call(request), m);
    const [origin] = (await call({ op: "chatList" })).threads;
    const [record] = await call({ op: "draftIndex", thread: origin.id });
    const draft = await call({
      op: "draftRead",
      thread: origin.id,
      id: record.id,
    });
    assert.deepEqual(
      draft.sources.map((x) => x.ordinal),
      [1, 3, 4],
    );
    assert.equal(draft.proposals.filter((x) => x.state === "已拒绝").length, 2);
    const second = {
      canvas: randomUUID(),
      revision: 0,
      action: discussionAction(draft),
      requestId: randomUUID(),
    };
    const stale = await call({ ...second, op: "demandPreview" });
    await click("预览建立需求");
    await sheet.locator(".dm-card").waitFor();
    assert.match(await currentStep().innerText(),/确认建立/);
    assert.equal((await boards()).length,0);
    await click("返回编辑");
    await click("预览建立需求");
    await click("确认建立需求");
    await sheet.locator("nav strong").filter({ hasText: "r1" }).waitFor();
    await assert.rejects(
      call({
        ...second,
        op: "demandDecide",
        ticket: stale.ticket,
        accept: true,
      }),
    );
    assert.equal((await boards()).length, 1);
    assert.equal(
      (await call({ op: "chatRead", id: origin.id })).turns.length,
      4,
    );
    assert.equal(
      (await call({ op: "draftRead", thread: origin.id, id: record.id }))
        .status,
      "已转正式",
    );
    const [b] = await boards();
    const view = await page.evaluate(
      (canvas) => window.hub.call({ op: "demandRead", canvas }),
      b.id,
    );
    const node = view.nodes.find((n) => n.name === "实时提醒");
    assert.equal(view.nodes[0].goal, "Web 消息中心");
    assert.equal(view.nodes[0].scope, "只做 Web");
    assert(node);
    assert(
      view.origins.some(
        (o) =>
          o.node === node.id &&
          o.ordinal === 3 &&
          view.messages.some(
            (m) => m.id === o.turn && m.question.includes("实时提醒"),
          ),
      ),
    );
    assert.equal(
      view.nodes.find((n) => n.name === "允许按类型关闭提醒")?.parent,
      view.nodes.find((n) => n.name === "消息设置").id,
    );
    assert(!view.nodes.some((n) => /SSE|移动端/.test(n.name)));
    if(process.env.DOCK_ONLY){
      await click("关闭");
      await verifyManualDraft("只做 Web，技术先不定");
      assert.deepEqual(errors,[]);
      console.log("PASS 对话分屏、选区、调整、跨重启恢复与确认建画布");
      break;
    }
    await click("查找节点或原话");
    await sheet.getByLabel("讨论位置").selectOption(node.id);
    await sheet.getByText("正在查看 · 实时提醒").waitFor();
    await sheet.getByRole("button", { name: /来源 · 原聊天第 3 轮/ }).click();
    await sheet.getByText("正在查看 · Web 消息中心").waitFor();
    await sheet.getByLabel("讨论位置").selectOption(node.id);
    await sheet.getByText("正在查看 · 实时提醒").waitFor();
    await click("画布工具");
    await sheet.getByLabel("讨论输入").fill("帮我看看还有什么没做");
    for (const name of ["清单", "画布", "分屏", "对话", "分屏"]) {
      await sheet
        .locator(".dm-tools .dm-segments")
        .getByRole("button", { name, exact: true })
        .click();
      assert.equal(await sheet.getByLabel("讨论位置").inputValue(), node.id);
      assert.equal(
        await sheet.getByLabel("讨论输入").inputValue(),
        "帮我看看还有什么没做",
      );
    }
    await click("收起工具");
    await sheet.getByLabel("讨论输入").fill("接下来做什么");
    await click("识别操作");
    await sheet
      .getByLabel("操作建议")
      .getByText(/暂无可开始项/)
      .waitFor();
    await sheet.getByLabel("讨论输入").fill("把第二项再拆开，接口先做");
    await click("识别操作");
    const candidates = sheet
      .getByLabel("操作建议")
      .getByRole("button", { name: /第二项/ });
    assert((await candidates.count()) >= 2);
    await candidates.filter({ hasText: "第二项 实时提醒" }).click();
    await sheet.getByLabel("候选名称 2").waitFor();
    await sheet.getByLabel(/新增 · 在前一步通过后继续/).check();
    assert(
      await sheet.getByRole("button", { name: "预览已选改动" }).isDisabled(),
    );
    await sheet.getByText("请先选中必需前置项").waitFor();
    await click("调整计划");
    await sheet.getByLabel("讨论输入").fill("帮我看看还有什么没做");
    await click("识别操作");
    await sheet
      .getByLabel("操作建议")
      .getByText(/实时提醒/)
      .first()
      .waitFor();
    await click("放弃本次建议");
    await sheet
      .getByLabel("讨论输入")
      .fill("讨论可接受延迟，先做方案比较，再做接口实现");
    await click("识别操作");
    await click("采纳");
    await sheet.getByLabel("候选名称 1").waitFor();
    await sheet.getByLabel(/新增 · 按当前讨论/).check();
    await sheet
      .getByLabel("候选输入 1")
      .fill("仅 Web，输入为消息类型与可接受延迟，技术待定");
    await sheet.getByLabel("候选交付 1").fill("两种推送方案比较表");
    await sheet.getByLabel("候选验收 1").fill("包含延迟、兼容和断线恢复");
    await click("预览已选改动");
    await click("采纳");
    await sheet.locator("nav strong").filter({ hasText: "r3" }).waitFor();
    await app.close();
    app = undefined;
    await launch();
    assert.equal((await boards()).length, 1);
    const saved = await page.evaluate(
      (canvas) => window.hub.call({ op: "demandRead", canvas }),
      b.id,
    );
    const step = saved.nodes.find((n) => n.name === "方案比较");
    assert.equal(step?.parent, node.id);
    assert.match(step.scope, /可接受延迟/);
    assert.equal(saved.work?.checks.length ?? 0, 0);
    assert.equal(saved.revision, 3);
    assert(!saved.nodes.some((n) => n.name === "接口实现"));
    assert.equal(
      saved.progress.states.find((s) => s.id === step.id)?.ready,
      true,
    );
    assert.equal(saved.work?.attempts.length ?? 0, 0);
    assert.equal(sent.length, 2);
    assert.deepEqual(errors, []);
    console.log(
      "PASS 9A 空白聊天四轮，选取三轮，提炼、调整、撤销、恢复、确认、节点局部拆分及重启，首项等待开始",
    );
    reports.push(await deliver(saved, step, drift));
    if (!drift) await verifyLocations(saved, step);
    assert.deepEqual(errors, []);
    await app.close();
    app = undefined;
    const originDb = new Store(join(desktop.profile, "hub.sqlite")),
      clean = new Store(":memory:");
    try {
      const pack = capturePortable(
        originDb,
        ["history", "chat", "evidence", "files"],
        "1.0.0",
        1,
      );
      const restore = new RestoreDesk(clean);
      restore.apply(restore.inspect(pack).ticket);
      for (const key of [
        "demand",
        "demandGrant",
        "flow",
        "demandChild",
        "demandTrialStats",
      ])
        assert.equal(clean.records(key).length, 0);
      assert.doesNotMatch(
        JSON.stringify(clean.records("archive")),
        /PRIVATE_TRIAL|SKIP_SUMMARY/,
      );
    } finally {
      clean.close();
      originDb.close();
    }
    rmSync(desktop.profile, { recursive: true, force: true });
  }
  if(!process.env.DOCK_ONLY){
  assert.deepEqual(reports[0], reports[1]);
  console.log("PASS 两条路径的目标、尝试数、验收版、结论、签收和覆盖一致");
  }
} catch (e) {
  console.log(
    errors,
    await page
      ?.locator("body")
      .innerText({ timeout: 500 })
      .then((s) => s.slice(-650))
      .catch(() => ""),
  );
  throw e;
} finally {
  server.closeAllConnections();
  server.close();
  await app?.close();
  if (desktop) rmSync(desktop.profile, { recursive: true, force: true });
}
