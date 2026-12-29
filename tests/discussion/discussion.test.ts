import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, DatabaseUpgradeError } from "../../apps/engine/src/store";
import { request, type DiscussionDraft } from "../../packages/protocol/src";
import { flowFixture } from "../flow/flow-fixture";
import { canvasChildren } from "../../packages/protocol/src/flow/canvas-intent";

test("画布直达 · 拆解明确指令，否定和引用仍留在对话", () => {
  assert.deepEqual(canvasChildren("帮我拆成空状态和筛选。"), ["空状态","筛选"]);
  assert.deepEqual(canvasChildren("新增子任务：消息通知"), ["消息通知"]);
  for (const text of ["怎么拆成 A 和 B","拆成接口和前端吗","拆成A和B？","拆成重复和重复","新增节点后怎么执行","新增一个按钮，然后删除任务","「新增登录」","新增消息\n新增推送","先不拆成AB和CD"]) {
    assert.equal(canvasChildren(text),undefined,text);
  }
});

test("画布直达 · 本机生成、来源追溯、原子拆解与撤销",async t=>{
  const {engine}=flowFixture(t),db=engine.db;
  /** 通过公开协议走完整的字段校验。 */
  const call=<M extends Request>(m:M)=>engine.handle(request.parse(m)) as Promise<Result<M>>;
  const {thread:key,turns}=thread(db,[uuid(),uuid(),uuid()],"演练");
  for(const [i,text] of ["我想做一个消息中心，包含前端交互、接口设计和测试验收。","移动端暂缓","先不做离线通知"].entries()){
    const row=db.linkedChatTurn(key,turns[i])!;
    db.putChatTurn(key,{...row,input:{...row.input,text},reply:i===1?row.reply:"新增模型擅自推荐"});
  }
  const args={op:"draftManual" as const,thread:key,goal:"不采信此标题",localTurns:turns,requestId:uuid()};
  const d=await call(args);
  assert.deepEqual(await call(args),d);
  assert.deepEqual(d.items.map(x=>x.text),["消息中心","前端交互","接口设计","测试验收"]);
  assert.equal(db.records("discussionUsage").length,0);
  const canvas=uuid();
  /** 所有变更在同一基准上预览并确认。 */
  async function change(revision:number,action:import("../../packages/protocol/src").DemandAction){
    const m={requestId:uuid(),revision,action,canvas};
    const {ticket}=await call({...m,op:"demandPreview"});
    return call({...m,op:"demandDecide",ticket,accept:true});
  }
  await change(0,discussionAction(d));
  const parent=d.items[1].id;
  const split={kind:"拆解" as const,parent,chain:false,names:["空状态","筛选"],question:"拆成空状态和筛选"};
  await assert.rejects(()=>change(1,{...split,names:["未经确认"]}),/拆解指令/);
  await change(1,split);
  const view=await call({op:"demandRead",canvas,room:parent});
  assert(view.origins?.some(x=>x.node===parent&&x.ordinal===1));
  assert.equal(view.nodes.filter(x=>x.parent===parent).length,2);
  assert(view.messages.some(x=>x.question===split.question&&x.room===parent));
  await assert.rejects(()=>change(2,split),/同名/);
  await change(2,{kind:"撤销"});
  const undo=await call({op:"demandRead",canvas});
  assert.equal(undo.nodes.length,4);
  assert.equal(undo.rooms.find(r=>r.id===parent)?.turns.length,0);
  assert(!JSON.stringify(undo).includes("PRIVATE_FILE"));
  db.removeChatTurn(key,turns[0]);
  await assert.rejects(()=>call({op:"demandRead",canvas}),/失效/);
});

/** 旧画布可拥有同名阶段，不能参与讨论草稿索引。 */
function seed(): DiscussionDraft {
  return {
    version: 1,
    id: uuid(),
    thread: uuid(),
    updated: 1,
    revision: 1,
    status: "编辑中",
    reason: "手工",
    items: [
      {
        id: uuid(),
        text: "目标",
        kind: "目标",
        refs: [],
        author: "本人编辑",
        included: true,
      },
    ],
    history: [],
    sources: [],
  };
}
test("9A-01 A95 隔离草稿、终态和非法执行字段", async (t) => {
  const { engine } = flowFixture(t),
    db = engine.db,
    d = seed(),
    old = { work: { phase: "草稿" } };
  db.putRecord("demand", d.id, old);
  db.tx(() => db.discussions.save(d, 0));
  const m = { op: "draftRead", id: d.id, thread: d.thread };
  assert.deepEqual(await engine.handle(request.parse(m)), d);
  assert.equal(request.safeParse({ ...m, execute: true }).success, false);
  assert.deepEqual(
    await engine.handle(request.parse({ op: "draftIndex", thread: uuid() })),
    [],
  );
  assert.throws(() => db.discussions.read(uuid(), d.id));
  db.tx(() => db.discussions.save({ ...d, status: "已放弃", revision: 2 }, 1));
  assert.throws(() => db.discussions.save({ ...d, revision: 3 }, 2));
  assert.deepEqual(db.records("demand"), [old]);
  assert.equal(db.records("demandUsage").length, 0);
});
test("9A-01 A95 缺表保护、冲突回滚和未知版本只读", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "discussion-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "test.db"),
    db = new Store(path),
    d = seed();
  db.discussions.save(d, 0);
  db.close();
  const raw = new DatabaseSync(path);
  raw.exec(
    "UPDATE discussion_drafts SET data=json_set(data,'$.version',2);DROP TABLE discussion_receipts;CREATE INDEX discussion_receipts ON orbit_records(id)",
  );
  raw.close();
  assert.throws(
    () => new Store(path),
    (e) => e instanceof DatabaseUpgradeError && e.protectedCopy,
  );
  const repair = new DatabaseSync(path);
  repair.exec("DROP INDEX discussion_receipts");
  repair.close();
  const next = new Store(path);
  t.after(() => next.close());
  assert.equal(next.discussions.index(d.thread)[0].status, "版本不兼容");
  assert.throws(() => next.discussions.read(d.thread, d.id));
  assert.throws(() => next.discussions.save({ ...d, revision: 2 }, 1));
});
import { requestsCanvas, type ChatChoice } from "../../packages/protocol/src";
const choice: ChatChoice = {
  providerId: uuid(),
  model: "gpt-4o",
  host: "http://127.0.0.1",
  mode: "chat",
  effort: "auto",
  protocol: "chat",
};
/** 重复使用相同轮次编号以覆盖跨会话定位。 */
function thread(db: Store, ids: string[], tag: string) {
  const thread = uuid();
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
  return { thread, turns: ids };
}
test("9A-02 A96/A97 仅主动请求，裁剪顺序与来源撤销", async (t) => {
  const { engine } = flowFixture(t),
    db = engine.db;
  for (const text of [
    "「生成需求画布」",
    "他说把刚才这段整理成需求",
    "怎么生成需求画布",
    "引用：整理为需求",
  ])
    assert(!requestsCanvas(text));
  for (const text of ["按这些内容生成需求画布。", "把刚才这段整理成需求"])
    assert(requestsCanvas(text));
  const { thread: key, turns } = thread(db, [uuid(), uuid(), uuid()], "测试😀");
  const part = { turn: turns[0], files: [], side: "提问", start: 0, end: 2 };
  const m = {
    op: "draftMaterials",
    thread: key,
    parts: [{ turn: turns[1], side: "问答", files: [] }, part],
  };
  const rows = await engine.handle(request.parse(m));
  assert(!JSON.stringify(rows).includes("PRIVATE"));
  assert.match(JSON.stringify(rows), /测试"/);
  assert.equal(db.discussions.index(key).length, 0);
  for (const p of [{ ...part, end: 3 }, { ...part, files: [0] }, part])
    await assert.rejects(async () =>
      engine.handle(request.parse({ ...m, parts: [part, p] })),
    );
  db.removeChatTurn(key, turns[0]);
  await assert.rejects(async () => engine.handle(request.parse(m)));
});
import { createServer } from "node:http";
import { once } from "node:events";
import { extractItems } from "../../apps/engine/src/discussion/discussion";
import type {
  DiscussionMaterial,
  Request,
  Result,
} from "../../packages/protocol/src";
test("9A-03 A98/A99 严格归因且拒绝伪造来源、越权与截断", () => {
  const rows: DiscussionMaterial[] = [
    {
      source: {
        thread: uuid(),
        turn: uuid(),
        side: "问答",
        files: [],
        ordinal: 1,
        version: "v",
      },
      question: "消息中心，技术先不定",
      answer: "建议 SSE",
    },
  ];
  const goal = { kind: "目标", text: "消息中心", refs: [1] };
  const parse = (x: object) =>
    extractItems(JSON.stringify({ items: [goal, x] }), rows);
  for (const invalid of [
    { ...goal, kind: "功能", refs: [2] },
    { ...goal, execute: true },
    { ...goal, kind: "功能", parent: 2 },
  ])
    assert.throws(() => parse(invalid));
  assert.throws(() => extractItems("{", rows));
  rows[0].question += "，移动端以后再说";
  const later = parse({ kind: "功能", text: "移动端", refs: [1] })[1];
  assert.equal(later.kind, "暂缓");
  assert(!later.included);
  assert.equal(
    parse({ kind: "决定", text: "SSE", refs: [1] })[1].kind,
    "待讨论",
  );
  assert.equal(
    parse({ kind: "功能", text: "90天", refs: [], suggestion: true })[1]
      .included,
    false,
  );
});
test("9A-04 A79/A97/A99/A100 单次提炼、来源隔离、重投和手工保底", async (t) => {
  const { engine } = flowFixture(t),
    db = engine.db,
    received: string[] = [];
  const call = <M extends Request>(m: M) =>
    engine.handle(request.parse(m)) as Promise<Result<M>>;
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const c of req) data += c;
    received.push(JSON.parse(data).messages[1].content);
    const items = [
      { kind: "目标", text: "集中查看消息", refs: [1] },
      { kind: "功能", text: "消息管理", refs: [1] },
      { kind: "功能", text: "未读数", parent: 2, refs: [2] },
      { kind: "待讨论", text: "SSE 或 WebSocket", refs: [2] },
      { kind: "约束", text: "只做 Web", refs: [3] },
      { kind: "暂缓", text: "移动端", refs: [3] },
    ];
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        model: "gpt-4o",
        choices: [
          {
            index: 0,
            message: {
              content: JSON.stringify(
                data.includes("仅讨论需求草稿")
                  ? {
                      reply: "可以补充离线重连",
                      add: [{ kind: "验收建议", text: "验证重连" }],
                      moves: [],
                    }
                  : { items },
              ),
            },
            finish_reason: "stop",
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
  await call({
    op: "chatSaveProvider",
    data: {
      name: "测试",
      host,
      models: ["gpt-4o"],
      protocol: "chat",
      enabled: true,
    },
  });
  const model = (await call({ op: "reviewList" })).choices.find(
    (x) => x.host === host,
  )!;
  const { thread: key, turns } = thread(
    db,
    [uuid(), uuid(), uuid(), uuid()],
    "材料",
  );
  const parts = [0, 2, 3].map((i, j) => {
    const row = db.linkedChatTurn(key, turns[i])!;
    db.putChatTurn(key, {
      ...row,
      input: {
        files: [],
        text: ["集中查看消息", "未读数", "只做 Web，移动端暂缓"][j],
      },
    });
    return { turn: turns[i], side: "提问" as const, files: [] };
  });
  const args = { thread: key, parts, choice: model, requestId: uuid() };
  const p = await call({ ...args, op: "draftPreview" });
  assert.equal(received.length, 0);
  const send = { ...args, op: "draftGenerate" as const, ticket: p.ticket };
  const d = await call(send);
  assert.deepEqual(await call(send), d);
  assert.deepEqual(received, [p.input]);
  assert(!p.input.includes("PRIVATE"));
  assert.equal(d.items[2].parent, d.items[1].id);
  assert.equal(d.items[5].included, false);
  assert.equal(db.records("demand").length, 0);
  const m = await call({
    op: "draftManual",
    goal: "手工",
    requestId: uuid(),
    thread: key,
  });
  assert.equal(m.items.length, 1);
  const follow = {
    ...args,
    parts: [],
    requestId: uuid(),
    follow: { id: d.id, revision: 1, message: "请补充遗漏的验收建议" },
  };
  const preview = await call({ ...follow, op: "draftPreview" });
  const next = await call({
    ...follow,
    op: "draftGenerate",
    ticket: preview.ticket,
  });
  assert.equal(next.items.at(-1)?.included, false);
  assert.equal(next.items.at(-1)?.text, "验证重连");
  assert.equal(next.history.length, 1);
  const originalThread = db.chatThread(key);
  db.putChatThread({ ...originalThread, projectId: uuid() });
  assert.throws(() => db.discussions.read(key, d.id), /来源项目/);
  assert.equal(db.discussions.index(key).find((x) => x.id === d.id)?.title, "");
  db.putChatThread(originalThread);
  const retry = { ...args, requestId: uuid() };
  const old = await call({ ...retry, op: "draftPreview" });
  const proposal = {
    action: discussionAction(next),
    canvas: uuid(),
    requestId: uuid(),
    revision: 0,
  };
  const { ticket } = await call({ ...proposal, op: "demandPreview" });
  await call({ ...proposal, op: "demandDecide", ticket, accept: true });
  const { capturePortable } =
    await import("../../apps/engine/src/data/portable-history");
  const backup = capturePortable(db, ["history", "evidence"], "1.0.0", 1);
  assert(!JSON.stringify(backup).includes("集中查看消息"));
  db.removeChatTurn(key, turns[2]);
  await assert.rejects(
    () => call({ op: "demandRead", canvas: proposal.canvas }),
    /失效/,
  );
  assert.equal(
    (await call({ op: "demandIndex" }))[0].goal,
    "来源失效 · 派生内容已隔离",
  );
  await assert.rejects(() => call({ ...send, ...retry, ticket: old.ticket }));
  assert.throws(() => db.discussions.read(key, d.id));
  assert.equal(db.discussions.read(key, m.id).items.length, 1);
  assert.equal(received.length, 2);
});
test("9A-06/07 A101-A103 局部修改、撤销、冲突与放弃后迟到", async (t) => {
  const { engine } = flowFixture(t),
    db = engine.db;
  const { thread: key } = thread(db, [], "");
  const call = <M extends Request>(m: M) =>
    engine.handle(request.parse(m)) as Promise<Result<M>>;
  const d = await call({
    op: "draftManual",
    thread: key,
    requestId: uuid(),
    goal: "消息中心",
  });
  const change = (rev: number, text: string) => ({
    op: "draftChange" as const,
    id: d.id,
    thread: key,
    revision: rev,
    requestId: uuid(),
    edit: { op: "对话" as const, text },
  });
  const a = await call(change(1, "新增消息管理，再增加已读管理"));
  const m = change(
    2,
    "已读管理放进消息管理，再加消息设置，允许按类型关闭提醒。",
  );
  const b = await call(m);
  assert.deepEqual(b, await call(m));
  assert.equal(b.items[2].id, a.items[2].id);
  assert.equal(b.items[2].parent, b.items[1].id);
  assert.equal(b.items.length, 5);
  await assert.rejects(() => call(change(2, "新增不应覆盖")));
  await assert.rejects(() => call(change(3, "删除消息管理")));
  await assert.rejects(() => call(change(3, "你觉得如何？")));
  const undo = await call({ ...change(3, ""), edit: { op: "撤销", to: 2 } });
  assert.deepEqual(undo.items, a.items);
  const abandoned = await call({ ...change(4, ""), edit: { op: "放弃" } });
  assert.equal(abandoned.history.length, 0);
  await assert.rejects(() => call(change(5, "新增迟到")));
  assert.equal(db.records("demand").length, 0);
});
import { discussionAction } from "../../packages/protocol/src";
test("9A-09 A103/A104 确认回滚、重投及两窗竞争，仅生成待拆范围", async (t) => {
  const { engine } = flowFixture(t),
    db = engine.db;
  const { thread: key } = thread(db, [], "");
  const call = <M extends Request>(m: M) =>
    engine.handle(request.parse(m)) as Promise<Result<M>>;
  const d = await call({
    op: "draftManual",
    thread: key,
    goal: "消息中心",
    requestId: uuid(),
  });
  const updated = await call({
    op: "draftChange",
    id: d.id,
    thread: key,
    revision: 1,
    requestId: uuid(),
    edit: { op: "新增", kind: "功能", text: "实时提醒" },
  });
  const prepare = async () => {
    const m = {
      canvas: uuid(),
      revision: 0,
      requestId: uuid(),
      action: discussionAction(updated),
    };
    const p = await call({ ...m, op: "demandPreview" });
    return {
      ...m,
      op: "demandDecide" as const,
      ticket: p.ticket,
      accept: true,
    };
  };
  const first = await prepare(),
    second = await prepare();
  const write = db.putRecord.bind(db);
  db.putRecord = (k, id, v) => {
    if (k === "demandEvent") throw Error("事务测试");
    write(k, id, v);
  };
  await assert.rejects(() => call(first), /事务测试/);
  db.putRecord = write;
  assert.equal(db.records("demand").length, 0);
  assert.equal(db.discussions.read(key, d.id).status, "编辑中");
  const third = await prepare(),
    receipt = await call(second);
  assert.deepEqual(await call(second), receipt);
  await assert.rejects(() => call(third));
  assert.equal(db.records("demand").length, 1);
  assert.equal(db.discussions.read(key, d.id).status, "已转正式");
  const b = await call({ op: "demandRead", canvas: second.canvas });
  assert.equal(b.nodes[1].id, updated.items[1].id);
  assert.equal(b.rooms.length, 2);
  assert.equal(b.coverage.rows.length, 1);
  assert.equal(db.records("run").length, 0);
});
test("9B-04 A88 旧包不明来源画布正文隔离，保留独立手写轮次", async (t) => {
  const { capturePortable } =
    await import("../../apps/engine/src/data/portable-history");
  const { RestoreDesk } = await import("../../apps/engine/src/data/restore");
  const src = new Store(":memory:"),
    dest = new Store(":memory:");
  t.after(() => {
    src.close();
    dest.close();
  });
  const data = capturePortable(
      src,
      ["history", "chat", "evidence"],
      "1.0.0",
      1,
    ),
    prefix = "canvas/" + uuid();
  data.data.history!.push({
    key: prefix,
    title: "旧标题",
    body: "PRIVATE",
    time: 1,
  });
  data.data.evidence!.push({
    key: prefix + "/output/" + uuid() + "/1",
    title: "成果",
    body: "PRIVATE",
    time: 1,
  });
  const canvas=prefix.split("/")[1], turn=uuid();
  // 旧包仅有键名不能证明独立性，原库中还需存在同房间的本人原话。
  dest.putRecord("demandTurn",turn,{id:turn,room:canvas,revision:1,time:1,question:"独立记录",answer:""});
  dest.putRecord("demand",canvas,{id:canvas,rooms:[{id:canvas,turns:[turn]}]});
  data.data.chat!.push({
    key: prefix + "/turn/" + turn,
    title: "原话",
    body: [canvas,"轮次 "+turn+" · r1","独立记录",""].join("\n"),
    time: 1,
  });
  const desk = new RestoreDesk(dest);
  const plan = desk.inspect(data);
  desk.apply(plan.ticket);
  const saved = JSON.stringify(dest.records("archive"));
  assert.match(saved, /独立记录/);
  assert.doesNotMatch(saved, /PRIVATE/);
  assert.equal(dest.records("demand").length, 1);
});
test("9C-01 A104 七句只产生定位或待确认建议，引用与复合指令不执行", async () => {
  const { demandIntent } = await import("../../packages/protocol/src/demand/demand");
  const phrases = [
    "帮我看看还有什么没做",
    "把第二项再拆开，接口先做",
    "先不按这个做了",
    "这一点定下来",
    "从确认接口那轮继续",
    "这一版可以交付，帮我验一下",
    "接下来做什么",
  ];
  assert.deepEqual(
    phrases.map((q) => demandIntent(q).kind),
    ["待办", "拆第二项", "改方向", "决定", "定位", "核验", "下一步"],
  );
  assert.equal(demandIntent(phrases[4]).value, "确认接口");
  for (const q of phrases) assert(!demandIntent("「" + q + "」").kind);
  assert(!demandIntent("这一点定下来\n开始当前任务").kind);
});
test("联验 A98 跨两组候选不能把选 A 或 AI 建议默认记为本人决定",()=>{
 const key=uuid();
 /** 选取同一普通聊天中不同轮次的问答。 */
 function row(question:string,answer:string,ordinal:number):DiscussionMaterial{
  return {question,answer,source:{thread:key,turn:uuid(),side:"问答",files:[],ordinal,version:"1"}}
 }
 const rows=[
   row("消息中心，技术先不定","建议 SSE，分页，保留 90 天",1),
   row("列下方案","推送方式：A. SSE，B. WebSocket",2),
   row("还有呢","阅读方式：A. 分页，B. 滚动",3),
   row("选 A","",4)
 ];
 const scope={kind:"目标",text:"消息中心",refs:[1]};
 const items=[scope,{kind:"约束",text:"保留 90 天",refs:[1]},{kind:"功能",text:"分页",refs:[1]},
   {kind:"决定",text:"SSE",refs:[2,4]},{kind:"决定",text:"选 A",refs:[4]}];
 const initial=extractItems(JSON.stringify({items}),rows);
 assert.deepEqual(initial.filter(i=>i.included).map(i=>i.text),["消息中心"]);
 assert.deepEqual(initial.slice(1,3).map(i=>i.author),["AI 补充","AI 补充"]);
 assert(initial.slice(3).every(i=>i.kind==="待讨论"));
 rows.push(row("推送方式选 A","",5),row("阅读方式选 A","",6));
 const selected=extractItems(JSON.stringify({items:[scope,{kind:"决定",text:"SSE",refs:[2,5]},{kind:"决定",text:"分页",refs:[3,6]},{kind:"决定",text:"WebSocket",refs:[2,5]}]}),rows);
 assert.deepEqual(selected.filter(x=>x.included&&x.kind==="决定").map(x=>[x.text,x.refs,x.author]),[["SSE",[1,4],"AI 归纳"],["分页",[2,5],"AI 归纳"]]);
 assert.equal(selected[3].kind,"待讨论");
});
/** 固定接收端与正常结束帧，异常分支分别替换请求方法。 */
async function draftHarness(t: import("node:test").TestContext) {
  const {engine}=flowFixture(t), db=engine.db;
  const call=<M extends Request>(m:M)=>engine.handle(request.parse(m)) as Promise<Result<M>>;
  const {thread:key,turns}=thread(db,[uuid(),uuid(),uuid()],"目标SKIP_");
  const host="http://127.0.0.1:10101";
  await call({op:"chatSaveProvider",data:{name:"合成",host,models:["gpt-4o"],protocol:"chat",enabled:true}});
  const choice=(await call({op:"reviewList"})).choices.find(x=>x.host===host)!;
  const parts=[{turn:turns[0],side:"提问" as const,files:[],start:0,end:2},{turn:turns[2],side:"回复" as const,files:[],start:0,end:1}];
  const args={thread:key,choice,parts};
  const requests:string[]=[];
  const goal={kind:"目标",text:"目标",refs:[1]};
  /** 只记录合成材料，不读取请求头。 */
  function reply(data:object={items:[goal]},finish_reason="stop"){
    return Response.json({model:"gpt-4o",choices:[{index:0,message:{content:JSON.stringify(data)},finish_reason}],usage:{prompt_tokens:12,completion_tokens:7}});
  }
  const transport={send:async()=>reply()};
  t.mock.method(globalThis,"fetch",async(url:string,o:RequestInit)=>{
    assert(url.startsWith(host+"/"));
    requests.push(JSON.parse(String(o.body)).messages[1].content);
    return transport.send();
  });
  /** 独立票据，未发送时不创建账目。 */
  async function prepare(follow?:{id:string;revision:number;message:string;chatOnly?:boolean}){
    const x={...args,parts:follow?[]:parts,follow,requestId:uuid()};
    const p=await call({...x,op:"draftPreview"});
    return {send:{...x,op:"draftGenerate" as const,ticket:p.ticket},p};
  }
  return {call,db,requests,transport,prepare,reply,goal,key,turns,args};
}
test("联验 A97 原文、账号、项目、侧别变化和越界均不能沿用原选区",async t=>{
 const {call,db,requests,prepare,key,turns,args}=await draftHarness(t);
 const sibling=thread(db,[uuid()],"SKIP_OTHER");
 db.putChatThread({...db.chatThread(sibling.thread),projectId:uuid()});
 for(const part of [{...args.parts[0],turn:sibling.turns[0]}, {...args.parts[0],end:99},{...args.parts[1],turn:turns[1]}])
   await assert.rejects(call({op:"draftMaterials",thread:key,parts:[part]}));
 const q=db.linkedChatTurn(key,turns[0])!;
 for(const hidden of [{tool:{source:"a".repeat(64),key:"b".repeat(64),name:"工具",label:"临时工具"}},{skills:[{key:"a".repeat(64),name:"查询"}]}]){
   db.putChatTurn(key,{...q,input:{...q.input,...hidden},reply:"SKIP_TOOL",activity:["SKIP_ACTIVITY"]});
   const selection={op:"draftMaterials" as const,thread:key};
   await assert.rejects(call({...selection,parts:[{turn:turns[0],side:"回复",files:[]}]}),/技能或工具/);
   const [row]=await call({...selection,parts:[{turn:turns[0],side:"问答",files:[]}]});
   assert.equal(row.answer,"");assert.match(row.gap!,/工具/);
   assert.doesNotMatch(JSON.stringify(row),/SKIP_TOOL|SKIP_ACTIVITY/)
 }
 const a=await prepare();
 db.putChatTurn(key,{...q,input:{text:"目标SKIP_CHANGED",files:[]}});
 await assert.rejects(call(a.send));
 const b=await prepare(),provider=db.chatProviders().find(p=>p.id===args.choice.providerId)!;
 db.putChatProvider({...provider,cipher:"different"});
 await assert.rejects(call(b.send),/许可失效/);
 db.putChatProvider(provider);
 const c=await prepare();
 db.putChatThread({...db.chatThread(key),projectId:uuid()});
 await assert.rejects(call(c.send));
 assert.equal(requests.length,0);
 assert.equal(db.records("discussionUsage").length,0);
 const clean=await prepare();
 const d=await call(clean.send);
 assert.deepEqual(requests,[clean.p.input]);
 assert.deepEqual(JSON.parse(requests[0]),[{编号:1,提问:"目标"},{编号:2,回复:"反"}]);
 assert.deepEqual(d.sources.map(x=>[x.ordinal,x.side]),[[1,"提问"],[3,"回复"]]);
 const revoke=await prepare();
 db.removeChatTurn(key,turns[2]);
 await assert.rejects(call(revoke.send));
 assert.equal(db.discussions.index(key)[0].status,"来源失效");
 assert.equal(requests.length,1);
});
test("联验 A99 失败阶段与调用账本、生成后落盘失败和手工保底",async t=>{
 const {call,db,requests,transport,prepare,reply,goal,key,turns}=await draftHarness(t);
 const stable=await call((await prepare()).send);
 const old=db.chatTurns(key);
 const cases=[
  async()=>reply({items:[goal]},"length"),
  async()=>reply({items:[{...goal,execute:true}]}),
  async()=>reply({items:[{...goal,refs:[42]}]}),
  async()=>reply({items:[goal,{kind:"功能",text:"环",refs:[1],parent:2}]}),
  async()=>{throw new TypeError("offline")},
  async()=>new Response(null,{status:403}),
  async()=>{throw new DOMException("timeout","TimeoutError")},
  async()=>reply(),
 ];
 for(const [i,send] of cases.entries()){
   const ticket=await prepare();transport.send=send;
   if(i===7)t.mock.method(db.discussions,"record",()=>{throw Error("模拟保存失败")},{times:1});
   await assert.rejects(call(ticket.send));
   await assert.rejects(call(ticket.send));
   assert.equal(requests.length,i+2);
   assert.equal(db.record<{status:string}>("discussionUsage",ticket.send.requestId)?.status,[0,4,5,6].includes(i)?"待核实":"已回复");
   assert.deepEqual(db.discussions.read(key,stable.id),stable);
   assert.equal(db.discussions.index(key).length,1)
 }
 assert.deepEqual(db.chatTurns(key),old);
 const huge=db.linkedChatTurn(key,turns[1])!;
 db.putChatTurn(key,{...huge,input:{text:"超出容量".repeat(4000),files:[]}});
 await assert.rejects(call({op:"draftPreview",thread:key,parts:[{turn:turns[1],side:"提问",files:[]}],requestId:uuid(),choice:(await call({op:"reviewList"})).choices.find(x=>x.host.endsWith(":10101"))!}));
 const manual=await call({op:"draftManual",thread:key,goal:"保底",requestId:uuid()});
 assert.equal(manual.items.length,1);
 assert.equal(requests.length,9);
 assert.equal(db.records("discussionUsage").length,9);
 assert.equal(db.records("demand").length,0);
});
test("联验 A103 同一修订并发返回、放弃后迟到不能覆盖或复活",async t=>{
 const {call,db,requests,prepare,transport,reply,key}=await draftHarness(t);
 const d=await call((await prepare()).send);
 const follow={id:d.id,revision:1,message:"新增一个建议"};
 for(const revision of [1,2]){
  const slow=await prepare({...follow,revision});
  let start!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>start=r),wait=new Promise<void>(r=>release=r);
  transport.send=async()=>{start();await wait;return reply({reply:"迟到",add:[{kind:"功能",text:"旧建议"}],moves:[]})};
  const late=call(slow.send);
  await started;
  transport.send=async()=>reply({reply:"先到",add:[{kind:"功能",text:"新建议"}],moves:[]});
  const next=revision===1?await call((await prepare(follow)).send):await call({op:"draftChange",thread:key,id:d.id,requestId:uuid(),revision,edit:{op:"放弃"}});
  release();
  await assert.rejects(late,/变化/);
  await assert.rejects(call(slow.send));
  assert.deepEqual(db.discussions.read(key,d.id),next);
  assert.equal(next.status,revision===1?"编辑中":"已放弃");
 }
 assert.equal(requests.length,4);
 assert.equal(db.records("discussionUsage").length,4);
 assert.equal(db.records("demand").length,0);
});
test("联验 A101 A102 连续调整、仅聊天、逐条拒绝与重新生成",async t=>{
 const {call,key,db,prepare,transport,reply,requests}=await draftHarness(t);
 let d=await call({op:"draftManual",thread:key,goal:"消息中心",requestId:uuid()});
 /** 每一轮固定当前草稿和修订，避免串入其他会话。 */
 async function edit(edit:import("../../packages/protocol/src").DiscussionEdit){
  d=await call({op:"draftChange",id:d.id,thread:key,requestId:uuid(),revision:d.revision,edit});
 }
 const say=(text:string)=>edit({op:"对话",text});
 await say("新增消息管理，再加已读管理");
 const id=d.items[2].id;
 await say("已读管理移入消息管理，再加消息设置，允许按类型关闭提醒");
 assert.equal(d.revision,3);
 assert.equal(d.items[2].id,id);
 await say("已读管理改名为阅读管理");
 await say("阅读管理拆为未读数、全部已读");
 assert.equal(d.items[2].id,id);
 await say("未读数和全部已读合并");
 assert.equal(d.items[2].text,"未读数、全部已读");
 await say("暂缓允许按类型关闭提醒");
 assert.equal(d.items.at(-1)?.included,false);
 await say("删除消息设置");
 await edit({op:"撤销",to:7});
 assert(d.items.some(x=>x.text==="消息设置"));
 await edit({op:"撤销",to:2});
 assert.equal(d.items[2].parent,undefined);
 assert.equal(d.items[2].id,id);
 assert.equal(d.history.length,9);
 assert.equal(requests.length,0);
 await edit({op:"修改",id:d.items[0].id,text:"手改标题"});
 await edit({op:"新增",kind:"约束",text:"只做 Web"});
 await edit({op:"新增",kind:"暂缓",text:"移动端"});
 const proposal={reply:"核对变动",changes:[{item:1,text:"全平台"},{item:4,text:"支持移动端"},{item:2,text:"消息列表"}],add:[],moves:[]};
 transport.send=async()=>reply(proposal);
 /** 同一返回分别用于仅聊天和允许调整的对照。 */
 async function discuss(chatOnly:boolean){
   const ticket=await prepare({id:d.id,revision:d.revision,message:"再整理一次",chatOnly});
   return call(ticket.send);
 }
 const before=structuredClone(d);
 assert.equal((await discuss(true)).chatReply,"核对变动");
 assert.deepEqual(db.discussions.read(key,d.id),before);
 d=await discuss(false);
 assert.deepEqual(d.items,before.items);
 const [title,scope,name]=d.proposals!;
 await assert.rejects(edit({op:"处理建议",id:scope.id,accept:true}),/暂缓范围/);
 for(const p of [title,scope,name])await edit({op:"处理建议",id:p.id,accept:p===name});
 d=await discuss(false);
 assert.deepEqual(d.proposals!.map(x=>x.state),["已拒绝","已拒绝","已采纳"]);
 assert.deepEqual(d.items.filter(x=>x.included).map(x=>x.text),["手改标题","消息列表","已读管理","只做 Web"]);
 assert.equal(requests.length,3);
 assert.equal(db.records("demand").length,0)
});
test("联验 A104 A105 同名目标部分纳入、取消、拒绝、旧窗、重投与解除来源",async t=>{
 const {call,db,key,args,goal,reply,transport}=await draftHarness(t);
 const canvas=uuid(),other=uuid();
 /** 所有写入通过业务预览，允许模拟两个旧窗口同时持票。 */
 async function prepare(revision:number,action:import("../../packages/protocol/src").DemandAction,id=canvas){
   const m={revision,action,canvas:id,requestId:uuid()};
   const p=await call({...m,op:"demandPreview"});
   return {...m,op:"demandDecide" as const,ticket:p.ticket,accept:true};
 }
 for(const id of [canvas,other])await call(await prepare(0,{kind:"新建",goal:"同名目标",scope:"Web"},id));
 await call(await prepare(1,{kind:"记录",room:canvas,question:"原有讨论",answer:"独立"}));
 await call(await prepare(2,{kind:"拆解",parent:canvas,names:["原任务"],chain:false}));
 const read=()=>call({op:"demandRead",canvas});
 const before=await read();
 transport.send=async()=>reply({items:[goal,{kind:"功能",text:"目标",refs:[1]},{kind:"功能",text:"目",refs:[1]}]});
 const req={...args,canvas,base:3,requestId:uuid()};
 const p=await call({...req,op:"draftPreview"});
 const d=await call({...req,op:"draftGenerate",ticket:p.ticket});
 const changed=await call({op:"draftChange",thread:key,id:d.id,revision:1,requestId:uuid(),edit:{op:"修改",id:d.items[2].id,included:false}});
 const action=discussionAction(changed);
 await assert.rejects(prepare(1,action,other));
 await prepare(3,action);
 const reject=await prepare(3,action);
 await call({...reject,accept:false});
 assert.deepEqual((await read()).nodes,before.nodes);
 const reopened=await call({op:"draftRead",thread:key,id:d.id});
 const a=await prepare(3,discussionAction(reopened)),stale=await prepare(3,action);
 const r=await call(a);
 assert.deepEqual(await call(a),r);
 await assert.rejects(call(stale));
 const after=await read();
 assert.equal(after.revision,4);
 assert.deepEqual(after.nodes.map(x=>x.id),[...before.nodes.map(x=>x.id),changed.items[1].id]);
 assert.deepEqual(after.messages[0],before.messages[0]);
 assert.equal(after.work?.attempts.length??0,0);
 assert.equal((await call({op:"demandRead",canvas:other})).revision,1);
 const original=db.chatThread(key);
 db.putChatThread({...original,archived:true});
 await assert.rejects(read());
 assert.throws(()=>db.discussions.read(key,d.id),/归档/);
 assert.equal(db.discussions.index(key)[0].title,"");
 db.putChatThread(original);
 const ref=(await read()).messages.find(m=>m.source)!;
 await call(await prepare(4,{kind:"解除关联",room:canvas,turn:ref.id}));
 assert.throws(()=>db.discussions.read(key,d.id),/来源失效/);
 await assert.rejects(read());
 assert.equal(db.chatTurns(key).length,3);
});
