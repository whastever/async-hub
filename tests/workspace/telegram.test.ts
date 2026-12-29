import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import {
  setImmediate as turn,
  setTimeout as delay,
} from "node:timers/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { Engine } from "../../apps/engine/src/engine";
import { Dws, directEvent, mentionEvent } from "../../apps/engine/src/connections/dws";
import { Store } from "../../apps/engine/src/store";
import { BotApi, type BotFetch } from "../../apps/engine/src/connections/telegram-api";
import {
  type Snapshot,
  type Replies,
  type DwsAuth,
  type ChatChoice,
  request,
} from "../../packages/protocol/src";
import { describeAction } from "../../apps/desktop/src/main/app/recent";

const token = "1234567:" + randomUUID();
const secondToken = "7654321:" + randomUUID();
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
/** 每个模拟机器人独立分配消息号、更新序号，刻意让不同私聊中的编号重叠。 */
function simulatedBot(credential: string, recipient: number, username: string) {
  let polling: AbortSignal | undefined;
  let seq = 0,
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
    assert.ok(
      url.startsWith("https://api.telegram.org/bot" + credential + "/"),
    );
    const body = JSON.parse(String(init.body));
    const method = url.split("/").pop();
    let result: unknown;
    if (method === "getMe")
      result = { id: Number(credential.split(":")[0]), is_bot: true, username };
    else if (method === "getWebhookInfo") result = { url: webhook };
    else if (method === "getUpdates") {
      if (body.timeout === 0) result = pending;
      else
        result = await new Promise<object[]>((resolve, reject) => {
          polling = init.signal!;
          resume = resolve;
          init.signal!.addEventListener("abort", () => reject(Error("stop")), {
            once: true,
          });
        });
    } else if (method === "sendMessage") {
      if (bad) throw Error(url);
      assert.equal(body.chat_id, recipient);
      assert.equal(body.protect_content, true);
      sent.push(body);
      result = { message_id: sent.length, chat: { id: recipient } };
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

  /** 在当前长轮询注入一批有序更新。 */
  async function emit(...events: object[]) {
    resume(events.map((e) => ({ update_id: ++seq, ...e })));
    await turn();
  }
  return {
    credential,
    recipient,
    fetcher,
    emit,
    sent,
    edits,
    answers,
    marked,
    polling: () => !!polling && !polling.aborted,
    setWebhook: (url: string) => (webhook = url),
    offline: () => (bad = true),
    queue: (e: object) => (pending = [{ update_id: ++seq, ...e }]),
  };
}

/** 调度器、凭据、DWS 和 Bot API 全部隔离，避免接触实际聊天或系统钥匙串。 */
function fixture(path = ":memory:", vault = new Map<string, string>()) {
  const db = new Store(path);
  let clock = Date.now();
  const primary = simulatedBot(token, owner, "test_bot");
  const second = simulatedBot(secondToken, owner + 1, "other_bot");
  const fetcher: BotFetch = (url, init) => {
    const bot = url.startsWith("https://api.telegram.org/bot" + token + "/")
      ? primary
      : second;
    return bot.fetcher(url, init);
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
  async function prepare(bot = primary) {
    return (await engine.handle({
      op: "telegramPrepare",
      token: bot.credential,
    })) as Replies["telegramPrepare"];
  }
  /** 配对前先模拟用户向专属私聊提交命令。 */
  async function bind(bot = primary, name?: string) {
    const { code } = await prepare(bot);
    bot.queue(message("/start " + code, undefined, bot.recipient));
    const { id } = (await engine.handle({
      op: "telegramBind",
      token: bot.credential,
      code,
      name,
    })) as Replies["telegramBind"];
    await turn();
    return id;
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
    ...primary,
    second,
    now: () => clock,
    advance: () => (clock += 610000),
    vault,
    db,
    engine,
    writes,
    forward,
    state,
    prepare,
    bind,
    allow,
  };
}

/** 只替换模型 HTTP 入口，配对、私聊身份校验、上下文和对话落库都经过真实引擎。 */
async function chatFixture(t: TestContext, f: ReturnType<typeof fixture>) {
  const seen: {
    messages: { role: string; content: string }[];
    model: string;
  }[] = [];
  const signals: AbortSignal[] = [];
  let response: string | null = "模型回答";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://example.test/v1/chat/completions");
    seen.push(JSON.parse(String(init.body)));
    signals.push(init.signal!);
    if (response === null)
      return new Promise<Response>((_, reject) =>
        init.signal!.addEventListener(
          "abort",
          () => reject(Error("cancelled")),
          { once: true },
        ),
      );
    if (!response) throw Error("模拟私有网关错误");
    return Response.json({
      choices: [{ message: { content: response }, finish_reason: "stop" }],
    });
  });
  const config = {
    host: "https://example.test/v1",
    protocol: "chat" as const,
    models: ["chat-A", "chat-B"],
    enabled: true,
    name: "测试模型",
  };
  const providerId = (await f.engine.handle({
    op: "chatSaveProvider",
    data: config,
  })) as string;
  const choice: ChatChoice = {
    providerId,
    model: "chat-A",
    mode: "chat",
    effort: "auto",
    host: config.host,
    protocol: config.protocol,
  };
  const id = await f.bind();
  const enable = { op: "telegramChat" as const, id, choice };
  await f.engine.handle(enable);
  return {
    id,
    enable,
    choice,
    config,
    signals,
    seen,
    respond: (text: string | null) => {
      response = text;
    },
  };
}

test("Telegram 对话只接收已授权的本人私聊，引用、命令、旧消息和其他机器人不调用模型", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const c = await chatFixture(t, f);
  await f.allow(c.id);
  await f.bind(f.second);
  assert.deepEqual(
    (await f.state()).telegramBots.map((b) => [b.botId, b.chatEnabled]),
    [
      [1234567, true],
      [7654321, false],
    ],
  );
  const group = message("群聊内容");
  group.message.chat.type = "group";
  const old = message("开启前积压");
  old.message.date -= 30;
  await f.emit(
    old,
    group,
    message("伪造", undefined, 777),
    message("/start 模拟口令"),
    message("失效引用", 987),
  );
  await f.second.emit(message("另一私聊", undefined, f.second.recipient));
  assert.equal(c.seen.length, 0);
  f.forward();
  await turn();
  const id = f.sent.length;
  await f.emit(message("同意", id));
  const key = f.sent.at(-1)!.reply_markup!.inline_keyboard[0][0].callback_data;
  assert.equal(f.writes.length, 0);
  await f.emit(click(key, id + 1));
  assert.equal(f.writes.length, 1);
  assert.equal(c.seen.length, 0);
  await f.emit(message("私聊第一问"));
  assert.equal(f.sent.at(-1)!.text, "模型回答");
  await f.engine.handle({
    op: "chatDefault",
    id: c.choice.providerId,
    model: "chat-B",
  });
  await f.emit(message("继续追问"));
  assert.equal(c.seen[1].model, "chat-A");
  assert.deepEqual(
    c.seen[1].messages.slice(1).map((m) => m.content),
    ["私聊第一问", "模型回答", "继续追问"],
  );
  const thread = f.db.chatThreads()[0];
  assert.match(thread.title, /Telegram/);
  assert.equal(f.db.chatTurns(thread.id).length, 2);
  assert.doesNotMatch(
    JSON.stringify(c.seen),
    /内部预览|同意|预览|模拟口令|伪造|另一私聊|失效引用/,
  );
  assert.doesNotMatch(
    JSON.stringify([
      await f.state(),
      f.engine.export(),
      describeAction(c.enable, null, false),
    ]),
    /私聊第一问|模型回答|chat-A|example.test\/v1/,
  );
  await f.emit(message("/new"));
  assert.match(f.sent.at(-1)!.text, /保留在 Orbit/);
  await f.emit(message("下一段"));
  assert.equal(f.db.chatThreads().length, 2);
  assert.deepEqual(
    c.seen
      .at(-1)!
      .messages.slice(1)
      .map((m) => m.content),
    ["下一段"],
  );
});

test("Telegram 对话直接切换只影响目标机器人，保留旧历史，重启后不向新模型重放", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-tg-switch-"));
  const path = join(dir, "data");
  let f = fixture(path);
  t.after(() => {
    f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const c = await chatFixture(t, f);
  const other = await f.bind(f.second);
  const read = { op: "telegramChatChoice" as const, id: c.id };
  assert.equal(await f.engine.handle({ ...read, id: other }), null);
  await f.engine.handle({ ...c.enable, id: other });
  await f.allow(c.id);
  const auths = (await f.state()).dwsAuths;
  const prior = { ...message("原模型的问题"), update_id: 7 };
  prior.message.date = Math.floor(f.now() / 1000);
  await f.emit(prior);
  const thread = f.db.telegramChat(c.id)!.thread!;
  assert.deepEqual(await f.engine.handle(read), c.choice);
  assert.equal(describeAction(read, c.choice, false), undefined);

  const choice = { ...c.choice, model: "chat-B" };
  const change = { op: "telegramSwitchModel" as const, id: c.id, choice };
  await f.engine.handle(change);
  assert.deepEqual(await f.engine.handle(read), choice);
  assert.deepEqual(await f.engine.handle({ ...read, id: other }), c.choice);
  assert.deepEqual((await f.state()).dwsAuths, auths);
  assert.ok((await f.state()).telegramBots.every((b) => b.chatEnabled));
  assert.equal(f.db.chatProviders()[0].preferred, "chat-A");
  assert.equal(f.db.telegramChat(c.id)!.thread, undefined);
  assert.equal(f.db.chatTurns(thread)[0].reply, "模型回答");
  const action = describeAction(change, null, false);
  assert.equal(action?.title, "切换 Telegram 对话模型");
  assert.equal(action?.id, c.id);
  assert.doesNotMatch(
    JSON.stringify([action, await f.state(), f.engine.export()]),
    /chat-A|chat-B|example.test\/v1|原模型的问题/,
  );

  f.engine.close();
  f = fixture(path, f.vault);
  await turn();
  assert.deepEqual(await f.engine.handle(read), choice);
  await f.emit(prior);
  assert.equal(c.seen.length, 1);
  await f.emit({ ...message("下一条"), update_id: 8 });
  assert.equal(c.seen[1].model, "chat-B");
  assert.deepEqual(
    c.seen[1].messages.slice(1).map((m) => m.content),
    ["下一条"],
  );
  assert.notEqual(f.db.telegramChat(c.id)!.thread, thread);
});

test("Telegram 对话切换失败或重选不打断回复，切换同名模型后停止旧回复且不重开已关闭的授权", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const c = await chatFixture(t, f);
  const providerId = (await f.engine.handle({
    op: "chatSaveProvider",
    data: { ...c.config, name: "另一供应商" },
  })) as string;
  const change = {
    op: "telegramSwitchModel" as const,
    id: c.id,
    choice: c.choice,
  };
  const read = { op: "telegramChatChoice" as const, id: c.id };
  c.respond(null);
  await f.emit(message("生成中"));
  const thread = f.db.telegramChat(c.id)!.thread!;
  await f.engine.handle(change);
  await assert.rejects(
    f.engine.handle({
      ...change,
      choice: { ...c.choice, model: "不存在" },
    }),
    /模型配置已变化/,
  );
  for (const choice of [
    null,
    { ...c.choice, mode: "plan" },
    { ...c.choice, effort: "high" },
  ])
    assert.equal(request.safeParse({ ...change, choice }).success, false);
  assert.equal(f.db.telegramChat(c.id)!.thread, thread);
  assert.equal(c.signals[0].aborted, false);
  assert.deepEqual(await f.engine.handle(read), c.choice);
  const choice = { ...c.choice, providerId };
  await f.engine.handle({ ...change, choice });
  await turn();
  assert.ok(c.signals[0].aborted);
  assert.equal(f.sent.length, 0);
  assert.equal(f.db.chatTurns(thread)[0].status, "已停止");
  assert.deepEqual(await f.engine.handle(read), choice);
  await f.engine.handle({ ...c.enable, choice: null });
  await assert.rejects(f.engine.handle(change), /对话模式已关闭/);
  assert.equal(await f.engine.handle(read), null);
  await f.engine.handle({ op: "telegramRemove", id: c.id });
  await assert.rejects(f.engine.handle(read), /已移除/);
  await assert.rejects(f.engine.handle(change), /已移除/);
});

test("Telegram 对话重启后不重放，桌面接续、归档和删除后均隔离旧上下文", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-tg-chat-"));
  const path = join(dir, "data");
  let f = fixture(path);
  t.after(() => {
    f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const c = await chatFixture(t, f);
  const delivered = { ...message("原私聊"), update_id: 7 };
  await f.emit(delivered);
  const thread = f.db.telegramChat(c.id)!.thread!;
  f.engine.close();
  f = fixture(path, f.vault);
  await turn();
  await f.emit(delivered);
  assert.equal(c.seen.length, 1);
  await f.emit({ ...message("重启续聊"), update_id: 8 });
  assert.equal(f.db.chatTurns(thread).length, 2);
  await f.engine.handle({
    op: "chatSend",
    id: thread,
    choice: c.choice,
    input: { text: "桌面输入", files: [] },
  });
  await turn();
  assert.equal(f.sent.length, 1);
  await f.emit({ ...message("独立新问题"), update_id: 9 });
  const other = f.db.telegramChat(c.id)!.thread!;
  assert.notEqual(other, thread);
  assert.deepEqual(
    c.seen
      .at(-1)!
      .messages.slice(1)
      .map((m) => m.content),
    ["独立新问题"],
  );
  await f.engine.handle({
    op: "chatUpdate",
    id: other,
    data: { archived: true },
  });
  await f.emit({ ...message("归档后"), update_id: 10 });
  const third = f.db.telegramChat(c.id)!.thread!;
  assert.notEqual(other, third);
  await f.engine.handle({ op: "chatDelete", id: third });
  await f.emit({ ...message("删除后"), update_id: 11 });
  assert.deepEqual(
    c.seen
      .at(-1)!
      .messages.slice(1)
      .map((m) => m.content),
    ["删除后"],
  );
  await f.engine.handle({ op: "telegramRemove", id: c.id });
  assert.equal(f.db.telegramChat(c.id), undefined);
});

test("Telegram 对话生成不阻塞轮询，停止、撤销和解绑中止当前请求，失败不泄露错误或改投", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const c = await chatFixture(t, f);
  c.respond(null);
  await f.emit(message("耗时问题"));
  await f.emit(message("第二条"));
  assert.equal(c.seen.length, 1);
  assert.match(f.sent.at(-1)!.text, /回复中/);
  await f.emit(message("/stop"));
  assert.ok(c.signals[0].aborted);
  assert.equal(
    f.db.chatTurns(f.db.telegramChat(c.id)!.thread!)[0].status,
    "已停止",
  );
  c.respond("");
  await f.emit(message("失败问题"));
  assert.match(f.sent.at(-1)!.text, /未能完成/);
  assert.doesNotMatch(JSON.stringify(f.sent), /模拟私有网关错误|example.test/);
  c.respond(null);
  await f.emit(message("撤销前"));
  const count = f.sent.length;
  await f.engine.handle({ ...c.enable, choice: null });
  await turn();
  assert.equal(f.sent.length, count);
  assert.ok(c.signals.at(-1)!.aborted);
  await f.emit(message("关闭后"));
  assert.equal(c.seen.length, 3);
  await f.engine.handle(c.enable);
  await f.engine.handle({
    op: "chatSaveProvider",
    data: { ...c.config, id: c.choice.providerId, enabled: false },
  });
  await f.emit(message("禁用后"));
  assert.match(f.sent.at(-1)!.text, /不可用/);
  assert.equal(c.seen.length, 3);
  await assert.rejects(f.engine.handle(c.enable), /模型配置已变化/);
  await f.engine.handle({
    op: "chatSaveProvider",
    data: { ...c.config, id: c.choice.providerId },
  });
  await f.emit(message("解绑前"));
  assert.equal(c.seen.length, 4);
  await f.engine.handle({ op: "telegramRemove", id: c.id });
  assert.ok(c.signals[3].aborted);
});

test("Telegram 对话长回答在表情边界分段，私聊收齐完整文本", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const c = await chatFixture(t, f);
  const long = "段".repeat(3999) + "🙂之后";
  c.respond(long);
  await f.emit(message("长回答"));
  assert.equal(f.sent.length, 1);
  await delay(1050);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[0].text.length, 3999);
  assert.ok(f.sent[1].text.startsWith("🙂"));
  assert.equal(f.sent.map((p) => p.text).join(""), long);
});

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
  assert.deepEqual(f.db.telegramBots(), []);
  assert.equal(f.sent.length, 0);
});
test("Telegram 不同机器人可并行配对，拒绝串用口令、重复绑定和替换令牌", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const [a, b] = await Promise.all([f.prepare(), f.prepare(f.second)]);
  const cmd = { op: "telegramBind" as const, token, code: a.code };
  await assert.rejects(f.engine.handle({ ...cmd, code: b.code }), /失效/);
  f.queue(message("/start " + a.code));
  f.second.queue(message("/start " + b.code, undefined, f.second.recipient));
  const one = f.engine.handle(cmd);
  await assert.rejects(f.engine.handle(cmd), /正在配对/);
  await Promise.all([
    one,
    f.engine.handle({ ...cmd, token: secondToken, code: b.code }),
  ]);
  await turn();
  await assert.rejects(f.prepare(), /已绑定/);
  await assert.rejects(
    f.engine.handle({
      op: "telegramPrepare",
      token: "1234567:" + randomUUID(),
    }),
    /已绑定/,
  );
  const state = await f.state();
  assert.equal(state.telegramBots.length, 2);
  assert.ok(f.polling() && f.second.polling());
  const second = state.telegramBots.find(
    (x) => x.owner === f.second.recipient,
  )!;
  await f.engine.handle({ op: "telegramTest", id: second.id });
  assert.equal(f.second.sent.length, 1);
  assert.equal(f.sent.length, 0);
  const exposed = JSON.stringify([
    state,
    f.db.telegramBots(),
    f.engine.export(),
  ]);
  for (const secret of [token, secondToken, a.code, b.code])
    assert.ok(!exposed.includes(secret));
  assert.ok(!JSON.stringify(f.engine.export()).includes(second.id));
});
test("Telegram 服务名称可在绑定时填写或单独修改，改名不影响账号、授权和待确认回复", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const id = await f.bind(undefined, "  工作通知  ");
  const other = await f.bind(f.second, "项目提醒");
  await f.allow(id);
  const before = await f.state();
  assert.equal(before.telegramBots[0].name, "工作通知");
  const sealed = f.vault.get(id);
  f.forward();
  await turn();
  await f.emit(message("确认前改名", 1));
  const confirm = f.sent[1].reply_markup!.inline_keyboard[0][0].callback_data;
  const cmd = { op: "telegramRename" as const, id, name: "  研发消息  " };
  for (const name of ["  ", "名".repeat(65), undefined])
    assert.equal(request.safeParse({ ...cmd, name }).success, false);
  await f.engine.handle(cmd);
  const after = await f.state();
  assert.deepEqual(after.telegramBots, [
    { ...before.telegramBots[0], name: "研发消息" },
    before.telegramBots[1],
  ]);
  assert.deepEqual(after.dwsAuths, before.dwsAuths);
  assert.equal(f.vault.get(id), sealed);
  assert.doesNotMatch(
    JSON.stringify([f.engine.export(), f.sent, sealed]),
    /工作通知|研发消息|项目提醒/,
  );
  await f.emit(click(confirm, 2));
  assert.deepEqual(
    f.writes.map((w) => w.body),
    ["确认前改名"],
  );
  await f.engine.handle({ ...cmd, name: null });
  assert.equal((await f.state()).telegramBots[0].name, undefined);
  await f.engine.handle({ op: "telegramRemove", id });
  await assert.rejects(f.engine.handle(cmd), /先绑定/);
  assert.equal((await f.state()).telegramBots[0].id, other);
  assert.equal((await f.state()).telegramBots[0].name, "项目提醒");
});

test("Telegram 已有多机器人升级保留原绑定，改名和恢复默认均跨重启生效", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-tg-name-"));
  const path = join(dir, "data");
  let f = fixture(path);
  t.after(() => {
    f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = await f.bind();
  await f.allow(id);
  const other = await f.bind(f.second);
  f.engine.close();
  // 去除新表，模拟此前已经有多个绑定和转发授权的 v3 数据库。
  const old = new DatabaseSync(path);
  old.exec("DROP TABLE telegram_names");
  old.close();
  f = fixture(path, f.vault);
  const cmd = { op: "telegramRename" as const, id, name: "值班提醒" };
  await f.engine.handle(cmd);
  await turn();
  assert.equal((await f.state()).telegramBots[0].name, cmd.name);
  assert.equal(f.db.dwsAuth(auth.id).relays?.[0].bot, id);
  await f.engine.handle({ ...cmd, id: other, name: "周报" });
  f.engine.close();
  f = fixture(path, f.vault);
  await turn();
  assert.deepEqual(
    (await f.state()).telegramBots.map((b) => b.name),
    ["值班提醒", "周报"],
  );
  await f.engine.handle({ ...cmd, name: null });
  await f.engine.handle({ op: "telegramRemove", id: other });
  f.engine.close();
  f = fixture(path, f.vault);
  await turn();
  assert.deepEqual(
    (await f.state()).telegramBots.map((b) => [b.id, b.name]),
    [[id, undefined]],
  );
  const check = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(check.prepare("SELECT bot FROM telegram_names").all(), []);
  check.close();
  assert.equal(
    readdirSync(dir).filter((x) => x.includes(".backup-")).length,
    1,
  );
});

test("Telegram 同一来源可独立转发，消息号相同也不能跨机器人确认，移除只中断目标", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const a = await f.bind();
  await f.allow(a);
  const b = await f.bind(f.second);
  assert.deepEqual(
    f.db.dwsAuth(auth.id).relays?.map((r) => r.bot),
    [a],
  );
  await f.allow(b);
  f.forward();
  await turn();
  assert.equal(f.sent.length, 1);
  assert.equal(f.second.sent.length, 1);
  await f.emit(message("甲的回复", 1));
  await f.second.emit(message("乙的回复", 1, f.second.recipient));
  const first = f.sent[1].reply_markup!.inline_keyboard[0][0].callback_data;
  const second =
    f.second.sent[1].reply_markup!.inline_keyboard[0][0].callback_data;
  await f.second.emit(click(first, 2, f.second.recipient), click(second, 2));
  assert.equal(f.writes.length, 0);
  await f.emit(click("read", 1));
  assert.deepEqual(f.marked, [1]);
  assert.deepEqual(f.second.marked, [1]);
  await f.allow(a, false);
  await f.emit(click(first, 2));
  assert.equal(f.writes.length, 0);
  await f.engine.handle({ op: "telegramRemove", id: a });
  assert.ok(!f.polling() && f.second.polling());
  await assert.rejects(
    f.engine.handle({ op: "telegramTest", id: a }),
    /先绑定/,
  );
  await assert.rejects(f.allow(a), /先绑定/);
  assert.deepEqual(f.db.dwsAuth(auth.id).relays, [
    { bot: b, direct: true, mention: true, reply: true },
  ]);
  await f.second.emit(
    click(second, 2, f.second.recipient),
    click(second, 2, f.second.recipient),
  );
  assert.deepEqual(
    f.writes.map((x) => x.body),
    ["乙的回复"],
  );
  const again = await f.bind();
  assert.notEqual(again, a);
  assert.deepEqual(
    f.db.dwsAuth(auth.id).relays?.map((r) => r.bot),
    [b],
  );
});
test("Telegram 多机器人按来源类型和各自授权时间分发，停收再开启不恢复外发", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  const a = await f.bind();
  const b = await f.bind(f.second);
  const initial = f.now();
  await f.allow(a);
  f.advance();
  await f.allow(b, false);
  f.dws.unread = async () => ({
    failed: false,
    versions: new Map(),
    messages: [
      {
        time: initial + 1,
        kind: "direct",
        conversation: "original",
        message: "older",
        sender: "模拟",
        senderId: "sender-id",
        text: "较早的消息",
      },
    ],
  });
  f.engine.resume();
  await turn();
  assert.equal(f.sent.length, 1);
  assert.equal(f.second.sent.length, 0);
  await f.engine.handle({
    op: "dwsOptions",
    id: auth.id,
    data: { direct: false, mention: true, notify: false },
  });
  await f.engine.handle({ op: "dwsOptions", id: auth.id, data: auth.inbox! });
  f.forward(directEvent, "unshared");
  f.forward(mentionEvent, "shared");
  await turn();
  assert.equal(f.sent.length, 2);
  assert.equal(f.second.sent.length, 1);
  assert.match(f.sent[1].text, /起草回复/);
  assert.match(f.second.sent[0].text, /仅转发/);
  await f.engine.handle({ op: "removeAuth", id: auth.id });
  await f.emit(message("引用已失效", 2));
  assert.match(f.sent.at(-1)!.text, /请引用/);
});
test("Telegram v3 单绑定升级前备份，原授权与密文沿用，重启后单个解密失败不影响其他机器人", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-tg-upgrade-"));
  const path = join(dir, "data");
  const id = randomUUID();
  const old = new DatabaseSync(path);
  old.exec(`PRAGMA user_version=3;
    CREATE TABLE telegram_bot(slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL, cipher TEXT NOT NULL);
    CREATE TABLE dws_auths(id TEXT PRIMARY KEY,data TEXT NOT NULL);`);
  old.prepare("INSERT INTO telegram_bot VALUES(1,?,?)").run(id, "sealed-" + id);
  const relay = { bot: id, direct: true, mention: false, reply: false };
  old
    .prepare("INSERT INTO dws_auths VALUES(?,?)")
    .run(auth.id, JSON.stringify({ ...auth, relay }));
  old.close();
  const vault = new Map([
    [
      id,
      JSON.stringify({
        bot: { id: 1234567, username: "test_bot", is_bot: true },
        owner,
        token,
      }),
    ],
  ]);
  let f = fixture(path, vault);
  t.after(() => {
    f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await turn();
  assert.equal((await f.state()).telegramBots[0].id, id);
  assert.ok(f.polling());
  assert.deepEqual(f.db.dwsAuth(auth.id).relays, [relay]);
  const next = await f.bind(f.second);
  await f.allow(next);
  f.engine.close();
  f = fixture(path, vault);
  await turn();
  assert.ok(f.polling() && f.second.polling());
  assert.deepEqual(
    (await f.state()).telegramBots.map((b) => b.id),
    [id, next],
  );
  f.forward(mentionEvent);
  await turn();
  assert.equal(f.sent.length, 0);
  assert.equal(f.second.sent.length, 1);
  f.engine.close();
  vault.delete(id);
  f = fixture(path, vault);
  await turn();
  assert.deepEqual(
    (await f.state()).telegramBots.map((b) => b.status),
    ["已停止", "在线"],
  );
  await f.engine.handle({ op: "telegramRemove", id });
  assert.ok(f.second.polling());
  assert.deepEqual(
    f.db.telegramBots().map((b) => b.id),
    [next],
  );
  const copies = readdirSync(dir).filter((x) => x.includes(".backup-"));
  assert.equal(copies.length, 1);
  const backup = new DatabaseSync(join(dir, copies[0]), { readOnly: true });
  assert.equal(
    backup.prepare("SELECT id FROM telegram_bot WHERE slot=1").get()?.id,
    id,
  );
  backup.close();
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
    f.db.telegramBots(),
    f.engine.export(),
    describeAction({ op: "telegramPrepare", token }, null, true),
  ]);
  assert.ok(!serialized.includes(token));
  assert.ok(!JSON.stringify(f.engine.export()).includes(id));
  assert.ok(!JSON.stringify(await f.state()).includes("sealed-"));
  f.engine.close();
  f = fixture(path, f.vault);
  await turn();
  assert.equal((await f.state()).telegramBots[0].owner, owner);
  f.forward();
  await turn();
  assert.equal(f.sent.length, 0, "重启前处理过的事件不应再次转发");
  f.forward(directEvent, "after-restart");
  await turn();
  assert.match(f.sent[0].text, /仅转发/);
  await f.emit(message("不应转发", 1));
  assert.equal(f.writes.length, 0);
  await f.engine.handle({ op: "telegramRemove", id });
  assert.deepEqual(f.db.telegramBots(), []);
  assert.equal(f.db.dwsAuth(auth.id).relays, undefined);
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
test("Telegram 取消、过期、撤销权限及 Orbit 已读均不发钉钉", async (t) => {
  const f = fixture();
  t.after(() => f.engine.close());
  await f.allow(await f.bind());
  f.forward();
  await turn();
  assert.match(JSON.stringify(f.sent[0].reply_markup), /标记 Orbit 已读/);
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
  assert.equal(f.db.dwsAuth(auth.id).relays?.[0].reply, false);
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
