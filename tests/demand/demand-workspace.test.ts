import { groupDrop, positionTree } from "../../apps/desktop/src/renderer/demand/demand-layout";
import { fingerprint } from "../../apps/engine/src/agent/agent-access";
import { examplePlan, supply } from "../flow/flow-fixture";
import { demandSuggestions } from "../../packages/protocol/src/demand/demand-suggestions";
import { parseOutline } from "../../packages/protocol/src/demand/demand-outline";
import { documentSections, manuscriptMarkdown, nodeHistory, openQuestions } from "../../packages/protocol/src/demand/demand-manuscript";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {identity} from "../../apps/engine/src/development/project-folders";
import { Store } from "../../apps/engine/src/store";
import { Engine, type Host } from "../../apps/engine/src/engine";
import {
  request,initialRule,
  demandIntent,projectedFields,mergeDemandDelta,
  exampleWorkflow,
  freePlan,inspectPlan,builtinAgents,flowPlan,
  type DemandAction,
  type Request,
  type Result,
  type ChatChoice,
} from "../../packages/protocol/src";

/** 所有测试只使用合成库。动作经过桌面同款协议解析后进入真实引擎。 */
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-demand-"))),
    file = join(root, "hub.db"),
    canvas = randomUUID();
  let db = new Store(file),
    time = Date.now();
  const host: Host = {
    notify: assert.fail,
    open: assert.fail,
    refresh: () => {},
    unlock: async () => "fake",
    seal: async () => "",
  };
  let engine = new Engine(db, host, () => time),
    revision = 0;
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  /** 复用同一 SQLite 文件，丢弃所有临时许可。 */
  function restart() {
    engine.close();
    db = new Store(file);
    engine = new Engine(db, host, () => time);
    engine.start();
  }
  /** 实际运行时校验。 */
  async function call<T extends Request>(x: T, path?: string) {
    return (await engine.handle(request.parse(x), path)) as Result<T>;
  }
  /** 预览后由调用方选择确认、拒绝或模拟过期。 */
  async function preview(action: DemandAction) {
    const common = { canvas, revision, action, requestId: randomUUID() };
    const data = await call({ op: "demandPreview", ...common });
    const msg = {
      ...common,
      op: "demandDecide" as const,
      ticket: data.ticket,
      accept: true,
    };
    return { data, msg };
  }
  /** 显式采纳后才更新本窗口基准。 */
  async function apply(a: DemandAction) {
    const c = await preview(a),
      r = await call(c.msg);
    revision = r.revision;
    return r;
  }
  /** 定位指定会话。 */
  function read(room?: string, around?: string, since?: number) {
    return call({ op: "demandRead", canvas, room, around, since });
  }
  /** 人工记录不需要模型或执行身份。 */
  function note(question: string, answer = "", room: string = canvas) {
    return apply({ kind: "记录", room, question, answer });
  }
  return {
    canvas,
    call,
    preview,
    apply,
    read,
    note,
    restart,
    root,
    file,
    get db() {
      return db;
    },
    advance() {
      time += 14 * 86400000;
    },
  };
}
const start = { kind: "新建", goal: "消息中心", scope: "KEEP_SCOPE" } as const;
const choice: ChatChoice = {
  providerId: randomUUID(),
  model: "gpt-4o",
  host: "http://127.0.0.1",
  mode: "chat",
  effort: "auto",
  protocol: "chat",
};
/** 重复使用相同轮次编号以覆盖跨会话定位。 */
function thread(db: Store, ids: string[], tag: string) {
  const thread = randomUUID();
  db.putChatThread({
    id: thread,
    choice,
    title: "同名",
    pinned: false,
    archived: false,
    updated: Date.now(),
  });
  ids.forEach((id, i) =>
    db.putChatTurn(thread, {
      id,
      time: Date.now(),
      input: {
        text: tag + i,
        files:
          i === 1
            ? [{ type: "text", name: "example.txt", data: "PRIVATE_FILE" }]
            : [],
      },
      choice,
      providerName: "合成",
      reply: i === 1 ? "PRIVATE_FILE" : "反馈",
      status: "已完成",
    }),
  );
  return { thread, turns: ids.slice(1) };
}
test("6A A01 A55 A57 A60 A65 仅选两轮、同名关联、事务中断、拒绝重投、撤销与归档", async (t) => {
  const f = fixture(t),
    ids = [randomUUID(), randomUUID(), randomUUID()],
    source = thread(f.db, ids, "A"),
    other = thread(f.db, ids, "B");
  const a = { ...start, source },
    cancel = await f.preview(a);
  await f.call({ ...cancel.msg, accept: false });
  await assert.rejects(f.call(cancel.msg));
  assert.deepEqual(await f.call({ op: "demandIndex" }), []);
  const p = await f.preview(a),
    put = f.db.putRecord.bind(f.db);
  f.db.putRecord = (k, id, v) => {
    if (k === "demandEvent") throw Error("中断");
    put(k, id, v);
  };
  await assert.rejects(f.call(p.msg), /中断/);
  f.db.putRecord = put;
  for (const k of ["demand", "demandVersion", "demandTurn"])
    assert.equal(f.db.records(k).length, 0);
  await f.apply(a);
  const link = await f.preview({ kind: "关联", source: other });
  const [x, y] = await Promise.all([f.call(link.msg), f.call(link.msg)]);
  assert.deepEqual(x, y);
  await assert.rejects(f.call({ ...link.msg, action: start }), /标识/);
  const view = await f.read();
  assert.equal(view.revision, 2);
  assert.deepEqual(
    view.messages.map((m) => m.question),
    ["A1", "A2", "B1", "B2"],
  );
  assert(!JSON.stringify(view).includes("PRIVATE_FILE"));
  f.db.putChatThread({ ...f.db.chatThread(source.thread), archived: true });
  assert((await f.read()).messages[0].archived);
  f.db.removeChatThread(source.thread);
  f.restart();
  assert.deepEqual(
    (await f.read()).messages.map((m) => m.question),
    ["", "", "B1", "B2"],
  );
  const undo = await f.call({
    op: "demandPreview",
    requestId: randomUUID(),
    canvas: f.canvas,
    revision: 2,
    action: { kind: "撤销" },
  });
  assert(undo.summary.join().includes("恢复"));
  assert.equal(f.db.chatTurns(other.thread).length, 3);
});
test("6A A13 A14 A36 A55 旧画布另存、重复模板实例、逐层拆解与非法操作", async (t) => {
  const f = fixture(t),
    plan = exampleWorkflow(),
    copy = structuredClone(plan);
  await f.apply({ ...start, plan });
  assert.deepEqual(plan, copy);
  const r = (await f.call({ op: "recipeIndex" })).find(
    (r) => r.domain === "通用",
  )!;
  assert(r);
  for (let i = 0; i < 2; i++)
    await f.apply({
      kind: "子流程",
      parent: f.canvas,
      recipe: { id: r.id, version: r.version },
    });
  const b = await f.read(),
    size = (b.nodes.length - 1 - plan.nodes.length) / 2;
  assert(size > 0);
  for (const n of b.nodes.slice(-size))
    for (const dep of n.deps)
      assert(b.nodes.slice(-size).some((x) => x.id === dep));
  await f.apply({
    kind: "拆解",
    parent: b.nodes.at(-1)!.id,
    names: ["远期"],
    chain: false,
  });
  const previous = await f.preview({ kind: "撤销" });
  await f.apply({ kind: "撤销" });
  await assert.rejects(f.call(previous.msg), /过期/);
  assert.equal((await f.read()).nodes.length, b.nodes.length);
  for (const text of [
    "这个通过吧",
    "第二个再拆一下",
    "「记为决定」",
    "按这个继续",
    "执行",
    "好的",
  ])
    assert(!demandIntent(text).kind);
  assert.equal(
    demandIntent("把刚才这部分建成需求，先解决推送方案。").kind,
    "新建",
  );
  assert(
    !request.safeParse({
      ...previous.msg,
      action: { kind: "决定", approved: true },
    }).success,
  );
});
test("6A A57 A58 A59 A64 A66 A67 A68 A69 两条旁支、历史前后、冲突、只采纳结论与恢复路径", async (t) => {
  const f = fixture(t),
    room = f.canvas;
  await f.apply(start);
  await f.note("第一轮");
  const q = await f.note("方式", "A SSE / B WS"),
    d = await f.note("选 A");
  await f.apply({
    kind: "决定",
    room,
    question: q.turn!,
    turn: d.turn!,
    part: "提问",
    reason: "轻量",
  });
  for (let i = 0; i < 3; i++) await f.note("REFACTOR" + i);
  const ordinal=await f.call({op:"demandSearch",canvas:room,query:"回到第 3 轮"});
  assert.equal(ordinal.total,1);
  assert.equal(ordinal.hits[0].turn,d.turn);
  assert.equal(ordinal.hits[0].part,"提问");
  const fork = {
    kind: "探索",
    room,
    turn: d.turn!,
    name: "SSE",
    before: false,
  } as const;
  const a = await f.apply(fork),
    b = await f.apply({ ...fork, name: "WebSocket" }),
    before = await f.apply({ ...fork, before: true });
  assert.equal((await f.read(before.room)).rooms.at(-1)?.turns.length, 2);
  const a1 = await f.note("不改公共模块", "SELECTED", a.room);
  const b1 = await f.note("不改公共模块", "REJECTED", b.room);
  const found = await f.call({
    op: "demandSearch",
    canvas: room,
    query: "上次说不修改共享模块是在哪儿",
  });
  assert.equal(found.total, 2);
  assert.equal((await f.read()).main, 8);
  const adopt = {
    kind: "采纳",
    room: a.room,
    turn: a1.turn!,
    part: "回复",
  } as const;
  await f.apply(adopt);
  assert.equal((await f.read()).rooms[0].path, undefined);
  await assert.rejects(
    f.preview({ ...adopt, room: b.room, turn: b1.turn! }),
    /主线冲突/,
  );
  const restore = { kind: "恢复主线", room, turn: d.turn!, path: 0 } as const,
    old = await f.preview(restore);
  const r = await f.apply(restore);
  await assert.rejects(f.call(old.msg), /过期/);
  assert.equal((await f.read()).rooms[0].path!.active.length, 3);
  const last = await f.apply({
    ...restore,
    room: a.room,
    turn: a1.turn!,
    path: r.revision,
  });
  await f.note("下一步");
  const view = await f.read();
  assert.equal(view.rooms[0].path?.active.length, 5);
  const pos = {
    op: "demandPosition" as const,
    canvas: room,
    revision: view.revision,
    serial: view.serial,
    position: { ...view.position, room: b.room, turn: b1.turn! },
  };
  await f.call(pos);
  await assert.rejects(f.call(pos), /位置/);
  f.advance();
  await f.note("有新决定");
  f.restart();
  const after = await f.read(undefined, undefined, last.revision);
  assert.equal(after.position.room, b.room);
  assert.equal(after.revision - after.lastSeen, 1);
  assert.equal(after.events.length, 2);
  assert.equal(
    (await f.read(undefined, undefined, after.revision)).events.length,
    0,
  );
});
test("6A A78 161 节点与多页历史按锚点读取", async (t) => {
  const f = fixture(t),
    before = performance.now(),
    initial = process.memoryUsage().rss;
  await f.apply(start);
  for (const count of [60, 60, 39, 1])
    await f.apply({
      kind: "拆解",
      parent: f.canvas,
      names: Array.from({ length: count }, (_, i) => "任务" + i),
      chain: false,
    });
  const ids: string[] = [];
  for (let i = 0; i < 101; i++) ids.push((await f.note("P" + i)).turn!);
  const baseline = performance.now();
  const all = await f.read();
  const fullMs = performance.now() - baseline,
    pageStart = performance.now();
  const latest = await f.read(f.canvas, ids[100], all.revision),
    early = await f.read(f.canvas, ids[0], latest.revision);
  assert.equal(early.nodes.length, 161);
  const document = await f.call({op:"demandDocument",canvas:f.canvas});
  assert.equal(documentSections(document).length,161);
  const recent = await f.call({op:"demandRead",canvas:f.canvas,windowed:true});
  const page = await f.call({op:"demandHistory",canvas:f.canvas,beforeRevision:recent.events[0].revision});
  assert.equal(nodeHistory(recent,f.canvas,page.events).length,all.revision);
  assert.deepEqual(nodeHistory(recent,early.nodes[1].id,page.events).map(x=>x.revision),[2]);
  assert.equal(latest.messages.length, 80);
  assert.equal(early.messages[0].question, "P0");
  assert.equal(
    new Set([...early.messages, ...latest.messages].map((x) => x.id)).size,
    101,
  );
  t.diagnostic(
    JSON.stringify({
      fullEvents: all.events.length,
      deltaEvents: latest.events.length,
      fullMs,
      pageMs: (performance.now() - pageStart) / 2,
      ms: Math.round(performance.now() - before),
      rssDelta: process.memoryUsage().rss - initial,
      peak: process.resourceUsage().maxRSS,
      bytes: statSync(f.file).size,
    }),
  );
});
/** 两个独立收件地址均为本机临时网关，只有测试持有合成包。 */
async function endpoint(t: TestContext, f: ReturnType<typeof fixture>, model="gpt-4o", answer?: (system: string) => string) {
  const received: string[] = [];
  let release!: () => void, signal!: () => void;
  const waiting = new Promise<void>((ok) => (release = ok)),
    receivedFirst = new Promise<void>((ok) => (signal = ok));
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const { messages } = JSON.parse(body);
    received.push(messages[1].content);
    if (body.includes("SLOW_ROUND")) {
      signal();
      await waiting;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        model,
        choices: [
          {
            index: 0,
            message: { content: answer?.(messages[0].content) ?? "合成回答，记为决定" },
            finish_reason: body.includes("TRUNCATE") ? "length" : "stop",
          },
        ],
        usage: { prompt_tokens: 33, completion_tokens: 7 },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const host = "http://127.0.0.1:" + addr.port;
  await f.call({
    op: "chatSaveProvider",
    data: {
      name: "合成" + addr.port,
      host,
      models: [model],
      protocol: "chat",
      enabled: true,
    },
  });
  const c = (await f.call({ op: "reviewList" })).discussions.find(
    (c) => c.host === host,
  )!;
  assert(c);
  /** 默认不加载附件及历史授权。 */
  function ask(room: string, question: string, project?: string) {
    return {
      kind: "咨询" as const,
      room,
      question,
      choice: c,
      library: { picks: [], directions: [], recall: true, project },
      files: [],
      omit: [],
    };
  }
  return { received, ask, release, receivedFirst };
}
/** 用固定的合成模型响应验证结构契约。响应与提问措辞无关，每次只回显该轮标识。 */
async function canvasEndpoint(t: TestContext, f: ReturnType<typeof fixture>) {
  let output: string | object;
  const net = await endpoint(t, f, "gpt-4o", system => {
    const canvas = system.split("本轮 canvas 值为 ")[1]?.split("。")[0];
    return typeof output === "string" ? output : JSON.stringify({ canvas, ...output });
  });
  /** 显式选择目标讨论并指定本次合成输出。 */
  function ask(question: string, response: object | string, room: string = f.canvas) {
    output = response;
    return { ...net.ask(room, question), purpose: "画布" as const };
  }
  return { ...net, ask };
}
test("对话改图 · 连续指代、拆解、编辑与排序都和原话同笔提交，可撤销且不带其他节点私聊", async t => {
  const f = fixture(t), net = await canvasEndpoint(t, f);
  await f.apply(start);
  const first = await f.apply(net.ask("咱们从阅读和推送两边入手，阅读再细化一下，直接放图上", { changes: [
    { op: "add", parent: 0, key: -1, name: "阅读" },
    { op: "add", parent: -1, name: "未读提醒", goal: "提示未读" },
    { op: "add", parent: 0, name: "推送" },
  ] }));
  const board = await f.read();
  const [, read, badge, push] = board.nodes;
  assert.equal(first.revision, 2);
  assert.equal(board.nodes.length, 4);
  assert.equal(badge.parent, read.id);
  assert.equal(board.messages[0].canvas?.kind, "已调整");
  assert.equal(board.changes?.[1].source?.turn, first.turn);
  assert.doesNotMatch(board.messages[0].answer, /"canvas"/);
  await f.apply(net.ask("最后那个放前面吧", { changes: [{ op: "order", node: 3, before: 1 }] }));
  assert.match(net.received[1], /阅读再细化/);
  assert.match(net.received[1], /未读提醒/);
  assert.equal((await f.read()).nodes[1].id, push.id);
  await f.note("PRIVATE_SIBLING", "", push.id);
  await f.apply(net.ask("这里的提醒用角标，名字也跟着改", { changes: [
    { op: "edit", node: 3, name: "未读角标", check: "有未读才显示" },
  ] }, read.id));
  assert.doesNotMatch(net.received.at(-1)!, /PRIVATE_SIBLING/);
  assert.match(net.received.at(-1)!, /当前节点 .*阅读/);
  const updated = (await f.read(read.id)).nodes[3];
  assert.equal(updated.name, "未读角标");
  assert.equal(updated.goal, "提示未读");
  assert.equal(updated.check, "有未读才显示");
  await f.apply({ kind: "撤销" });
  assert.equal((await f.read(read.id)).nodes[3].name, "未读提醒");
  assert.equal((await f.read(read.id)).rooms.find(r => r.id === read.id)?.turns.length, 0);
});
test("对话改图 · 迁移、覆盖目标和删除等待采纳，执行只定位，旧提案不可重放", async t => {
  const f = fixture(t), net = await canvasEndpoint(t, f);
  await f.apply(start);
  await f.apply({ kind: "拆解", parent: f.canvas, names: ["甲", "乙"], chain: false });
  /** 只使用引擎回传的建议和当前有效原话进入正式预览。 */
  async function propose(change: object) {
    await f.apply(net.ask("按我上次说的调整", { changes: [change] }));
    const turn = (await f.read()).messages.at(-1)!;
    assert.equal(turn.canvas?.kind, "待确认");
    return { kind: "改计划" as const, changes: turn.canvas.changes, source: { room: turn.room, turn: turn.id } };
  }
  const move = await propose({ op: "edit", node: 2, parent: 1 });
  assert.equal((await f.read()).nodes[2].parent, f.canvas);
  await assert.rejects(f.preview({ ...move, changes: [{ op:"删除", node:(await f.read()).nodes[2].id, why:"替换提案" }] }), /建议不一致/);
  assert.match((await f.preview(move)).data.summary.join(" "), /移到「甲」/);
  await f.apply(move);
  const [, a, b] = (await f.read()).nodes;
  assert.equal(b.parent, a.id);
  const root = await propose({ op: "edit", node: 0, goal: "站内信" });
  assert.equal((await f.read()).nodes[0].goal, start.goal);
  await f.apply(root);
  assert.equal((await f.read()).nodes[0].goal, "站内信");
  const remove = await propose({ op: "delete", node: 2 });
  const { msg } = await f.preview(remove);
  await f.call({ ...msg, accept: false });
  assert.equal((await f.read()).nodes.length, 3);
  await f.apply(net.ask("请开始这个工作", { task: 1 }));
  const task = await f.read();
  assert.deepEqual(task.messages.at(-1)?.canvas, { kind: "任务", node: a.id });
  assert.equal(task.work?.attempts.length ?? 0, 0);
  await assert.rejects(f.preview(remove), /新修订/);
  await f.apply(await propose({ op: "delete", node: 2 }));
  assert.equal((await f.read()).nodes.length, 2);
});
test("对话改图 · 普通回答、只讨论、探索、错误引用、重复、成环及越权操作均不改图", async t => {
  const f = fixture(t), net = await canvasEndpoint(t, f);
  await f.apply(start);
  await f.apply({kind:"拆解", parent: f.canvas, names: ["保留"], chain:false});
  const add = { op: "add", name: "额外", parent: 0 };
  const example = { changes: [add] };
  const plain = await f.apply(net.ask("拆成甲和乙", "你想先讨论怎样划分吗？"));
  await f.apply({ ...net.ask("仅仅讨论", example), purpose: "讨论" });
  await f.apply(net.ask("举个例子", "例如 " + JSON.stringify(example)));
  for (const bad of [
    '{ "canvas": ', { ...example, canvas: "旧轮次" }, { ...example, tool: "shell" },
    { changes: [add, { ...add, parent: 30 }] }, { changes: [add, add] },
    { changes: [add, { op: "edit", node: 1, parent: 1 }] },
    { changes: [add, { op: "edit", node: 1, agent: "run" }] },
    { changes: [{ op: "delete", node: 0 }] }, { task: 0, changes: [add] },
  ]) {
    await f.apply(net.ask("不合法", bad));
    assert.match((await f.read()).messages.at(-1)!.answer, /画布未修改/);
  }
  await f.apply({ ...net.ask("不要发送结构", { changes: [{ ...add, parent: 1 }] }), omit: ["当前结构"] });
  assert.doesNotMatch(net.received.at(-1)!, /当前结构 \[/);
  assert.equal((await f.read()).nodes.length, 2);
  const fork = await f.apply({kind:"探索", room:f.canvas, turn:plain.turn!, name:"另一种方案", before:false});
  await assert.rejects(f.preview(net.ask("探索内", example, fork.room)), /探索仅供讨论/);
  const mini = await endpoint(t, f, "gpt-4o-mini");
  await assert.rejects(f.preview({ ...mini.ask(f.canvas, "仅咨询模型"), purpose: "画布" }), /容量验证/);
});
test("对话改图 · 迟到操作不跨修订，附带资料的提案不直接落图", async t => {
  const f = fixture(t), net = await canvasEndpoint(t, f);
  await f.apply(start);
  await f.apply({kind:"拆解",parent:f.canvas,names:["旁边"],chain:false});
  const changes = [{ op: "add", parent: 0, name: "新内容" }];
  const { msg } = await f.preview(net.ask("SLOW_ROUND", { changes }));
  const late = assert.rejects(f.call(msg), /画布已变化/);
  await net.receivedFirst;
  try {
    await f.note("别处的新消息", "", (await f.read()).nodes[1].id);
  } finally { net.release(); }
  await late;
  await f.apply({ ...net.ask("按材料补全", { changes }), files: [{ name: "要求.txt", text: "补全", required: true }] });
  const board = await f.read();
  assert.equal(board.messages.at(-1)?.canvas?.kind, "待确认");
  assert.equal(board.nodes.length, 2);
});
test("画布续聊仅同一接收方、历史与材料可沿用确认", async (t) => {
  const f = fixture(t), a = await endpoint(t, f), b = await endpoint(t, f);
  await f.apply(start);
  const first = await f.apply(a.ask(f.canvas, "第一轮"));
  const next = a.ask(f.canvas, "下一轮");
  assert.ok(first.nextScopeKey);
  const plain = (await f.preview(next)).data;
  assert.deepEqual(plain.input!.materials, []);
  assert.equal(plain.scopeKey, first.nextScopeKey);
  assert.notEqual((await f.preview(b.ask(f.canvas, "下一轮"))).data.scopeKey, first.nextScopeKey);
  const withFile = { ...next, files: [{ name: "说明.txt", text: "补充", required: true }] };
  const attached = (await f.preview(withFile)).data;
  assert.deepEqual(attached.input!.materials, ["附件 · 说明.txt"]);
  assert.notEqual(attached.scopeKey, first.nextScopeKey);
  await f.note("另行补录");
  assert.notEqual((await f.preview(next)).data.scopeKey, first.nextScopeKey);
  assert.equal(a.received.length, 1);
  assert.equal(b.received.length, 0);
});
test("画布流式咨询按请求隔离，停止后不提交残缺回复", async (t) => {
  const f = fixture(t), net = await endpoint(t, f);
  await f.apply(start);
  const { msg } = await f.preview(net.ask(f.canvas, "SLOW_ROUND"));
  const job = { canvas: f.canvas, room: f.canvas, requestId: msg.requestId };
  const done = assert.rejects(f.call(msg));
  await net.receivedFirst;
  try {
    assert.equal(await f.call({ ...job, op: "demandProgress", room: randomUUID() }), null);
    assert.equal(await f.call({ ...job, op: "demandStop", requestId: randomUUID() }), false);
    assert.equal(await f.call({ ...job, op: "demandProgress" }), "");
    assert.equal(await f.call({ ...job, op: "demandStop" }), true);
  } finally {
    net.release();
  }
  await done;
  assert.equal(await f.call({ ...job, op: "demandProgress" }), null);
  assert.equal((await f.read()).messages.length, 0);
});
test("6A A20 A22 A23 A25 A27 A29 A55 A63 A67 A70 A76 HTTP 逐轮收包、拒绝、双接收方、恢复、旧窗、重启和计量", async (t) => {
  const f = fixture(t),
    a = await endpoint(t, f),
    b = await endpoint(t, f),
    room = f.canvas;
  const s = thread(f.db, [randomUUID(), randomUUID(), randomUUID()], "TAG");
  await f.apply({ ...start, source: s });
  const d = await f.note("D1");
  for (let i = 0; i < 3; i++) {
    const drift = await f.note("REFACTOR", "REFACTOR_REPLY");
    if(i===1)await f.apply({kind:"成果",room,turn:drift.turn!,part:"回复",name:"REFACTOR_DRAFT"});
  }
  const branch = await f.apply({
    kind: "探索",
    room,
    turn: d.turn!,
    before: false,
    name: "分支",
  });
  const selected = await f.note("NEVER", "ONLY_SELECTED", branch.room);
  await f.apply({
    kind: "采纳",
    room: branch.room,
    turn: selected.turn!,
    part: "回复",
  });
  await f.apply({ kind: "恢复主线", room, turn: d.turn!, path: 0 });
  const stale = await f.preview(a.ask(room, "不发送"));
  await assert.rejects(
    f.call({ ...stale.msg, action: b.ask(room, "不发送") }),
    /参数/,
  );
  await f.call({ ...stale.msg, accept: false });
  for (const [i, e] of [a, a, b, b].entries()) {
    if (i === 3) f.restart();
    const input = e.ask(room, "追问" + i),
      preview = await f.preview(input);
    const text = preview.data.input!.text;
    assert(!/TAG0|PRIVATE_FILE|REFACTOR|NEVER/.test(text));
    for (const k of ["D1", "TAG1", "KEEP_SCOPE", "ONLY_SELECTED"])
      assert(text.includes(k));
    if (i) assert(text.includes("追问" + (i - 1)));
    await f.apply(input);
    assert.equal(e.received.at(-1), text);
  }
  assert.equal(a.received.length, 2);
  assert.equal(b.received.length, 2);
  const ledger = f.db.records<{
    usage: { input: number };
    hash: string;
    preview: string;
  }>("demandUsage");
  assert.equal(ledger.length, 4);
  assert(ledger.every((x) => x.usage.input === 33 && x.hash === x.preview));
  assert(!JSON.stringify(ledger).includes("ONLY_SELECTED"));
  await assert.rejects(f.apply(a.ask(room, "TRUNCATE")));
  const retained=(await f.read()).marks;
  assert.equal(retained.length,2);
  assert.equal(retained.filter(x=>x.name==="REFACTOR_DRAFT").length,1);
  assert.equal(retained.filter(x=>x.from===branch.room).length,1);
  assert.equal(f.db.records("run").length, 0);
});
test("6A A11 A12 A23 A27 A32 A56 A75 HTTP 仅交接成果字段，必需超限、可选裁剪、同名项目和撤权", async (t) => {
  const f = fixture(t),
    net = await endpoint(t, f);
  for (let i = 0; i < 2; i++)
    f.db.putChatProject({ id: randomUUID(), name: "同名", pinned: false });
  const [p, other] = (await f.call({ op: "knowledgeIndex" })).projects;
  const project = p.key;
  writeFileSync(join(f.root, "source.md"), "REVOKED_DOC");
  const source = await f.call({ op: "knowledgeBind", project }, f.root);
  assert(source);
  const pick = (
    await f.call({ op: "knowledgeSearch", project, query: "REVOKED_DOC" })
  ).matches[0];
  assert(pick);
  await f.apply({ ...start, project });
  await f.note("MAIN_PRIVATE");
  await f.apply({
    kind: "拆解",
    parent: f.canvas,
    names: ["甲", "乙"],
    chain: true,
  });
  const [, a, b] = (await f.read()).nodes;
  const x = await f.note("A_PRIVATE", "ONE_FIELD", a.id);
  await f.apply({
    kind: "成果",
    room: a.id,
    turn: x.turn!,
    part: "回复",
    name: "交付",
  });
  await f.apply({
    kind: "交接",
    artifact: (await f.read()).marks[0].id,
    to: b.id,
  });
  const ask = net.ask(b.id, "B_PUBLIC", project);
  await assert.rejects(f.preview(net.ask(b.id, "跨项目", other.key)), /项目/);
  const files = [{ name: "a.txt", text: "Z?".repeat(15000), required: true }];
  await assert.rejects(f.preview({ ...ask, files }), /超出/);
  const packet = await f.preview({
    ...ask,
    files: [{ ...files[0], required: false }],
  });
  assert(packet.data.input!.omitted.some((x) => x.includes("超限")));
  const doc = await f.preview({
    ...ask,
    library: { ...ask.library, picks: [{ ref: pick.ref, required: true }] },
  });
  assert(doc.data.input!.text.includes("REVOKED_DOC"));
  assert(doc.data.input!.materials.some(label => label.startsWith("文档 · ")));
  await f.call({
    op: "knowledgeRevoke",
    id: source.id,
    revision: source.revision,
  });
  await assert.rejects(f.call(doc.msg));
  await f.apply(ask);
  assert.equal(net.received.length, 1);
  assert.match(net.received[0], /ONE_FIELD/);
  assert(!/MAIN_PRIVATE|A_PRIVATE|REVOKED_DOC/.test(net.received[0]));
});
test("6A A55 A57 A75 HTTP 框选与解除关联只清理对应来源，旧预览不能重发", async (t) => {
  const f = fixture(t),
    net = await endpoint(t, f),
    ids = [randomUUID(), randomUUID(), randomUUID()],
    s = thread(f.db, ids, "ABCD"),
    room = f.canvas;
  await f.apply({
    ...start,
    source: {
      ...s,
      excerpts: [
        { turn: ids[1], side: "提问", start: 1, end: 3, files: [0] },
        { turn: ids[2], side: "回复", files: [] },
      ],
    },
  });
  const x = (await f.read()).messages[0];
  assert(x.question.startsWith("BC"));
  assert(!JSON.stringify(await f.read()).includes("ABCD"));
  await f.apply(net.ask(room, "FROM_ATTACHMENT"));
  assert(net.received[0].includes("PRIVATE_FILE"));
  const stale = await f.preview(net.ask(room, "STALE"));
  const detach = { kind: "解除关联", room, turn: x.id } as const;
  assert((await f.preview(detach)).data.summary.join().includes("2 条"));
  f.db.demandSources.protect(x.id, "签收", true);
  await assert.rejects(f.apply(detach), /受保护/);
  f.db.demandSources.protect(x.id, "签收", false);
  await f.apply(detach);
  await assert.rejects(f.call(stale.msg));
  f.restart();
  const view = await f.read();
  assert(!/PRIVATE_FILE|FROM_ATTACHMENT/.test(JSON.stringify(view)));
  assert.equal(f.db.chatTurns(s.thread).length, 3);
  assert.equal(net.received.length, 1);
  assert.equal(
    (await f.call({ op: "demandSearch", canvas: room, query: "PRIVATE_FILE" }))
      .total,
    0,
  );
});
test("6A A66 A70 A76 HTTP 迟到咨询仅回原讨论，建议单独计量，移除附件阻断派生回复", async (t) => {
  const f = fixture(t),
    net = await endpoint(t, f);
  await f.apply(start);
  await f.apply({
    kind: "拆解",
    parent: f.canvas,
    names: ["甲", "乙"],
    chain: true,
  });
  const v = await f.read(),
    [, a, b] = v.nodes;
  const files = [{ name: "once.txt", text: "ONCE_MARKER", required: true }];
  const msg = await f.preview({ ...net.ask(b.id, "SLOW_ROUND"), files });
  const pending = f.call(msg.msg);
  await net.receivedFirst;
  try {
    await f.call({
      op: "demandPosition",
      canvas: v.id,
      serial: v.serial,
      revision: v.revision,
      position: { ...v.position, room: a.id, focus: a.id },
    });
    assert.equal((await f.call(msg.msg)).status, "发送中");
  } finally {
    net.release();
  }
  const answer = await pending;
  assert.equal(answer.room, b.id);
  const current = await f.read();
  assert.equal(current.position.room, a.id);
  const action = {
    ...net.ask(b.id, "生成拆解建议"),
    purpose: "拆解建议" as const,
  };
  const common = {
    canvas: v.id,
    revision: answer.revision,
    requestId: randomUUID(),
    action,
  };
  const card = await f.call({ op: "demandPreview", ...common });
  assert(!/SLOW_ROUND|ONCE_MARKER|合成回答/.test(card.input!.text));
  await f.call({
    op: "demandDecide",
    ...common,
    ticket: card.ticket,
    accept: true,
  });
  assert.equal(net.received.length, 2);
  assert.deepEqual(
    f.db.records<{ purpose: string }>("demandUsage").map((x) => x.purpose),
    ["拆解建议", "讨论"],
  );
  assert.equal((await f.read()).nodes.length, 3);
  assert.equal(f.db.records("run").length, 0);
});

test("T6.18 已排除的可选文档不产生消费关系，之后撤权不误伤独立讨论", async (t) => {
  const f = fixture(t),
    net = await endpoint(t, f);
  f.db.putChatProject({ id: randomUUID(), name: "合成项目", pinned: false });
  const project = (await f.call({ op: "knowledgeIndex" })).projects[0].key;
  writeFileSync(join(f.root, "optional.md"), "NOT_CONSUMED");
  const source = await f.call({ op: "knowledgeBind", project }, f.root);
  assert(source);
  const { ref } = (
    await f.call({ op: "knowledgeSearch", project, query: "NOT_CONSUMED" })
  ).matches[0];
  await f.apply({ ...start, project });
  const ask = net.ask(f.canvas, "独立问题", project);
  const a = await f.apply({
    ...ask,
    library: { ...ask.library, picks: [{ ref, required: false }] },
    omit: ["kb0"],
  });
  assert.ok(!net.received[0].includes("NOT_CONSUMED"));
  const usage = f.db.records<{ fields: { name: string }[] }>("demandUsage")[0];
  assert.ok(!usage.fields.some((x) => x.name === "kb0"));
  const used = await f.apply({
    ...ask,
    question: "依赖文档的另一问",
    library: { ...ask.library, picks: [{ ref, required: true }] },
  });
  assert.ok(net.received[1].includes("NOT_CONSUMED"));
  assert.ok((await f.read()).messages.find((x) => x.id === used.turn)?.answer);
  await f.call({
    op: "knowledgeRevoke",
    id: source.id,
    revision: source.revision,
  });
  f.restart();
  const before = (await f.read()).messages.find((x) => x.id === a.turn);
  assert.equal(before?.question, "独立问题");
  const withdrawn = (await f.read()).messages.find((x) => x.id === used.turn);
  assert.equal(withdrawn?.answer, "");
  assert.match(withdrawn?.gap ?? "", /撤权/);
  assert.ok(
    (
      await f.preview(net.ask(f.canvas, "继续", project))
    ).data.input?.text.includes("独立问题"),
  );
});
test("6A A78 深树与 100/101 项验收保留范围，局部编辑不重读历史附件", async (t) => {
  const f = fixture(t),
    source = thread(f.db, [randomUUID(), randomUUID(), randomUUID()], "DEPTH");
  await f.apply({ ...start, source });
  let parent: string = f.canvas;
  for (let i = 0; i < 20; i++) {
    await f.apply({
      kind: "拆解",
      parent,
      names: ["下一级" + i],
      chain: false,
    });
    parent = (await f.read()).nodes.at(-1)!.id;
  }
  const b = await f.read(),
    leaf = b.nodes.at(-1)!;
  // 从持久化的画布取种子，避免把读视图中的协作回执、建议等派生字段写回严格协议。
  const graph = f.db.record<import("../../packages/protocol/src").DemandBoard>(
    "demand",
    b.id,
  )!;
  assert.equal(graph.revision, b.revision);
  // 从种子构造验收规模上界，不把后续工作流转换当作已验证能力。
  for (const count of [100, 101]) {
    const requirements = Array.from({ length: count }, (_, i) => ({
      id: "req" + i,
      title: "验收 " + i,
      required: true,
    }));
    f.db.putRecord("demand", b.id, { ...graph, requirements });
    assert.equal(
      (await f.read()).issues.filter((x) => x.startsWith("必需要求尚未覆盖"))
        .length,
      count,
    );
  }
  f.db.chatTurns = () => assert.fail("不得为局部编辑读取整个聊天");
  await f.apply({
    kind: "编辑",
    node: leaf.id,
    parent: leaf.parent,
    details: {
      name: "更新末级",
      goal: "",
      scope: "",
      delivery: "",
      check: "",
      kind: "人工",
      required: true,
      deps: [],
      inputs: [],
    },
  });
  const after = await f.read(leaf.id, undefined, b.revision);
  assert.equal(after.events.length, 1);
  assert.equal(after.messages.length, 0);
  assert.equal(after.requirements?.length, 101);
  assert.equal(after.nodes.at(-1)!.name, "更新末级");
  assert.equal((await f.read(b.id)).messages[0].question, "DEPTH1");
});

test("T6.8 孙任务及探索只继承适用的范围，父级变更后须先比较", async (t) => {
  const f = fixture(t),
    net = await endpoint(t, f);
  await f.apply(start);
  await f.apply({
    kind: "拆解",
    parent: f.canvas,
    names: ["父级", "旁项"],
    chain: false,
  });
  const [, p, other] = (await f.read()).nodes;
  const edit = {
    kind: "编辑" as const,
    node: p.id,
    parent: f.canvas,
    details: {
      name: p.name,
      goal: "PRIVATE_PARENT_GOAL",
      scope: "PARENT_LIMIT",
      delivery: "",
      check: "",
      required: true,
      kind: "人工" as const,
      deps: [],
      inputs: [],
    },
  };
  await f.apply(edit);
  await f.note("PRIVATE_PARENT", "PRIVATE_ANSWER", p.id);
  await f.note("PRIVATE_OTHER", "", other.id);
  await f.apply({ kind: "拆解", parent: p.id, names: ["子项"], chain: false });
  const room = (await f.read()).nodes.at(-1)!.id;
  const first = await f.apply(net.ask(room, "能做什么？"));
  const branch = await f.apply({
    kind: "探索",
    room,
    turn: first.turn!,
    name: "探索",
    before: false,
  });
  const ask = net.ask(branch.room!, "继续讨论");
  await f.apply(ask);
  assert.equal(net.received.length, 2);
  for (const msg of net.received) {
    assert.match(msg, /KEEP_SCOPE/);
    assert.match(msg, /PARENT_LIMIT/);
    assert.doesNotMatch(msg, /PRIVATE_/);
  }
  await f.apply({ ...edit, details: { ...edit.details, scope: "NEW_LIMIT" } });
  await assert.rejects(f.preview(ask), /主线已变化/);
  assert.equal(net.received.length, 2);
  assert.equal(f.db.records("run").length, 0);
});

test("T6.9 恢复后的短答不能把已排除的上一轮当作问题", async (t) => {
  const f = fixture(t),
    room = f.canvas;
  await f.apply(start);
  const q = await f.note("选什么", "A 推送 / B 轮询");
  const drift = await f.note("跑偏", "PRIVATE_OTHER");
  await f.apply({ kind: "恢复主线", room, path: 0, turn: q.turn! });
  const d = await f.note("选 A");
  const mark = {
    kind: "决定" as const,
    room,
    question: q.turn!,
    turn: d.turn!,
    part: "提问" as const,
    reason: "时效",
  };
  await assert.rejects(
    f.preview({ ...mark, question: drift.turn! }),
    /有效路径/,
  );
  const choice = await f.apply(mark);
  const [m] = (await f.read()).marks;
  assert.equal(m.revision, choice.revision);
  assert.equal(m.question, q.turn);
  const at = await f.preview({
    kind: "探索",
    room,
    turn: d.turn!,
    mark: m.id,
    name: "对照",
    before: false,
  });
  assert.match(at.data.summary.join(" "), new RegExp("当时 r" + m.revision));
  assert.doesNotMatch(at.data.summary.join(" "), /PRIVATE_OTHER/);
});

test("T6.10 同一旁支可逐项采纳，重复项拒绝，另建想法只生成草稿", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  const first = await f.note("原点");
  const { room } = await f.apply({
    kind: "探索",
    room: f.canvas,
    turn: first.turn!,
    before: false,
    name: "推送",
  });
  const one = await f.note("方式", "SSE", room);
  const two = await f.note("丢失", "重连", room);
  const third = await f.note("额外", "重构", room);
  const choose = {
    kind: "采纳" as const,
    room,
    turn: one.turn!,
    part: "回复" as const,
  };
  await f.apply(choose);
  await f.apply({ ...choose, turn: two.turn! });
  await assert.rejects(f.preview(choose), /已经采纳/);
  await f.apply({ kind: "另建", room, turn: third.turn!, name: "重构" });
  const board = await f.read();
  assert.deepEqual(
    board.marks.map((m) => m.turn),
    [one.turn, two.turn],
  );
  assert.equal(board.nodes[1].origin, room + "/" + third.turn);
  assert.equal(board.nodes[1].required, false);
  assert.equal(board.nodes[1].binding, undefined);
  assert.deepEqual(board.rooms[0].turns, [first.turn]);
});

test("T6.19 主线两次恢复后从旧旁支消息再接续，不带回原先排除段", async (t) => {
  const f = fixture(t),
    net = await endpoint(t, f),
    room = f.canvas;
  await f.apply(start);
  const base = await f.note("BASE");
  await f.note("DRIFT");
  const branch = await f.apply({
    kind: "探索",
    name: "方案",
    room,
    turn: base.turn!,
    before: false,
  });
  const side = await f.note("SIDE", "SOLUTION", branch.room);
  const restore = {
    kind: "恢复主线" as const,
    turn: side.turn!,
    room: branch.room,
    path: 0,
  };
  const a = await f.apply(restore);
  const b = await f.apply({
    ...restore,
    room,
    turn: base.turn!,
    path: a.revision,
  });
  f.restart();
  await f.apply({ ...restore, room, path: b.revision });
  assert.deepEqual((await f.read()).rooms[0].path?.active, [
    base.turn,
    side.turn,
  ]);
  await f.apply(net.ask(room, "继续"));
  assert.match(net.received[0], /SOLUTION/);
  assert.doesNotMatch(net.received[0], /DRIFT/);
});

test("画布操作 · 旧滚动坐标与双向平移坐标可恢复，清单和对话仍只接受非负滚动量", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  const b = await f.read();
  const save = { op: "demandPosition" as const, canvas: b.id, revision: b.revision, serial: b.serial };
  const legacy = { ...b.position, x: 120, y: 240 };
  const serial = await f.call({ ...save, position: legacy });
  assert.deepEqual((await f.read()).position, legacy);
  const position = { ...legacy, x: -401.5, y: -789, zoom: 1.24, listScroll: 320 };
  for (const invalid of [{ listScroll: -1 }, { scroll: -1 }, { x: Infinity }, { y: NaN }]) {
    assert.equal(request.safeParse({ ...save, serial, position: { ...position, ...invalid } }).success, false);
  }
  await f.call({ ...save, serial, position });
  f.restart();
  assert.deepEqual((await f.read()).position, position);
});

test("T6.16 撤销已定位的轮次并重启，不保留悬空锚点或重放", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.note("保留");
  const last = await f.note("撤销此条");
  const b = await f.read();
  await f.call({
    op: "demandPosition",
    canvas: b.id,
    revision: b.revision,
    serial: b.serial,
    position: {
      ...b.position,
      turn: last.turn!,
      part: "提问",
      scroll: 72,
      zoom: 1.2,
    },
  });
  await f.apply({ kind: "撤销" });
  f.restart();
  const after = await f.read();
  assert.equal(after.position.turn, undefined);
  assert.equal(after.position.scroll, 0);
  assert.equal(after.position.zoom, 1.2);
  assert.deepEqual(
    after.messages.map((x) => x.question),
    ["保留"],
  );
  assert.equal(f.db.records("run").length, 0);
});

test("T6.20 同一原话多分支只命中一次，独立同文保留各自定位", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  const q = await f.note("不改公共模块");
  const fork = {
    kind: "探索" as const,
    room: f.canvas,
    turn: q.turn!,
    before: false,
    name: "分支",
  };
  const a = await f.apply(fork);
  await f.apply(fork);
  const own = await f.note("不改公共模块", "", a.room);
  const found = await f.call({
    op: "demandSearch",
    canvas: f.canvas,
    query: "不修改共享模块",
  });
  assert.deepEqual(
    found.hits.map((h) => [h.room, h.turn]),
    [
      [f.canvas, q.turn],
      [a.room, own.turn],
    ],
  );
  assert.equal(found.total, 2);
  assert.equal(f.db.records("demandUsage").length, 0);
});

test("T6.22 范围需确认，远期要求可检索，修改前后可回查，旧窗及伪造证据拒绝", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.apply({
    kind: "拆解",
    parent: f.canvas,
    names: ["推送"],
    chain: false,
  });
  const [, task] = (await f.read()).nodes;
  const a = {
    kind: "调整要求" as const,
    title: "资源消耗",
    required: true,
    nodes: [],
    reason: "原需求",
  };
  const pending = await f.preview(a);
  assert.match(pending.data.summary.join(), /新增范围.*未覆盖/);
  assert.equal((await f.read()).coverage.rows.length, 0);
  await f.call({ ...pending.msg, accept: false });
  assert.equal((await f.read()).coverage.rows.length, 0);
  const result = await f.apply(a);
  const row = (await f.read()).coverage.rows[0];
  assert.equal(row.state, "未覆盖");
  const match = await f.call({
    op: "demandSearch",
    canvas: f.canvas,
    query: "资源消耗",
  });
  assert.equal(match.hits[0].requirement, row.id);
  const link = {
    ...a,
    requirement: row.id,
    nodes: [task.id],
    reason: "归入推送",
  };
  const stale = await f.preview(link);
  assert.match(stale.data.summary.join(), /未覆盖.*→.*待验收/);
  await f.apply(link);
  await assert.rejects(f.call(stale.msg), /过期/);
  assert(
    !request.safeParse({
      ...stale.msg,
      action: { ...link, evidence: ["伪造"] },
    }).success,
  );
  f.restart();
  const b = await f.read();
  assert.equal(b.coverage.rows[0].tasks[0].id, task.id);
  assert.deepEqual(
    b.scopeChanges?.map((x) => x.reason),
    ["原需求", "归入推送"],
  );
  assert.equal(
    f.db.record<typeof b>("demandVersion", b.id + ":" + result.revision)
      ?.nodes[1].requirements,
    undefined,
  );
  await assert.rejects(
    f.preview({ ...link, nodes: [randomUUID()] }),
    /无效任务/,
  );
  assert.equal(demandIntent("最初提的都解决了吗？").kind, "覆盖");
});

test("T6.11 提议不自批，重验子集的悬空依赖、循环、排序、合并、拆分和删除", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  const first = {
    op: "add",
    id: "A",
    basis: "goal",
    why: "按交付拆解",
    name: "甲",
    agent: "person",
    input: "原目标",
    output: "成果",
    check: "核实",
    deps: [],
    required: true,
  };
  const text = JSON.stringify([
    first,
    { ...first, id: "B", name: "乙", deps: ["A"] },
    { ...first, id: "C", name: "丙" },
  ]);
  const note = await f.note("怎么拆", text);
  const b = await f.read();
  const steps = demandSuggestions(text, b, b.id);
  assert.equal(b.nodes.length, 1);
  assert.throws(() =>
    demandSuggestions(JSON.stringify([{ ...first, run: "执行" }]), b, b.id),
  );
  const source = { room: b.id, turn: note.turn! };
  const batch = { kind: "改计划" as const, changes: steps.slice(0, 2), source };
  await assert.rejects(
    f.preview({ ...batch, changes: steps.slice(1, 2) }),
    /依赖对象不存在/,
  );
  await f.apply(batch);
  const view = await f.read();
  assert.equal(view.nodes.length, 3);
  const [, a, child] = view.nodes;
  assert.deepEqual(child.deps, [a.id]);
  assert.equal(view.changes?.[0].source?.turn, note.turn);
  const why = "按交付调整";
  const kind = "改计划" as const;
  await assert.rejects(
    f.preview({
      kind,
      changes: [{ op: "调整", node: a.id, deps: [child.id], why }],
    }),
    /依赖环/,
  );
  await assert.rejects(
    f.preview({ kind, changes: [{ op: "删除", node: a.id, why }] }),
    /依赖对象不存在/,
  );
  assert.equal((await f.read()).revision, view.revision);
  await f.apply({
    kind,
    changes: [
      { op: "调整", node: child.id, when: { from: a.id, grade: "通过" }, why },
    ],
  });
  await f.apply({
    kind,
    changes: [{ op: "排序", node: child.id, before: a.id, why }],
  });
  assert.equal((await f.read()).nodes[1].id, child.id);
  await f.apply({
    kind,
    changes: [{ op: "合并", nodes: [a.id, child.id], name: "汇总", why }],
  });
  const merged = await f.read();
  assert.equal(merged.nodes[1].when?.from, a.id);
  assert.equal(merged.nodes[1].parent, merged.nodes.at(-1)?.id);
  assert.equal(merged.nodes.at(-1)?.binding, undefined);
  await f.apply({
    kind,
    changes: [{ op: "拆分", node: child.id, names: ["检查一", "检查二"], why }],
  });
  const after = await f.read();
  assert.deepEqual(
    after.nodes.slice(-2).map((n) => n.parent),
    [child.id, child.id],
  );
  await f.apply({
    kind,
    changes: [{ op: "删除", node: after.nodes.at(-1)!.id, why }],
  });
  assert.equal((await f.read()).nodes.length, after.nodes.length - 1);
  assert.equal(f.db.records("run").length, 0);
});

test("T6.11 在途改动仅可预览，伪造确认不写历史", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.apply({
    kind: "拆解",
    parent: f.canvas,
    names: ["已绑定"],
    chain: false,
  });
  const board = f.db.record<import("../../packages/protocol/src").DemandBoard>(
    "demand",
    f.canvas,
  )!;
  const n = board.nodes[1];
  n.binding = { branch: n.id, revision: n.revision, attempt: randomUUID() };
  f.db.putRecord("demand", board.id, board);
  const preview = await f.preview({
    kind: "改计划",
    changes: [{ op: "拆分", node: n.id, names: ["A", "B"], why: "分工" }],
  });
  assert.match(preview.data.previewOnly!, /复核已绑定/);
  await assert.rejects(f.call(preview.msg), /复核已绑定/);
  assert.deepEqual((await f.read()).nodes, board.nodes);
});

test("T6.3 A73 第二连接在取写锁前抢先提交，旧快照不可覆盖新代次", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  const competing = new Store(f.file);
  t.after(() => competing.close());
  const original = f.db.tx.bind(f.db);
  const card = await f.preview({
    kind: "拆解",
    parent: f.canvas,
    names: ["过期操作"],
    chain: false,
  });
  const key = f.canvas + ":2";
  const head = competing.record<import("../../packages/protocol/src").DemandBoard>(
    "demand",
    f.canvas,
  )!;
  const node = head.nodes[0];
  node.binding = {
    branch: f.canvas,
    revision: node.revision,
    attempt: randomUUID(),
  };
  head.revision++;
  head.main++;
  f.db.tx = (work) => {
    f.db.tx = original;
    competing.tx(() => {
      competing.putRecord("demand", head.id, head);
      competing.putRecord("demandVersion", key, head);
    });
    return original(work);
  };
  await assert.rejects(f.call(card.msg), /并发|过期/);
  assert.deepEqual(competing.record("demandVersion", key), head);
  assert.deepEqual(competing.record("demand", head.id), head);
  assert.equal(f.db.record("demandReceipt", card.msg.requestId), undefined);
});

test("T6.3 A62 A70 A73 多入口只开始一个正式尝试，受阻任务能讨论但无执行", async (t) => {
  const f = fixture(t),
    net = await endpoint(t, f);
  await f.apply(start);
  await f.apply({
    kind: "拆解",
    parent: f.canvas,
    names: ["甲", "乙"],
    chain: true,
  });
  const [, a, b] = (await f.read()).nodes;
  for (const n of [a, b]) {
    await f.apply({
      kind: "编辑",
      parent: n.parent,
      node: n.id,
      details: {
        name: n.name,
        goal: "讨论推送",
        scope: "",
        delivery: "记录",
        check: "可定位依据",
        required: true,
        kind: "人工",
        inputs: [],
        deps: n.deps,
      },
    });
  }
  const begin = {
    kind: "推进任务" as const,
    node: a.id,
    move: { op: "开始" as const },
  };
  await f.apply(net.ask(b.id, "先讨论"));
  await f.apply({ ...net.ask(b.id, "先建议"), purpose: "拆解建议" });
  assert.equal(net.received.length, 2);
  assert.equal(f.db.records("demandUsage").length, 2);
  await assert.rejects(
    f.preview({ ...begin, node: b.id }),
    /前置|不可开始|未满足|阻塞/,
  );
  const [one, two] = await Promise.all([f.preview(begin), f.preview(begin)]);
  assert.notEqual(one.msg.requestId, two.msg.requestId);
  assert.equal((await f.read()).work?.attempts.length ?? 0, 0);
  const results = await Promise.allSettled([f.call(one.msg), f.call(two.msg)]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  await f.call(one.msg);
  const run = await f.read();
  assert.equal(run.work?.attempts.length, 1);
  assert.equal(run.work?.attempts[0].node, a.id);
  assert.equal(run.work?.attempts[0].generation, 1);
  assert.equal(run.work?.attempts[0].mode, "人工");
  assert.equal(f.db.records("run").length, 0);
  f.restart();
  const after = await f.read();
  assert.deepEqual(after.work?.attempts, run.work?.attempts);
  assert.equal(net.received.length, 2);
  assert.equal(after.progress.states.find((x) => x.id === b.id)?.ready, false);
  const op = {
    op: "demandPreview" as const,
    canvas: f.canvas,
    revision: after.revision,
    requestId: randomUUID(),
    action: begin,
  };
  await assert.rejects(f.call(op));
  assert(
    !request.safeParse({
      ...op,
      action: { ...begin, move: { ...begin.move, generation: 2 } },
    }).success,
  );
  assert(
    !request.safeParse({
      ...op,
      action: { ...begin, move: { ...begin.move, script: "noop" } },
    }).success,
  );
});

test("T6.3 A06 人工暂停跨重启保留，恢复不换代，取消后重试独立记账", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.apply({
    kind: "编辑",
    node: f.canvas,
    details: {
      name: "根",
      goal: start.goal,
      delivery: "推送设计",
      scope: start.scope,
      check: "用户核实",
      required: true,
      kind: "人工",
      inputs: [],
      deps: [],
    },
  });
  /** 所有操作均经预览确认，不直接覆盖状态。 */
  function move(op: "开始" | "暂停任务" | "恢复任务" | "取消任务" | "重试") {
    return f.apply({ kind: "推进任务", node: f.canvas, move: { op } });
  }
  await move("开始");
  const original = (await f.read()).work!.attempts[0];
  await move("暂停任务");
  f.restart();
  const stopped=await f.read();
  assert.equal(stopped.work?.attempts[0].state, "暂停");
  assert.equal(stopped.progress.resume?.[0].state,"可继续");
  const resume=await f.preview({kind:"推进任务",node:f.canvas,move:{op:"恢复任务"}});
  assert.match(resume.data.summary.join(),/继续前核对.*可继续/);
  await move("恢复任务");
  assert.equal((await f.read()).work?.attempts[0].id, original.id);
  await move("取消任务");
  await assert.rejects(move("开始"));
  await move("重试");
  const attempts = (await f.read()).work!.attempts;
  assert.deepEqual(
    attempts.map((a) => a.generation),
    [1, 2],
  );
  assert.equal(attempts[0].state, "取消");
  assert.notEqual(attempts[1].id, original.id);
});

test("T6.3 A02 A73 工作流排队不派发，升级后拒绝旧预览，重新确认只运行一次", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.apply({
    kind: "编辑",
    node: f.canvas,
    details: {
      name: "根",
      goal: start.goal,
      delivery: "报告",
      scope: start.scope,
      check: "本人复核",
      required: true,
      kind: "规则",
      inputs: [],
      deps: [],
    },
  });
  const plan = examplePlan(["web"]);
  const saved = await f.call({ op: "flowSave", plan });
  const kind = "推进任务" as const,
    node = f.canvas;
  const target = { id: plan.id, version: saved.version };
  await f.apply({
    kind,
    node,
    move: { op: "验收设置", sign: false, automatic: false, budget: 1 },
  });
  await f.apply({ kind, node, move: { op: "开始", target } });
  const dispatch = { kind, node, move: { op: "派发" as const } };
  const pending = await f.preview(dispatch);
  assert.equal(f.db.records("flow").length, 0);
  const next = await f.call({
    op: "flowSave",
    plan: { ...plan, version: saved.version, name: "新计划" },
  });
  await assert.rejects(f.call(pending.msg), /变化|过期|失效|版本/);
  assert.match(
    (await f.read()).progress.states[0].blocked.join(),
    /已释放预留/,
  );
  assert.equal(f.db.records("flow").length, 0);
  await f.apply({ kind, node, move: { op: "取消任务" } });
  await f.apply({
    kind,
    node,
    move: { op: "重试", target: { id: plan.id, version: next.version } },
  });
  const [one, two] = await Promise.all([
    f.preview(dispatch),
    f.preview(dispatch),
  ]);
  const results = await Promise.allSettled([f.call(one.msg), f.call(two.msg)]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(f.db.records("flow").length, 1);
  const current = (await f.read()).work!.attempts;
  assert.deepEqual(
    current.map((a) => a.sent),
    [false, true],
  );
  assert.equal(f.db.records<{ id: string }>("flow")[0].id, current[1].run);
  f.restart();
  assert.equal(f.db.records("flow").length, 1);
  assert.equal((await f.read()).work?.attempts.length, 2);
});

test("T6.3 A02 A08 智能体排队与派发分开，拒绝串用角色与尝试，不给离线样本正式通过", async (t) => {
  const f = fixture(t),
    role = (await f.call({ op: "reviewList" })).roles[0],
    id = randomUUID();
  await f.apply(start);
  await f.call({
    op: "reviewDraft",
    id,
    data: {
      source: "direct",
      role: role.id,
      version: role.version,
      mode: "计划",
      goal: start.goal,
      target: { sample: "分页缺陷" },
      input: "",
      offline: true,
      fields: ["version", "diff", "discussion"],
    },
  });
  /** 每个动作都从真实评审服务读取修订和执行记录。 */
  async function review() {
    return (await f.call({ op: "reviewRead", id })).session;
  }
  await f.call({
    op: "reviewControl",
    id,
    revision: (await review()).revision,
    action: "plan",
    text: "",
  });
  const node = f.canvas;
  const details = {
    name: "评审",
    goal: start.goal,
    scope: start.scope,
    check: "原证据可核验",
    delivery: "报告",
    required: true,
    kind: "智能体" as const,
    inputs: [],
    deps: [],
  };
  await f.apply({
    kind: "编辑",
    node,
    details: { ...details, agent: "不存在的角色" },
  });
  const kind = "推进任务" as const;
  const begin = {
    kind,
    node,
    move: {
      op: "开始" as const,
      target: { id, version: (await review()).revision },
    },
  };
  await assert.rejects(f.preview(begin), /角色/);
  await f.apply({
    kind: "编辑",
    node,
    details: { ...details, agent: role.name },
  });
  const old = await f.preview(begin);
  const session = f.db.record<import("../../packages/protocol/src").ReviewSession>(
    "reviewTask",
    id,
  )!;
  f.db.putRecord("reviewTask", id, {
    ...session,
    draft: { ...session.draft, input: "同名材料已替换" },
  });
  await assert.rejects(f.call(old.msg), /来源|变化/);
  assert.equal((await f.read()).work?.attempts.length ?? 0, 0);
  await f.apply(begin);
  assert.equal((await review()).attempt, undefined);
  await assert.rejects(
    f.call({
      op: "reviewControl",
      id,
      revision: (await review()).revision,
      action: "start",
      text: "",
    }),
    /正式任务已冻结/,
  );
  await f.apply({ kind, node, move: { op: "派发" } });
  assert((await review()).attempt);
  const origin=await f.call({op:"demandTrace",mode:"智能体",run:id});
  assert.equal(origin?.node,node);assert.match(origin?.gap??"",/未关联/);
  assert.equal(await f.call({op:"demandTrace",mode:"固定工作流",run:id}),null);
  const w = (await f.read()).work!;
  assert.equal(w.attempts.length, 1);
  assert.equal(w.attempts[0].mode, "智能体");
  assert.equal(w.attempts[0].sent, true);
  await assert.rejects(f.preview({ kind, node, move: { op: "派发" } }));
  assert(!(await f.read()).coverage.releasable);
  assert.equal(f.db.records("demandUsage").length, 0);
});

test("T6.3 A73 两张画布在写锁前后争用同一工作流，只允许一个预留", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.apply({
    kind: "编辑",
    node: f.canvas,
    details: {
      name: "根",
      goal: start.goal,
      delivery: "回执",
      scope: "",
      check: "签字",
      required: true,
      kind: "规则",
      inputs: [],
      deps: [],
    },
  });
  const plan = examplePlan(["web"]);
  const { version, id } = await f.call({ op: "flowSave", plan });
  const target = { id, version };
  const card = await f.preview({
    kind: "推进任务",
    node: f.canvas,
    move: { op: "开始", target },
  });
  const competing = new Store(f.file);
  t.after(() => competing.close());
  const original = f.db.tx.bind(f.db);
  const canvas = randomUUID();
  const other = competing.record<
    import("../../packages/protocol/src").DemandBoard
  >("demand", f.canvas)!;
  other.id =
    other.nodes[0].id =
    other.rooms[0].id =
    other.rooms[0].node =
      canvas;
  other.work = {
    phase: "推进中",
    confirmed: true,
    version: 1,
    settings: [],
    attempts: [
      {
        id: randomUUID(),
        node: canvas,
        revision: 2,
        snapshot: 2,
        generation: 1,
        ancestors: [canvas],
        mode: "固定工作流",
        target,
        resource: fingerprint(["flow", id]),
        state: "排队",
        sent: false,
        settled: false,
        inputs: [],
      },
    ],
    outputs: [],
    checks: [],
    deferred: [],
    replaced: [],
    releases: [],
  };
  f.db.tx = (work) => {
    f.db.tx = original;
    competing.putRecord("demand", canvas, other);
    return original(work);
  };
  await assert.rejects(f.call(card.msg), /相同资源|资源已被占用/);
  assert.equal((await f.read()).work?.attempts.length ?? 0, 0);
  assert.equal(f.db.records("flow").length, 0);
});

/** 全部经真实预览、采纳、读回路径组织正式验收，测试不直接补造状态。 */
async function deliveryJourney(t: TestContext, names: string[],plan?:ReturnType<typeof examplePlan>) {
  const f = fixture(t),
    root = f.canvas;
  await f.apply(plan?{...start,plan}:start);
  if (names.length)
    await f.apply({ kind: "拆解", parent: root, names, chain: false });
  const ids = (await f.read()).nodes.map((x) => x.id);
  /** 保存正式任务的目标、交付条件和字段选择。 */
  async function configure(
    node: string,
    deps: string[] = [],
    field = false,
    kind: "人工" | "规则" = "人工",
  ) {
    const n = (await f.read()).nodes.find((x) => x.id === node)!;
    await f.apply({
      kind: "编辑",
      node,
      parent: n.parent,
      details: {
        name: n.name,
        goal: n.name,
        scope: "",
        kind,
        required: true,
        check: "逐项实测",
        delivery: "验收报告",
        deps,
        inputs: field ? [{ from: deps[0], field: "facts", type: "文字" }] : [],
      },
    });
  }
  /** 一条要求独立关联一组任务。 */
  function requireItem(title: string, nodes: string[], requirement?: string) {
    return f.apply({
      kind: "调整要求",
      title,
      nodes,
      requirement,
      required: true,
      reason: "核对原始目标",
    });
  }
  for (const id of ids) await configure(id);
  await requireItem("消息推送", ids);
  /** 只使用开放给桌面端的动作。 */
  function act(
    node: string,
    move: import("../../packages/protocol/src").WorkMove,
  ) {
    return f.apply({ kind: "推进任务", node, move });
  }
  /** 生成草稿，显式采纳，返回本任务版本。 */
  async function output(node: string, body = "版本正文") {
    await act(node, {
      op: "保存成果",
      name: "方案",
      body,
      fields: [
        { key: "facts", value: "稳定字段" },
        { key: "grade", value: body },
      ],
    });
    const version = (await f.read()).work!.outputs.at(-1)!.version;
    await act(node, { op: "采纳版本", version });
    return version;
  }
  /** 本人采纳后重新检查。 */
  async function pass(node: string, version: number, until?: number) {
    const evidence = await f.note("已按原条件实测", "", node);
    await act(node, {
      op: "验收",
      version,
      result: "通过",
      reason: "逐项通过",
      proof: { turn: evidence.turn!, part: "提问" },
      until,
    });
  }
  /** 开始到验收，二次执行显式重试。 */
  async function finish(node: string, until?: number) {
    await act(node, {
      op: (await f.read()).work?.attempts.some((x) => x.node === node)
        ? "重试"
        : "开始",
    });
    await pass(node, await output(node), until);
  }
  return { f, root, ids, act, output, pass, finish, configure, requireItem };
}

test("6B A59 A61 A65 A72 退回补证、独立验证绑定版本，父级与验证任务不互等", async (t) => {
  const {
    f,
    root,
    ids: [, v],
    act,
    output,
    pass,
    finish,
  } = await deliveryJourney(t, ["独立验收"]);
  await act(v, {
    op: "验收设置",
    sign: false,
    automatic: false,
    verifier: root,
  });
  await assert.rejects(act(v, { op: "开始" }), /待验成果/);
  await act(root, { op: "开始" });
  await output(root);
  await assert.rejects(pass(root, 1), /子项/);
  await finish(v);
  await act(root, {
    op: "验收",
    result: "不通过",
    version: 1,
    reason: "缺断线样本",
  });
  await assert.rejects(pass(root, 1), /已退回/);
  await output(root, "断线处理");
  assert.equal((await f.read()).nodes[1].verify?.version, 2);
  await assert.rejects(pass(root, 1), /版本/);
  await assert.rejects(pass(root, 2), /子项/);
  await finish(v);
  await act(root, {
    op: "验收",
    result: "缺证",
    version: 2,
    reason: "缺复核记录",
  });
  assert.equal((await f.read()).coverage.releasable, false);
  await pass(root, 2);
  assert.ok((await f.read()).coverage.releasable);
});

test("6B A29 A62 A64 A66 A69 A74 A77 暂缓重启、漏项补验、V1 交付与独立后继", async (t) => {
  const {
    f,
    root,
    ids: [, a, b],
    act,
    finish,
    requireItem,
  } = await deliveryJourney(t, ["推送", "文案"]);
  await act(root, { op: "验收设置", sign: true, automatic: false });
  await finish(a);
  const suggestion = (await f.read()).progress.recommendation;
  assert.equal(suggestion?.node, b);
  assert.deepEqual((await f.read()).progress.recommendation, suggestion);
  assert.equal((await f.read()).work!.attempts.length, 1);
  await act(b, { op: "暂缓" });
  f.restart();
  assert.equal((await f.read()).progress.recommendation, undefined);
  assert.equal((await f.read()).work!.attempts.length, 1);
  await act(b, { op: "改选" });
  await finish(b);
  assert.equal((await f.read()).progress.recommendation?.node, root);
  await finish(root);
  assert.equal((await f.read()).coverage.releasable, false);
  await act(root, { op: "签收" });
  const gap = await requireItem("控制资源消耗", []);
  const before = await f.read();
  assert.equal(before.coverage.completed, 2);
  await assert.rejects(
    act(root, { op: "需求状态", action: "准备交付" }),
    /控制资源消耗/,
  );
  await requireItem(
    "控制资源消耗",
    [root],
    before.scopeChanges!.find((x) => x.revision === gap.revision)!.id,
  );
  await finish(root);
  await act(root, { op: "签收" });
  await act(root, { op: "需求状态", action: "准备交付" });
  await act(root, { op: "需求状态", action: "交付" });
  const key = root + ":" + (await f.read()).revision,
    snapshot = f.db.record("demandVersion", key);
  await assert.rejects(f.note("不得覆盖交付"), /只读/);
  await act(root, { op: "需求状态", action: "重新打开" });
  await assert.rejects(act(root, { op: "签收" }), /范围/);
  await act(root, { op: "确认范围" });
  assert.equal((await f.read()).progress.states[0].review, "待签收");
  for (const action of ["暂停", "恢复", "归档", "恢复"] as const)
    await act(root, { op: "需求状态", action });
  const head = await f.read();
  assert.equal(head.work!.version, 2);
  assert.equal(head.work!.attempts.length, 4);
  assert.deepEqual(f.db.record("demandVersion", key), snapshot);
  const link = await act(root, { op: "关联新需求", goal: "独立需求" });
  const other = await f.call({ op: "demandRead", canvas: link.canvas });
  assert.notEqual(other.id, root);
  assert.equal(other.work!.linked, root);
  assert.equal(
    other.work!.attempts.length +
      other.work!.checks.length +
      other.marks.length,
    0,
  );
});

test("6B A14 A37 A63 A69 A76 全文与字段消费、传递失效、保留原到期日", async (t) => {
  const {
    f,
    ids: [, a, b, c, d, e],
    finish,
    configure,
    output,
    pass,
  } = await deliveryJourney(t, ["乙", "全文", "字段", "下游", "文案"]);
  await configure(b, [a]);
  await configure(c, [a], true);
  await configure(d, [b]);
  const until = Date.now() + 86400000;
  for (const id of [a, b, c, d, e]) await finish(id, until);
  await output(a, "新版");
  await pass(a, 2);
  const v = await f.read();
  assert.deepEqual(
    v.progress.states.slice(1).map((x) => x.passed),
    [true, false, true, false, true],
  );
  assert.match(v.work!.attempts[3].invalid!, /传递/);
  assert.equal(v.work!.checks.find((x) => x.node === e)?.until, until);
  f.advance();
  f.restart();
  assert.equal((await f.read()).progress.states[5].passed, false);
});

test("6B A21 A47 A60 A71 A73 在途拆分、重启、同资源互斥与迟到回执只核账一次", async (t) => {
  const {
    f,
    root,
    ids: [, a, b, c],
    configure,
    act,
    finish,
  } = await deliveryJourney(t, ["推送", "冲突", "文案"]);
  await configure(a, [], false, "规则");
  await configure(b, [], false, "规则");
  await act(root, { op: "验收设置", sign: false, automatic: false, budget: 1 });
  const saved = await f.call({ op: "flowSave", plan: examplePlan(["web"]) }),
    target = { id: saved.id, version: saved.version };
  await act(a, { op: "开始", target });
  await act(a, { op: "派发" });
  const original = (await f.read()).work!.attempts[0];
  await assert.rejects(
    f.apply({ kind: "撤销" }),
    /正式动作不可回滚|有执行或咨询/,
  );
  await f.note("可撤销的讨论备注");
  await f.apply({ kind: "撤销" });
  assert.deepEqual((await f.read()).work!.attempts, [original]);
  assert.equal(f.db.records("flow").length, 1);
  await f.apply({
    kind: "改计划",
    changes: [
      { op: "拆分", node: a, names: ["连接", "补偿"], why: "在途拆分" },
    ],
  });
  f.restart();
  const after = await f.read();
  assert.equal(after.work!.attempts[0].state, "待核实");
  assert.equal(after.work!.attempts.length, 1);
  await assert.rejects(act(b, { op: "开始", target }), /相同资源/);
  await finish(c);
  const run = await f.call({ op: "flowRead", id: original.run! });
  if (["运行中", "已暂停"].includes(run.phase))
    await f.call({ op: "flowControl", id: original.run!, action: "取消" });
  await act(a, { op: "核对回执", attempt: original.id });
  await assert.rejects(
    act(a, { op: "核对回执", attempt: original.id }),
    /核实/,
  );
  await assert.rejects(act(b, { op: "开始", target }), /额度/);
  assert.equal(f.db.records("flow").length, 1);
  await f.apply({
    kind: "改计划",
    changes: [{ op: "合并", nodes: [c, b], name: "汇总", why: "保留原项" }],
  });
  assert.equal((await f.read()).progress.states.at(-1)?.passed, false);
});

test("T6.12 人工接管后只采信本任务本版证据，重启仍定位具体答复", async (t) => {
  const {
    f,
    ids: [root, a, b],
    act,
    output,
  } = await deliveryJourney(t, ["接管", "旁项"]);
  await act(a, { op: "开始" });
  await act(a, { op: "接管" });
  const early = await f.note("旧核对", "不可复用", a);
  await output(a);
  const other = await f.note("其他任务", "其他结论", b);
  const check = {
    op: "验收",
    version: 1,
    result: "通过",
    reason: "完整",
  } as const;
  for (const turn of [early.turn!, other.turn!])
    await assert.rejects(
      act(a, { ...check, proof: { turn, part: "回复" } }),
      /人工核实/,
    );
  await assert.rejects(act(a, check), /缺少本人/);
  const turn = (await f.note("什么结果", "查到全部三页", a)).turn!;
  await act(a, { ...check, proof: { turn, part: "回复" } });
  f.restart();
  const v = await f.read(a, turn);
  assert.equal(v.messages.find((x) => x.id === turn)?.answer, "查到全部三页");
  assert.equal(v.work!.checks.at(-1)?.proof?.part, "回复");
  assert.deepEqual(
    v.work!.attempts.map((x) => x.state),
    ["取消", "结束"],
  );
  assert.ok(v.progress.states.find((x) => x.id === a)?.passed);
  await assert.rejects(act(root, { op: "开始" }), /不能开始/);
});

test("T6.12 加严自动验证不能沿用人工通过和签收，预算调整不撤签", async (t) => {
  const { f, root, act, finish } = await deliveryJourney(t, []);
  const settings = { op: "验收设置", sign: true, automatic: false } as const;
  await act(root, settings);
  await finish(root);
  await act(root, { op: "签收" });
  await act(root, { ...settings, budget: 2 });
  assert.ok((await f.read()).coverage.releasable);
  await act(root, { ...settings, budget: 2, automatic: true });
  const v = await f.read();
  assert.equal(v.coverage.releasable, false);
  assert.equal(v.progress.states[0].passed, false);
  await assert.rejects(act(root, { op: "需求状态", action: "准备交付" }));
});

test("6B A58 A59 A63 A76 分支显式替代，已发送未引用的决定沿模型摘要失效，文案不重跑", async (t) => {
  const {
    f,
    ids: [, a, b, c],
    finish,
  } = await deliveryJourney(t, ["推送", "评估", "文案"]);
  const net = await endpoint(t, f);
  const q = await f.note("选哪种", "两种可选", a),
    d = await f.note("OLD_DECISION", "", a);
  await f.apply({
    kind: "决定",
    room: a,
    turn: d.turn!,
    part: "提问",
    question: q.turn!,
    reason: "先试一种",
  });
  const previous = (await f.read()).marks.at(-1)!.id;
  const answer = await f.apply(net.ask(a, "总结计划"));
  assert.match(net.received[0], /OLD_DECISION/);
  const next = await f.apply(net.ask(a, "基于摘要核对"));
  await f.apply({
    kind: "成果",
    room: a,
    turn: next.turn!,
    part: "回复",
    name: "摘要",
  });
  const artifact = (await f.read()).marks.at(-1)!.id;
  await f.apply({ kind: "交接", artifact, to: b });
  for (const node of [a, b, c]) await finish(node);
  const branch = await f.apply({
    kind: "探索",
    room: a,
    turn: answer.turn!,
    before: false,
    name: "比较替代",
  });
  const alt = await f.note("NEW_DECISION", "", branch.room);
  const proposal = {
    kind: "采纳",
    room: branch.room,
    part: "提问",
    turn: alt.turn!,
    previous,
  } as const;
  const v = await f.preview(proposal);
  assert.match(v.data.summary.join(), /直接影响/);
  assert.ok((await f.read()).progress.states.slice(1).every((x) => x.passed));
  await f.apply(proposal);
  assert.deepEqual(
    (await f.read()).progress.states.slice(1).map((x) => x.passed),
    [false, false, true],
  );
  const updated = await f.preview(net.ask(a, "采用新方案"));
  assert.match(updated.data.input!.text, /NEW_DECISION/);
  assert.doesNotMatch(
    updated.data.input!.text,
    /OLD_DECISION|基于摘要核对|合成回答/,
  );
  assert.equal(net.received.length, 2);
});

test("6B A05 A61 A74 A77 后继版只能查阅既有交付，取消和归档阻断新派发", async (t) => {
  const { f, root, act, finish } = await deliveryJourney(t, []);
  await act(root, { op: "验收设置", sign: true, automatic: false });
  await finish(root);
  await act(root, { op: "签收" });
  for (const action of ["准备交付", "交付", "重新打开"] as const)
    await act(root, { op: "需求状态", action });
  const old = await f.call({ op: "demandRead", canvas: root, release: 1 });
  assert.equal(old.work!.phase, "已交付");
  assert.equal(old.work!.checks[0].signed, 1);
  await assert.rejects(
    f.call({ op: "demandRead", canvas: root, release: 2 }),
    /版本不存在/,
  );
  await act(root, { op: "确认范围" });
  await act(root, { op: "需求状态", action: "归档" });
  await assert.rejects(act(root, { op: "重试" }));
  await act(root, { op: "需求状态", action: "恢复" });
  await act(root, { op: "需求状态", action: "取消" });
  await assert.rejects(act(root, { op: "重试" }));
  assert.equal((await f.read()).work!.attempts.length, 1);
});

test("T6.4 子成果换版仅影响依赖方及上级，继承相同范围的独立任务不撤签", async (t) => {
  const {
    f,
    root,
    ids: [, a, b, c],
    act,
    finish,
    configure,
  } = await deliveryJourney(t, ["推送", "推送集成", "文案"]);
  const r = (await f.read()).nodes[0];
  await f.apply({
    kind: "编辑",
    node: root,
    details: {
      kind: "人工",
      name: r.name,
      goal: r.goal,
      scope: "继承范围",
      delivery: r.delivery,
      check: r.check,
      required: true,
      deps: [],
      inputs: [],
    },
  });
  await configure(b, [a]);
  await act(c, { op: "验收设置", sign: true, automatic: false });
  await finish(a);
  await finish(b);
  await finish(c);
  await act(c, { op: "签收" });
  await finish(root);
  const before = await f.read();
  assert.equal(before.coverage.releasable, true);
  await act(a, { op: "保存成果", name: "推送", body: "第二版", fields: [] });
  const change = {
    kind: "推进任务",
    node: a,
    move: { op: "采纳版本", version: 2 },
  } as const;
  const p = await f.preview(change);
  assert.match(p.data.summary.join(" "), /直接影响 · 推送集成/);
  assert.doesNotMatch(p.data.summary.join(" "), /传递影响 · 文案/);
  assert.equal((await f.read()).coverage.releasable, true);
  await f.apply(change);
  f.restart();
  const after = await f.read();
  assert.deepEqual(
    after.progress.states.map((x) => x.passed),
    [false, false, false, true],
  );
  assert.equal(after.progress.states[3].review, "已签收");
  assert.deepEqual(after.work!.checks, before.work!.checks);
  assert.equal(after.work!.attempts.length, 4);
});

test("T6.4 旧尝试遗失实际输入后只能复核，未污染独立工作", async (t) => {
  const {
    f,
    root,
    ids: [, a, b, c],
    finish,
    configure,
  } = await deliveryJourney(t, ["未知来源", "交接", "独立"]);
  await configure(b, [a]);
  for (const n of [a, b, c]) await finish(n);
  const board = f.db.record<import("../../packages/protocol/src").DemandBoard>(
    "demand",
    root,
  )!;
  delete board.work!.attempts[0].inputs;
  f.db.putRecord("demand", root, board);
  f.restart();
  const v = await f.read();
  assert.equal(v.progress.states[1].review, "需重验");
  assert.deepEqual(
    v.progress.states.map((x) => x.passed),
    [false, false, false, true],
  );
  assert.equal(v.work!.attempts.length, 3);
});

test("6B A60 A65 A71 在途拆分逐项转交，退回补验后才推荐下一步", async (t) => {
  const {
    f,
    ids: [, parent],
    act,
    configure,
    output,
    pass,
  } = await deliveryJourney(t, ["消息推送"]);
  await act(parent, { op: "开始" });
  await act(parent, {
    op: "保存成果",
    name: "对比",
    body: "候选对比",
    fields: [],
  });
  await f.apply({
    kind: "改计划",
    changes: [
      {
        op: "拆分",
        node: parent,
        names: ["协议比较", "落实方案"],
        why: "先比较再实现",
      },
    ],
  });
  const v = await f.read(),
    [, , a, b] = v.nodes;
  assert.equal(v.progress.states[1].stage, "等待子任务");
  assert.equal(v.work!.attempts.length, 1);
  await configure(a.id);
  await configure(b.id, [a.id]);
  const handoff = { op: "转交成果", from: parent, version: 1 } as const;
  await assert.rejects(act(a.id, handoff));
  await act(a.id, { op: "开始" });
  await act(a.id, handoff);
  await assert.rejects(act(a.id, handoff));
  assert.equal((await f.read()).work!.outputs.at(-1)?.adopted, undefined);
  await act(a.id, { op: "采纳版本", version: 1 });
  await act(a.id, {
    op: "验收",
    version: 1,
    result: "不通过",
    reason: "补充断线情形",
  });
  await assert.rejects(act(b.id, { op: "开始" }));
  await pass(a.id, await output(a.id, "补齐断线处理"));
  assert.equal((await f.read()).progress.recommendation?.node, b.id);
  await act(b.id, { op: "暂缓" });
  f.restart();
  assert.equal((await f.read()).work!.attempts.length, 2);
  assert.deepEqual((await f.read()).work!.deferred, [b.id]);
});

test("T6.23 取消待核实不推荐重试，重启后拆分预览列明原账和未转交成果", async (t) => {
  const {
    f,
    ids: [, a, b],
    act,
    configure,
  } = await deliveryJourney(t, ["推送", "文案"]);
  await act(a, { op: "开始" });
  await act(a, {
    op: "保存成果",
    name: "连接清单",
    body: "不可隐式转交",
    fields: [],
  });
  await act(a, { op: "取消任务" });
  await configure(a, [], false, "规则");
  const saved = await f.call({ op: "flowSave", plan: examplePlan(["web"]) }),
    target = { id: saved.id, version: saved.version };
  await act(a, { op: "重试", target });
  await act(a, { op: "派发" });
  await act(a, { op: "取消任务" });
  f.restart();
  const v = await f.read();
  assert.equal(v.progress.states[1].ready, false);
  assert.match(v.progress.states[1].blocked.join(), /待核实/);
  assert.equal(v.progress.recommendation?.node, b);
  await assert.rejects(act(a, { op: "重试", target }), /待核实/);
  const p = await f.preview({
    kind: "改计划",
    changes: [{ op: "拆分", node: a, names: ["连接", "断线"], why: "分工" }],
  });
  const lines = p.data.summary.join(" ");
  assert.match(lines, /连接清单 v1/);
  assert.match(lines, /第 2 代 · 待核实/);
  assert.match(lines, /消息推送/);
  assert.doesNotMatch(lines, /不可隐式转交/);
  assert.equal((await f.read()).work!.attempts.length, 2);
});

test("6B A21 A73 已占派发代次但流服务未落库，重启不重放，核实后释放额度", async (t) => {
  const { f, root, act, configure } = await deliveryJourney(t, []);
  await configure(root, [], false, "规则");
  const plan = await f.call({ op: "flowSave", plan: examplePlan(["web"]) });
  const target = { id: plan.id, version: plan.version };
  await act(root, { op: "验收设置", automatic: false, sign: false, budget: 1 });
  await act(root, { op: "开始", target });
  const p = await f.preview({
    kind: "推进任务",
    node: root,
    move: { op: "派发" },
  });
  const original = f.db.putRecord.bind(f.db);
  f.db.putRecord = (kind, key, data) => {
    if (kind === "flow") throw Error("中断内部运行落库");
    return original(kind, key, data);
  };
  await assert.rejects(f.call(p.msg), /中断内部运行落库/);
  f.db.putRecord = original;
  f.restart();
  const v = await f.read(),
    attempt = v.work!.attempts[0];
  assert.equal(v.work!.attempts.length, 1);
  assert.equal(v.progress.resume?.find(r=>r.node===root)?.state,"核对回执");
  await f.call(p.msg);
  assert.equal(f.db.records("flow").length, 0);
  const common = {
    canvas: f.canvas,
    revision: v.revision,
    requestId: randomUUID(),
    action: {
      kind: "推进任务",
      node: root,
      move: { op: "核对回执", attempt: attempt.id },
    },
  } as const;
  const preview = await f.call({ op: "demandPreview", ...common });
  assert.match(preview.summary.join(), /未建立内部运行/);
  await f.call({
    op: "demandDecide",
    ...common,
    ticket: preview.ticket,
    accept: true,
  });
  const recovered = await f.read();
  assert.equal(recovered.work!.attempts[0].calls, 0);
  const retry = await f.call({
    op: "demandPreview",
    canvas: f.canvas,
    revision: recovered.revision,
    requestId: randomUUID(),
    action: { kind: "推进任务", node: root, move: { op: "重试", target } },
  });
  assert.match(retry.summary.join(), /第 2 代/);
  assert.equal(f.db.records("flow").length, 0);
});

test("6B A05 A73 排队期间前置证据到期，旧派发卡不能进入工作流", async (t) => {
  const {
    f,
    ids: [root, first, second, other],
    act,
    configure,
    finish,
  } = await deliveryJourney(t, ["前置", "规则", "独立"]);
  await configure(other, [], false, "规则");
  await act(root, { op: "验收设置", sign: false, automatic: false, budget: 1 });
  await configure(second, [first], false, "规则");
  await finish(first, Date.now() + 86400000);
  const plan = await f.call({ op: "flowSave", plan: examplePlan(["web"]) });
  await act(second, {
    op: "开始",
    target: { id: plan.id, version: plan.version },
  });
  const cmd = { kind: "推进任务", node: second, move: { op: "派发" } } as const;
  const old = await f.preview(cmd);
  f.advance();
  await assert.rejects(f.call(old.msg), /过期/);
  await assert.rejects(f.preview(cmd), /前置/);
  assert.match((await f.read()).progress.states[2].blocked.join(), /释放预留/);
  await act(other, {
    op: "开始",
    target: { id: plan.id, version: plan.version },
  });
  assert.equal(f.db.records("flow").length, 0);
});

test("T6.13 旧推荐过期不派发，新卡重投仍只开始一次", async (t) => {
  const {
    f,
    ids: [, a, b],
    act,
    configure,
    finish,
  } = await deliveryJourney(t, ["甲", "乙"]);
  await configure(b, [a], true);
  await finish(a);
  const old = (await f.read()).progress.recommendation!;
  assert.equal(old.node, b);
  assert.match(old.reason, /甲 v1 · facts/);
  const startB = { kind: "推进任务", node: b, move: { op: "开始" } } as const;
  const card = await f.preview(startB);
  await act(b, { op: "暂缓" });
  await assert.rejects(f.call(card.msg));
  f.restart();
  assert.equal((await f.read()).progress.recommendation, undefined);
  await act(b, { op: "改选" });
  assert.match((await f.read()).progress.recommendation!.reason, /改选/);
  const fresh = await f.preview(startB);
  const first = await f.call(fresh.msg);
  assert.deepEqual(await f.call(fresh.msg), first);
  assert.equal((await f.read()).work!.attempts.length, 2);
  assert.equal(f.db.records("demandUsage").length, 0);
});

test("6B A63 A64 A77 重开仅换推送，文案沿用原期限，两次签收互不覆盖", async (t) => {
  const {
    f,
    root,
    ids: [, a, b],
    act,
    finish,
  } = await deliveryJourney(t, ["推送", "文案"]);
  const until = Date.now() + 7 * 86400000;
  await act(root, { op: "验收设置", sign: true, automatic: false });
  await finish(a);
  await finish(b, until);
  await finish(root);
  /** 按本人签收和交付顺序冻结。 */
  async function deliver() {
    await act(root, { op: "签收" });
    await act(root, { op: "需求状态", action: "准备交付" });
    await act(root, { op: "需求状态", action: "交付" });
  }
  await deliver();
  await act(root, { op: "需求状态", action: "重新打开" });
  await f.apply({
    kind: "改计划",
    changes: [
      { op: "调整", node: a, goal: "降低连接消耗", why: "修订推送方案" },
    ],
  });
  await act(root, { op: "确认范围" });
  const next = await f.read();
  assert.deepEqual(
    next.progress.states.map((x) => x.passed),
    [false, false, true],
  );
  assert.equal(next.work!.checks.find((x) => x.node === b)?.until, until);
  await finish(a);
  await finish(root);
  await deliver();
  f.restart();
  const versions = await Promise.all(
    [1, 2].map((release) =>
      f.call({ op: "demandRead", canvas: root, release }),
    ),
  );
  assert.deepEqual(
    versions.map((x) => x.work!.checks.at(-1)!.signed),
    [1, 2],
  );
  assert.deepEqual(
    versions.map((x) => x.nodes[1].goal),
    ["推送", "降低连接消耗"],
  );
  assert.equal(
    versions[1].work!.attempts.filter((x) => x.node === b).length,
    1,
  );
});

for (const automatic of [false, true])
  test(
    automatic
      ? "6B A13 A61 纯人工举证的通过报告不能抵扣必需自动验证"
      : "6B A13 A62.2 两个正式节点之间不沿用固定流程的内部授权",
    async (t) => {
      const {
        f,
        ids: [, a, b],
        configure,
        act,
        output,
        pass,
      } = await deliveryJourney(t, ["第一项", "第二项"]);
      await configure(a, [], false, "规则");
      await configure(b, [a], false, "规则");
      if (automatic)
        await act(a, { op: "验收设置", sign: false, automatic: true });
      const saved = await f.call({
        op: "flowSave",
        plan: { ...exampleWorkflow(), requireSignature: false },
      });
      const target = { id: saved.id, version: saved.version };
      await act(a, { op: "开始", target });
      await act(a, { op: "派发" });
      const attempt = (await f.read()).work!.attempts[0],
        id = attempt.run!;
      const grants = await f.call({ op: "flowPreview", ...target, run: id });
      let run = await f.call({
        op: "flowStart",
        token: grants.token,
        grants: grants.permissions
          .filter((x) => x.tool === "人工举证")
          .map((x) => ({ id: x.node, logs: false })),
      });
      for (const n of saved.nodes.filter((x) => x.kind === "补充验证")) {
        const proof = await f.call({
          op: "flowProof",
          id,
          node: n.id,
          epoch: run.steps.find((x) => x.id === n.id)!.epoch,
          proof: {
            citation: "合成检查记录",
            facts: "材料完整",
            manual: "通过",
          },
        });
        run = await f.call({
          op: "flowReview",
          id,
          node: n.id,
          epoch: proof.steps.find((x) => x.id === n.id)!.epoch,
          reviewer: "本人",
          decision: "通过",
          reason: "合成记录已核实",
        });
      }
      assert.equal(run.report?.grade, "通过");
      await act(a, { op: "核对回执", attempt: attempt.id });
      const version = await output(a);
      if (automatic) {
        await assert.rejects(pass(a, version), /自动验证/);
        return;
      }
      await pass(a, version);
      f.restart();
      assert.equal((await f.read()).progress.recommendation?.node, b);
      assert.equal((await f.read()).work!.attempts.length, 1);
      await act(b, { op: "开始", target });
      assert.equal(f.db.records("flow").length, 1);
      await act(b, { op: "派发" });
      assert.equal(f.db.records("flow").length, 2);
      const next = (await f.read()).work!.attempts.at(-1)!;
      const second = await f.call({ op: "flowRead", id: next.run! });
      const original=await f.call({op:"demandTrace",mode:"固定工作流",run:id});
      assert.equal(original?.attempt,attempt.id);
      assert.equal(original?.revision,attempt.snapshot);
      assert.equal(original?.turn,(await f.read()).work!.checks[0].proof!.turn);
      assert.equal(original?.room,a);
      const freshTrace=await f.call({op:"demandTrace",mode:"固定工作流",run:next.run!});
      assert.equal(freshTrace?.node,b);
      assert.equal(freshTrace?.turn,undefined);
      assert.equal(
        second.steps.filter((s) => s.grant?.tool === "人工举证").length,
        0,
      );
    },
  );

test("T6.24 归档只读，后继确认对照冻结版列出新增、沿用与重验", async (t) => {
  const {
    f,
    root,
    ids: [, a, b],
    finish,
    act,
  } = await deliveryJourney(t, ["推送", "文案"]);
  for (const id of [a, b, root]) await finish(id);
  for (const action of ["准备交付", "交付", "归档"] as const)
    await act(root, { op: "需求状态", action });
  const archived = await f.read();
  await assert.rejects(act(root, { op: "关联新需求", goal: "新需求" }), /只读/);
  await assert.rejects(f.note("插入归档"), /只读/);
  assert.equal((await f.read()).revision, archived.revision);
  for (const action of ["恢复", "重新打开"] as const)
    await act(root, { op: "需求状态", action });
  await f.apply({
    kind: "改计划",
    changes: [{ op: "调整", node: a, goal: "断线补发", why: "补场景" }],
  });
  await f.apply({
    kind: "拆解",
    parent: root,
    names: ["补发验证", "超时验证"],
    chain: false,
  });
  const card = await f.preview({
    kind: "推进任务",
    node: root,
    move: { op: "确认范围" },
  });
  const text = card.data.summary.join(" ");
  assert.match(text, /需重验 · 推送/);
  assert.match(text, /沿用原期限 · 文案/);
  assert.match(text, /新增 · 补发验证/);
  const frozen = await f.call({ op: "demandRead", canvas: root, release: 1 });
  assert.equal(frozen.nodes.length, 3);
  assert.equal(frozen.nodes[1].goal, "推送");
  assert.equal((await f.read()).work!.confirmed, false);
});

test("T6.5 A36 A62 试跑断点、缺字段、修改输入重跑，模拟证据不进入正式业务", async (t) => {
  const {
    f,
    root,
    ids: [, a, b],
    configure,
    act,
    output,
  } = await deliveryJourney(t, ["模拟推送", "模拟检查"]);
  await configure(b, [a], true);
  const before = await f.read();
  const base = {
    op: "demandTrial",
    canvas: root,
    revision: before.revision,
  } as const;
  let v = await f.call({ ...base, serial: 0, move: { op: "建立" } });
  /** 以当前试跑序号推进，过期副本不允许重入。 */
  async function run(move: import("../../packages/protocol/src").DebugMove) {
    v = await f.call({ ...base, trial: v.id, serial: v.serial, move });
  }
  const sample = {
    op: "模拟",
    node: a,
    required: false,
    result: "通过",
    body: "SAMPLE_PRIVATE",
    fields: [],
  } as const;
  await run({ ...sample, fields: [] });
  await run({ op: "断点", node: b, enabled: true });
  await run({ op: "继续" });
  assert.match(v.status, /断点/);
  assert.deepEqual(
    v.trace.map((x) => x.node),
    [a],
  );
  await assert.rejects(run({ op: "单步" }), /模拟字段/);
  await run({ ...sample, result: "不通过", fields: [] });
  await run({ op: "继续" });
  assert.match(v.status, /模拟未通过/);
  await run({ ...sample, fields: [{ key: "facts", value: "交接字段" }] });
  assert.equal(v.trace.length, 0);
  await run({ op: "继续" });
  await run({ op: "单步" });
  assert.deepEqual(v.trace[1].handoff, ["模拟推送 · facts · 交接字段"]);
  await run({ op: "继续" });
  assert.equal(v.status, "模拟完成");
  await assert.rejects(
    f.call({ ...base, trial: v.id, serial: 1, move: { op: "重置" } }),
    /过期/,
  );
  assert.throws(() =>
    request.parse({
      ...base,
      trial: v.id,
      serial: v.serial,
      move: { op: "单步", real: true },
    }),
  );
  assert.deepEqual(await f.read(), before);
  assert.doesNotMatch(
    JSON.stringify(f.db.records("demandTrialStats")),
    /SAMPLE_PRIVATE|交接字段/,
  );
  assert.equal(
    f.db.records("flow").length + f.db.records("demandUsage").length,
    0,
  );
  await act(a, { op: "开始" });
  await output(a);
  await assert.rejects(
    act(a, {
      op: "验收",
      version: 1,
      result: "通过",
      reason: "来自试跑",
      proof: { turn: v.id, part: "回复" },
    }),
    /人工核实/,
  );
  await assert.rejects(run({ op: "继续" }), /已变化/);
  await run({ op: "关闭" });
  await assert.rejects(run({ op: "单步" }), /已关闭/);
});

for (const nested of [false,true]) test(nested ? "联验 A85 A107 新回执绑定指定成果，改名沿用期限，环境变化撤销放行" : "6B A13 A61 本次必需构建已自动读取并通过，允许本人复核", async (t) => {
  const { f, ids, configure, act, pass, output } = await deliveryJourney(t, nested ? ["构建", "下游"] : []);
  const root = nested ? ids[1] : f.canvas;
  if (nested) await configure(ids[2], [root]);
  await configure(root, [], false, "规则");
  await act(root, { op: "验收设置", sign: nested, automatic: true });
  const plan = examplePlan(["web"]),
    authId = randomUUID(),
    build = randomUUID();
  plan.requireSignature = false;
  f.db.putAuth({
    id: authId,
    s: 3,
    host: "https://ci.test",
    user: "alice",
    uid: "alice",
    tested: 5,
    cipher: "synthetic",
    name: "临时构建",
  });
  f.db.putBuild({
    authId,
    id: build,
    user: "alice",
    job: ["web", "test"],
    environment: "TEST",
    number: 42,
    queue: 5,
    time: 5,
    status: "成功",
  });
  Object.assign(plan.nodes[2], { tool: "Jenkins", build });
  const saved = await f.call({ op: "flowSave", plan });
  const target = { id: saved.id, version: saved.version };
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url: string, opt: RequestInit) => {
    assert.equal(opt.method, "GET");
    const path = new URL(url).pathname;
    if (path.endsWith("/whoAmI/api/json"))
      return Response.json({
        authenticated: true,
        anonymous: false,
        name: "alice",
      });
    assert.ok(path.endsWith("/42/api/json"));
    reads++;
    return Response.json({
      number: 42,
      queueId: 5,
      building: false,
      result: "SUCCESS",
      actions: [{ lastBuiltRevision: { SHA1: "web-v1" } }],
    });
  });
  /** 每次都新建正式运行并检查实际读取次数。 */
  async function verify(version?: number) {
  await act(root, version ? { op: "重新验证", target, version } : {op:"开始",target});
  await act(root, { op: "派发" });
  const a = (await f.read()).work!.attempts.at(-1)!, id = a.run!;
  const p = await f.call({ op: "flowPreview", ...target, run: id });
  let run = await f.call({
    op: "flowStart",
    token: p.token,
    grants: p.permissions.filter(x=>x.tool!=="本机规则").map(x=>({id:x.node,logs:false})),
  });
  run = await supply(run, async (id, node, proof) => f.call({
      op: "flowProof", id, node, proof, epoch: run.steps.find(x=>x.id===node)!.epoch,
  }));
  for (let i = 0; i < 100 && !run.report; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    run = await f.call({ op: "flowRead", id });
  }
  assert.equal(reads, version ?? 1);
  assert.equal(
    run.report?.grade,
    "通过",
    JSON.stringify(run.steps.map((s) => [s.state, s.error, s.current?.why])),
  );
  await act(root, { op: "核对回执", attempt: a.id });
  return (await f.read()).work!.attempts.at(-1)!;
  }
  await verify();
  await pass(root, await output(root));
  if(nested){
    await act(root,{op:"签收"});
    const before=await f.read();
    assert(before.progress.states[2].ready);
    await f.apply({kind:"改计划",changes:[{op:"调整",node:root,name:"构建检查",why:"改名"}]});
    const after=await f.read();
    assert(after.progress.states[1].passed);
    assert.deepEqual(before.work!.attempts,after.work!.attempts);
    assert.deepEqual(before.work!.checks,after.work!.checks)
  }
  const changed=await output(root,"已更换验证对象和字段");
  await assert.rejects(pass(root,changed),/自动验证/);
  assert.equal((await f.read()).progress.states.find(s=>s.id===root)!.passed,false);
  if(!nested)return;
  await assert.rejects(act(root,{op:"签收"}));
  await assert.rejects(act(ids[2],{op:"开始"}));
  await assert.rejects(act(root,{op:"重新验证",target,version:1}),/受验版本/);
  const old=(await f.read()).work!.attempts[0];
  const stale=await f.note("补验前证明","",root);
  const fresh=await verify(changed);
  assert.notEqual(fresh.run,old.run);
  assert.notEqual(fresh.verifiedObject,old.verifiedObject);
  assert.equal(fresh.recheck?.version,changed);
  await assert.rejects(act(root,{op:"验收",version:2,reason:"旧证明",result:"通过",proof:{turn:stale.turn!,part:"提问"}}),/人工核实/);
  await pass(root,changed);
  assert(!(await f.read()).progress.states[2].ready);
  await act(root,{op:"签收"});
  const v=await f.read();
  assert.deepEqual(v.work!.attempts[0],old);
  assert.equal(v.work!.outputs.length,2);
  assert.deepEqual(v.work!.checks.map(x=>[x.version,x.signed]),[[1,1],[2,1]]);
  assert(v.progress.states[2].ready);
  await assert.rejects(act(root,{op:"核对回执",attempt:old.id}));
  f.db.putBuild({...f.db.build(build)!,environment:"PROD"});
  assert(!(await f.read()).progress.states[2].ready);
  await assert.rejects(act(ids[2],{op:"开始"}));
});

test("T6.14 仅提取已验路径，脱敏、独立绑定、保留字段和签收规则，不改动冻结版",async t=>{
 const {f,root,ids:[,a,b],configure,act,finish}=await deliveryJourney(t,["PRIVATE_TASK","/private/path"]);
 await configure(b,[a],true);
 await f.note("PRIVATE_THREAD","PRIVATE_ANSWER",a);
 await act(b,{op:"验收设置",sign:true,automatic:false});
 const extract={kind:"提取路径",nodes:[a,b]} as const;
 await assert.rejects(f.preview({...extract,nodes:[a,b]}),/仅可提取/);
 await finish(a);await finish(b);
 await assert.rejects(f.preview({kind:"提取路径",nodes:[a,b]}),/仅可提取/);
 await act(b,{op:"签收"});await finish(root);
 for(const action of ["准备交付","交付"] as const)await act(root,{op:"需求状态",action});
 await assert.rejects(f.preview({kind:"提取路径",nodes:[b]}),/关联步骤/);
 const old=await f.read();
 const card=await f.preview({kind:"提取路径",nodes:[a,b]});
 assert.match(card.data.summary.join(),/不保留/);
 assert.equal((await f.call({op:"demandPatterns"})).length,0);
 await f.call(card.msg);await f.call(card.msg);
 assert.deepEqual(await f.read(),old);
 const list=await f.call({op:"demandPatterns"});assert.equal(list.length,1);
 const [p]=list;
 assert.doesNotMatch(JSON.stringify(p),/PRIVATE|private|版本正文|实测|消息中心|KEEP_SCOPE|签收/);
 for(const id of [a,b,root])assert.ok(!JSON.stringify(p).includes(id));
 assert.equal(p.steps[1].inputs[0].from,1);assert.equal(p.steps[1].sign,true);
 const destination=randomUUID();
 /** 同一存储中另一个同名需求，重新提交独立修订。 */
 async function install(revision:number,action:DemandAction){
 const x={canvas:destination,revision,action,requestId:randomUUID()};
 const pre=await f.call({op:"demandPreview",...x});
 return f.call({op:"demandDecide",...x,ticket:pre.ticket,accept:true});
 }
 await install(0,start);
 const bindings=p.steps.map(({slot})=>({slot,name:"新步骤"+slot,goal:"重新绑定",delivery:"记录",check:"复核"}));
 const apply={kind:"套用路径" as const,parent:destination,pattern:p.id,version:p.version,bindings};
 await assert.rejects(install(1,{...apply,bindings:bindings.slice(1)}),/逐项/);
 await install(1,apply);await install(2,apply);
 const view=await f.call({op:"demandRead",canvas:destination});
 const [,x,y,z,k]=view.nodes;assert.notEqual(x.id,z.id);
 assert.equal(y.inputs[0].from,x.id);assert.equal(k.inputs[0].from,z.id);
 assert.equal(y.sign,true);assert.equal(view.work!.checks.length+view.work!.attempts.length+view.messages.length,0);
 assert.equal(view.progress.states[2].ready,false);
 p.steps[0].deps=[2];f.db.putRecord("demandPattern",p.id,p);
 await assert.rejects(install(3,apply),/环/);
 assert.equal((await f.call({op:"demandRead",canvas:destination})).revision,3);
});

test("T6.14 模板技能钉住原版本，执行流程缺少该版本不允许排队",async t=>{
 const {f,root}=await deliveryJourney(t,[]);
 const pattern=randomUUID();
 f.db.putRecord("demandPattern",pattern,{id:pattern,version:1,steps:[{slot:1,kind:"规则",required:true,deps:[],inputs:[],automatic:true,sign:false,skills:[{id:"audit",version:7}]}]});
 await f.apply({kind:"套用路径",parent:root,pattern,version:1,bindings:[{slot:1,name:"新验收",goal:"核验",check:"逐项",delivery:"报告"}]});
 const node=(await f.read()).nodes[1];
 assert.deepEqual(node.skills,[{id:"audit",version:7}]);
 const plan=await f.call({op:"flowSave",plan:examplePlan(["web"])});
 await assert.rejects(f.preview({kind:"推进任务",node:node.id,move:{op:"开始",target:{id:plan.id,version:plan.version}}}),/audit v7/);
 assert.equal((await f.read()).work!.attempts.length,0);
});

test("T6.25 A78 目标计划 160/161 节点及 100/101 条件，分段保留交接，拒绝丢弃条件",async t=>{
 const f=fixture(t);
 await f.apply(start);
 const seed=f.db.record<import("../../packages/protocol/src").DemandBoard>("demand",f.canvas)!;
 const req={op:"demandSegments" as const,canvas:f.canvas,revision:seed.revision};
 for(const [size,total] of [[160,2],[161,2],[10,100],[10,101]]){
 const b=structuredClone(seed);
 const fixed=freePlan();
 b.requirements=[...fixed.criteria,...Array.from({length:total-1},(_,i)=>({id:"req"+i,title:"条件"+i,required:true}))];
 const count=size-fixed.nodes.length;
 for(let i=0;i<count;i++){
 const id=randomUUID(),prior=b.nodes.at(-1)!;
 b.rooms.push({id,node:id,turns:[]});
 b.nodes.push({...b.nodes[0],id,parent:b.id,name:"步骤"+i,delivery:"结果"+i,check:"本人验证"+i,goal:"验收"+i,requirements:b.requirements.slice(1).filter((_,k)=>Math.floor(k*count/(total-1))===i).map(x=>x.id),deps:i?[prior.id]:[]});
 }
 f.db.putRecord("demand",b.id,b);
 const parts=await f.call(req);
 assert.equal(parts.length,size>160||total>100?2:1);
 const all=new Set(parts.flatMap(x=>x.plan.criteria.map(c=>c.id)));
 assert.equal(all.size,total);
 assert.equal(parts.flatMap(x=>x.plan.nodes.filter(n=>n.kind==="补充验证")).length,count);
 for(const p of parts){
 flowPlan.parse(p.plan);
 assert.deepEqual(inspectPlan(p.plan,builtinAgents),[]);
 }
 if(parts.length===2){
 const cross=parts[1].links[0];
 assert.equal(cross.passed,false);assert.equal(cross.version,undefined);
 assert.ok(parts[0].plan.nodes.some(n=>n.id===cross.from));
 const dest=b.nodes.find(n=>n.id===cross.to)!;
 dest.when={from:cross.from,grade:"通过"};
 f.db.putRecord("demand",b.id,b);
 await assert.rejects(f.call(req),/跨段条件/);
 }
 assert.equal((await f.read()).nodes.length,count+1);
 assert.equal(f.db.records("flow").length,0);
 }
});

test("T6.25 A78 同库基线、修订分页、长对话定位与增量回读",async t=>{
 const f=fixture(t);await f.apply(start);
 const bytes=()=>[f.file,f.file+"-wal"].reduce((sum,p)=>sum+(statSync(p,{throwIfNoEntry:false})?.size??0),0);
 const initial=bytes();
 const ids:string[]=[];
 for(let i=0;i<182;i++)ids.push((await f.note("原话"+i,"答复"+i)).turn!);
 const req={op:"demandRead",canvas:f.canvas} as const;
 const t0=performance.now(),base=await f.call(req),t1=performance.now(),page=await f.call({...req,windowed:true}),t2=performance.now();
 const seen=[...page.events];
 let pages=1;
 while(seen[0].revision>1){
 const older=await f.call({op:"demandHistory",canvas:f.canvas,beforeRevision:seen[0].revision});
 assert.deepEqual(Object.keys(older).sort(),["events","revision"]);
 assert.ok(older.events.length&&older.events.length<=80);
 seen.unshift(...older.events);pages++;
 }
 assert.deepEqual(seen,base.events);
 const early=await f.call({...req,windowed:true,around:ids[30]});
 assert.ok(early.messages.some(x=>x.id===ids[30]&&x.answer==="答复30"));
 const sync={op:"demandSync" as const,canvas:f.canvas,room:f.canvas,since:base.revision};
 const {known}=await f.call({...sync,known:{}});
 await f.note("新修订");
 const t3=performance.now(),delta=await f.call({...req,windowed:true,since:base.revision}),t4=performance.now();
 assert.equal(delta.events.length,1);assert.equal(delta.messages.length,80);
 const patch=await f.call({...sync,known});
 const idle=await f.call({...sync,known:patch.known,since:delta.revision});
 assert(!("nodes" in patch.changes)&&!("work" in patch.changes));
 assert(!("messages" in idle.changes));
 assert(patch.append);
 const {cursor,...merged}=mergeDemandDelta(page,patch);
 assert.deepEqual(cursor,patch.known);
 assert.deepEqual(JSON.parse(JSON.stringify(merged)),JSON.parse(JSON.stringify(delta)));
 t.diagnostic(JSON.stringify({patch:Buffer.byteLength(JSON.stringify(patch)),idle:Buffer.byteLength(JSON.stringify(idle))}));
 t.diagnostic(JSON.stringify({node:process.version,os:process.platform,arch:process.arch,pages,events:[base.events.length,page.events.length,delta.events.length],ms:[t1-t0,t2-t1,t4-t3],payloadBytes:[base,page,delta].map(x=>Buffer.byteLength(JSON.stringify(x))),maxRSS:process.resourceUsage().maxRSS,dbBytes:[initial,bytes()]}))
});

test("T6.25 转换拒绝交付物重名，不覆盖正式方案",async t=>{
 const {f,root}=await deliveryJourney(t,["甲","乙"]);
 const v=await f.read();
 await assert.rejects(f.call({op:"demandSegments",canvas:root,revision:v.revision}),/交付物重名/);
 assert.deepEqual(await f.read(),v);
});

test("T6.6 A64 消息中心示例从对话、拆分、验证到冻结，独立模板和工作流不共享凭据",async t=>{
 const f=fixture(t);
 await f.apply({...start,sample:"消息中心"});
 const seed=await f.read();
 assert.equal(seed.nodes.length,13);assert.equal(seed.coverage.rows.length,10);
 const [root,scope,push,a,b,replay,ui,list,detail,c,api,integration,verify]=seed.nodes;
 assert.equal(seed.position.room,ui.id);
 assert.ok(seed.rooms.every(room=>room.turns.length===(room.id===ui.id?2:1)));
 assert.equal(seed.marks[0].room,a.id);
 assert.deepEqual(integration.deps,[scope.id,push.id,ui.id,api.id]);
 assert.deepEqual(verify.deps,[integration.id]);
 assert.deepEqual(b.deps,[a.id]);assert.deepEqual(c.deps,[]);
 /** 每步均需人为开始、提交、采纳和复核。 */
 async function move(node:string,move:import("../../packages/protocol/src").WorkMove){
 return f.apply({kind:"推进任务",node,move})
 }
 for(const n of [scope,a,b,replay,push,list,detail,c,ui,api,integration,verify,root]){
 await f.note("前置核对",n.check,n.id);
 await move(n.id,{op:"开始"});
 await move(n.id,{op:"保存成果",name:n.delivery,body:"本机示例核实结果",fields:[]});
 await move(n.id,{op:"采纳版本",version:1});
 const proof=await f.note("按本人标准检查","已确认",n.id);
 await move(n.id,{op:"验收",result:"通过",version:1,reason:n.check,proof:{turn:proof.turn!,part:"回复"}});
 }
 assert.equal((await f.read()).coverage.releasable,false);
 await move(f.canvas,{op:"签收"});
 for(const action of ["准备交付","交付"] as const)await move(f.canvas,{op:"需求状态",action});
 await f.apply({kind:"提取路径",nodes:[a.id,b.id,c.id]});
 f.restart();
 const done=await f.call({op:"demandRead",canvas:f.canvas,release:1});
 assert.ok(done.coverage.releasable);
 assert.equal(done.work!.attempts.length,13);assert.equal(done.work!.checks.length,13);
 assert.equal(f.db.records("flow").length+f.db.records("demandUsage").length,0);
});

/** 基于正式启动的人工任务建立委派边界，调用计数不依赖模型。 */
async function collaborationFixture(t:TestContext,budget?:number){
 const {f,root,act}=await deliveryJourney(t,[]);
 if(budget)await act(root,{op:"验收设置",sign:false,automatic:false,budget});
 const msg=await f.note("原始问题","同意只读");
 await f.note("PRIVATE_OTHER");
 await act(root,{op:"开始"});
 const initial=await f.read();
 const {id,version}=(await f.call({op:"reviewList"})).roles[0];
 const role={id,version},parent=initial.work!.attempts[0].id;
 const policy={op:"授权委派" as const,roles:[role],inputs:[],parallel:2,depth:1,calls:2};
 const child={id:randomUUID(),parent,role,goal:"独立核对",inputs:[],acceptance:[root,...initial.nodes[0].requirements!],required:true,delivery:"结论"};
 return {f,root,act,initial,policy,child,msg};
}
test("T7.1 A15 A56 委派保留主任务与讨论，拒绝角色替换、超深、循环、越权和缺验收",async t=>{
 const {f,root,act,initial,policy,child}=await collaborationFixture(t);
 await assert.rejects(act(root,{...policy,depth:2}),/一层/);
 await assert.rejects(act(root,{...policy,parallel:4}),/并发/);
 await assert.rejects(act(root,{...policy,inputs:[0]}),/输入范围/);
 await act(root,policy);
 const move={op:"委派清单" as const,children:[child]};
 const revision=(await f.read()).revision;
 for(const bad of [{parent:child.id},{parent:randomUUID()},{inputs:[0]},{role:{...child.role,version:2}},{id:root},{acceptance:[root]},{required:false}]){
 await assert.rejects(act(root,{...move,children:[{...child,...bad}]}),/委派|父级|角色|验收/);
 }
 assert.equal((await f.read()).revision,revision);
 const card=await f.preview({kind:"推进任务",node:root,move});
 assert.doesNotMatch(card.data.summary.join(),/PRIVATE_OTHER/);
 assert.equal((await f.read()).work!.teams![0].children.length,0);
 await act(root,move);f.restart();
 const v=await f.read();
 assert.deepEqual(v.nodes,initial.nodes);assert.deepEqual(v.rooms,initial.rooms);
 assert.equal(v.work!.attempts.length,1);assert.equal(v.work!.teams![0].children[0].parent,child.parent);
 assert.equal(f.db.records("demandUsage").length,0);
 await assert.rejects(act(root,move),/重复/);
});

/** 回环接收器既记录实发正文，也能让一个子项停在取消窗口。 */
async function dispatchFixture(t:TestContext,slow=false,budget?:number){
 const v=await collaborationFixture(t,budget),{f,act,root,child,policy}=v;
 const e=await endpoint(t,f);
 const {id,version}=await f.call({op:"reviewRole",base:0,profile:{name:"协作",choice:e.ask(root,"x").choice,instruction:"只读验收",fields:[]}});
 const role={id,version};
 await act(root,{...policy,roles:[role]});
 const children=[{...child,goal:slow?"SLOW_ROUND":"第一项",role},{...child,id:randomUUID(),role},{...child,id:randomUUID(),role}];
 await act(root,{op:"委派清单",children});
 return {...v,...e,children,ids:children.map(x=>x.id)}
}
test("T7.2 A15 A24 A25 A62 批量共享额度与重启去重，回环仅收到授权内容",async t=>{
 const {f,act,root,ids,received}=await dispatchFixture(t);
 await assert.rejects(act(root,{op:"派发协作",ids}),/额度/);
 const move={op:"派发协作" as const,ids:ids.slice(0,2)};
 const {msg,data}=await f.preview({kind:"推进任务",node:root,move});
 assert.equal(received.length,0);assert.doesNotMatch(data.summary.join(),/PRIVATE_OTHER/);
 const result=await f.call(msg);
 const v=await f.read();
 assert.deepEqual(v.deliveries?.map(x=>x.state),["待复核","待复核"]);
 assert.equal(received.length,2);assert.doesNotMatch(received.join(),/PRIVATE_OTHER/);
 const parent=f.db.record<{id:string}>("demandTeamRoot",v.work!.attempts[0].id)!;
 assert.equal(f.db.agentHistory.ledger.spent(parent.id).models,2);
 f.restart();assert.deepEqual(await f.call(msg),result);
 assert.deepEqual((await f.read()).deliveries,v.deliveries);
 assert.equal(received.length,2);assert.equal(v.work!.attempts.length,1);
});
test("T7.2 A03 A24 父任务取消后同账号排队项不再进入适配器", {timeout:10000},async t=>{
 const {f,root,ids,received,receivedFirst,release}=await dispatchFixture(t,true);
 const {msg}=await f.preview({kind:"推进任务",node:root,move:{op:"派发协作",ids:ids.slice(0,2)}});
 const running=f.call(msg);
 await Promise.race([receivedFirst,running.then(()=>assert.fail("未派发"))]);
 const request={canvas:root,revision:(await f.read()).revision,requestId:randomUUID(),action:{kind:"推进任务",node:root,move:{op:"取消任务"}}} as const;
 const {ticket}=await f.call({...request,op:"demandPreview"});
 await f.call({...request,op:"demandDecide",ticket,accept:true});
 release();await running;
 assert.equal(received.length,1);assert.ok((await f.read()).deliveries!.every(x=>!x.answer));
});

test("T7.3 A16 A38 A61 单项退回补证、冲突、本人接管、父级独立核实与版本隔离",async t=>{
 const {f,act,root,ids,received}=await dispatchFixture(t);
 await act(root,{op:"派发协作",ids:ids.slice(0,2)});
 await act(root,{op:"保存成果",name:"父交付",body:"初版",fields:[]});
 await act(root,{op:"采纳版本",version:1});
 const pass={op:"复核子项" as const,child:ids[0],result:"通过" as const,version:1,reason:"核实"};
 const verify={op:"验收" as const,result:"通过" as const,version:1,reason:"核实"};
 await assert.rejects(act(root,pass),/证据/);
 const proof=(await f.note("已核对第一项")).turn!;
 await act(root,{...pass,proof});
 await act(root,{...pass,child:ids[1],result:"不通过"});
 await assert.rejects(act(root,verify),/冲突/);
 await act(root,{...pass,child:ids[1],result:"缺证"});
 await act(root,{op:"需求状态",action:"暂停"});
 f.restart();
 const stopped=await f.read();
 const rows=stopped.progress.resume!.filter(r=>r.child);
 assert.equal(rows.length,3);
 assert.equal(rows.find(r=>r.child===ids[0])?.state,"可沿用");
 assert.equal(rows.find(r=>r.child===ids[1])?.state,"需复核");
 assert.equal(rows.find(r=>r.child===ids[2])?.state,"待本人");
 const resume=await f.preview({kind:"推进任务",node:root,move:{op:"需求状态",action:"恢复"}});
 assert.match(resume.data.summary.join(),/可沿用.*第一项/);
 await act(root,{op:"需求状态",action:"恢复"});
 assert.equal(received.length,2);
 await assert.rejects(act(root,verify),/必需子项/);
 await assert.rejects(act(root,{...pass,child:ids[1],proof}),/单独/);
 await act(root,{...pass,child:ids[1],proof:(await f.note("第二项补验")).turn!});
 await act(root,{op:"改派子项",child:ids[2],role:null,reason:"额度用尽"});
 const team=(await f.read()).work!.teams![0];
 assert.equal(team.checks![0].proof,proof);
 await assert.rejects(act(root,{...pass,child:ids[2],proof}),/旧子项/);
 const third=(await f.note("接管后本人核对")).turn!;
 await act(root,{...pass,child:team.children[2].id,proof:third});
 await assert.rejects(act(root,{...verify,proof:{turn:third,part:"提问"}}),/独立/);
 await act(root,{...verify,proof:{turn:(await f.note("整体验收")).turn!,part:"提问"}});
 await act(root,{op:"保存成果",name:"父交付",body:"二版",fields:[]});
 await act(root,{op:"采纳版本",version:2});
 await assert.rejects(act(root,{...verify,version:2}),/必需子项/);
 assert.equal(received.length,2);
});
test("T7.3 改派重建子尝试，旧回执独立保留，原额度继续扣减",async t=>{
 const {f,root,act,ids,children,received}=await dispatchFixture(t);
 await act(root,{op:"派发协作",ids:[ids[0]]});
 const change={op:"改派子项" as const,child:ids[0],role:children[0].role,reason:"重新核对"};
 await act(root,change);
 const current=(await f.read()).work!.teams![0].children[0];
 await act(root,{op:"派发协作",ids:[current.id]});
 const v=await f.read();
 assert.deepEqual(v.deliveries?.map(x=>x.state),["待复核","待复核"]);
 assert.equal(received.length,2);
 await assert.rejects(act(root,{op:"派发协作",ids:[ids[1]]}),/额度/);
});

test("T7.4 A15 A38 画布额度覆盖子调用，原动作记账一次且未知费用单列",async t=>{
 const {f,root,act,ids,received}=await dispatchFixture(t,false,1);
 await act(root,{op:"派发协作",ids:[ids[0]]});
 await assert.rejects(act(root,{op:"派发协作",ids:[ids[1]]}),/派发额度/);
 assert.equal(received.length,1);
 const v=await f.read(),team=v.work!.teams![0];
 const {teamBill}=await import("../../apps/desktop/src/renderer/demand/demand-team");
 assert.match(teamBill(v,{...team,children:[...team.children,team.children[0]]}),/预占 1 .*未知 1 项/);
 assert.ok(!JSON.stringify(v.messages).includes("合成回答"));
});

test("T7.4 A15 A66 已核实的固定工作流委派与原运行可双向定位",async t=>{
 const {f,root,act,configure}=await deliveryJourney(t,[]);
 const a=root;await configure(root,[],false,"规则");
      const saved = await f.call({
        op: "flowSave",
        plan: { ...exampleWorkflow(), requireSignature: false },
      });
      const target = { id: saved.id, version: saved.version };
      await act(a, { op: "开始", target });
      await act(a, { op: "派发" });
      const attempt = (await f.read()).work!.attempts[0],
        id = attempt.run!;
      const grants = await f.call({ op: "flowPreview", ...target, run: id });
      let run = await f.call({
        op: "flowStart",
        token: grants.token,
        grants: grants.permissions
          .filter((x) => x.tool === "人工举证")
          .map((x) => ({ id: x.node, logs: false })),
      });
      for (const n of saved.nodes.filter((x) => x.kind === "补充验证")) {
        const proof = await f.call({
          op: "flowProof",
          id,
          node: n.id,
          epoch: run.steps.find((x) => x.id === n.id)!.epoch,
          proof: {
            citation: "合成检查记录",
            facts: "材料完整",
            manual: "通过",
          },
        });
        run = await f.call({
          op: "flowReview",
          id,
          node: n.id,
          epoch: proof.steps.find((x) => x.id === n.id)!.epoch,
          reviewer: "本人",
          decision: "通过",
          reason: "合成记录已核实",
        });
      }
      assert.equal(run.report?.grade, "通过");
      await act(a, { op: "核对回执", attempt: attempt.id });

 const e=await endpoint(t,f);
 const profile=await f.call({op:"reviewRole",base:0,profile:{name:"复查",choice:e.ask(root,"").choice,instruction:"只读",fields:[]}});
 const role={id:profile.id,version:profile.version},child=randomUUID();
 await act(a,{op:"授权委派",roles:[role],parallel:1,depth:1,calls:1,inputs:[]});
 await act(a,{op:"委派清单",children:[{id:child,parent:attempt.id,role,goal:"复查",delivery:"报告",inputs:[],acceptance:[a,...(await f.read()).nodes[0].requirements!],required:true}]});
 await act(a,{op:"派发协作",ids:[child]});
 const view=await f.read();assert.equal(view.deliveries![0].state,"待复核");
 assert.equal(view.work!.teams![0].attempt,attempt.id);
 assert.equal(view.work!.attempts[0].run,id);
 const trace=await f.call({op:"demandTrace",mode:"固定工作流",run:id});
 assert.equal(trace?.card?.id,attempt.id);
 assert.equal(trace?.card?.status,"已采纳");
 assert.equal(trace?.card?.kind,"开始");
});

test("T7.5 A16 A35 A47 A63 真实子证据、独立副本、同路径冲突与父级重验不继承应用许可",async t=>{
 const {f,root,act,policy,child}=await collaborationFixture(t);
 const {patchFixture}=await import("../development/patch-fixture");
 const repo=patchFixture(f.db,f.root);
 await act(root,policy);
 await act(root,{op:"委派清单",children:[child,{...child,id:randomUUID()}]});
 for(const c of (await f.read()).work!.teams![0].children)await act(root,{op:"改派子项",child:c.id,role:null,reason:"本人复核"});
 await act(root,{op:"保存成果",name:"父级产出",body:"第一版",fields:[]});
 await act(root,{op:"采纳版本",version:1});
 for(const c of (await f.read()).work!.teams![0].children)await act(root,{op:"复核子项",child:c.id,version:1,result:"通过",reason:"已核对",proof:(await f.note("复核"+c.id)).turn!});
 const rows=await f.call({op:"patchBranches"});
 assert.equal(rows.length,2);
 /** 在临时样本读取独立文件副本。 */
 async function copy(index:number,path:string){
 const {canvas,child,revision}=rows[index];
 const {base}=await f.call({op:"patchFreeze",repo,paths:[path,"lock.txt"]});
 const draft=await f.call({op:"patchPreview",base,branch:{canvas,child,revision},requireTest:index===1,changes:[{path,text:"独立副本"+index}]});
 assert.equal(draft.canWrite,false);
 await assert.rejects(f.call({op:"patchDecide",ticket:draft.ticket,approve:true}),/组合/);
 return f.call({op:"patchVerify",ticket:draft.ticket,note:"独立核对差异"});
 }
 const a=await copy(0,"main.txt"),b=await copy(1,"main.txt");
 await assert.rejects(f.call({op:"patchCombine",tickets:[a.ticket,b.ticket]}),/重名|冲突/);
 const c=await copy(1,"src/new.txt");
 const merged=await f.call({op:"patchCombine",tickets:[a.ticket,c.ticket]});
 assert.deepEqual(merged.link.parts?.map(x=>x.target),[a.target,c.target]);
 assert.equal(merged.checked,undefined);assert.ok(merged.requireTest);
 const verified=await f.call({op:"patchVerify",ticket:merged.ticket,note:"组合差异已重新核实"});
 assert.equal(verified.canWrite,false);
 await assert.rejects(f.call({op:"patchDecide",ticket:merged.ticket,approve:true}),/自动测试/);
 await act(root,{op:"改派子项",child:rows[0].child,role:null,reason:"重新验证"});
 await assert.rejects(f.call({op:"patchVerify",ticket:merged.ticket,note:"不能继承旧结果"}),/替代/);
 const {readFileSync}=await import("node:fs");
 assert.equal(readFileSync(join(f.root,"main.txt"),"utf8"),"staged\ncurrent\n");
});

test("T8.3 A18 A64 浏览不执行，探索与试跑单列，画布只按实际尝试与明确验收计",async t=>{
 const {f,root,finish}=await deliveryJourney(t,[]);
 const q=await f.note("PRIVATE_DISCUSSION");
 await f.apply({kind:"探索",room:root,turn:q.turn!,name:"另一方案",before:false});
 const read=()=>f.call({op:"demandMetrics"});
 const before=await read();await f.read();assert.deepEqual(await read(),before);
 assert.ok(before.some(x=>x.group==="探索"));assert.equal(before.filter(x=>x.group==="正式").length,0);
 await finish(root);f.restart();
 const after=await read();
 assert.equal(after.filter(x=>x.passed).length,1);
 assert.doesNotMatch(JSON.stringify(after),/PRIVATE_DISCUSSION/);
 const {counts}=await import("../../apps/desktop/src/renderer/demand/demand-metrics");
 assert.equal(counts(after).passed,"1 / 1");
});

test("T8.3 A18 动作重投不重复费用，阻塞证据可采纳、复用及历史单列",async t=>{
 const f=fixture(t),id=randomUUID(),n=randomUUID();
 f.db.putRecord("flow",id,{id,phase:"已结束",calls:0,report:{grade:"阻塞"},plan:{agents:[],nodes:[]},steps:[{id:n,epoch:randomUUID(),attempts:[],current:{id:randomUUID(),grade:"阻塞",adoption:"采纳",start:1,time:2}},{id:randomUUID(),epoch:randomUUID(),reused:"原证据",attempts:[],state:"已完成"}],started:1,updated:3});
 const rows=await f.call({op:"demandMetrics"});
 assert.equal(rows.filter(x=>x.group==="复用").length,1);
 assert.ok(rows.some(x=>x.status==="阻塞"&&x.decision==="采纳"));
 assert.equal(rows.find(x=>x.id===id)?.passed,false);
 const {reviewNumbers}=await import("../../apps/engine/src/demand/demand-metrics");
 const event={category:"model",actionId:id,phase:"settled",time:1,usage:{costMicros:27,input:2,output:3}} as import("../../packages/protocol/src").AgentEvent;
 const values=reviewNumbers([event,event,{...event,actionId:n,usage:undefined}]);
 assert.deepEqual([values.actions,values.cost,values.unknown],[2,27,1]);
});

test("T8.5 A19 A41 A57 A64 A66 A75 可携带包分离历史、人工原话、旁支和成果，异库只读检索",async t=>{
 const {f,root,finish}=await deliveryJourney(t,[]);
 const {capturePortable}=await import("../../apps/engine/src/data/portable-history");
 const {RestoreDesk}=await import("../../apps/engine/src/data/restore");
 const {writePortable,readPortable,ensureCapacity}=await import("../../apps/engine/src/data/portable-file");
 assert.throws(()=>ensureCapacity(4n,5),/空间不足.*分批/);
 const q=await f.note("人工问法","选项甲或乙"),answer=await f.note("选择甲");
 await f.apply({kind:"决定",room:root,question:q.turn!,turn:answer.turn!,part:"提问",reason:"验证"});
 await f.apply({kind:"探索",room:root,turn:answer.turn!,name:"探索乙",before:false});
 await finish(root);
 const v=await f.read(),saved=v.work!.outputs[0];
 const hidden=await f.note("受限对话","禁止迁移");
 const x=f.db.record<import("../../packages/protocol/src").DemandTurn>("demandTurn",hidden.turn!)!;
 f.db.putRecord("demandTurn",x.id,{...x,model:"替身",proof:{resources:["kbSource:不复制目录"]}});
 const partial=capturePortable(f.db,["history"],"1.0.0",1);
 assert.doesNotMatch(JSON.stringify(partial),/人工问法|选项甲或乙|禁止迁移/);
 const pack=capturePortable(f.db,["history","chat","evidence"],"1.0.0",1);
 assert.doesNotMatch(JSON.stringify(pack),/禁止迁移|不复制目录/);
 const password="非真实测试口令，仅本地样本";
 const file=await writePortable(f.root,password,pack);
 const restored=await readPortable(join(f.root,file.name),password);
 const dest=new Store(":memory:");t.after(()=>dest.close());
 const desk=new RestoreDesk(dest);
 desk.apply(desk.inspect(restored).ticket);
 const rows=dest.records<import("../../apps/engine/src/data/restore").StoredArchive>("archive");
 const texts=rows.map(r=>r.item.title+" "+r.item.body).join("\n");
 assert.match(texts,/人工问法/);assert.match(texts,/来源断开/);assert.match(texts,/旁支与主线/);
 assert.match(texts,/原验收 通过/);assert.ok(texts.includes("成果 v"+saved.version));
 assert.ok(dest.archivePage({op:"portableHistory",query:answer.turn!,offset:0}).count>0);
 for(const kind of ["demand","demandGrant","demandReceipt","repo","ruleQueue","flow","demandTrialStats"])assert.equal(dest.records(kind).length,0);
 assert.equal(dest.auths().length,0);
});
test("T8.5 A19 停用阻止预览、旧卡和后台启动，重启只读可查，独立工作流照常保存和启动",async t=>{
 const f=fixture(t);await f.apply(start);
 const {msg}=await f.preview({kind:"记录",room:f.canvas,question:"未发送",answer:""});
 assert.equal(await f.call({op:"demandMode",enabled:false}),false);
 await assert.rejects(f.call(msg),/已停用/);
 f.restart();assert.equal(await f.call({op:"demandMode"}),false);
 assert.equal((await f.read()).original,start.goal);
 await assert.rejects(f.note("不开启"),/已停用/);
 const plan=await f.call({op:"flowSave",plan:exampleWorkflow()});
 const preview=await f.call({op:"flowPreview",id:plan.id,version:plan.version});
 const flow=await f.call({op:"flowStart",token:preview.token,grants:preview.permissions.filter(x=>["人工举证","本机规则"].includes(x.tool)).map(x=>({id:x.node,logs:false}))});
 assert.ok(flow.id&&flow.steps.length);
 await f.call({op:"demandMode",enabled:true});
 await assert.rejects(f.call(msg),/过期/);await f.note("新授权");
});

test("T8.6 A18 A65 预览无反馈，拒绝、采纳和重启重投按原卡片计一次",async t=>{
 const f=fixture(t);
 await f.apply(start);
 const action={kind:"拆解" as const,parent:f.canvas,names:["PRIVATE_SECTION"],chain:false};
 const {msg}=await f.preview(action);
 const read=async()=>(await f.call({op:"demandMetrics"})).filter(x=>x.kind==="拆解");
 assert.deepEqual(await read(),[]);
 const reject={...msg,accept:false};
 await f.call(reject);
 assert.equal((await f.read()).revision,msg.revision);
 const result=await f.apply(action);
 f.restart();
 await f.call(reject);
 const rows=await read(),e=(await f.read()).events.at(-1);
 assert.equal(e?.decision,result.status);
 assert.equal(e?.requestId,result.card?.id);
 assert.equal(rows.length,2);
 assert.doesNotMatch(JSON.stringify(rows),/PRIVATE_SECTION/);
 const {counts}=await import("../../apps/desktop/src/renderer/demand/demand-metrics");
 assert.equal(counts(rows).adoption,"1 / 2");
});
test("9B-01 A84 只发送上游选定字段并追踪实际消费",async t=>{
 const {f,ids:[,a,b],configure,act,pass}=await deliveryJourney(t,["字段来源","接收"]);
 await configure(b,[a],true);
 await act(a,{op:"开始"});
 await act(a,{op:"保存成果",name:"数字",body:"PRIVATE_BODY",fields:[{key:"facts",value:"87123"},{key:"grade",value:"PRIVATE_FIELD"}]});
 await act(a,{op:"采纳版本",version:1});await pass(a,1);
 const net=await endpoint(t,f),ask=net.ask(b,"交接");
 const {data}=await f.preview(ask);
 assert.match(data.input!.text,/87123/);
 assert.deepEqual(data.input!.materials, ["上游交接 · facts"]);
 assert.doesNotMatch(data.input!.text,/PRIVATE_BODY|PRIVATE_FIELD/);
 await f.apply(ask);assert.equal(net.received.at(-1),data.input!.text);
 const usage=f.db.records<{fields:{name:string}[]}>("demandUsage");
 assert(usage[0].fields.some(x=>x.name.startsWith("交接")));
 await act(a,{op:"保存成果",name:"数字",body:"PRIVATE_BODY",fields:[{key:"facts",value:"99321"}]});
 await act(a,{op:"采纳版本",version:2});await pass(a,2);
 const next=(await f.preview(ask)).data.input!.text;
 assert.match(next,/99321/);assert.doesNotMatch(next,/87123|合成回答/)
})
test("9B-02 A86 非法数量和列表只保留草稿，合法零值可用",async t=>{
 const {act,root,f}=await deliveryJourney(t,[]);
 await act(root,{op:"开始"});
 for(const [i,[key,value]] of ([["open","未知"],["blockers","不是数组"],["approved","或许"],["open","0"]] as const).entries()){
   await act(root,{op:"保存成果",name:"报告",body:"合成",fields:[{key,value}]});
   const adopt=act(root,{op:"采纳版本",version:i+1});
   if(i<3)await assert.rejects(adopt,/交接字段/);else await adopt;
 }
 assert.equal((await f.read()).work?.outputs.filter(o=>o.adopted).length,1)
})
test("9B-05 A90 仅讨论接收方不能用于拆解与评审",async t=>{
 const f=fixture(t);await f.apply(start);
 const net=await endpoint(t,f,"gpt-4o-mini");
 const action=net.ask(f.canvas,"仅讨论");
 assert(!(await f.call({op:"reviewList"})).choices.some(x=>x.host===action.choice.host));
 await f.apply(action);
 await assert.rejects(f.preview({...action,purpose:"拆解建议"}),/容量验证/);
 await assert.rejects(f.preview({...action,purpose:"梳理文稿"}),/容量验证/);
 await assert.rejects(f.preview({...action,question:"很长".repeat(1900),files:[{name:"大文件.txt",text:"额外".repeat(12000),required:true}]}),/超出上下文/);
 assert.equal(net.received.length,1);
 assert.equal(f.db.records("flow").length,0)
})
test("9B-06 A87 待签收不计通过，本人签收后才计通过",async t=>{
 const {f,root,act,finish}=await deliveryJourney(t,[]);
 await act(root,{op:"验收设置",sign:true,automatic:false});
 await finish(root);
 const read=async()=>(await f.call({op:"demandMetrics"})).find(x=>x.canvas===root&&x.group==="正式");
 assert.equal((await read())?.status,"待签收");
 assert.equal((await read())?.passed,undefined);
 await act(root,{op:"签收"});assert.equal((await read())?.passed,true)
})
test("9B-06 A108 五项候选逐项反馈，重复确认不重复计量",async t=>{
 const f=fixture(t);await f.apply(start);
 const changes=["接口","页面"].map(name=>({op:"新增" as const,id:randomUUID(),parent:f.canvas,name,goal:name,delivery:"报告",check:"核实",deps:[],required:true,why:"本人选中"}));
 const {msg}=await f.preview({kind:"改计划",changes,feedback:["采纳","采纳","拒绝","待处理","待处理"]});
 await f.call(msg);f.restart();await f.call(msg);
 const {counts}=await import("../../apps/desktop/src/renderer/demand/demand-metrics");
 const result=counts(await f.call({op:"demandMetrics"}));
 assert.equal(result.items,"2 / 3");assert.equal(result.partial,1)
})
test("9C-02 A109 同名需求先限当前，显式扩展后按原始房间区分",async t=>{
 const f=fixture(t);await f.apply(start);const q=await f.note("确认接口","本期只读");
 const id=randomUUID();
 const c={canvas:id,requestId:randomUUID(),revision:0,action:start};
 const p=await f.call({op:"demandPreview",...c});
 await f.call({op:"demandDecide",...c,ticket:p.ticket,accept:true});
 const m={canvas:id,requestId:randomUUID(),revision:1,action:{kind:"记录" as const,room:id,question:"确认接口",answer:"另一侧"}};
 const d=await f.call({op:"demandPreview",...m});
 await f.call({op:"demandDecide",...m,ticket:d.ticket,accept:true});
 const s={op:"demandSearch" as const,canvas:f.canvas,query:"第1轮回复"};
 assert.equal((await f.call(s)).hits[0].turn,q.turn);
 const found=await f.call({...s,projectWide:true});
 assert.equal(found.total,2);
 assert.deepEqual(new Set(found.hits.map(h=>h.canvas)),new Set([id,f.canvas]));
 assert(found.hits.every(h=>h.room===h.canvas&&h.part==="回复"));
 assert.equal((await f.read()).revision,2)
})
test("9C-04 A89 建议暂缓、拒绝、过期和采纳与正式启动分离",async t=>{
 const f=fixture(t);await f.apply(start);
 const pattern=randomUUID(),rule=randomUUID(),revision=randomUUID();
 const p={id:pattern,version:1,steps:[{slot:1,kind:"人工",required:true,deps:[],inputs:[],sign:true,automatic:false,skills:[]}]};
 f.db.putRecord("demandPattern",pattern,p);
 const r={id:rule,enabled:true,revision,draft:{pattern,version:1,canvas:f.canvas,until:Date.now()+600000}};
 f.db.putRecord("rule",rule,r);
 const ids=[randomUUID(),randomUUID(),randomUUID()];
 for(const id of ids)f.db.putRecord("demandSuggestion","event"+id,{id,canvas:f.canvas,pattern,rule,revision,version:1,name:"提醒",kind:"定时",time:Date.now(),stamp:fingerprint(p)});
 const hold={op:"demandSuggestion" as const,id:ids[0],canvas:f.canvas,state:"暂缓" as const,serial:0};
 await f.call(hold);await assert.rejects(f.call(hold));f.restart();
 assert.equal((await f.read()).revision,1);
 await f.call({...hold,state:"待处理",serial:1});
 await f.call({...hold,state:"拒绝",serial:2});
 const a={kind:"套用路径" as const,parent:f.canvas,pattern,version:1 as const,suggestion:ids[0],bindings:[{slot:1,name:"核实",goal:"核实",check:"逐项",delivery:"报告"}]};
 await assert.rejects(f.preview(a));
 await f.apply({...a,suggestion:ids[1]});f.advance();
 const v=await f.read();assert.equal(v.work?.attempts.length??0,0);
 assert.deepEqual(ids.map(id=>v.suggestions?.find(x=>x.id===id)?.state),["拒绝","已采纳","过期"]);
 await assert.rejects(f.preview({...a,suggestion:ids[2]}));
 f.db.putRecord("rule",rule,{...r,revision:randomUUID()});
 assert.equal((await f.read()).suggestions?.find(x=>x.id===ids[2])?.state,"已替代")
})

test("需求画布首页 缩略图只取有限结构，包含父子关系与前置，隐藏撤权来源", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.apply({
    kind: "拆解",
    parent: f.canvas,
    names: Array.from({ length: 13 }, (_, i) => "独立任务正文" + i),
    chain: true,
  });
  await f.note("未公开的聊天正文");
  const [row] = await f.call({ op: "demandIndex" });
  assert.equal(row.count, 13);
  assert.equal(row.sketch.length, 12);
  assert.deepEqual(row.sketch[2], { parent: 0, deps: [1] });
  assert.doesNotMatch(JSON.stringify(row), /独立任务正文|未公开的聊天正文/);
  t.mock.method(f.db.discussions, "blocked", () => true);
  const [blocked] = await f.call({ op: "demandIndex" });
  assert.deepEqual(blocked.sketch, []);
  assert.equal(blocked.count, 0);
  assert.match(blocked.goal, /来源失效/);
});
test("9C-03 A91 替换决定可取消，确认后只撤销实际依赖，旧原话仍能回查", async (t) => {
  const {f,ids:[,a,b,c],configure,finish}=await deliveryJourney(t,["推送","断线补偿","独立文案"]);
  await configure(b,[a]);
  const question=await f.note("接口方案","A 轮询，B 推送",a);
  for(const answer of ["方案 A","方案 B"]){
    const note=await f.note(answer,"",a);
    await f.apply({kind:"决定",room:a,turn:note.turn!,question:question.turn!,part:"提问",reason:"比较可用方案"});
  }
  const until=Date.now()+86400000;
  for(const node of [a,b,c])await finish(node,until);
  const before=await f.read(a);
  const [previous,next]=before.marks;
  const lookup={op:"demandSearch" as const,canvas:f.canvas,query:"D1"};
  assert.equal((await f.call(lookup)).hits[0].turn,previous.turn);
  const change={kind:"推进任务" as const,node:a,move:{op:"替代决定" as const,previous:previous.id,next:next.id}};
  const card=await f.preview(change);
  const summary=card.data.summary.join("\n");
  assert.match(summary,/直接影响 · 推送/);
  assert.match(summary,/传递影响 · 断线补偿/);
  assert.match(summary,/保留 · 独立文案.*原有效期/);
  await f.call({...card.msg,accept:false});
  assert.equal((await f.read()).revision,before.revision);
  await f.apply(change);
  f.restart();
  const after=await f.read(a);
  assert.equal(after.revision,before.revision+1);
  assert.deepEqual(after.progress.states.slice(1).map(x=>x.passed),[false,false,true]);
  assert.equal(after.work!.checks.find(x=>x.node===c)?.until,until);
  assert.equal((await f.call(lookup)).hits[0].excerpt,"方案 A");
  assert.equal(after.messages.find(m=>m.id===previous.question)?.answer,"A 轮询，B 推送");
  assert(after.work!.outputs.some(x=>x.node===a&&x.version===1));
});
test("联验 A82 普通回复和成果草稿两组恢复，跨接收方和重启均保留原签收",async t=>{
 for(const mark of [false,true]){
  const {f,ids:[,room,sibling],act,finish}=await deliveryJourney(t,["实时提醒","独立签收"]);
  const [a,b]=[await endpoint(t,f),await endpoint(t,f)];
  await act(sibling,{op:"验收设置",sign:true,automatic:false});
  await finish(sibling);await act(sibling,{op:"签收"});
  const q=await f.note("Web 限制","选 A 或 B",room),d=await f.note("D1 只做 Web","",room);
  await f.apply({kind:"决定",room,turn:d.turn!,part:"提问",question:q.turn!,reason:"限制本期范围"});
  const signed=(await f.read()).work!.checks;
  const drift=await f.note("SKIP_REFACTOR","SKIP_REPLY",room);
  if(mark)await f.apply({kind:"成果",room,turn:drift.turn!,part:"回复",name:"SKIP_MARK"});
  await f.apply({kind:"恢复主线",room,turn:d.turn!,path:0});
  for(const [i,net] of [a,a,b,b].entries()){
    if(i===3)f.restart();
    const ask=net.ask(room,"继续"+i);
    const {data}=await f.preview(ask);
    await f.apply(ask);
    assert.equal(net.received.at(-1),data.input!.text);
    assert.match(data.input!.text,/D1 只做 Web/);
    assert.doesNotMatch(data.input!.text,/SKIP_/);
    if(i)assert(data.input!.text.includes("继续"+(i-1)));
  }
  const after=await f.read(room);
  assert.deepEqual(after.work!.checks,signed);
  assert(after.progress.states.find(s=>s.id===sibling)?.passed);
  assert.equal(after.messages.find(x=>x.id===drift.turn)?.answer,"SKIP_REPLY");
  assert.equal(after.marks.some(m=>m.name==="SKIP_MARK"),mark);
 }
});

test("联验 A83 恢复前的两层摘要与正式转交不得绕过排除路径",async t=>{
 const {f,ids:[,a,b,c],act,configure}=await deliveryJourney(t,["方案","材料","独立"]);
 const net=await endpoint(t,f);
 const anchor=await f.note("KEEP_WEB","明确范围",a);
 await f.apply({kind:"决定",room:a,turn:anchor.turn!,part:"提问",question:anchor.turn!,reason:"保留"});
 await f.note("SKIP_PLAN","SKIP_DETAIL",a);
 const summary=await f.apply(net.ask(a,"汇总偏题"));
 await f.apply({kind:"成果",name:"一级",room:a,turn:summary.turn!,part:"回复"});
 await f.apply({kind:"交接",artifact:(await f.read()).marks.at(-1)!.id,to:b});
 const derived=await f.apply(net.ask(b,"SKIP_SECOND"));
 assert.match(net.received.at(-1)!,/一级/);
 await f.apply({kind:"成果",name:"二级",room:b,turn:derived.turn!,part:"回复"});
 const origin=(await f.read()).marks.at(-1)!.id;
 await act(b,{op:"开始"});
 await act(b,{op:"保存成果",name:"摘要",body:"SKIP_MATERIAL",fields:[],origin});
 await f.apply({kind:"改计划",changes:[{op:"拆分",node:b,names:["转交一","转交二"],why:"核验派生"}]});
 const child=(await f.read()).nodes.find(n=>n.parent===b)!;
 await configure(child.id);
 await act(child.id,{op:"开始"});
 await f.apply({kind:"恢复主线",room:a,turn:anchor.turn!,path:0});
 const input=(await f.preview(net.ask(a,"继续"))).data.input!.text;
 assert.match(input,/KEEP_WEB/);assert.doesNotMatch(input,/SKIP_|汇总偏题/);
 assert.doesNotMatch((await f.preview(net.ask(b,"核查"))).data.input!.text,/SKIP_|一级|二级|合成回答/);
 await assert.rejects(f.preview({kind:"交接",artifact:origin,to:c}),/来源|路径/);
 await assert.rejects(act(child.id,{op:"转交成果",from:b,version:1}),/来源|路径/);
 await assert.rejects(act(b,{op:"重试"}),/来源|路径|开始/);
 const before=(await f.read()).work!.attempts.length;
 await f.apply(net.ask(a,"继续"));
 await f.apply(net.ask(b,"核查"));
 assert.match(net.received.at(-2)!,/KEEP_WEB/);
 for(const payload of net.received.slice(-2))assert.doesNotMatch(payload,/SKIP_|一级|二级|汇总偏题/);
 assert.equal((await f.read()).work!.attempts.length,before);
});

test("联验 A106 当前节点保留祖先范围、隔离兄弟、暂缓改选重启后双击只开始一次",async t=>{
 const {f,root,ids:[,a,b],configure,act,finish}=await deliveryJourney(t,["实时提醒","文案"]);
 const n=(await f.read()).nodes[0];
 await f.apply({kind:"编辑",node:root,details:{name:n.name,goal:n.goal,scope:"WEB_ONLY",kind:"人工",delivery:n.delivery,check:n.check,required:true,deps:[],inputs:[]}});
 await configure(b,[a],true);await f.note("PRIVATE_SIBLING","",b);
 const e=await endpoint(t,f);
 await f.apply(e.ask(a,"实际延迟"));
 assert.match(e.received[0],/WEB_ONLY/);assert.doesNotMatch(e.received[0],/PRIVATE_SIBLING/);
 assert.equal((await f.read()).work?.attempts.length??0,0);
 await finish(a);
 assert.equal((await f.read()).progress.recommendation?.node,b);
 await act(b,{op:"暂缓"});f.restart();
 assert.equal((await f.read()).progress.recommendation,undefined);
 await act(b,{op:"改选"});f.restart();
 await f.apply(e.ask(b,"读取上游"));
 assert.match(e.received.at(-1)!,/稳定字段/);
 assert.equal((await f.read()).work?.attempts.length,1);
 const {msg}=await f.preview({kind:"推进任务",node:b,move:{op:"开始"}});
 const [r,s]=await Promise.all([f.call(msg),f.call(msg)]);
 assert.deepEqual(r,s);
 const view=await f.read();
 assert.deepEqual(view.work!.attempts.filter(a=>a.node===b).map(a=>a.generation),[1]);
 assert.equal(view.events.filter(x=>x.requestId===msg.requestId).length,1)
});

test("联验 A87 签收后过期要撤销统计和前置放行，原版本和证据可定位",async t=>{
 const {f,ids:[,a,b],act,configure,finish}=await deliveryJourney(t,["验收","后续"]);
 await configure(b,[a]);
 await act(a,{op:"验收设置",sign:true,automatic:false});
 await finish(a,Date.now()+86400000);
 /** 比对画布、覆盖、定位和统计中的当前业务状态。 */
 async function check(review:string,passed:boolean){
 const v=await f.read(),s=v.progress.states.find(x=>x.id===a)!;
 const metric=(await f.call({op:"demandMetrics"})).find(x=>x.node===a&&x.group==="正式")!;
 assert.equal(s.review,review);assert.equal(s.passed,passed);
 assert.equal(v.progress.states.find(x=>x.id===b)?.ready,passed);
 assert.equal(v.coverage.rows[0].tasks.find(x=>x.id===a)?.review,review);
 assert.equal(!!metric.passed,passed);assert.equal(metric.status,passed?"通过":review);
 assert.equal(metric.turn,v.work!.checks[0].proof!.turn);
 assert((await f.read(a,metric.turn)).messages.some(m=>m.id===metric.turn))
 }
 await check("待签收",false);await assert.rejects(act(b,{op:"开始"}));
 await act(a,{op:"签收"});await check("已签收",true);
 f.advance();f.restart();await check("需重验",false);await assert.rejects(act(b,{op:"开始"}))
});
test("联验 A84 待验字段在咨询、人工核验、委派实收一致，未选字段更新不误伤",async t=>{
 const {f,act,pass}=await deliveryJourney(t,[],examplePlan(["web"]));
 const graph=await f.read();
 const a=graph.nodes.find(n=>n.operation==="审核")!.id;
 const [b,c,d]=graph.nodes.filter(n=>n.parent&&n.id!==a).map(n=>n.id);
 for(const [node,kind] of [[b,"人工"],[c,"规则"],[d,"智能体"]] as const){
  const name=(await f.read()).nodes.find(n=>n.id===node)!.name;
  await f.apply({kind:"编辑",node,parent:f.canvas,details:{name,goal:name,scope:"",kind,delivery:"报告",check:"核对",required:true,deps:[a],inputs:[{from:a,field:"open",type:"数量"}]}})
 }
 /** 更新上游版本，保留未选择的字段作为误传探针。 */
 async function publish(version:number,value:string){
  await act(a,{op:"保存成果",name:"统计",body:"PRIVATE_BODY",fields:[{key:"open",value},{key:"grade",value:"PRIVATE_FIELD"+version}]});
  await act(a,{op:"采纳版本",version});await pass(a,version)
 }
 await act(a,{op:"开始"});await publish(1,"87123");
 const net=await endpoint(t,f);
 const ask=net.ask(b,"字段传递");
 await f.apply(ask);
 const view=await f.read();
 const fields=projectedFields(view,view.nodes.find(n=>n.id===b)!,view.progress.states);
 assert.deepEqual(fields.map(x=>[x.field,x.value,x.version]),[["open","87123",1]]);
 assert.doesNotMatch(JSON.stringify(fields),/PRIVATE_/);
 const {id,version}=await f.call({op:"reviewRole",base:0,profile:{name:"只看数量",choice:ask.choice,instruction:"只读核对",fields:["version","diff"]}});
 const plan=await f.call({op:"flowSave",plan:examplePlan(["web"])});
 const task=randomUUID();
 await f.call({op:"reviewDraft",id:task,data:{source:"direct",role:id,version,mode:"计划",goal:"核对数量",target:{sample:"分页缺陷"},input:"",offline:false,fields:["version","diff"]}});
 const review=await f.call({op:"reviewRead",id:task});
 for(const [node,target] of [[c,{id:plan.id,version:plan.version}],[d,{id:task,version:review.session.revision}]] as const){
  await assert.rejects(act(node,{op:"开始",target}),/尚不能映射/);
 }
 assert.deepEqual((await f.read()).work?.attempts,view.work?.attempts);
 assert.equal(net.received.length,1);
 await act(b,{op:"开始"});
 const role={id,version},p=(await f.read()).work!.attempts.at(-1)!;
 const inputs=[p.inputs!.findIndex(x=>x.field==="open")];
 assert(inputs[0]>=0);
 await act(b,{op:"授权委派",roles:[role],inputs,parallel:1,depth:1,calls:1});
 const child={id:randomUUID(),parent:p.id,role,goal:"独立核对",inputs,acceptance:[b,...view.nodes.find(n=>n.id===b)!.requirements!],required:true,delivery:"结论"};
 await act(b,{op:"委派清单",children:[child]});
 await act(b,{op:"派发协作",ids:[child.id]});
 assert.equal(net.received.length,2);
 for(const input of net.received){assert.match(input,/87123/);assert.doesNotMatch(input,/PRIVATE_/)}
 await publish(2,"87123");
 assert(!(await f.read()).work!.attempts.find(x=>x.id===p.id)?.invalid);
 assert.match((await f.preview(ask)).data.input!.text,/合成回答/);
 await publish(3,"99231");
 assert((await f.read()).work!.attempts.find(x=>x.id===p.id)?.invalid);
 const fresh=(await f.preview(ask)).data.input!.text;
 assert.match(fresh,/99231/);assert.doesNotMatch(fresh,/87123|PRIVATE_|合成回答/)
});

test("联验 A90 未启动节点可独立咨询，拒绝工具和提炼，换线路不复用原许可",async t=>{
 const f=fixture(t);await f.apply(start);
 const a=await endpoint(t,f,"gpt-4o-mini"),b=await endpoint(t,f,"gpt-4o-mini");
 const ask=a.ask(f.canvas,"只需咨询");
 const {msg}=await f.preview(ask);
 await assert.rejects(f.call({...msg,action:b.ask(f.canvas,ask.question)}),/参数/);
 await assert.rejects(f.preview({...ask,purpose:"拆解建议"}),/容量验证/);
 await assert.rejects(f.call({op:"reviewRole",base:0,profile:{name:"尝试执行",choice:ask.choice,instruction:"核对",fields:[]}}),/行动模型/);
 assert.equal(request.safeParse({op:"demandPreview",canvas:f.canvas,requestId:randomUUID(),revision:1,action:{...ask,tool:"shell"}}).success,false);
 await f.apply(ask);
 const v=await f.read();
 assert.equal(v.work?.attempts.length??0,0);assert.equal(a.received.length,1);assert.equal(b.received.length,0);
 assert.equal(f.db.records("demandUsage").length,1);
 assert.equal((await f.call({op:"demandMetrics"})).filter(x=>x.group==="讨论").length,1)
});
for (const [key,type,bad,good] of [
  ["open","数量","未知","0"], ["approved","是非","大概","否"], ["blockers","列表","非数组","[]"],
] as const) test("联验 A86 试跑、正式交接、委派逐入口核实"+key,async t=>{
  const {f,act,pass}=await deliveryJourney(t,[],examplePlan(["web"]));
  const nodes=(await f.read()).nodes;
  const a=nodes.find(n=>n.operation===(key==="blockers"?"缺陷":"审核"))!.id;
  const b=nodes.at(-1)!.id;
  await f.apply({kind:"编辑",node:b,parent:f.canvas,details:{name:"下游",goal:"核对交接",scope:"",kind:"人工",delivery:"报告",check:"核对",required:true,deps:[a],inputs:[{from:a,field:key,type}]}});
  const net=await endpoint(t,f);
  const ask=net.ask(b,"仅核对");
  const base={op:"demandTrial",canvas:f.canvas,revision:(await f.read()).revision} as const;
  let v=await f.call({...base,serial:0,move:{op:"建立"}});
  /** 使用最后一次生效的试跑修订。 */
  async function trial(move:import("../../packages/protocol/src").DebugMove){
    v=await f.call({...base,trial:v.id,serial:v.serial,move});
  }
  for(const value of ["   ",bad,undefined,good]){
    const sample={op:"模拟",node:a,required:true,result:"通过",body:"验证",fields:value?[{key,value}]:[]} as const;
    if(value==="   "){await assert.rejects(trial(sample));continue}
    await trial(sample);
    if(value!==good)await assert.rejects(trial({op:"继续"}),/模拟字段/);
    else{
      await trial({op:"继续"});
      assert(v.trace.find(x=>x.node===b)?.handoff.some(x=>x.endsWith(" · "+good)));
    }
  }
  assert.equal((await f.read()).work?.attempts.length??0,0);
  await act(a,{op:"开始"});
  for(const value of ["   ",bad,undefined,good]){
    const move={op:"保存成果",name:"交接",body:"上游资料",fields:value?[{key,value}]:[]} as const;
    if(value==="   "){await assert.rejects(act(a,move));continue}
    const card=await f.preview({kind:"推进任务",node:a,move});
    if(value===bad)assert.match(card.data.summary.join(" "),/类型不正确/);
    await act(a,move);
    const version=(await f.read()).work!.outputs.at(-1)!.version;
    if(value===bad)await assert.rejects(act(a,{op:"采纳版本",version}),/类型不正确/);
    else {await act(a,{op:"采纳版本",version});await pass(a,version)}
    if(value!==good){
      await assert.rejects(act(b,{op:"开始"}),/交接字段/);
      await assert.rejects(act(b,{op:"派发"}));
      await assert.rejects(act(b,{op:"派发协作",ids:[randomUUID()]}));
      assert.equal(net.received.length,0)
    }
  }
  await act(b,{op:"开始"});
  const {id,version}=await f.call({op:"reviewRole",base:0,profile:{name:"核验",choice:ask.choice,instruction:"只读",fields:[]}});
  const role={id,version},p=(await f.read()).work!.attempts.at(-1)!;
  const inputs=[p.inputs!.findIndex(x=>x.field===key)];
  assert(inputs[0]>=0);
  await act(b,{op:"授权委派",roles:[role],inputs,parallel:1,depth:1,calls:1});
  const child={id:randomUUID(),parent:p.id,role,goal:"核验",inputs,acceptance:[b,...(await f.read()).nodes.find(x=>x.id===b)!.requirements!],required:true,delivery:"结论"};
  await act(b,{op:"委派清单",children:[child]});
  await act(b,{op:"派发协作",ids:[child.id]});
  assert.equal(net.received.length,1);
  assert(net.received[0].includes(key)&&net.received[0].includes(good));
  assert(!net.received[0].includes(bad));
});
test("联验 A95 无整理表的旧画布升级与保护副本恢复，停用后仍可查阅",async t=>{
 const {f,root,act}=await deliveryJourney(t,["旧项目"]);
 await act(root,{op:"验收设置",sign:true,automatic:false});
 const original=await f.read();
 assert.equal(original.work!.phase,"草稿");
 const before=readdirSync(f.root);
 const raw=new DatabaseSync(f.file);
 raw.exec("DROP TRIGGER discussion_delete;DROP TRIGGER discussion_update;DROP TABLE discussion_refs;DROP TABLE discussion_drafts;DROP TABLE discussion_receipts");
 raw.close();
 f.restart();
 const copy=readdirSync(f.root).find(n=>!before.includes(n)&&n.startsWith("hub.db.backup-"));
 assert(copy);
 const restored=new Store(join(f.root,copy));
 try {
   assert.deepEqual(restored.record("demand",root),f.db.record("demand",root));
   assert.equal(restored.records("discussionBinding").length,0);
 } finally {restored.close()}
 const key=randomUUID();
 f.db.putChatThread({id:key,title:"旧项目",choice,pinned:false,archived:false,updated:Date.now()});
 const manual={op:"draftManual" as const,thread:key,goal:"旧项目",requestId:randomUUID()};
 const d=await f.call(manual);
 assert.notEqual(d.id,root);
 assert.equal((await f.call({op:"demandIndex"})).length,1);
 await f.call({op:"demandMode",enabled:false});
 await assert.rejects(f.call({...manual,requestId:randomUUID()}),/停用/);
 const saved=await f.read();
 assert.deepEqual(saved.nodes,original.nodes);
 assert.deepEqual(saved.work,original.work);
 assert.equal(saved.revision,original.revision);
 assert.equal(f.db.records("flow").length+f.db.records("demandUsage").length,0)
});
test("联验 A92 同库节点重排、单字段更新和多版本成果只回传变化项", async t=>{
 const {f,ids:[,a,b,c],act,output}=await deliveryJourney(t,["同名","第二项","同名","独立"]);
 const base={op:"demandRead" as const,canvas:f.canvas,room:f.canvas,windowed:true};
 await act(a,{op:"开始"});
 for(let i=0;i<5;i++)await output(a,"HISTORY_"+i+"x".repeat(2000));
 const before=await f.call({...base,withCursor:true});
 let view=before;
 const sizes=(x:unknown)=>Buffer.byteLength(JSON.stringify(x));
 /** 同一基准下与完整读取逐项对照。 */
 async function compare(stage:string){
   const since=view.revision;
   const t0=performance.now();
   const full=await f.call({...base,since});
   const t1=performance.now();
   const patch=await f.call({op:"demandSync",canvas:f.canvas,room:f.canvas,since,known:view.cursor!});
   const t2=performance.now();
   view=mergeDemandDelta(view,patch);
   const {cursor,...actual}=view;
   assert.deepEqual(JSON.parse(JSON.stringify(actual)),JSON.parse(JSON.stringify(full)));
   assert(!JSON.stringify(patch).includes("HISTORY_"));
   assert(sizes(patch)<sizes(full));
   t.diagnostic(JSON.stringify({stage,bytes:[sizes(full),sizes(patch)],ms:[t1-t0,t2-t1],rss:process.resourceUsage().maxRSS,db:[f.file,f.file+"-wal"].map(p=>statSync(p,{throwIfNoEntry:false})?.size??0)}));
   return patch
 }
 await f.apply({kind:"改计划",changes:[{op:"排序",node:c,before:b,why:"改变同名项位置"}]});
 const sorted=await compare("排序");
 assert(sorted.nodes && sorted.nodes.filter(x=>typeof x!=="number").length<2);
 await f.apply({kind:"改计划",changes:[{op:"调整",node:b,name:"新标题",why:"单字段"}]});
 const renamed=await compare("改名");
 assert.equal(renamed.nodes?.filter(x=>typeof x!=="number").length,1);
 await output(a,"新版仅此一项");
 const changed=await compare("新版本");
 assert.equal(changed.work?.outputs?.filter(x=>typeof x!=="number").length,1);
 assert.equal(changed.changes.work,undefined);
 f.restart();
 await compare("重启");
});
test("联验 A80 A104 重排后旧候选失效，保留前置才可采用后项",async t=>{
 const {f,root,ids:[,a,b,c]}=await deliveryJourney(t,["首项","第二项","其他项"]);
 const first={op:"新增" as const,id:randomUUID(),parent:b,name:"接口",goal:"定义接口",delivery:"协议",check:"逐项",required:true,deps:[],why:"先做"};
 const next={...first,id:randomUUID(),name:"联调",deps:[first.id]};
 const changes=[first,next];
 const preview=await f.preview({kind:"改计划",changes});
 await f.apply({kind:"改计划",changes:[{op:"排序",node:c,before:b,why:"改序"}]});
 await assert.rejects(f.call(preview.msg));
 await assert.rejects(f.apply({kind:"改计划",changes:[next]}));
 assert.deepEqual((await f.read()).nodes.map(n=>n.id),[root,a,c,b]);
 await f.apply({kind:"改计划",changes:[first]});
 const after=await f.read();
 assert.equal(after.nodes.find(n=>n.id===first.id)?.parent,b);
 assert(!after.nodes.some(n=>n.id===next.id));
 assert.equal(after.work?.attempts.length??0,0)
});
test("联验 A109 近义、原侧、决定、日期、成果版与验收原因检索不新增修订",async t=>{
 const {f,root,act,output}=await deliveryJourney(t,[]);
 const q=await f.note("方案 A 或 B","不动共享组件");
 await f.apply({kind:"决定",room:root,turn:q.turn!,question:q.turn!,part:"回复",reason:"确定范围"});
 await act(root,{op:"开始"});
 await output(root);
 await act(root,{op:"验收",version:1,reason:"版本差异未说明",result:"不通过"});
 await output(root,"修订");
 const p=await f.note("对照","版次匹配");
 await act(root,{op:"验收",version:2,reason:"对照版次匹配",result:"通过",proof:{turn:p.turn!,part:"回复"}});
 const v=await f.read();
 const lookup=(query:string)=>f.call({op:"demandSearch",canvas:root,query});
 for(const query of ["不修改公共组件","D1","第 1 轮回复"]){
 const {hits}=await lookup(query);
 assert(hits.some(x=>x.turn===q.turn && x.part==="回复" && x.room===root));
 }
 const date=new Date(v.messages[0].time).toISOString().slice(0,10);
 assert((await lookup(date)).hits.some(x=>x.turn===q.turn));
 assert.equal((await lookup("V1")).hits[0].version,1);
 const old=(await lookup("版本差异")).hits[0];
 assert.equal(old.revision,v.work!.checks[0].revision);
 const check=(await lookup("对照版次")).hits[0];
 assert.equal(check.version,2);
 assert.equal(check.part,"回复");
 assert.equal((await lookup("没有此样本")).total,0);
 assert.equal((await f.read()).revision,v.revision);
 assert.equal(f.db.records("demandUsage").length,0)
});
test("联验 A88 同库和空库恢复旧资料不能绕过失效来源、附带文件和共享副本",async t=>{
 const {capturePortable}=await import("../../apps/engine/src/data/portable-history");
 const {RestoreDesk}=await import("../../apps/engine/src/data/restore");
 const f=fixture(t);
 const src=thread(f.db,[randomUUID(),randomUUID()],"受控");
 await f.apply({...start,source:src});
 const turn=(await f.read()).messages.find(x=>x.source?.turn===src.turns[0])!.id;
 const own=await f.note("独立消息原件");
 const pack=capturePortable(f.db,["history","chat","evidence","files"],"1.0.0",1);
 const key="canvas/"+f.canvas;
 const marker="PRIVATE_OLD_SNAPSHOT";
 const entry={key,title:marker,body:marker,time:1};
 pack.data.chat!.push({...entry,key:key+"/turn/"+turn},{...entry,key:"canvas/"+randomUUID()+"/turn/"+turn});
 pack.data.history!.push({...entry,key:key+"/mark/"+randomUUID()},{...entry,key:key+"/room/"+randomUUID()});
 pack.data.files!.push({...entry,key:key+"/turn/"+turn+"/0",file:{name:"旧附件.txt",type:"text",data:marker}});
 pack.data.evidence!.push({...entry,key:key+"/output/"+f.canvas+"/2"});
 const independent=pack.data.chat!.find(x=>x.key.endsWith("/"+own.turn));
 assert.match(independent!.body,/独立消息原件/);
 f.db.removeChatTurn(src.thread,src.turns[0]);
 const dest=new Store(":memory:");t.after(()=>dest.close());
 for(const db of [f.db,dest]){
   const desk=new RestoreDesk(db);
   const n=db.records("demand").length,plan=desk.inspect(pack);
   assert(plan.lines.some(x=>x.action==="跳过"&&x.count>0));
   desk.apply(plan.ticket);
   assert.equal(db.archivePage({op:"portableHistory",query:marker,offset:0}).count,0);
   const data=JSON.stringify(db.records("archive"));
   assert.doesNotMatch(data,/PRIVATE_OLD_SNAPSHOT/);
   assert.match(data,/独立消息原件/);
   assert.equal(n,db.records("demand").length);
   assert.equal(db.records("demandGrant").length+db.records("flow").length,0);
 }
 assert(JSON.stringify(pack).includes(marker))
});
test("联验 A105 归档、撤权、保护、中断重启、影响复查与删除不影响独立原件",async t=>{
 const {f,root,act}=await deliveryJourney(t,[]);
 const source=thread(f.db,[randomUUID(),randomUUID(),randomUUID()],"SOURCE_");
 source.turns=source.turns.slice(1);
 await f.apply({kind:"关联",source});
 const original=(await f.read()).messages.find(x=>x.source?.turn===source.turns[0])!;
 const raw=f.db.chatThread(source.thread);
 const find=(query:string)=>f.call({op:"demandSearch",canvas:root,query});
 f.db.putChatThread({...raw,archived:true});
 assert.equal((await find("SOURCE_")).total,0);
 f.db.putChatThread(raw);
 assert((await find("SOURCE_")).total>0);
 await f.apply({kind:"成果",name:"REVOKED_NAME",room:root,turn:original.id,part:"提问"});
 const mark=(await f.read()).marks[0].id;
 await act(root,{op:"开始"});
 await act(root,{op:"保存成果",name:"REVOKED_TITLE",body:"REVOKED_BODY",origin:mark,fields:[{key:"facts",value:"REVOKED_FIELD"}]});
 const inspect=async()=>f.call({op:"demandRemoval",canvas:root,revision:(await f.read()).revision});
 const erase=(ticket:string,revision:number)=>f.call({op:"demandRemove",ticket,canvas:root,revision,confirm:true});
 assert.match((await inspect()).holds.join(),/在途/);
 await act(root,{op:"采纳版本",version:1});
 const evidence=await f.note("INDEPENDENT_PROOF");
 await act(root,{op:"验收",version:1,result:"通过",reason:"REVOKED_REASON",proof:{turn:evidence.turn!,part:"提问"}});
 const revision=(await f.read()).revision;
 const stale=await inspect();
 assert.match(stale.summary.join(),/引用 1 轮/);
 f.db.demandSources.protect(original.id,"签收报告",true);
 assert.match((await inspect()).holds.join(),/受保护/);
 await assert.rejects(erase(stale.ticket,revision));
 await assert.rejects(f.apply({kind:"解除关联",room:root,turn:original.id}),/受保护/);
 const db=new DatabaseSync(f.file);
 db.exec("CREATE TRIGGER break_clean BEFORE UPDATE ON orbit_records WHEN old.kind='demandTurn' BEGIN SELECT RAISE(ABORT,'模拟中断'); END");
 f.db.removeChatTurn(source.thread,source.turns[0]);
 assert.equal(f.db.demandSources.resumeCleanup(),false);
 const denied=await f.read();
 assert.doesNotMatch(JSON.stringify(denied),/REVOKED_/);
 assert.match(JSON.stringify(denied),/INDEPENDENT_PROOF/);
 assert.equal(denied.progress.states[0].passed,false);
 assert.equal((await find("REVOKED")).total,0);
 db.exec("DROP TRIGGER break_clean");db.close();
 f.restart();
 assert.equal(f.db.demandSources.denied(original.id),true);
 assert.doesNotMatch(JSON.stringify(f.db.records("demandVersion")),/REVOKED_/);
 f.db.demandSources.protect(original.id,"签收报告",false);
 const plan=await inspect();
 assert.equal(plan.holds.length,0);
 assert.match(plan.summary.join(),/保留独立原聊天/);
 const broken=new DatabaseSync(f.file);
 broken.exec("CREATE TRIGGER break_delete BEFORE DELETE ON orbit_records WHEN old.kind='demand' BEGIN SELECT RAISE(ABORT,'中断'); END");
 await assert.rejects(erase(plan.ticket,revision));
 assert.equal((await f.read()).revision,revision);
 broken.exec("DROP TRIGGER break_delete");broken.close();
 await erase((await inspect()).ticket,revision);
 f.restart();
 await assert.rejects(f.read(),/已删除/);
 assert.equal(f.db.records("demandVersion").length,0);
 assert.equal(f.db.records("demandTurn").length,0);
 assert.equal(f.db.chatTurns(source.thread).length,2);
 assert.equal((await f.call({op:"demandIndex"})).length,0);
 await assert.rejects(f.call({op:"demandPreview",canvas:root,action:start,revision:0,requestId:randomUUID()}),/已删除/);
});
test("联验 A105 同一原话的两份独立引用只删选中项，原文改变后旧正文不可复活",async t=>{
 const f=fixture(t),source=thread(f.db,[randomUUID(),randomUUID(),randomUUID()],"KEEP_");
 source.turns=source.turns.slice(1);
 const action={...start,source};
 await f.apply(action);
 const other=randomUUID();
 const preview=()=>f.call({op:"demandRemoval",canvas:f.canvas,revision:1});
 const remove=(ticket:string)=>f.call({op:"demandRemove",canvas:f.canvas,revision:1,confirm:true,ticket});
 const old=await preview();
 const req={canvas:other,revision:0,action,requestId:randomUUID()};
 const p=await f.call({...req,op:"demandPreview"});
 await f.call({...req,op:"demandDecide",ticket:p.ticket,accept:true});
 await assert.rejects(remove(old.ticket),/影响已变化/);
 const plan=await preview();
 assert.match(plan.summary.join(),/其中 1 轮也被其他需求引用/);
 await remove(plan.ticket);
 const read=()=>f.call({op:"demandRead",canvas:other});
 const original=f.db.chatTurns(source.thread).at(-1)!;
 assert.equal((await read()).messages[0].question,original.input.text);
 f.db.putChatTurn(source.thread,{...original,reply:"新回复"});
 assert((await read()).messages[0].gap);
 f.db.putChatTurn(source.thread,original);
 f.restart();
 assert.equal((await read()).messages[0].question,"");
 assert.equal(f.db.chatTurns(source.thread).at(-1)?.input.text,original.input.text);
});

test("演进文稿 · 本机多级层次、归属、字段与疑问，非法输入不能部分建图", async (t) => {
  const f = fixture(t);
  const outline = [
    "# 阅读体验",
    "目标：读完消息后不再提示",
    "范围：仅网页",
    "待澄清：是否同步？",
    "- 列表",
    "  验收：按时间倒排",
    "  - 空状态",
    "    交付：空状态图",
    "    待澄清：无权限时如何展示？",
    "- 角标",
    "  验收：已读后消失",
  ].join("\n");
  assert.deepEqual(
    parseOutline(outline, true).map((x) => x.parent),
    [-1, 0, 1, 0],
  );
  assert.equal(
    parseOutline(outline, true, "第一期")[0].scope,
    "第一期\n仅网页",
  );
  assert.equal(parseOutline(outline, true, "仅网页")[0].scope, "仅网页");
  assert.deepEqual(
    parseOutline("要做消息中心，包括列表、搜索和提醒", true)
      .slice(1)
      .map((x) => x.name),
    ["列表", "搜索", "提醒"],
  );
  assert.equal(
    parseOutline("如果做消息中心，包括列表、搜索和提醒吗？", true).length,
    1,
  );
  assert.deepEqual(
    parseOutline(
      "# 目标\n## 第一节\n- 任务 1\n  - 子任务\n## 第二节\n1. 任务 2",
      true,
    ).map((n) => n.parent),
    [-1, 0, 1, 2, 0, 4],
  );
  assert.throws(() => parseOutline("- "), /节点名称/);
  assert.throws(() => parseOutline("- 无根目标", true), /目标/);
  assert.throws(() => parseOutline("- 重复\n- 重复"), /重复/);
  assert.throws(() => parseOutline("- " + "字".repeat(181)), /180/);
  assert.throws(
    () =>
      parseOutline(
        Array.from({ length: 61 }, (_, i) => "- 子项" + i).join("\n"),
      ),
    /60/,
  );
  await assert.rejects(f.preview({ ...start, outline }), /目标/);
  const create = { ...start, goal: "读完消息后不再提示", scope: "", outline };
  const pending = await f.preview(create);
  assert.match(pending.data.summary.join("\n"), /列表 → 空状态/);
  assert.equal((await f.call({ op: "demandIndex" })).length, 0);
  await f.apply(create);
  const v = await f.read();
  const [root, list, empty, badge] = v.nodes;
  assert.equal(root.name, "阅读体验");
  assert.equal(root.scope, "仅网页");
  assert.equal(list.check, "按时间倒排");
  assert.equal(empty.delivery, "空状态图");
  assert.equal(empty.parent, list.id);
  assert.equal(badge.check, "已读后消失");
  assert.equal(v.rooms.length, 4);
  assert.equal(v.work, undefined);
  assert.equal(v.messages.length, 0);
  assert.deepEqual(
    openQuestions(v.annotations).map((a) => a.node),
    [f.canvas, empty.id],
  );
  await assert.rejects(
    f.apply({ kind: "整理文稿", node: f.canvas, outline: "- 额外\n- 列表" }),
    /已有/,
  );
  assert.equal((await f.read()).nodes.length, 4);
  const update = {
    kind: "整理文稿" as const,
    node: list.id,
    outline: "交付：阅读列表\n- 分页",
  };
  const stale = await f.preview(update);
  await f.apply(update);
  await assert.rejects(f.call(stale.msg), /过期/);
  f.restart();
  const current = await f.read();
  assert.deepEqual(
    nodeHistory(current, list.id).map((x) => x.revision),
    [2, 1],
  );
  assert.deepEqual(
    nodeHistory(current, empty.id).map((x) => x.revision),
    [1],
  );
  const doc = await f.call({
    op: "demandDocument",
    canvas: f.canvas,
    revision: current.revision,
  });
  assert.equal(doc.nodes[1].check, list.check);
  assert.equal(doc.nodes[1].delivery, "阅读列表");
  assert.deepEqual(
    documentSections(doc).map((x) => x.path),
    ["", "1", "1.1", "1.2", "2"],
  );
  assert.match(manuscriptMarkdown(doc), /1\.2 分页/);
  assert.doesNotMatch(manuscriptMarkdown(doc), /是否同步/);
  assert.equal(doc.edits.length, 2);
  const before = await f.call({
    op: "demandDocument",
    canvas: f.canvas,
    revision: 1,
  });
  assert.equal(before.nodes.length, 4);
  assert.equal(before.nodes[1].delivery, "");
  await f.apply({ kind: "撤销" });
  assert.deepEqual((await f.read()).nodes, v.nodes);
  assert.equal(
    (await f.call({ op: "demandDocument", canvas: f.canvas, revision: 2 }))
      .nodes.length,
    5,
  );
  await assert.rejects(
    f.call({ op: "demandDocument", canvas: f.canvas, revision: 4 }),
    /修订/,
  );
});

test("演进文稿 · 回环模型只生成草案，采用后双向追溯，批注不进上下文", async (t) => {
  const f = fixture(t),
    outline =
      "目标：减少打扰\n待澄清：默认开关？\n- 免打扰\n  验收：夜间无声音\n  待澄清：节假日如何处理？";
  const net = await endpoint(t, f, "gpt-4o", () => outline);
  await f.apply(start);
  await f.apply({
    kind: "批注",
    node: f.canvas,
    category: "补充",
    text: "PRIVATE_ANNOTATION",
    at: 1,
  });
  const r = await f.apply({
    ...net.ask(f.canvas, "梳理讨论"),
    purpose: "梳理文稿",
  });
  assert.doesNotMatch(net.received[0], /PRIVATE_ANNOTATION/);
  const before = await f.read();
  assert.equal(before.nodes.length, 1);
  assert.equal(before.messages[0].outline, true);
  assert.equal(before.messages[0].answer, outline);
  const source = { room: f.canvas, turn: r.turn!, part: "回复" as const };
  const update = {
    kind: "整理文稿" as const,
    source,
    node: f.canvas,
    outline: outline.replace("夜间", "22 点后"),
  };
  const pending = await f.preview(update);
  assert.match(pending.data.summary.join("\n"), /22 点后无声音/);
  await f.call({ ...pending.msg, accept: false });
  assert.equal((await f.read()).nodes.length, 1);
  await f.apply(update);
  const { nodes, annotations } = await f.read();
  assert.equal(nodes[1].check, "22 点后无声音");
  assert.equal(nodes[0].scope, start.scope);
  await assert.rejects(f.preview({ ...update, node: nodes[1].id }), /原话/);
  const q = annotations![1];
  const answer = {
    kind: "批注" as const,
    node: f.canvas,
    category: "回应" as const,
    at: q.at,
    replyTo: q.id,
    text: "默认关闭",
  };
  await assert.rejects(f.preview({ ...answer, node: nodes[1].id }), /回应/);
  await assert.rejects(f.preview({ ...answer, at: 888 }), /修订/);
  await f.apply(answer);
  await assert.rejects(f.preview(answer), /回应/);
  assert.deepEqual(
    openQuestions((await f.read()).annotations).map((n) => [
      n.node,
      n.source?.turn,
    ]),
    [[nodes[1].id, r.turn]],
  );
  assert.equal(
    (await f.call({ op: "demandSearch", canvas: f.canvas, query: "默认关闭" }))
      .hits[0].room,
    f.canvas,
  );
  await f.apply({
    kind: "决定",
    ...source,
    question: r.turn!,
    reason: "用户明确要求",
  });
  const doc = await f.call({ op: "demandDocument", canvas: f.canvas });
  assert.equal(doc.decisions[0].state, "有效");
  assert.equal(doc.decisions[0].reason, "用户明确要求");
  assert.equal(doc.quote, undefined);
  const snapshot = await f.call({
    op: "demandDocument",
    canvas: f.canvas,
    revision: doc.revision,
  });
  assert.equal(snapshot.quote?.answer, outline);
  assert.equal(doc.sources.find((s) => s.node === nodes[1].id)?.turn, r.turn);
  assert.equal(doc.sources[0].part, "回复");
  assert.equal(
    doc.states.some((s) => s.attempt),
    false,
  );
  assert.match(manuscriptMarkdown(doc), /理由 · 用户明确要求/);
  await f.apply({ ...net.ask(f.canvas, "接着梳理"), purpose: "梳理文稿" });
  assert.doesNotMatch(net.received[1], /PRIVATE_ANNOTATION|默认关闭/);
  assert.match(net.received[1], /减少打扰/);
});

test("演进文稿 · 已交付与归档可补充，交付快照、签收、执行和主线不变", async (t) => {
  const { f, root, act, finish } = await deliveryJourney(t, []);
  await act(root, { op: "验收设置", sign: true, automatic: false });
  await finish(root);
  await act(root, { op: "签收" });
  for (const action of ["准备交付", "交付"] as const)
    await act(root, { op: "需求状态", action });
  const before = await f.read();
  await f.apply({
    kind: "批注",
    category: "待澄清",
    node: root,
    at: before.revision,
    text: "下一版增加主题吗",
  });
  await assert.rejects(
    f.preview({ kind: "整理文稿", node: root, outline: "- 新目标" }),
    /只读/,
  );
  const after = await f.read();
  assert.deepEqual(after.work, before.work);
  assert.equal(after.main, before.main);
  assert.deepEqual(after.nodes, before.nodes);
  assert.equal(after.coverage.releasable, true);
  await act(root, { op: "需求状态", action: "归档" });
  await f.apply({
    kind: "批注",
    category: "补充",
    node: root,
    at: 1,
    text: "保留最初设想",
  });
  f.restart();
  assert.equal((await f.read()).annotations?.length, 2);
  const old = await f.call({ op: "demandRead", canvas: root, release: 1 });
  assert.equal(old.annotations, undefined);
  assert.equal(old.work!.checks[0].signed, 1);
  assert.equal(old.revision, before.revision);
  await f.call({ op: "demandMode", enabled: false });
  await assert.rejects(
    f.preview({
      kind: "批注",
      node: root,
      at: 1,
      text: "禁写",
      category: "补充",
    }),
    /停用/,
  );
  assert.equal(
    (await f.call({ op: "demandDocument", canvas: root })).annotations.length,
    2,
  );
});

test("演进文稿 · 跨窗口增量、撤销、追溯与来源撤销", async (t) => {
  const f = fixture(t);
  const canvas = f.canvas;
  await f.apply(start);
  const question = await f.note("原始问题", "原始回答");
  const source = { room: canvas, turn: question.turn!, part: "回复" as const };
  await f.apply({
    kind: "决定",
    ...source,
    reason: "原始理由",
    question: question.turn!,
  });
  await f.apply({
    kind: "批注",
    category: "待澄清",
    node: canvas,
    source,
    at: question.revision,
    text: "问题",
  });
  const prior = await f.call({ op: "demandRead", canvas, withCursor: true });
  await f.apply({ kind: "撤销" });
  const patch = await f.call({
    op: "demandSync",
    canvas,
    room: canvas,
    since: prior.revision,
    known: prior.cursor!,
  });
  assert.deepEqual(mergeDemandDelta(prior, patch).annotations, []);
  const old = await f.call({ op: "demandDocument", canvas, revision: 3 });
  assert.equal(old.decisions[0].text, "原始回答");
  const proposal = await f.preview({
    kind: "整理文稿",
    source,
    node: canvas,
    outline: "- 不能再用",
  });
  f.db.demandSources.detach(question.turn!);
  await assert.rejects(f.call(proposal.msg), /来源失效/);
  const lost = await f.call({ op: "demandDocument", canvas, revision: 3 });
  assert.equal(lost.decisions[0].state, "来源失效");
  assert.doesNotMatch(JSON.stringify(lost), /原始回答|原始问题|原始理由/);
});

test("演进文稿 · 补充确认成决定后才进入本节点讨论，跨节点和重复采纳均拒绝", async (t) => {
  const f = fixture(t),
    net = await endpoint(t, f);
  await f.apply(start);
  await f.apply({
    kind: "拆解",
    parent: f.canvas,
    names: ["阅读", "提醒"],
    chain: false,
  });
  const [, a, b] = (await f.read()).nodes;
  await f.apply({
    kind: "批注",
    category: "补充",
    node: a.id,
    at: 2,
    text: "LOCAL_ONLY",
  });
  const note = (await f.read()).annotations![0];
  const action = {
    kind: "记录" as const,
    room: a.id,
    question: "调整后选用站内通知",
    answer: "",
    decision: { reason: "允许用户关闭", annotation: note.id },
  };
  const rejected = await f.preview(action);
  await f.call({ ...rejected.msg, accept: false });
  assert.equal((await f.read()).marks.length, 0);
  await assert.rejects(f.preview({ ...action, room: b.id }), /本节点/);
  await f.apply(action);
  await assert.rejects(f.preview(action), /本节点/);
  f.restart();
  const doc = await f.call({ op: "demandDocument", canvas: f.canvas });
  assert.equal(doc.decisions[0].annotation, note.id);
  assert.match(manuscriptMarkdown(doc), /调整后选用站内通知/);
  assert.doesNotMatch(manuscriptMarkdown(doc), /LOCAL_ONLY/);
  await f.apply(net.ask(a.id, "继续"));
  await f.apply(net.ask(b.id, "继续"));
  assert.match(net.received[0], /允许用户关闭/);
  assert.doesNotMatch(net.received.join(""), /LOCAL_ONLY/);
  assert.doesNotMatch(net.received[1], /调整后选用站内通知|允许用户关闭/);
});

test("演进文稿 · 已验收节点补记不动签收，文稿改变验收前必须先展示影响", async (t) => {
  const { f, root, act, finish } = await deliveryJourney(t, []);
  await act(root, { op: "验收设置", sign: true, automatic: false });
  await finish(root);
  await act(root, { op: "签收" });
  const before = await f.read();
  const signed = await f.call({ op: "demandDocument", canvas: root });
  assert.equal(
    signed.sources.find((x) => x.label.includes("验收依据"))?.turn,
    before.work!.checks[0].proof?.turn,
  );
  assert.match(manuscriptMarkdown(signed), /成果 v1 验收依据/);
  await f.apply({
    kind: "批注",
    node: root,
    category: "补充",
    text: "以后再讨论",
    at: before.revision,
  });
  assert.deepEqual((await f.read()).work, before.work);
  const action = {
    kind: "整理文稿" as const,
    node: root,
    outline: "验收：新增组合验证",
  };
  const { data, msg } = await f.preview(action);
  assert.match(data.summary.join("\n"), /直接影响/);
  await f.call({ ...msg, accept: false });
  assert.equal((await f.read()).progress.states[0].passed, true);
  await f.apply(action);
  assert.equal((await f.read()).progress.states[0].passed, false);
  const doc = await f.call({
    op: "demandDocument",
    canvas: root,
    revision: (await f.read()).revision,
  });
  assert.equal(doc.edits[0].before, before.nodes[0].check);
  assert.equal(doc.edits[0].after, "新增组合验证");
  assert.equal(
    doc.sources.some((x) => x.label.includes("验收依据")),
    false,
  );
});

test("演进文稿 · 一句想法经追问、改图、暂停补记、逐项验收和签收后可按原修订交付", async (t) => {
  const f = fixture(t),
    root = f.canvas;
  const idea = "我总会漏掉重要消息",
    followup = "在哪个场景最容易漏看？";
  const outline = [
    "# 站内提醒",
    "目标：在工作台看见未读消息",
    "范围：只做站内通知",
    "交付：工作台提醒入口",
    "验收：一条未读时显示提醒，全部读完后隐藏",
    "- 未读角标",
    "  目标：识别未读数量",
    "  交付：数字角标",
    "  验收：未读数和列表相同",
  ].join("\n");
  const net = await endpoint(t, f, "gpt-4o", (system) =>
    system.includes("中文文稿") ? outline : followup,
  );
  /** 按本人可用的主线动作执行，不能由生成文稿代为验收。 */
  function act(
    node: string,
    move: import("../../packages/protocol/src").WorkMove,
  ) {
    return f.apply({ kind: "推进任务", node, move });
  }
  await f.apply({ kind: "新建", goal: idea, scope: "" });
  await f.apply({ ...net.ask(root, idea), purpose: "画布" });
  assert.equal((await f.read()).nodes.length, 1);
  const answer = await f.apply({
    kind: "记录",
    room: root,
    question: "首页只做站内提醒",
    answer: "",
    decision: { reason: "避免在其他渠道重复通知" },
  });
  const draft = await f.apply({
    ...net.ask(root, "整理成可以验收的方案"),
    purpose: "梳理文稿",
  });
  assert(net.received[1].includes(followup));
  assert(net.received[1].includes("避免在其他渠道重复通知"));
  const message = (await f.read()).messages.find((x) => x.id === draft.turn)!;
  await f.apply({
    kind: "整理文稿",
    node: root,
    source: { room: root, turn: message.id, part: "回复" },
    outline: message.answer.replace(
      "未读数和列表相同",
      "有 2 条未读时角标显示 2",
    ),
  });
  const [main, child] = (await f.read()).nodes;
  assert.equal(child.check, "有 2 条未读时角标显示 2");
  assert.equal(main.goal, "在工作台看见未读消息");
  await f.apply({
    kind: "调整要求",
    required: true,
    nodes: [root, child.id],
    title: main.check,
    reason: "分别核对数量和入口",
  });
  await act(root, { op: "验收设置", sign: true, automatic: false });
  const plan = await f.call({ op: "demandDocument", canvas: root });
  assert.deepEqual(
    plan.states.filter((s) => s.ready).map((s) => s.id),
    [child.id],
  );
  assert.equal(plan.coverage.releasable, false);
  await act(child.id, { op: "开始" });
  await act(root, { op: "需求状态", action: "暂停" });
  const paused = await f.read();
  await f.apply({
    kind: "批注",
    category: "补充",
    node: child.id,
    at: paused.revision,
    text: "以后再讨论声音提醒",
  });
  assert.deepEqual((await f.read()).work, paused.work);
  await act(root, { op: "需求状态", action: "恢复" });
  for (const node of [child, main]) {
    if (node.id === root) await act(root, { op: "开始" });
    await act(node.id, {
      op: "保存成果",
      name: node.delivery,
      body: "本次检查结果",
      fields: [],
    });
    await act(node.id, { op: "采纳版本", version: 1 });
    const evidence = await f.note(
      "按验收条件核实 · " + node.check,
      "",
      node.id,
    );
    await act(node.id, {
      op: "验收",
      version: 1,
      reason: "已核对",
      result: "通过",
      proof: { turn: evidence.turn!, part: "提问" },
    });
  }
  assert.equal((await f.read()).coverage.releasable, false);
  await act(root, { op: "签收" });
  await act(root, { op: "需求状态", action: "准备交付" });
  const released = await act(root, { op: "需求状态", action: "交付" });
  await f.apply({
    kind: "批注",
    category: "补充",
    node: root,
    at: 1,
    text: "回看最初的想法",
  });
  f.restart();
  const final = await f.call({
    op: "demandDocument",
    canvas: root,
    revision: released.revision,
  });
  assert.equal(final.phase, "已交付");
  assert.equal(final.coverage.releasable, true);
  assert.equal(final.coverage.completed, 1);
  assert.equal(final.original, idea);
  assert.equal(final.annotations.length, 1);
  assert.equal(final.decisions[0].turn, answer.turn);
  assert.equal(
    final.sources.filter((x) => x.label.includes("验收依据")).length,
    2,
  );
  assert.equal(
    final.sources.find((x) => x.node === child.id)?.turn,
    draft.turn,
  );
  assert(
    documentSections(final).every((x) => x.state.passed && !x.missing.length),
  );
  assert.doesNotMatch(
    manuscriptMarkdown(final),
    /以后再讨论声音提醒|回看最初的想法/,
  );
  assert.equal(
    (await f.call({ op: "demandDocument", canvas: root, revision: 1 })).nodes[0]
      .goal,
    idea,
  );
  assert.equal(net.received.length, 2);
});

test("持续演进 · 正式条款跨节点引用，排除结构时历史也不能带回正文", async (t) => {
  const f = fixture(t),
    net = await canvasEndpoint(t, f);
  await f.apply(start);
  await f.apply({
    kind: "整理文稿",
    node: f.canvas,
    outline:
      "- 补发\n  交付：补发入口\n  验收：LIST_ONLY\n  待澄清：PRIVATE_QUESTION\n- 隐私\n待澄清：整体问题",
  });
  const [, child, other] = (await f.read()).nodes;
  assert.deepEqual(
    (await f.read()).annotations?.map((q) => [q.text, q.node]),
    [
      ["整体问题", f.canvas],
      ["PRIVATE_QUESTION", child.id],
    ],
  );
  await f.note("PRIVATE_CHILD", "", child.id);
  await f.apply(net.ask("补发的规则", "LIST_ONLY"));
  const turn = (await f.read()).messages.at(-1)!;
  assert.equal(turn.references?.[0].node, child.id);
  assert.equal(turn.references?.[0].revision, 2);
  assert.match(net.received[0], /LIST_ONLY/);
  assert.doesNotMatch(net.received[0], /PRIVATE_QUESTION|PRIVATE_CHILD/);
  await f.apply({ ...net.ask("再读", "看不到"), omit: ["当前结构"] });
  assert.doesNotMatch(
    net.received[1],
    /LIST_ONLY|PRIVATE_CHILD|PRIVATE_QUESTION/,
  );
  await f.apply({
    ...net.ask("只讨论补发", "明白", other.id),
    purpose: "讨论",
  });
  assert.match(net.received[2], /LIST_ONLY/);
  assert.doesNotMatch(net.received[2], /PRIVATE_CHILD|PRIVATE_QUESTION/);
  await f.apply({
    kind: "整理文稿",
    node: child.id,
    outline: "验收：OPEN_LIST_ONLY",
  });
  const p = await f.preview(net.ask("核对补发", "ok"));
  assert.match(p.data.input!.text, /OPEN_LIST_ONLY/);
  assert.match(p.data.input!.text, /条款1·r7/);
  const row=p.data.input!.rows?.find(v=>v.title.startsWith("条款1·r7"));
  assert.equal(row?.state,"新增发送");
  assert.equal(row?.version,"r7");
  assert.ok(row?.bytes);
  assert(!JSON.stringify(row).includes("OPEN_LIST_ONLY"));
});

test("持续演进 · 回复只产生建议，选择变更、决定、回应和要求同笔采纳并可追溯", async (t) => {
  const f = fixture(t),
    net = await canvasEndpoint(t, f);
  await f.apply(start);
  await f.apply({
    kind: "批注",
    node: f.canvas,
    at: 1,
    category: "待澄清",
    text: "LOCAL_CHOICE",
  });
  const sent = await f.apply(
    net.ask("仅周一到周五十点", {
      answer: "确认时间。补发也排除周末吗？",
      reason: "避免周末打扰",
      changes: [
        { op: "edit", node: 0, check: "工作日十点提醒" },
        {
          op: "add",
          key: -1,
          parent: 0,
          name: "补发",
          delivery: "补发入口",
          check: "周末不补发",
        },
        { op: "add", parent: 0, name: "可选" },
      ],
      questions: [{ node: -1, text: "补发也排除周末吗？" }],
    }),
  );
  const v = await f.read(),
    msg = v.messages.at(-1)!;
  assert.equal(v.nodes.length, 1);
  assert.equal(v.marks.length, 0);
  assert.equal(msg.canvas?.kind, "待确认");
  const [root, child] = msg.canvas.changes;
  assert.equal(child.op, "新增");
  const change = {
    kind: "改计划" as const,
    source: { room: f.canvas, turn: sent.turn! },
    changes: [root, child],
    review: {
      questions: [{ index: 0, node: child.id }],
      replies: [{ question: v.annotations![0].id, text: "周一至五" }],
      decision: { reason: msg.canvas.reason! },
      requirements: [{ node: child.id, title: "补发不打扰" }],
    },
  };
  await assert.rejects(
    f.preview({ ...change, changes: [{ ...child, name: "伪造" }] }),
    /不一致/,
  );
  await assert.rejects(f.preview({ ...change, changes: [root] }), /所属/);
  const card = await f.preview(change);
  assert.match(card.data.summary.join(" "), /LOCAL_CHOICE/);
  await f.call({ ...card.msg, accept: false });
  assert.equal((await f.read()).nodes.length, 1);
  await f.apply(change);
  f.restart();
  const d = await f.call({ op: "demandDocument", canvas: f.canvas });
  assert.equal(d.nodes.length, 2);
  assert.equal(d.nodes[0].check, "工作日十点提醒");
  assert.equal(d.decisions[0].text, msg.question);
  assert.equal(d.decisions[0].reason, "避免周末打扰");
  assert.equal(d.coverage.rows[0].tasks[0].id, child.id);
  assert.equal(d.coverage.releasable, false);
  assert.deepEqual(
    openQuestions(d.annotations).map((q) => q.node),
    [child.id],
  );
  assert.equal(d.sources[0].turn, msg.id);
  await assert.rejects(f.preview(change), /已有新修订/);
  await f.apply(
    net.ask("改为十一点", {
      answer: "改时间",
      reason: "等晨会结束",
      changes: [{ op: "edit", node: 0, check: "十一点" }],
    }),
  );
  const next = (await f.read()).messages.at(-1)!;
  assert.equal(next.canvas?.kind, "待确认");
  await f.apply({
    kind: "改计划",
    source: { room: f.canvas, turn: next.id },
    changes: next.canvas.changes,
    review: {
      questions: [],
      replies: [],
      requirements: [],
      decision: { reason: "等晨会结束", previous: d.decisions[0].id },
    },
  });
  const result = await f.call({ op: "demandDocument", canvas: f.canvas });
  assert.deepEqual(
    result.decisions.map((x) => x.state),
    ["已替代", "有效"],
  );
  assert.doesNotMatch(net.received.join(" "), /LOCAL_CHOICE/);
});

test("持续演进 · 主动核对不自动落图、不夹带删除、不代替本人记录决定", async (t) => {
  const f = fixture(t),
    net = await canvasEndpoint(t, f);
  await f.apply(start);
  /** 对结构化输出仅使用核对入口，不借局部操作自动执行。 */
  const audit = (response: object) => ({
    ...net.ask("检查需求", response),
    purpose: "核对需求" as const,
  });
  await f.apply(audit({ changes: [{ op: "add", parent: 0, name: "新建议" }] }));
  let v = await f.read();
  const turn = v.messages.at(-1)!;
  assert.equal(turn.canvas?.kind, "待确认");
  assert.equal(v.nodes.length, 1);
  await assert.rejects(
    f.preview({
      kind: "改计划",
      changes: turn.canvas.changes,
      source: { turn: turn.id, room: v.id },
      review: {
        questions: [],
        replies: [],
        requirements: [],
        decision: { reason: "不应代签" },
      },
    }),
    /决定/,
  );
  await f.apply(audit({ changes: [{ op: "delete", node: 0 }] }));
  v = await f.read();
  assert.equal(v.messages.at(-1)?.canvas, undefined);
  assert.match(v.messages.at(-1)!.answer, /画布未修改/);
  await f.apply(
    audit({
      answer: "需要核实边界",
      questions: [{ node: 0, text: "断网时还允许手填吗？" }],
    }),
  );
  const q = (await f.read()).messages.at(-1)!;
  assert.match(q.answer, /断网时还允许手填吗/);
  const picked = {
    kind: "改计划" as const,
    source: { room: v.id, turn: q.id },
    changes: [],
    review: {
      questions: [{ index: 0, node: v.id }],
      replies: [],
      requirements: [],
    },
  };
  await f.apply(picked);
  assert.equal((await f.read()).annotations?.length, 1);
  assert.equal((await f.read()).marks.length, 0);
  await f.apply({ kind: "撤销" });
  assert.equal((await f.read()).annotations?.length ?? 0, 0);
  await assert.rejects(f.preview(picked), /已有新修订/);
});

test("画布操作 · 连续撤销重做可跨重启，新写入和讨论划定编辑边界", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.apply({ kind: "拆解", parent: f.canvas, names: ["收件箱", "发件箱"], chain: false });
  const child = (await f.read()).nodes[1].id;
  await f.apply({ kind: "批注", category: "待澄清", node: child, at: 2, text: "是否跨设备" });
  await f.apply({ kind: "改计划", changes: [{ op: "调整", node: child, check: "仅本机", why: "明确验收" }] });
  await f.apply({ kind: "撤销" });
  assert.equal((await f.read()).nodes[1].check, "");
  await f.apply({ kind: "撤销" });
  assert.equal((await f.read()).annotations?.length ?? 0, 0);
  await f.apply({ kind: "撤销" });
  assert.equal((await f.read()).nodes.length, 1);
  await assert.rejects(f.preview({ kind: "撤销" }), /起点/);
  f.restart();
  for (let i = 0; i < 3; i++) await f.apply({ kind: "重做" });
  const v = await f.read();
  assert.equal(v.nodes[1].id, child);
  assert.equal(v.nodes[1].check, "仅本机");
  assert.equal(v.annotations?.[0].text, "是否跨设备");
  assert.equal(v.events.at(-1)?.kind, "重做");
  await f.apply({ kind: "撤销" });
  await f.apply({ kind: "拆解", parent: child, names: ["角标"], chain: false });
  await assert.rejects(f.preview({ kind: "重做" }), /没有可重做/);
  await f.note("新讨论");
  assert.equal((await f.read()).history?.past.length, 0);
});

test("画布操作 · 指定节点只含所选条款，越界被拒且普通命令仍须确认", async (t) => {
  const f = fixture(t),
    net = await canvasEndpoint(t, f);
  await f.apply(start);
  await f.apply({ kind: "拆解", parent: f.canvas, names: ["收件", "发件", "未选中的草稿"], chain: false });
  const [, a, b, c] = (await f.read()).nodes;
  await f.apply({
    kind: "改计划",
    changes: [
      { op: "调整", node: b.id, check: "SELECTED_CHECK", why: "选中" },
      { op: "调整", node: c.id, check: "HIDDEN_CHECK", why: "未选中" },
    ],
  });
  await f.note("OTHER_PRIVATE", "", b.id);
  const targets = [a.id, b.id];
  const ask = net.ask("核对选中项", { changes: [{ op: "edit", node: 3, check: "越界" }] }, a.id);
  await assert.rejects(f.preview({ ...ask, targets: [b.id] }), /重新选择/);
  await assert.rejects(f.preview({ ...ask, targets: [a.id, a.id] }), /重新选择/);
  await assert.rejects(f.preview({ ...ask, targets: [a.id, randomUUID()] }), /重新选择/);
  await f.apply({ ...ask, targets });
  assert.match(net.received[0], /SELECTED_CHECK/);
  assert.doesNotMatch(net.received[0], /HIDDEN_CHECK|OTHER_PRIVATE|未选中的草稿/);
  assert.equal((await f.read(a.id)).messages.at(-1)?.canvas, undefined);
  await f.apply({
    ...net.ask("加一项", { changes: [{ op: "add", parent: 1, name: "角标" }] }, a.id),
    targets,
  });
  const board = await f.read(a.id);
  assert.equal(board.nodes.length, 4);
  const turn = board.messages.at(-1)!;
  assert.equal(turn.canvas?.kind, "待确认");
  assert.deepEqual(turn.targets, targets);
  const plan = {
    kind: "改计划" as const,
    source: { room: a.id, turn: turn.id },
    changes: turn.canvas.changes,
    review: {
      questions: [],
      replies: [],
      requirements: [],
      edits: [{ index: 0, name: "人工改写", check: "角标为零时隐藏" }],
    },
  };
  await assert.rejects(
    f.preview({ ...plan, review: { ...plan.review, edits: [{ index: 1, name: "混入未选项" }] } }),
    /未选中/,
  );
  const forged = { index: 0, node: c.id };
  await assert.rejects(f.preview({ ...plan, review: { ...plan.review, edits: [forged] } }));
  const preview = await f.preview(plan);
  assert.match(preview.data.summary.join(" "), /本人改写.*人工改写/);
  assert.equal((await f.read()).nodes.length, 4);
  await f.apply(plan);
  const changed = await f.read();
  assert.equal(changed.nodes.at(-1)?.check, "角标为零时隐藏");
  assert.equal(changed.nodes[3].check, "HIDDEN_CHECK");
  assert.equal(changed.changes?.at(-1)?.source?.turn, turn.id);
  await assert.rejects(f.preview(plan), /新修订/);
});

test("画布操作 · 根节点收窄选区时不带入依赖区外条款的决定或问答", async (t) => {
  const f = fixture(t),
    net = await canvasEndpoint(t, f);
  await f.apply(start);
  await f.apply({ kind: "拆解", parent: f.canvas, names: ["提醒", "区域外"], chain: false });
  const [, one, two] = (await f.read()).nodes;
  await f.apply({
    kind: "改计划",
    changes: [{ op: "调整", node: two.id, delivery: "OUTSIDE_TEXT", why: "独立" }],
  });
  const result = await f.apply(
    net.ask("ORIGINAL_WHOLE", { answer: "ALL_ANSWER", reason: "ALL_REASON", changes: [] }),
  );
  await f.apply({
    kind: "改计划",
    changes: [],
    source: { room: f.canvas, turn: result.turn! },
    review: {
      decision: { reason: "ALL_REASON" },
      questions: [],
      replies: [],
      requirements: [],
    },
  });
  const scoped = { ...net.ask("核对这两项", "验收已收窄"), targets: [f.canvas, one.id] };
  const p = await f.preview(scoped);
  assert.match(p.data.input!.text, /选区外条款关联的 1 项决定未提供/);
  assert.doesNotMatch(p.data.input!.text, /OUTSIDE_TEXT|ORIGINAL_WHOLE|ALL_REASON|ALL_ANSWER/);
  await f.apply(scoped);
  const full = await f.preview(net.ask("整图", "好"));
  assert.match(full.data.input!.text, /ALL_REASON/);
});
test("画布操作 · 改名可同时核对单独关联的要求，原版本标题可追溯", async (t) => {
  const f = fixture(t),
    net = await canvasEndpoint(t, f);
  await f.apply(start);
  await f.apply({ kind: "拆解", parent: f.canvas, names: ["九点提醒", "录入"], chain: false });
  const [, one, two] = (await f.read()).nodes;
  await f.apply({ kind: "调整要求", title: one.name, required: true, nodes: [one.id], reason: "按时提醒" });
  const id = (await f.read()).requirements![0].id;
  const sent = await f.apply(
    net.ask("改到十点", { answer: "建议同步", changes: [{ op: "edit", node: 1, name: "十点提醒" }] }),
  );
  const m = (await f.read()).messages.at(-1)!;
  assert.equal(m.canvas?.kind, "待确认");
  const plan = {
    kind: "改计划" as const,
    changes: m.canvas.changes,
    source: { room: f.canvas, turn: sent.turn! },
    review: {
      questions: [],
      replies: [],
      requirements: [],
      syncTitles: [{ node: one.id, requirement: id }],
    },
  };
  await assert.rejects(
    f.preview({ ...plan, review: { ...plan.review, syncTitles: [{ node: two.id, requirement: id }] } }),
    /单独关联/,
  );
  await f.apply(plan);
  assert.equal((await f.read()).requirements![0].title, "十点提醒");
  await f.apply({ kind: "撤销" });
  assert.equal((await f.read()).requirements![0].title, "九点提醒");
  await f.apply({ kind: "重做" });
  assert.equal((await f.read()).coverage.rows[0].tasks[0].name, "十点提醒");
});

test("画布操作 · 混合密度不重叠，批量排序保序，移动父子不拆散原分支", async (t) => {
  const f = fixture(t);
  await f.apply(start);
  await f.apply({ kind: "拆解", parent: f.canvas, names: ["甲", "乙", "丙", "丁"], chain: false });
  const [, a, b, c, d] = (await f.read()).nodes;
  await f.apply({ kind: "拆解", parent: b.id, names: ["乙一", "乙二"], chain: false });
  const v = await f.read();
  const child = v.nodes[5];
  const { points } = positionTree(v.nodes, true, "精简", new Set([child.id, a.id, c.id]));
  assert.equal(points.size, v.nodes.length);
  for (const [id, x] of points)
    for (const [other, y] of points) {
      if (id === other) continue;
      assert(
        x.x + x.width <= y.x || y.x + y.width <= x.x || Math.abs(x.y - y.y) >= (x.height + y.height) / 2,
      );
    }
  assert.equal(groupDrop(v, [a.id, b.id], child, "inside"), undefined);
  assert.equal(groupDrop(v, [a.id, v.id], c, "inside"), undefined);
  await f.apply(groupDrop(v, [b.id, a.id], d, "before")!);
  const reordered = await f.read();
  assert.deepEqual(
    reordered.nodes.filter((n) => n.parent === v.id).map((n) => n.name),
    ["丙", "甲", "乙", "丁"],
  );
  await f.apply(groupDrop(reordered, [a.id, b.id, child.id], c, "inside")!);
  const moved = await f.read();
  assert.equal(moved.nodes.find((n) => n.id === child.id)?.parent, b.id);
  assert.deepEqual(
    moved.nodes.filter((n) => n.parent === c.id).map((n) => n.name),
    ["甲", "乙"],
  );
  await f.apply({ kind: "撤销" });
  assert.deepEqual((await f.read()).nodes, reordered.nodes);
});

test("网页批注 · 预览、取消、重复确认、单独回读、来源及修订隔离、删除联动",async t=>{
 const f=fixture(t);
 await f.apply(start);
 const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8WYAAAAASUVORK5CYII=";
 const location={origin:"http://127.0.0.1:4100",page:"可见区域" as const,rect:{x:.1,y:.2,width:.3,height:.4},captured:1,
   target:{role:"button" as const,text:"WEB_选区",source:{file:"app.tsx",line:2,via:"data-source-file" as const}}};
 const action={kind:"批注" as const,category:"补充" as const,node:f.canvas,at:1,text:"现象　按钮偏移\n期望　与文字对齐",capture:{location,png}};
 const cancel=await f.preview(action);
 assert.equal(f.db.records("demandCapture").length,0);
 await f.call({...cancel.msg,accept:false});
 assert.equal(f.db.records("demandCapture").length,0);
 const {msg}=await f.preview(action);
 await assert.rejects(f.call({...msg,action:{...action,text:"未确认的修改"}}),/参数变化/);
 await f.call(msg);
 await f.call(msg);
 assert.equal(f.db.records("demandCapture").length,1);
 const key={canvas:f.canvas,annotation:msg.requestId,revision:2};
 const read={op:"demandCapture" as const,...key};
 assert(!JSON.stringify(await f.read()).includes(png));
 assert(!JSON.stringify(await f.call({op:"demandDocument",canvas:f.canvas})).includes(png));
 await assert.rejects(f.call({...read,canvas:randomUUID()}));
 await assert.rejects(f.call({...read,revision:1}));
 await assert.rejects(f.call({...read,annotation:randomUUID()}));
 f.restart();
 assert.equal((await f.call(read)).png,png);
 assert.deepEqual((await f.read()).annotations?.[0].web,location);
 const root={id:randomUUID(),path:f.root,identity:identity(f.root)};
 const project={id:randomUUID(),name:"临时开发",pinned:false,folders:[root]};
 f.db.putChatProject(project);
 const match={op:"demandSourceMatch" as const,...key,projectId:project.id,folderId:root.id};
 const source=join(f.root,"app.tsx");
 writeFileSync(source,"\n<button>WEB_选区</button>");
 const found=await f.call(match);
 assert(found&&!found.text);
 assert.equal((await f.call({...match,open:found.version}))?.text,"\n<button>WEB_选区</button>");
 writeFileSync(source,"// 新版本\n<button>WEB_选区</button>");
 assert.equal(await f.call({...match,open:found.version}),null);
 writeFileSync(source,"<button>WEB_选区</button>\n");
 assert.equal(await f.call(match),null);
 f.db.putChatProject({...project,folders:[]});
 await assert.rejects(f.call(match),/目录授权/);
 const {ticket}=await f.call({op:"demandRemoval",canvas:f.canvas,revision:2});
 await f.call({op:"demandRemove",canvas:f.canvas,revision:2,ticket,confirm:true});
 assert.equal(f.db.records("demandCapture").length,0);
 await assert.rejects(f.call(read),/已删除/);
});
test("网页批注 · 拒绝页面越权、全地址、畸形选区，正文和图像不进入模型请求",async t=>{
 const f=fixture(t);
 const net=await endpoint(t,f,"gpt-4o",()=>"完成");
 await f.apply(start);
 const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8WYAAAAASUVORK5CYII=";
 const location={origin:"http://localhost:8042",page:"可见区域" as const,rect:{x:.1,y:.2,width:.3,height:.4},captured:1,
   target:{role:"button" as const,text:"INJECTED_FROM_PAGE",source:{file:"app.tsx",line:2,via:"data-source-file" as const}}};
 const action={kind:"批注" as const,category:"补充" as const,node:f.canvas,at:1,text:"PERSONAL_WEB_NOTE",capture:{location,png}};
 for(const unsafe of [
    {...location,origin:"https://a.invalid"},
    {...location,origin:"http://localhost:8042/private?token=bad"},
    {...location,rect:{...location.rect,y:.95}},
    {...location,target:{...location.target,source:{...location.target.source,file:"../src/app.tsx"}}},
    {...location,target:{...location.target,source:{...location.target.source,file:"/secret.ts"}}},
 ])await assert.rejects(f.preview({...action,capture:{location:unsafe,png}}));
 await assert.rejects(f.preview({...action,capture:{location,png:png.slice(0,-4)+"c0de"}}));
 await f.apply(action);
 await assert.rejects(f.preview(action),/最新需求节点/);
 await f.apply(net.ask(f.canvas,"讨论目标"));
 assert.equal(net.received.length,1);
 assert.doesNotMatch(net.received[0],/INJECTED_FROM_PAGE|PERSONAL_WEB_NOTE|iVBORw0KGgo|localhost:8042/);
});

test("06c · 仅关联需求的有效决定与未决项可交接，修订后旧确认失效",async t=>{
  const f=fixture(t),ids=[randomUUID(),randomUUID(),randomUUID()];
  const source=thread(f.db,ids,"公开提问");
  await f.apply({...start,source});
  const base=await f.note("选择方案","建议待核实");
  const decided=await f.note("确定采用甲方案");
  await f.apply({kind:"决定",room:f.canvas,question:base.turn!,turn:decided.turn!,part:"提问",reason:"已确认"});
  const at=(await f.read()).revision;
  await f.apply({kind:"批注",node:f.canvas,category:"待澄清",at,text:"需确认的开放问题"});
  await f.apply({kind:"批注",node:f.canvas,category:"补充",at,text:"本机私有批注"});
  const providerId=await f.call({op:"chatSaveProvider",data:{name:"临时",protocol:"chat",enabled:true,host:"https://transfer.invalid",models:["test"]}});
  const target={...choice,providerId,host:"https://transfer.invalid",model:"test"};
  const list=await f.call({op:"chatHandoffList",id:source.thread,choice:target});
  const picks=list.items.filter(i=>i.kind==="已确认决定"||i.kind==="未决项");
  assert.deepEqual(picks.map(i=>i.excerpt),["确定采用甲方案","需确认的开放问题"]);
  const data={ticket:list.ticket,picks:picks.map(i=>i.key),text:"只取决定与未决"};
  const review=await f.call({op:"chatHandoffCheck",...data});
  assert.match(review.body,/确定采用甲方案/);
  assert.match(review.body,/需确认的开放问题/);
  assert.doesNotMatch(review.body,/PRIVATE_FILE|公开提问|本机私有批注|建议待核实/);
  const q=openQuestions((await f.read()).annotations)[0];
  await f.apply({kind:"批注",node:f.canvas,category:"回应",at:q.at,replyTo:q.id,text:"已解决"});
  await assert.rejects(f.call({op:"chatHandoffSend",...data,approval:review.approval},"desktop"),/重新核对/);
  const fresh=await f.call({op:"chatHandoffList",id:source.thread,choice:target});
  assert(!fresh.items.some(x=>x.kind==="未决项"));
  assert.equal(f.db.chatTurns(source.thread).length,3);
});

test("07b 规则建议采纳只追新节点，等待本人签收、完成和重启都不带出正文",async t=>{
  const {f,requireItem,act,finish}=await deliveryJourney(t,["既有任务"]);
  f.db.setPrefs({...f.db.settings(),pause:false,alerts:false});
  const pattern=randomUUID(),rule=randomUUID();
  f.db.putRecord("demandPattern",pattern,{id:pattern,version:1,steps:[{slot:1,kind:"人工",required:true,deps:[],inputs:[],sign:true,automatic:false,skills:[]}]});
  const data={...initialRule("日报草稿",rule),notify:false,at:"00:00",days:[0,1,2,3,4,5,6],draft:{pattern,version:1,canvas:f.canvas,limit:1}};
  await f.call({op:"ruleSave",data,enabled:true});
  f.advance();f.restart();
  const [log]=(await f.call({op:"ruleIndex"})).logs;
  const inspect={op:"noticeExecution" as const,id:log.id};
  assert.equal((await f.call(inspect)).stage,"等待处理");
  await f.apply({kind:"套用路径",parent:f.canvas,pattern,version:1,suggestion:log.id,bindings:[{slot:1,name:"核实",goal:"核实",check:"逐项",delivery:"报告"}]});
  const state=await f.read();
  const node=state.nodes.at(-1)!.id;
  const after=await f.call(inspect);
  assert.equal(after.artifacts.filter(a=>a.node).length,1);
  assert.equal(after.artifacts.find(a=>a.node)?.node,node);
  assert.equal(after.stage,"等待处理");
  await requireItem("含新步骤",[node]);
  await finish(node);
  const signed=await f.call(inspect);
  assert.equal(signed.stage,"等待处理");
  assert(signed.artifacts.some(a=>a.detail.includes("验收通过")));
  assert.doesNotMatch(JSON.stringify(signed),/版本正文|稳定字段|逐项通过|已按原条件实测|既有任务/);
  await act(node,{op:"签收"});
  f.restart();
  const closed=await f.call(inspect);
  assert.equal(closed.stage,"完成");
  assert(closed.artifacts.some(a=>a.detail.includes("已签收")));
  assert.equal((await f.call({op:"ruleIndex"})).logs.length,1);
});

test("07b 采纳规则建议后派发正式流程，待本人授权时沿原运行只读回看",async t=>{
  const {f,requireItem,act,configure}=await deliveryJourney(t,["原步骤"]);
  f.db.setPrefs({...f.db.settings(),pause:false,alerts:false});
  const pattern=randomUUID(),rule=randomUUID();
  f.db.putRecord("demandPattern",pattern,{id:pattern,version:1,steps:[{slot:1,kind:"规则",required:true,deps:[],inputs:[],sign:false,automatic:false,skills:[]}]});
  const data={...initialRule("日报草稿",rule),notify:false,at:"00:00",days:[0,1,2,3,4,5,6],draft:{pattern,version:1,canvas:f.canvas,limit:1}};
  await f.call({op:"ruleSave",data,enabled:true});
  f.advance();f.restart();
  const [log]=(await f.call({op:"ruleIndex"})).logs;
  const inspect={op:"noticeExecution" as const,id:log.id};
  await f.apply({kind:"套用路径",parent:f.canvas,pattern,version:1,suggestion:log.id,bindings:[{slot:1,name:"检查",goal:"检查",check:"逐项",delivery:"报告"}]});
  const node=(await f.read()).nodes.at(-1)!.id;
  await configure(node,[],false,"规则");
  await requireItem("检查",[node]);
  const {id,version}=await f.call({op:"flowSave",plan:{...exampleWorkflow(),requireSignature:false}});
  await act(node,{op:"开始",target:{id,version}});
  await act(node,{op:"派发"});
  const attempt=(await f.read()).work!.attempts[0];
  const frozen=await f.call({op:"flowRead",id:attempt.run!});
  const detail=await f.call(inspect);
  assert.equal(detail.stage,"等待处理");
  assert.equal(detail.artifacts.find(x=>x.target==="固定工作流")?.id,attempt.run);
  assert(detail.notes.some(s=>s.includes("原工作流")));
  assert(frozen.steps.some(s=>s.state==="待授权"));
  assert(detail.artifacts.some(a=>a.detail.includes("待授权")));
  assert.deepEqual(await f.call({op:"flowRead",id:attempt.run!}),frozen);
  assert.equal(f.db.records("flow").length,1);
});
