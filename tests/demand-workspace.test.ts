import { demandSuggestions } from "../packages/protocol/src/demand-suggestions";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { Store } from "../apps/engine/src/store";
import { Engine, type Host } from "../apps/engine/src/engine";
import {
  request,
  demandIntent,
  exampleWorkflow,
  type DemandAction,
  type Request,
  type Result,
  type ChatChoice,
} from "../packages/protocol/src";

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
async function endpoint(t: TestContext, f: ReturnType<typeof fixture>, model="gpt-4o") {
  const received: string[] = [];
  let release!: () => void, signal!: () => void;
  const waiting = new Promise<void>((ok) => (release = ok)),
    receivedFirst = new Promise<void>((ok) => (signal = ok));
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    received.push(JSON.parse(body).messages[1].content);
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
            message: { content: "合成回答，记为决定" },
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
  const graph = f.db.record<import("../packages/protocol/src").DemandBoard>(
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
  const board = f.db.record<import("../packages/protocol/src").DemandBoard>(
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
  const head = competing.record<import("../packages/protocol/src").DemandBoard>(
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
