import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setImmediate as turn } from "node:timers/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { Engine } from "../apps/engine/src/engine";
import { Dws, directEvent, mentionEvent } from "../apps/engine/src/dws";
import { Store } from "../apps/engine/src/store";
import { BotApi, type BotFetch } from "../apps/engine/src/telegram-api";
import {
  type Snapshot,
  type Replies,
  type DwsAuth,
  request,
} from "../packages/protocol/src";
import { describeAction } from "../apps/desktop/src/main/recent";

const token = "1234567:" + randomUUID();
const owner = 5441;
const profile = "example:test";
const auth: DwsAuth = {
  id: randomUUID(),
  profile,
  user: "测试",
  org: "测试组织",
  authenticated: true,
  refreshable: true,
  expires: Date.now() + 200000,
  refreshUntil: Date.now() + 900000,
  tested: Date.now(),
  name: "演示账号",
  inbox: { direct: true, mention: true, notify: false },
};
/** 私聊消息。群聊、错误身份由各测试显式覆盖。 */
function message(text: string, reply?: number, user = owner) {
  return {
    message: {
      from: { id: user, is_bot: false },
      chat: { type: "private", id: user },
      date: Math.floor(Date.now() / 1000),
      text,
      reply_to_message: reply ? { message_id: reply } : undefined,
    },
  };
}
/** 模拟按钮回调，同一确认按钮可以被不同用户或重复触发。 */
function click(data: string, id: number, user = owner) {
  return {
    callback_query: {
      id: randomUUID(),
      data,
      from: { id: user, is_bot: false },
      message: { message_id: id, chat: { type: "private", id: user } },
    },
  };
}
/** 调度器、凭据、DWS 和 Bot API 全部隔离，避免接触实际聊天或系统钥匙串。 */
function fixture(path = ":memory:", vault = new Map<string, string>()) {
  const db = new Store(path);
  let clock = Date.now(),
    seq = 0,
    webhook = "",
    bad = false;
  let pending: object[] = [];
  let resume: (events: object[]) => void;
  const sent: {
    text: string;
    reply_markup?: { inline_keyboard: { callback_data: string }[][] };
  }[] = [];
  const answers: string[] = [];
  const edits: string[] = [];
  const marked: number[] = [];
  const fetcher: BotFetch = async (url, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.ok(url.startsWith("https://api.telegram.org/bot" + token + "/"));
    const body = JSON.parse(String(init.body));
    const method = url.split("/").pop();
    let result: unknown;
    if (method === "getMe")
      result = { id: 1234567, is_bot: true, username: "test_bot" };
    else if (method === "getWebhookInfo") result = { url: webhook };
    else if (method === "getUpdates") {
      if (body.timeout === 0) result = pending;
      else
        result = await new Promise<object[]>((resolve, reject) => {
          resume = resolve;
          init.signal!.addEventListener("abort", () => reject(Error("stop")), {
            once: true,
          });
        });
    } else if (method === "sendMessage") {
      if (bad) throw Error(url);
      assert.equal(body.chat_id, owner);
      assert.equal(body.protect_content, true);
      sent.push(body);
      result = { message_id: sent.length, chat: { id: owner } };
    } else if (method === "answerCallbackQuery") {
      answers.push(body.text);
      result = true;
    } else if (method === "editMessageReplyMarkup") {
      marked.push(body.message_id);
      result = true;
    } else if (method === "editMessageText") {
      edits.push(body.text);
      result = true;
    } else throw Error("unknown method");
    return Response.json({ ok: true, result });
  };
  const writes: { args: string[]; body: string }[] = [];
  const dws = new Dws(
    async () => ({
      success: true,
      result: [
        {
          orgEmployeeModel: {
            corpId: "example",
            userId: "test",
            openDingTalkId: "self",
          },
        },
      ],
    }),
    async (args, body) => {
      writes.push({ args, body });
      return {
        success: true,
        result: {
          messageId: "outgoing",
          conversationId: "original",
          deliveryStatus: args.includes("--wait-delivery")
            ? "delivered"
            : undefined,
        },
      };
    },
  );
  let stream: Parameters<Dws["listen"]>[4];
  dws.unread = async () => ({
    messages: [],
    versions: new Map(),
    failed: false,
  });
  dws.readThrough = async () => new Map();
  dws.listen = async (...args) => {
    stream = args[4];
    args[3]("self");
    await new Promise<void>((done) =>
      args[2].addEventListener("abort", () => done(), { once: true }),
    );
  };
  const engine = new Engine(
    db,
    {
      seal: async () => "",
      unlock: async () => "",
      notify: () => {},
      refresh: () => {},
      open: () => {},
      telegramVault: async (action, id, value) => {
        if (action === "seal") {
          vault.set(id, value);
          return "sealed-" + id;
        }
        assert.equal(value, "sealed-" + id);
        return vault.get(id)!;
      },
    },
    () => clock,
    dws,
    fetcher,
  );
  if (!db.dwsAuths().length) db.putDwsAuth(auth);
  engine.start();
  /** 在当前长轮询注入一批有序更新。 */
  async function emit(...events: object[]) {
    resume(events.map((e) => ({ ...e, update_id: ++seq })));
    await turn();
  }
  /** 从 DWS 事件入口开始验证，保留原会话与消息标识。 */
  function forward(type = directEvent, mid = "ref") {
    stream(
      JSON.stringify({
        type,
        conversation_id: "original",
        message_id: mid,
        sender_open_dingtalk_id: "sender-id",
        sender: "小明",
        content: "内部预览",
      }),
      "self",
    );
  }
  /** 读取实际 IPC 快照投影。 */
  async function state() {
    return (await engine.handle({ op: "state" })) as Snapshot;
  }
  /** 只允许持有最新命令的本人私聊配对。 */
  async function prepare() {
    return (await engine.handle({
      op: "telegramPrepare",
      token,
    })) as Replies["telegramPrepare"];
  }
  /** 配对前先模拟用户向专属私聊提交命令。 */
  async function bind() {
    const { code } = await prepare();
    pending = [{ update_id: ++seq, ...message("/start " + code) }];
    await engine.handle({ op: "telegramBind", token, code });
    await turn();
    return (await state()).telegram!.id;
  }
  /** 显式授权单个来源。 */
  async function allow(bot: string, reply = true) {
    await engine.handle({
      op: "telegramRoute",
      id: auth.id,
      data: { bot, direct: true, mention: true, reply },
    });
  }
  return {
    dws,
    now: () => clock,
    setWebhook: (url: string) => (webhook = url),
    offline: () => (bad = true),
    advance: () => (clock += 610000),
    queue: (e: object) => (pending = [{ update_id: ++seq, ...e }]),
    vault,
    db,
    engine,
    sent,
    edits,
    answers,
    marked,
    writes,
    forward,
    emit,
    state,
    prepare,
    bind,
    allow,
  };
}

test("Telegram 拒绝 Webhook、伪造口令、群聊、过期及未验证的绑定", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  assert.equal(
    request.safeParse({ op: "telegramPrepare", token: token + "/getMe" })
      .success,
    false,
  );
  f.setWebhook("https://other.invalid");
  await assert.rejects(f.prepare(), /Webhook/);
  f.setWebhook("");
  const { code } = await f.prepare();
  const cmd = { op: "telegramBind" as const, token, code };
  await assert.rejects(
    f.engine.handle({ ...cmd, token: "1234567:" + randomUUID() }),
    /失效/,
  );
  const m = message("/start " + code);
  m.message.chat.type = "group";
  f.queue(m);
  await assert.rejects(f.engine.handle(cmd), /尚未/);
  f.advance();
  await assert.rejects(f.engine.handle(cmd), /失效/);
  assert.equal(f.db.telegram(), undefined);
  assert.equal(f.sent.length, 0);
});
test("Telegram 绑定与转发授权可恢复，默认关闭，移除清权，导出及摘要不泄露", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-tg-"));
  const path = join(dir, "data");
  let f = fixture(path);
  t.after(() => {
    f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = await f.bind();
  f.forward();
  await turn();
  assert.equal(f.sent.length, 0);
  await f.allow(id, false);
  const serialized = JSON.stringify([
    await f.state(),
    f.db.telegram(),
    f.engine.export(),
    describeAction({ op: "telegramPrepare", token }, null, true),
  ]);
  assert.ok(!serialized.includes(token));
  assert.ok(!JSON.stringify(f.engine.export()).includes(id));
  assert.ok(!JSON.stringify(await f.state()).includes("sealed-"));
  f.engine.close();
  f = fixture(path, f.vault);
  await turn();
  assert.equal((await f.state()).telegram?.owner, owner);
  f.forward();
  await turn();
  assert.equal(f.sent.length, 0, "重启前处理过的事件不应再次转发");
  f.forward(directEvent, "after-restart");
  await turn();
  assert.match(f.sent[0].text, /仅转发/);
  await f.emit(message("不应转发", 1));
  assert.equal(f.writes.length, 0);
  await f.engine.handle({ op: "telegramRemove", id });
  assert.equal(f.db.telegram(), undefined);
  assert.equal(f.db.dwsAuth(auth.id).relay, undefined);
  f.forward(directEvent, "new");
  await turn();
  assert.equal(f.sent.length, 2);
});
test("Telegram 未读补查只转发运行期间授权后漏掉的新消息一次", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const start = f.now();
  const bot = await f.bind();
  await turn();
  f.advance();
  await f.allow(bot);
  f.dws.unread = async () => ({
    failed: false,
    versions: new Map(),
    messages: [start - 1, start + 1, f.now() + 1].map((time, i) => ({
      time,
      kind: "direct" as const,
      conversation: "original",
      message: "lost-" + i,
      sender: "模拟",
      senderId: "sender-id",
      text: "消息" + i,
    })),
  });
  f.engine.resume();
  await turn();
  assert.equal((await f.state()).dwsMessages.length, 3);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /消息2/);
  f.forward(directEvent, "lost-2");
  f.engine.resume();
  await turn();
  assert.equal((await f.state()).dwsMessages.length, 3);
  assert.equal(f.sent.length, 1);
});
for (const kind of [directEvent, mentionEvent])
  test("Telegram 本人确认才引用回复且不重放 " + kind, async (t) => {
    const f = fixture();
    t.after(() => f.engine.close());
    await f.allow(await f.bind());
    f.forward(kind);
    f.forward(kind);
    await turn();
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /内部预览/);
    await f.emit(message("伪造", 1, 777), message("我来处理", 1));
    assert.equal(f.sent.length, 2);
    assert.equal(f.writes.length, 0);
    assert.match(f.sent[1].text, kind === directEvent ? /原私聊/ : /全群可见/);
    const button = f.sent[1].reply_markup!.inline_keyboard[0][0].callback_data;
    await f.emit(click(button, 2, 777), click(button, 42));
    assert.equal(f.writes.length, 0);
    await f.emit(click(button, 2), click(button, 2));
    assert.equal(f.writes.length, 1);
    const { args, body } = f.writes[0];
    assert.equal(body, "我来处理");
    assert.ok(!args.includes(body));
    assert.ok(
      args.includes("ref") && args.includes(profile) && args.includes("--yes"),
    );
    assert.equal(args.includes("--wait-delivery"), kind === mentionEvent);
    assert.ok(
      args.includes(kind === directEvent ? "--open-dingtalk-id" : "--group"),
    );
    assert.ok(args.includes(kind === directEvent ? "sender-id" : "original"));
    assert.equal((await f.state()).dwsMessages[0].read, kind === mentionEvent);
    assert.match(
      f.edits[0],
      kind === mentionEvent ? /已确认发送/ : /已提交钉钉私聊/,
    );
  });
test("Telegram 取消、过期、撤销权限及 Hub 已读均不发钉钉", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  await f.allow(await f.bind());
  f.forward();
  await turn();
  await f.emit(click("read", 1), message("取消示例", 1));
  assert.equal((await f.state()).dwsMessages[0].read, true);
  assert.deepEqual(f.marked, [1]);
  await f.emit(
    click(f.sent[1].reply_markup!.inline_keyboard[0][1].callback_data, 2),
    message("超时示例", 1),
  );
  f.advance();
  await f.emit(
    click(f.sent[2].reply_markup!.inline_keyboard[0][0].callback_data, 3),
    message("撤销示例", 1),
  );
  await f.engine.handle({
    op: "dwsOptions",
    id: auth.id,
    data: { direct: false, mention: false, notify: false },
  });
  await f.emit(
    click(f.sent[3].reply_markup!.inline_keyboard[0][0].callback_data, 4),
  );
  assert.equal(f.writes.length, 0);
  assert.equal(f.db.dwsAuth(auth.id).relay?.reply, false);
});
test("Telegram 本地已读会更新原卡片，移除来源后失效，不能向其他账号转发", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const bot = await f.bind();
  await assert.rejects(
    f.engine.handle({
      op: "telegramRoute",
      id: auth.id,
      data: { bot: randomUUID(), direct: true, mention: false, reply: false },
    }),
    /先绑定/,
  );
  await f.allow(bot);
  f.forward();
  await turn();
  await f.engine.handle({ op: "readDws" });
  await turn();
  assert.deepEqual(f.marked, [1]);
  await f.engine.handle({ op: "removeAuth", id: auth.id });
  await f.emit(message("无效引用", 1));
  assert.equal(f.writes.length, 0);
  assert.match(f.sent[1].text, /请引用/);
});
test("Telegram 请求异常不回显令牌，未确认的钉钉回执不得标记成功", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const id = await f.bind();
  f.offline();
  await assert.rejects(
    f.engine.handle({ op: "telegramTest", id }),
    (e) =>
      e instanceof Error &&
      !e.message.includes(token) &&
      /网络/.test(e.message),
  );
  const api = new BotApi(
    token,
    async () => new Response("", { status: 409 }),
    new AbortController().signal,
  );
  await assert.rejects(api.receive(1), /其他接收端/);
  const dws = new Dws(
    async () => ({
      success: true,
      result: [
        {
          orgEmployeeModel: {
            corpId: "example",
            userId: "test",
            openDingTalkId: "self",
          },
        },
      ],
    }),
    async () => ({
      success: true,
      result: {
        messageId: "m",
        conversationId: "c",
        deliveryStatus: "unknown",
      },
    }),
  );
  const target = {
    profile,
    message: "m",
    conversation: "c",
    sender: "s",
    kind: "direct" as const,
  };
  assert.equal(
    await dws.reply(target, "text", randomUUID(), new AbortController().signal),
    "unknown",
  );
  await assert.rejects(
    dws.reply(
      { ...target, profile: "example:another" },
      "text",
      randomUUID(),
      new AbortController().signal,
    ),
    /账号已变化/,
  );
});
