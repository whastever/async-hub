import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as turn } from "node:timers/promises";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  Dws,
  directEvent,
  mentionEvent,
  lineReader,
  subscriptionArgs,
} from "../../apps/engine/src/connections/dws";
import { Engine } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import {
  Problem,
  request,
  type DemandChange,
  type DemandPreview,
  type DemandDocument,
  type DwsHistory,
  type DwsAuth,
  type Snapshot,
} from "../../packages/protocol/src";

/** 用可控的事件管道验证不同账号和旧订阅隔离，不访问真实消息。 */
function context(path = ":memory:", now = () => 100) {
  const streams: Parameters<Dws["listen"]>[] = [];
  const notices: string[] = [];
  const dws = new Dws(async () => {
    throw Error("测试不调用真实 DWS");
  });
  dws.unread = async () => ({
    messages: [],
    versions: new Map(),
    failed: false,
  });
  dws.readThrough = async () => new Map();
  dws.listen = async (...args) => {
    streams.push(args);
    args[3]("me");
    await new Promise<void>((done) =>
      args[2].addEventListener("abort", () => done(), { once: true }),
    );
  };
  const db = new Store(path);
  const engine = new Engine(
    db,
    {
      seal: async () => "",
      unlock: async () => "",
      refresh: () => {},
      open: () => {},
      notify: (_, text) => notices.push(text),
    },
    now,
    dws,
  );
  /** 读取供桌面渲染的当前状态。 */
  const state = async () => (await engine.handle({ op: "state" })) as Snapshot;
  return { engine, db, streams, notices, state, dws };
}
/** 构造两个身份各自独立的本机订阅。 */
function auth(): DwsAuth {
  return {
    id: randomUUID(),
    name: "本机",
    profile: "org:" + randomUUID(),
    org: "组织",
    user: "测试",
    authenticated: true,
    refreshable: true,
    expires: Date.now() + 60000,
    refreshUntil: Date.now() + 90000,
    tested: Date.now(),
    inbox: { direct: true, mention: true, notify: true },
  };
}
/** 与本机 DWS 扁平事件契约对齐，正文与引用分别用不同占位符。 */
function sample(type = directEvent, id = "m", sender = "other") {
  return JSON.stringify({
    type,
    message_id: id,
    conversation_id: "cid",
    sender: "小张",
    sender_open_dingtalk_id: sender,
    event_time: 123,
    content: "正文仅内存",
    quoted_message: "引用不可显示",
  });
}

test("DWS 消息按账号去重并排除本人、普通群聊、异常投影与过期监听", async () => {
  const { db, engine, streams, state, notices } = context();
  const a = auth(),
    b = auth();
  db.putDwsAuth(a);
  db.putDwsAuth(b);
  engine.start();
  const send = streams[0][4];
  for (const input of [
    "bad",
    sample(directEvent, "a", "me"),
    sample("user_im_message_receive_group_all"),
    JSON.stringify({ ...JSON.parse(sample()), projection_error: "error" }),
  ])
    send(input, "me");
  assert.equal((await state()).dwsMessages.length, 0);
  send(sample(), "me");
  send(sample(mentionEvent), "me");
  streams[1][4](sample(), "me");
  send(sample(mentionEvent, "b"), "me");
  const result = await state();
  assert.equal(result.dwsMessages.length, 3);
  assert.equal(result.dwsMessages[0].source, "@我");
  assert.equal(result.dwsMessages[0].preview, "正文仅内存");
  assert.ok(!JSON.stringify(result).includes("引用不可显示"));
  assert.equal(notices.length, 3);
  assert.ok(notices.every((n) => !n.includes("正文")));
  await engine.handle({ op: "readDws", id: result.dwsMessages[0].id });
  assert.equal((await state()).dwsMessages.filter((x) => x.read).length, 1);
  await engine.handle({
    op: "dwsOptions",
    id: a.id,
    data: { direct: false, mention: true, notify: false },
  });
  assert.ok(streams[0][2].aborted);
  send(sample(mentionEvent, "late"), "me");
  streams[2][4](sample(directEvent, "filtered"), "me");
  streams[2][4](sample(mentionEvent, "next"), "me");
  assert.equal((await state()).dwsMessages.length, 3);
  assert.equal(notices.length, 3);
  await engine.handle({ op: "pref", data: { alerts: false } });
  streams[1][4](sample(directEvent, "silent"), "me");
  assert.equal(notices.length, 3);
  await engine.handle({ op: "removeAuth", id: a.id });
  assert.ok(streams[2][2].aborted);
  assert.ok((await state()).dwsMessages.every((m) => m.authId === b.id));
  engine.close();
  assert.ok(streams[1][2].aborted);
});

test("DWS 消息范围跨重启保留，正文不写库或导出，系统提醒开关不重复订阅", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-inbox-"));
  const path = join(dir, "hub.sqlite");
  try {
    const { db, engine, streams, state } = context(path);
    const a = auth();
    db.putDwsAuth({ ...a, inbox: undefined });
    engine.start();
    assert.equal(streams.length, 0);
    const cmd = {
      op: "dwsOptions",
      id: a.id,
      data: { direct: true, mention: false, notify: false },
    } as const;
    assert.equal(
      request.safeParse({ ...cmd, data: { ...cmd.data, profile: "x:y" } })
        .success,
      false,
    );
    await engine.handle(cmd);
    await engine.handle({ ...cmd, data: { ...cmd.data, notify: true } });
    assert.equal(streams.length, 1);
    streams[0][4](sample(), "me");
    assert.equal((await state()).dwsMessages.length, 1);
    assert.ok(!JSON.stringify(engine.export()).includes("正文"));
    assert.ok(!JSON.stringify(engine.export()).includes(a.profile));
    engine.close();
    assert.ok(!readFileSync(path).includes("正文仅内存"));
    const restarted = context(path);
    restarted.engine.start();
    assert.equal(restarted.streams[0][0], a.profile);
    assert.deepEqual(restarted.streams[0][1], {
      direct: true,
      mention: false,
      notify: true,
    });
    assert.equal((await restarted.state()).dwsMessages.length, 0);
    restarted.engine.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DWS 消息读取处理 UTF-8 分块和超长行，身份不匹配时禁止启动", async () => {
  const lines: string[] = [];
  const accept = lineReader((line) => lines.push(line));
  const bytes = Buffer.from("你好\n");
  accept(bytes.subarray(0, 1));
  accept(bytes.subarray(1));
  accept(Buffer.alloc(530000));
  accept(Buffer.from("bad\n下一条\n"));
  assert.deepEqual(lines, ["你好", "下一条"]);
  const dws = new Dws(async () => ({
    success: true,
    result: [
      {
        orgEmployeeModel: {
          corpId: "other",
          userId: "user",
          openDingTalkId: "id",
        },
      },
    ],
  }));
  await assert.rejects(
    dws.listen(
      "org:user",
      auth().inbox!,
      new AbortController().signal,
      () => {},
      () => {},
    ),
    /账号与绑定不符/,
  );
});

test("DWS 消息监听失败保留其他账号，关闭时取消等待重连", async () => {
  const { engine, db, state, dws } = context();
  const a = auth(),
    b = auth();
  db.putDwsAuth(a);
  db.putDwsAuth(b);
  const listen = dws.listen;
  dws.listen = async (...args) => {
    if (args[0] === a.profile) throw Error("原始错误");
    await listen(...args);
  };
  engine.start();
  await turn();
  const s = await state();
  assert.equal(s.dwsStatus[a.id], "等待重连");
  assert.equal(s.dwsStatus[b.id], "监听中");
  assert.ok(!JSON.stringify(s).includes("原始错误"));
  engine.close();
});

test("DWS 显式复用已有订阅，状态异常不创建新订阅", () => {
  const existing = {
    event_key: mentionEvent,
    subscribe_id: "sub-1",
    status: "active",
  };
  assert.deepEqual(
    subscriptionArgs([directEvent, mentionEvent], {
      subscriptions: [existing],
    }),
    [[directEvent], [mentionEvent, "--subscribe-id", "sub-1"]],
  );
  assert.throws(() => subscriptionArgs([mentionEvent], {}));
  assert.throws(() =>
    subscriptionArgs([mentionEvent], {
      subscriptions: [{ ...existing, subscribe_id: "" }],
    }),
  );
});

test("DWS 已读同步只采用明确的零未读会话，拒绝异常响应", async () => {
  const row = {
    openConversationId: "cid",
    lastMsgCreateAt: "2026-12-17T11:10:11.112+08:00",
    unreadPoint: 0,
  };
  let data: unknown = {
    success: true,
    result: {
      conversations: [
        row,
        { ...row, openConversationId: "other", unreadPoint: 1 },
      ],
    },
  };
  const dws = new Dws(async (args) => {
    assert.deepEqual(args.slice(0, 7), [
      "chat",
      "list-all-conversations",
      "--limit",
      "100",
      "--profile",
      "org:me",
      "--jq",
    ]);
    assert.ok(!args.includes("--exclude-muted"));
    return data;
  });
  const signal = new AbortController().signal;
  assert.deepEqual(
    await dws.readThrough("org:me", signal),
    new Map([["cid", Date.parse(row.lastMsgCreateAt)]]),
  );
  for (data of [
    { success: false, result: { conversations: [row] } },
    { success: true, result: {} },
    { success: true, result: { conversations: [row, row] } },
    {
      success: true,
      result: { conversations: [{ ...row, unreadPoint: null }] },
    },
    {
      success: true,
      result: { conversations: [{ ...row, lastMsgCreateAt: "bad" }] },
    },
  ])
    await assert.rejects(dws.readThrough("org:me", signal));
});

test("DWS 已读同步按账号和会话隔离，只清除远端已覆盖的旧消息，空闲不查询已读", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { db, engine, streams, dws, state } = context();
  const a = auth(),
    b = auth();
  for (const account of [a, b]) db.putDwsAuth(account);
  const calls: string[] = [];
  dws.readThrough = async (profile) => {
    calls.push(profile);
    return new Map([["cid", profile === a.profile ? 123 : 122]]);
  };
  engine.start();
  t.after(() => engine.close());
  await turn();
  t.mock.timers.tick(60000);
  await turn();
  assert.equal(calls.length, 0);
  const send = streams[0][4];
  send(sample(), "me");
  send(
    JSON.stringify({
      ...JSON.parse(sample(mentionEvent, "2")),
      create_time: "1970-01-01T00:00:00.123Z",
      event_time: 150,
    }),
    "me",
  );
  send(
    JSON.stringify({
      ...JSON.parse(sample(directEvent, "3")),
      conversation_id: "absent",
    }),
    "me",
  );
  send(
    JSON.stringify({
      ...JSON.parse(sample(directEvent, "4")),
      event_time: 124,
    }),
    "me",
  );
  streams[1][4](sample(), "me");
  t.mock.timers.tick(30000);
  await turn();
  assert.deepEqual(calls, [a.profile, b.profile]);
  const result = await state();
  assert.deepEqual(
    result.dwsMessages.map((m) => m.read),
    [false, false, false, true, true],
  );
  assert.ok(!JSON.stringify(result.dwsMessages).includes("cid"));
  await engine.handle({ op: "readDws" });
  t.mock.timers.tick(90000);
  await turn();
  assert.equal(calls.length, 2);
});

test("DWS 已读同步失败重试，在途新增、切换范围和移除账号不受旧响应影响", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { db, engine, streams, dws, state } = context();
  const a = auth();
  db.putDwsAuth(a);
  engine.start();
  t.after(() => engine.close());
  const send = streams[0][4];
  send(sample(), "me");
  await turn();
  dws.readThrough = async () => {
    throw Error("私密错误");
  };
  t.mock.timers.tick(30000);
  await turn();
  const failed = await state();
  assert.deepEqual(failed.dwsReadFailures, [a.id]);
  assert.equal(failed.dwsMessages[0].read, false);
  assert.ok(!JSON.stringify(failed).includes("私密错误"));
  const pending: Array<{ signal: AbortSignal; finish: () => void }> = [];
  dws.readThrough = async (_, signal) =>
    new Promise((resolve) => {
      pending.push({ signal, finish: () => resolve(new Map([["cid", 500]])) });
    });
  t.mock.timers.tick(30000);
  send(sample(directEvent, "late"), "me");
  t.mock.timers.tick(30000);
  assert.equal(pending.length, 1);
  pending[0].finish();
  await turn();
  const recovered = await state();
  assert.deepEqual(recovered.dwsReadFailures, []);
  assert.deepEqual(
    recovered.dwsMessages.map((m) => m.read),
    [false, true],
  );
  t.mock.timers.tick(30000);
  await engine.handle({
    op: "dwsOptions",
    id: a.id,
    data: { direct: true, mention: false, notify: false },
  });
  assert.ok(pending[1].signal.aborted);
  pending[1].finish();
  await turn();
  assert.equal((await state()).dwsMessages[0].read, false);
  t.mock.timers.tick(30000);
  await engine.handle({ op: "removeAuth", id: a.id });
  assert.ok(pending[2].signal.aborted);
  pending[2].finish();
  await turn();
  t.mock.timers.tick(60000);
  assert.equal(pending.length, 3);
  assert.equal((await state()).dwsMessages.length, 0);
});

/** 用同一份消息 ID 模拟实时和补查两条路径，时间相对测试引擎启动点 100。 */
function recovered(message: string, time: number) {
  return {
    conversation: "cid",
    message,
    time,
    kind: "direct" as const,
    sender: "小张",
    senderId: "other",
    text: "补查正文仅内存",
  };
}

test("DWS 未读启动静默恢复、实时与补查双向去重、手动已读跨重启保留", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "hub-unread-"));
  const path = join(dir, "hub.sqlite");
  const a = auth();
  let f = context(path);
  t.after(() => {
    f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rows = [recovered("old-unique-id", 99)];
  let calls = 0;
  /** 让同一批未读连续返回，覆盖会话缓存失效或重连重放。 */
  const unread = async () => {
    calls++;
    return { messages: [...rows], versions: new Map(), failed: false };
  };
  f.dws.unread = unread;
  f.db.putDwsAuth(a);
  f.engine.start();
  await turn();
  assert.equal(calls, 1);
  assert.equal((await f.state()).dwsMessages.length, 1);
  assert.equal(f.notices.length, 0);
  f.streams[0][4](sample(directEvent, "old-unique-id"), "me");
  f.streams[0][4](sample(directEvent, "live"), "me");
  rows.push(recovered("live", 123), recovered("missed", 124));
  t.mock.timers.tick(30000);
  await turn();
  assert.equal(calls, 2);
  f.streams[0][4](sample(directEvent, "missed"), "me");
  assert.equal(f.notices.length, 2);
  const state = await f.state();
  assert.equal(state.dwsMessages.length, 3);
  assert.equal(state.dwsMessages[0].time, 124);
  assert.ok(!JSON.stringify(state).includes("old-unique-id"));
  await f.engine.handle({ op: "readDws", id: state.dwsMessages[0].id });
  f.engine.resume();
  await turn();
  assert.equal((await f.state()).dwsMessages.filter((m) => !m.read).length, 2);
  assert.equal(f.notices.length, 2);
  f.engine.close();
  const file = readFileSync(path);
  for (const text of ["old-unique-id", "补查正文仅内存", "小张"])
    assert.ok(!file.includes(text));
  f = context(path, () => 150);
  f.dws.unread = unread;
  f.engine.start();
  await turn();
  assert.deepEqual(
    (await f.state()).dwsMessages.map((m) => m.time),
    [123, 99],
  );
  assert.equal(f.notices.length, 0);
  await f.engine.handle({ op: "readDws" });
  t.mock.timers.tick(30000);
  await turn();
  assert.equal((await f.state()).dwsMessages.filter((m) => !m.read).length, 0);
  assert.equal(calls, 5);
});

test("DWS 未读无预览仍轮询，重连立即补查，唤醒合并且移除账号后忽略迟到消息", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = context();
  t.after(() => f.engine.close());
  const a = auth();
  f.db.putDwsAuth(a);
  let disconnect!: () => void;
  f.dws.listen = async (...args) => {
    args[3]("me");
    await new Promise<void>((resolve) => {
      disconnect = resolve;
      args[2].addEventListener("abort", () => resolve());
    });
  };
  let calls = 0;
  f.dws.unread = async () => {
    calls++;
    if (calls === 1) throw Error("hidden");
    return {
      messages: calls > 2 ? [recovered("gap", 150)] : [],
      versions: new Map(),
      failed: false,
    };
  };
  f.engine.start();
  await turn();
  assert.deepEqual((await f.state()).dwsReadFailures, [a.id]);
  t.mock.timers.tick(30000);
  await turn();
  assert.deepEqual((await f.state()).dwsReadFailures, []);
  t.mock.timers.tick(5000);
  disconnect();
  await turn();
  assert.equal((await f.state()).dwsStatus[a.id], "等待重连");
  t.mock.timers.tick(25000);
  await turn();
  assert.equal(calls, 3);
  t.mock.timers.tick(5000);
  await turn();
  assert.equal(calls, 4);
  assert.equal((await f.state()).dwsStatus[a.id], "监听中");
  assert.equal(f.notices.length, 1);
  let release!: () => void;
  f.dws.unread = async () => {
    calls++;
    await new Promise<void>((resolve) => (release = resolve));
    return {
      messages: [recovered("late", 160)],
      versions: new Map(),
      failed: false,
    };
  };
  f.engine.resume();
  f.engine.resume();
  await turn();
  assert.equal(calls, 5);
  await f.engine.handle({ op: "removeAuth", id: a.id });
  release();
  await turn();
  assert.equal((await f.state()).dwsMessages.length, 0);
  assert.equal(f.notices.length, 1);
});

test("DWS 未读按未读尾部和群内 @我 交集补查，排除本人、旧提及及普通群，版本不变不再拉正文", async () => {
  const time = Date.parse("2026-12-17T19:47:52.489+08:00");
  const rows = ["direct", "group", "ordinary"].map((openConversationId, i) => ({
    openConversationId,
    lastMsgCreateAt: time,
    unreadPoint: i ? 1 : 2,
    singleChat: i === 0,
  }));
  const reads: string[] = [];
  const dws = new Dws(async (args) => {
    assert.ok(args.includes("org:me"));
    assert.ok(args.includes("--jq"));
    if (args.includes("list-unread-conversations"))
      return { success: true, result: { conversations: rows } };
    if (args.includes("list-mentions"))
      return {
        success: true,
        hits: ["old", "recent"].map((messageId) => ({
          openConversationId: "group",
          messageId,
        })),
      };
    const cid = args[args.indexOf("--conversation-id") + 1];
    reads.push(cid);
    const m = {
      openConversationId: cid,
      messageId: "recent",
      senderOpenDingTalkId: "other",
      sender: "同事",
      createTime: "2026-12-17 19:47:52",
      text: "未读",
    };
    if (cid === "group") assert.ok(args.at(-1)?.includes("index($id)"));
    return {
      success: true,
      messages:
        cid === "group"
          ? [m]
          : [m, { ...m, messageId: "mine", senderOpenDingTalkId: "me" }],
    };
  });
  const signal = new AbortController().signal;
  const result = await dws.unread(
    "org:me",
    auth().inbox!,
    signal,
    new Map(),
    "me",
  );
  assert.equal(result.failed, false);
  assert.deepEqual(
    result.messages.map((m) => [m.kind, m.message]),
    [
      ["direct", "recent"],
      ["mention", "recent"],
    ],
  );
  assert.equal(result.messages[0].time, time);
  await dws.unread("org:me", auth().inbox!, signal, result.versions, "me");
  assert.deepEqual(reads, ["direct", "group"]);
  rows[0].lastMsgCreateAt += 3000;
  const bad = await dws.unread(
    "org:me",
    { direct: true, mention: false, notify: false },
    signal,
    result.versions,
    "me",
  );
  assert.equal(bad.failed, true);
  assert.equal(bad.versions.size, 0);
  assert.equal(bad.messages.length, 0);
});

test("DWS 未读跨重启摘要在 v3 升级前备份且移除账号会清除", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-receipts-"));
  try {
    const path = join(dir, "hub.sqlite");
    const a = auth();
    const base = new Store(path);
    base.putDwsAuth(a);
    base.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE dws_receipts");
    old.close();
    const db = new Store(path);
    assert.deepEqual(db.dwsAuth(a.id), a);
    assert.equal(db.rememberMessage(a.id, "digest"), "new");
    db.acknowledgeMessage(a.id, "digest");
    assert.equal(db.rememberMessage(a.id, "digest"), "read");
    db.deleteAuth(a.id);
    db.close();
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(
      check.prepare("SELECT count(*) AS n FROM dws_receipts").get()?.n,
      0,
    );
    check.close();
    new Store(path).close();
    assert.equal(
      readdirSync(dir).filter((name) => name.includes(".backup-")).length,
      1,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("0.2 钉钉按可见分类批量已读，不影响新消息与隐藏的私聊", async () => {
  const { db, engine, streams, state } = context();
  const a = auth();
  db.putDwsAuth(a);
  engine.start();
  const send = streams[0][4];
  send(sample(directEvent, "a"), "me");
  send(sample(mentionEvent, "b"), "me");
  const ids = (await state()).dwsMessages
    .filter((m) => m.kind === "mention")
    .map((m) => m.id);
  send(sample(mentionEvent, "c"), "me");
  await engine.handle({ op: "readDws", ids });
  assert.equal((await state()).dwsMessages.filter((m) => !m.read).length, 2);
  engine.close();
});

/** 只组合桌面提交的临时身份和连续原文，不传任意消息元数据。 */
function draftFromInbox(dws: { id: string; text: string }[]): DemandChange {
  return {
    op: "demandPreview",
    canvas: randomUUID(),
    revision: 0,
    requestId: randomUUID(),
    action: { kind: "新建", goal: "修复收件箱", scope: "", dws },
  };
}
test("07a 取消、改写或撤权不落正文，跨账号同号、截断提示、连续摘录、并发与重启后的来源状态", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-inbox-excerpts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "engine.sqlite");
  const f = context(path),
    a = auth(),
    b = { ...auth(), name: "组织二" };
  for (const x of [a, b]) f.db.putDwsAuth(x);
  f.engine.start();
  const send = f.streams[0][4];
  const body = "只保存这里" + "不应出现在任何持久化位置".repeat(46);
  const line = {
    ...JSON.parse(sample(directEvent, "source-id-canary")),
    content: body,
    conversation_title: "仅核对用的会话名称",
  };
  send(JSON.stringify(line), "me");
  f.streams[1][4](JSON.stringify({ ...line, content: "来自第二个账号" }), "me");
  const state = await f.state();
  assert.equal(state.dwsMessages.length, 2);
  const msg = state.dwsMessages.find((m) => m.authId === a.id)!,
    other = state.dwsMessages.find((m) => m.authId === b.id)!;
  assert(msg.truncated);
  assert.equal(Array.from(msg.preview).length, 160);
  const picks = [
    { id: msg.id, text: "只保存这里" },
    { id: other.id, text: "第二个账号" },
  ];
  await f.engine.handle({ op: "readDws", id: msg.id });
  send(JSON.stringify(line), "me");
  assert.equal(f.notices.length, 2);
  assert.equal((await f.state()).dwsMessages.length, 2);
  const req = draftFromInbox(picks);
  await assert.rejects(f.engine.handle(req), /桌面/);
  await assert.rejects(
    f.engine.handle(
      draftFromInbox([{ ...picks[0], text: "伪造正文" }]),
      "desktop",
    ),
    /摘录与预览/,
  );
  await assert.rejects(
    f.engine.handle(draftFromInbox([picks[0], picks[0]]), "desktop"),
    /重复/,
  );
  const canceled = (await f.engine.handle(req, "desktop")) as DemandPreview;
  assert.equal(canceled.excerpts?.[1].text, "第二个账号");
  assert.match(canceled.excerpts![0].label, /仅核对用的会话名称.*截断/);
  await f.engine.handle(
    { ...req, op: "demandDecide", ticket: canceled.ticket, accept: false },
    "desktop",
  );
  assert.deepEqual(await f.engine.handle({ op: "demandIndex" }), []);
  const fresh = draftFromInbox(picks);
  const card = (await f.engine.handle(fresh, "desktop")) as DemandPreview;
  const rival = draftFromInbox([...picks].reverse());
  const duplicate = (await f.engine.handle(rival, "desktop")) as DemandPreview;
  const save = {
    ...fresh,
    op: "demandDecide" as const,
    ticket: card.ticket,
    accept: true,
  };
  await assert.rejects(f.engine.handle(save), /桌面/);
  const [left, right] = await Promise.all([
    f.engine.handle(save, "desktop"),
    f.engine.handle(save, "desktop"),
  ]);
  assert.deepEqual(left, right);
  await assert.rejects(
    f.engine.handle(
      { ...rival, op: "demandDecide", ticket: duplicate.ticket, accept: true },
      "desktop",
    ),
    /同一批/,
  );
  const query = { op: "demandDocument" as const, canvas: fresh.canvas };
  const doc = (await f.engine.handle(query)) as DemandDocument;
  assert.equal(doc.phase, "草稿");
  assert.equal(doc.availableMessages?.length, 2);
  assert.equal(doc.annotations[0].text, "只保存这里\n\n第二个账号");
  assert.equal(doc.annotations[0].dws?.[0].truncated, true);
  const newText = "追加一项说明";
  send(JSON.stringify({ ...line, message_id: "new", content: newText }), "me");
  const extra = (await f.state()).dwsMessages.find(
    (m) => m.preview === newText,
  )!;
  const add: DemandChange = {
    op: "demandPreview",
    requestId: randomUUID(),
    canvas: fresh.canvas,
    revision: 1,
    action: {
      kind: "批注",
      category: "补充",
      node: fresh.canvas,
      at: 1,
      text: newText,
      dws: [{ id: extra.id, text: newText }],
    },
  };
  const preview = (await f.engine.handle(add, "desktop")) as DemandPreview;
  await f.engine.handle(
    { ...add, op: "demandDecide", ticket: preview.ticket, accept: true },
    "desktop",
  );
  const twice = {
    ...add,
    revision: 2,
    requestId: randomUUID(),
    action: { ...add.action, at: 2 },
  } as DemandChange;
  await assert.rejects(f.engine.handle(twice, "desktop"), /已在该节点/);
  const current = (await f.engine.handle(query)) as DemandDocument;
  assert.equal(current.annotations.length, 2);
  const late = draftFromInbox([{ id: extra.id, text: newText }]);
  const pending = (await f.engine.handle(late, "desktop")) as DemandPreview;
  await f.engine.handle({
    op: "dwsOptions",
    id: a.id,
    data: { ...a.inbox!, direct: false },
  });
  await assert.rejects(
    f.engine.handle(
      { ...late, op: "demandDecide", ticket: pending.ticket, accept: true },
      "desktop",
    ),
    /原消息不可用/,
  );
  assert.equal(f.db.records("demand").length, 1);
  assert.equal(f.db.records("demandTurn").length, 0);
  f.engine.close();
  const bytes = readFileSync(path);
  for (const forbidden of [
    "不应出现在任何持久化位置",
    "仅核对用的会话名称",
    "source-id-canary",
    "来自第二个账号",
  ])
    assert(!bytes.includes(forbidden));
  const again = context(path);
  t.after(() => again.engine.close());
  again.engine.start();
  const copy = (await again.engine.handle(query)) as DemandDocument;
  assert.deepEqual(copy.availableMessages, []);
  assert.equal(copy.annotations[1].text, newText);
});
test("07a 手动补查分账号、限制半小时，不通知、不转发、不更新日常版本，撤权拒收迟到结果", async (t) => {
  const now = Date.now();
  const f = context(":memory:", () => now),
    a = auth(),
    b = auth();
  t.after(() => f.engine.close());
  for (const x of [a, b]) f.db.putDwsAuth(x);
  f.engine.start();
  await turn();
  const cmd = { op: "dwsHistory" as const, id: a.id };
  await assert.rejects(f.engine.handle(cmd), /桌面/);
  await assert.rejects(
    f.engine.handle({ ...cmd, end: now + 60000 }, "desktop"),
    /有效/,
  );
  f.dws.history = async (profile, _options, start, end) => {
    assert.equal(profile, a.profile);
    assert.equal(end - start, 1800000);
    return {
      denied: false,
      reason: "部分搜索页未返回",
      messages: [recovered("m", end - 1000), recovered("bad", start - 1000)],
    };
  };
  const result = (await f.engine.handle(cmd, "desktop")) as DwsHistory;
  assert.equal(result.added, 1);
  assert.equal(result.state, "存在缺口");
  assert(!(await f.state()).dwsHistory?.[b.id]);
  assert((await f.state()).dwsMessages[0].read);
  assert.equal(f.notices.length, 0);
  assert.equal(
    ((await f.engine.handle(cmd, "desktop")) as DwsHistory).added,
    0,
  );
  f.streams[0][4](sample(), "me");
  assert.equal((await f.state()).dwsMessages.length, 1);
  f.dws.history = async () => {
    throw new Problem("DWS 权限不足 原始内容");
  };
  assert.equal(
    ((await f.engine.handle(cmd, "desktop")) as DwsHistory).state,
    "待授权",
  );
  assert(!JSON.stringify((await f.state()).dwsHistory).includes("原始内容"));
  let resolve!: () => void;
  f.dws.history = async () => {
    await new Promise<void>((r) => (resolve = r));
    return { messages: [], denied: false, reason: "" };
  };
  const late = f.engine.handle(cmd, "desktop");
  await assert.rejects(f.engine.handle(cmd, "desktop"), /正在补查/);
  await f.engine.handle({ op: "removeAuth", id: a.id });
  resolve();
  await assert.rejects(late, /已取消/);
  assert.deepEqual((await f.state()).dwsMessages, []);
});
test("07a 历史命令逐个限定私聊，排除本人、群发、串会话和越界结果，未验证身份不查目录", async () => {
  const start = Date.parse("2026-12-17T10:00:00Z");
  const rows: string[][] = [];
  const cli = new Dws(async (args) => {
    rows.push(args);
    if (args.includes("get-self"))
      return {
        success: true,
        result: [
          {
            orgEmployeeModel: {
              corpId: "org",
              userId: "user",
              openDingTalkId: "self",
            },
          },
        ],
      };
    if (args.includes("+recent-conversations"))
      return {
        complete: true,
        conversations: [
          { type: "direct", conversationId: "one" },
          { type: "group", conversationId: "many" },
        ],
      };
    const item = {
      messageId: "m",
      senderId: "other",
      conversationId: args.includes("--at-me") ? "many" : "one",
      text: "历史预览",
      createTime: "2026-12-17T10:15:00Z",
    };
    return {
      complete: true,
      messages: [
        item,
        { ...item, senderId: "self" },
        { ...item, senderId: "user" },
        { ...item, conversationId: "private-other" },
        { ...item, createTime: "2026-12-17T10:30:00Z" },
        ...(args.includes("--at-me") ? [{ ...item, atAll: true }] : []),
      ],
    };
  });
  const signal = new AbortController().signal;
  await assert.rejects(
    cli.history("org:wrong", auth().inbox!, start, start + 1800000, signal),
    /绑定不符/,
  );
  assert.equal(rows.length, 1);
  const result = await cli.history(
    "org:user",
    auth().inbox!,
    start,
    start + 1800000,
    signal,
  );
  assert.deepEqual(
    result.messages.map((m) => m.kind),
    ["mention", "direct"],
  );
  assert.match(result.reason, /会话无法核实/);
  assert(rows.at(-1)?.includes("--chat-id") && rows.at(-1)?.includes("one"));
  assert(rows.every((a) => a.includes("--profile") && !a.includes("send")));
});

test("07a 手动历史满额时保留跨账号未读，仅替换已读并明确提示缺口", async (t) => {
  const now = Date.now();
  const f = context(":memory:", () => now),
    a = auth(),
    b = auth();
  t.after(() => f.engine.close());
  for (const x of [a, b]) f.db.putDwsAuth(x);
  f.engine.start();
  await turn();
  for (let i = 0; i < 100; i++)
    f.streams[1][4](sample(directEvent, "m" + i), "me");
  const cmd = { op: "dwsHistory" as const, id: a.id };
  f.dws.history = async (_p, _o, _s, end) => ({
    messages: [recovered("a", end - 2000), recovered("b", end - 1000)],
    denied: false,
    reason: "",
  });
  const full = (await f.engine.handle(cmd, "desktop")) as DwsHistory;
  assert.equal(full.added, 0);
  assert.match(full.reason!, /预览已满/);
  await f.engine.handle({
    op: "readDws",
    id: (await f.state()).dwsMessages.at(-1)!.id,
  });
  const partial = (await f.engine.handle(cmd, "desktop")) as DwsHistory;
  assert.equal(partial.state, "存在缺口");
  assert.equal(partial.added, 1);
  const rows = (await f.state()).dwsMessages;
  assert.equal(rows.length, 100);
  assert.equal(rows.filter((m) => !m.read && m.authId === b.id).length, 99);
  assert.equal(rows.find((m) => m.historical)?.time, partial.end - 1000);
});
