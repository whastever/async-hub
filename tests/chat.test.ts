import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import childProcess, { type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { PassThrough } from "node:stream";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as tick } from "node:timers/promises";
import { Store } from "../apps/engine/src/store";
import { Engine, type Host } from "../apps/engine/src/engine";
import { describeAction } from "../apps/desktop/src/main/recent";
import {
  codexHost,
  modelHost,
  request,
  type ChatChoice,
  type ChatRequest,
  type ProviderInput,
  type Result,
} from "../packages/protocol/src";

const base: ProviderInput = {
  name: "本机测试",
  protocol: "chat",
  host: "https://model.test/prefix/v1",
  enabled: true,
  models: ["model-A", "model-B"],
};
const input = { text: "生成示例", files: [] };
/** 为内存引擎模拟绑定凭据和供应商，只在测试进程中保留随机值。 */
function fixture(t: TestContext, file = ":memory:") {
  const vault = new Map<string, { key: string; target: string }>();
  const host: Host = {
    refresh: () => assert.fail("不应刷新工作台"),
    notify: () => assert.fail("不应推送对话"),
    open: () => assert.fail("不应打开外部链接"),
    unlock: async () => assert.fail("不能使用内置连接器凭据"),
    seal: async () => assert.fail("不能使用内置连接器凭据"),
    chatVault: async (action, target, value) => {
      if (action === "seal") {
        const id = randomUUID();
        vault.set(id, { target, key: value });
        return id;
      }
      const row = vault.get(value);
      if (row?.target !== target) throw Error();
      return row.key;
    },
  };
  const db = new Store(file);
  const engine = new Engine(db, host);
  t.after(() => engine.close());
  /** 通过共享协议入口调用，不绕过与真实引擎相同的运行时校验。 */
  async function call<T extends ChatRequest>(command: T): Promise<Result<T>> {
    return (await engine.handle(command)) as Result<T>;
  }
  /** 每个模拟请求都必须显式关闭自动跳转。 */
  const seen: {
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
  }[] = [];
  const queue: Response[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (init.redirect !== "manual") throw Error();
    seen.push({
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body || "{}")),
    });
    const next = queue.shift();
    if (!next) throw Error();
    return next;
  });
  /** 当前轮结束后再断言，避免依赖流式请求的精确计时。 */
  async function end(id: string) {
    for (let i = 0; i < 80; i++) {
      const turns = (await call({ op: "chatRead", id })).turns;
      const last = turns.at(-1)!;
      if (last.status !== "生成中") return last;
      await tick();
    }
    throw Error("生成未结束");
  }
  /** 创建供应商并组装当前窗口可见的显式目标。 */
  async function provider(
    config: Partial<ProviderInput> = {},
  ): Promise<ChatChoice> {
    const data = { ...base, ...config };
    const providerId = await call({ op: "chatSaveProvider", data });
    return {
      providerId,
      model: data.models[0],
      host: data.host,
      protocol: data.protocol,
      mode: "chat",
      effort: "auto",
    };
  }
  return { db, engine, call, seen, queue, end, provider };
}

/** 模拟忽略流参数的兼容网关。 */
function answer(text = "模拟完成") {
  return Response.json({
    choices: [{ message: { content: text }, finish_reason: "stop" }],
  });
}

/** 逐字节切割中文、CRLF 和帧边界。 */
function stream(...frames: object[]) {
  const bytes = Buffer.from(
    frames
      .map((f) => "event: message\r\ndata: " + JSON.stringify(f) + "\r\n\r\n")
      .join(""),
  );
  return new Response(
    new ReadableStream({
      /** 让响应解析器处理任意字节位置的分包。 */
      start(controller) {
        for (const b of bytes) controller.enqueue(Uint8Array.of(b));
        controller.close();
      },
    }),
  );
}

const local = { protocol: "codex" as const, host: codexHost };

/** 仅模拟本机子进程的标准输入输出，覆盖协议分包和取消，测试绝不打开真实 Codex。 */
function mockCodex(t: TestContext) {
  const messages: { method: string; params: Record<string, unknown> }[] = [];
  const state = {
    login: true,
    isolated: true,
    hold: false,
    killed: 0,
    malformed: false,
    // 混入新标识和重复项，确保不同模型的档位不依赖客户端已有的翻译表。
    efforts: ["high", "persistent", "max", "ultra", "future-1", "high"],
  };
  t.mock.method(fs, "existsSync", () => true);
  t.mock.method(
    childProcess,
    "spawn",
    (file: string, args: string[], options: SpawnOptions) => {
      assert.match(file, /codex(\.exe)?$/i);
      assert.deepEqual(args.slice(0, 3), [
        "app-server",
        "--listen",
        "stdio://",
      ]);
      assert.equal(options.shell, false);
      const stdin = new PassThrough(),
        stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        /** 模拟停止本轮，立即关闭输出。 */
        kill() {
          state.killed++;
          stdout.end();
        },
      });
      queueMicrotask(() => child.emit("spawn"));
      const threadId = randomUUID(),
        turnId = randomUUID(),
        itemId = randomUUID();
      /** 故意在中文字符中间分包，并混入另一个线程的输出。 */
      function write(value: unknown) {
        const bytes = Buffer.from(JSON.stringify(value) + "\n");
        const cut = bytes.indexOf("本") + 1;
        if (cut) stdout.write(bytes.subarray(0, cut));
        stdout.write(bytes.subarray(cut));
      }
      stdin.on("data", (buf) => {
        const { id, method, params } = JSON.parse(String(buf));
        messages.push({ method, params });
        if (method === "initialized") return;
        if (method === "account/read")
          return write({
            id,
            result: { account: state.login ? { type: "chatgpt" } : null },
          });
        if (method === "model/list")
          return write({
            id,
            result: params.cursor
              ? {
                  data: [
                    {
                      model: "first",
                      isDefault: true,
                      hidden: false,
                      defaultReasoningEffort: "high",
                      supportedReasoningEfforts: state.efforts.map(
                        (reasoningEffort) => ({
                          reasoningEffort,
                          description: "仅用于模拟目录",
                        }),
                      ),
                    },
                  ],
                  nextCursor: null,
                }
              : {
                  data: [
                    {
                      model: "second",
                      isDefault: false,
                      hidden: false,
                      defaultReasoningEffort: "low",
                      supportedReasoningEfforts: [{ reasoningEffort: "low" }],
                    },
                    { model: "hide", isDefault: false, hidden: true },
                  ],
                  nextCursor: "next",
                },
          });
        if (method === "thread/start")
          return write({
            id,
            result: {
              isolatedDynamicTools: state.isolated,
              model: params.model,
              modelProvider: params.modelProvider,
              approvalPolicy: params.approvalPolicy,
              sandbox: { type: "readOnly" },
              instructionSources: [],
              thread: {
                id: threadId,
                ephemeral: params.ephemeral,
                environments: params.environments,
              },
            },
          });
        if (method !== "turn/start") return write({ id, result: {} });
        write({ id, result: { turn: { id: turnId } } });
        if (state.hold) return;
        if (state.malformed)
          return stdout.end('{"private":"不应回显" broken\n');
        const delta = { threadId, turnId, itemId, delta: "本机" };
        write({
          method: "item/agentMessage/delta",
          params: { ...delta, threadId: "other" },
        });
        write({ method: "item/reasoning/textDelta", params: delta });
        write({ method: "item/agentMessage/delta", params: delta });
        write({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: { type: "agentMessage", id: itemId, text: "本机回复" },
          },
        });
        write({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      });
      return child;
    },
  );
  return { state, messages };
}

test("对话本地 Codex 拒绝混用网关地址、路径、协议和密钥，保持原默认项", async (t) => {
  const { call, provider, seen } = fixture(t);
  for (const override of [
    { host: base.host },
    { protocol: "chat" },
    { token: randomUUID() },
    { catalogPath: "/models" },
    { pricingUrl: base.host },
    { modelOptions: [{ id: "model-A", protocol: "responses" }] },
    { modelOptions: [{ id: "model-A", auth: "none" }] },
    { command: "other" },
  ])
    assert.equal(
      request.safeParse({
        op: "chatSaveProvider",
        data: { ...base, ...local, ...override },
      }).success,
      false,
    );
  assert.equal(
    request.safeParse({
      op: "chatTest",
      data: local,
      model: "first",
      modelProtocol: "chat",
    }).success,
    false,
  );
  const gateway = await provider({ token: randomUUID() });
  const choice = await provider({ ...local, name: "Codex" });
  const configs = await call({ op: "chatProviders" });
  assert.equal(configs[0].preferred, gateway.model);
  assert.equal(configs[1].hasKey, false);
  assert.equal(configs[1].preferred, undefined);
  await assert.rejects(
    call({
      op: "chatSaveProvider",
      data: { ...base, ...local, id: gateway.providerId },
    }),
    /新建供应商/,
  );
  await assert.rejects(
    call({
      op: "chatSaveProvider",
      data: { ...base, id: choice.providerId, token: randomUUID() },
    }),
    /新建供应商/,
  );
  assert.equal(seen.length, 0);
});

test("对话本地 Codex 按模型获取档位和默认值，过滤隐藏项，读取不创建线程", async (t) => {
  const { call, provider, seen } = fixture(t);
  const { messages, state } = mockCodex(t);
  const gateway = await provider();
  await assert.rejects(
    call({ op: "chatCodexEfforts", id: gateway.providerId }),
    /本地 Codex/,
  );
  assert.equal(messages.length, 0);
  const choice = await provider({
    ...local,
    name: "Codex",
    models: ["first", "second", "hide"],
  });
  const command = { op: "chatCodexEfforts" as const, id: choice.providerId };
  assert.deepEqual(await call(command), [
    { model: "second", efforts: ["low"], defaultEffort: "low" },
    {
      model: "first",
      efforts: ["high", "persistent", "max", "ultra", "future-1"],
      defaultEffort: "high",
    },
  ]);
  await call({
    op: "chatSaveProvider",
    data: {
      ...base,
      ...local,
      id: choice.providerId,
      name: "Codex",
      models: ["first", "second"],
      modelOptions: [{ id: "second", disabled: true }],
    },
  });
  state.efforts = [];
  assert.deepEqual(await call(command), [
    { model: "first", efforts: [], defaultEffort: undefined },
  ]);
  state.login = false;
  await assert.rejects(call(command), /ChatGPT 登录/);
  assert(
    !messages.some(
      (m) => m.method.startsWith("thread/") || m.method === "turn/start",
    ),
  );
  assert.equal(seen.length, 0);
});

test("对话本地 Codex 原样发送新增档位，拒绝串用、过期档位和非本地请求越界", async (t) => {
  const { call, provider, end } = fixture(t);
  const { messages, state } = mockCodex(t);
  const choice = await provider({ ...local, models: ["first", "second"] });
  const requestData = { op: "chatSend" as const, input };
  for (const effort of ["persistent", "max", "ultra", "future-1"]) {
    const id = await call({ ...requestData, choice: { ...choice, effort } });
    const turn = await end(id);
    assert.equal(turn.status, "已完成");
    assert.equal(turn.choice.effort, effort);
    assert.equal(
      messages.findLast((m) => m.method === "turn/start")?.params.effort,
      effort,
    );
    for (const protocol of ["chat", "responses", "messages"]) {
      assert.equal(
        request.safeParse({
          ...requestData,
          choice: { ...choice, host: base.host, protocol, effort },
        }).success,
        false,
      );
    }
  }
  for (const effort of ["", "with spaces", "x\n", "a".repeat(65)]) {
    assert.equal(
      request.safeParse({ ...requestData, choice: { ...choice, effort } })
        .success,
      false,
    );
  }
  const id = await call({ ...requestData, choice });
  assert.equal((await end(id)).status, "已完成");
  assert(
    !Object.hasOwn(
      messages.findLast((m) => m.method === "turn/start")!.params,
      "effort",
    ),
  );
  messages.length = 0;
  state.efforts = ["high"];
  for (const [model, effort] of [
    ["second", "high"],
    ["first", "future-1"],
    ["first", "missing"],
  ]) {
    await call({ ...requestData, id, choice: { ...choice, model, effort } });
    const turn = await end(id);
    assert.equal(turn.status, "失败");
    assert.match(turn.error!, /推理强度/);
  }
  assert(
    !messages.some(
      (m) => m.method.startsWith("thread/") || m.method === "turn/start",
    ),
  );
  assert(!JSON.stringify(messages).includes(input.text));
});

test("对话本地 Codex 隔离目录、验证与流式生成，只重放已完成历史和显式附件", async (t) => {
  const { call, provider, end, seen } = fixture(t);
  const { messages } = mockCodex(t);
  const choice = await provider({ ...local, models: ["first", "second"] });
  assert.equal(messages.length, 0);
  assert.deepEqual(await call({ op: "chatModels", data: local }), [
    "first",
    "second",
  ]);
  assert(!messages.some((m) => m.method === "turn/start"));
  assert.deepEqual(
    await call({ op: "chatTest", data: local, model: "first" }),
    { streaming: true },
  );
  assert.equal((await call({ op: "chatList" })).threads.length, 0);
  const check = messages.find((m) => m.method === "turn/start")!;
  assert.deepEqual(check.params.input, [
    { type: "text", text: "请只回复 OK", text_elements: [] },
  ]);
  const id = await call({
    op: "chatSend",
    choice: { ...choice, mode: "plan", effort: "high" },
    input: {
      text: "第一轮",
      files: [
        { name: "附件.txt", type: "text", data: "示例" },
        { name: "图.png", type: "image/png", data: "YWJj" },
      ],
    },
  });
  assert.equal((await end(id)).reply, "本机回复");
  const first = messages.findLast((m) => m.method === "thread/start")!.params;
  assert.match(String(first.baseInstructions), /Orbit/);
  assert.match(String(first.developerInstructions), /计划模式/);
  assert.equal(first.isolatedDynamicTools, true);
  assert.deepEqual(first.dynamicTools, []);
  assert.equal(first.sandbox, "read-only");
  assert.equal(
    messages.findLast((m) => m.method === "turn/start")?.params.effort,
    "high",
  );
  await call({ op: "chatSend", id, choice, input });
  assert.equal((await end(id)).status, "已完成");
  const history = messages.find(
    (m) => m.method === "thread/inject_items",
  )!.params;
  assert.deepEqual(history.items, [
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "第一轮" },
        { type: "input_text", text: "附件「附件.txt」\n示例" },
        { type: "input_image", image_url: "data:image/png;base64,YWJj" },
      ],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "本机回复" }],
    },
  ]);
  assert.equal(seen.length, 0);
});

test("对话本地 Codex 未登录或未隔离时禁止交付内容，停止和解析异常不回显原文", async (t) => {
  const { call, provider, end, seen } = fixture(t);
  const { messages, state } = mockCodex(t);
  const choice = await provider(local);
  state.login = false;
  await assert.rejects(call({ op: "chatModels", data: local }), /ChatGPT 登录/);
  state.login = true;
  state.isolated = false;
  const id = await call({ op: "chatSend", choice, input });
  assert.match((await end(id)).error!, /未确认无工具/);
  assert(!JSON.stringify(messages).includes(input.text));
  state.isolated = true;
  state.malformed = true;
  await call({ op: "chatSend", id, choice, input });
  const error = await end(id);
  assert.equal(error.status, "失败");
  assert.doesNotMatch(error.error!, /不应回显/);
  state.malformed = false;
  state.hold = true;
  await call({ op: "chatSend", id, choice, input });
  await tick();
  const active = (await call({ op: "chatRead", id })).turns.at(-1)!;
  await call({ op: "chatStop", id, turnId: active.id });
  assert.equal((await end(id)).status, "已停止");
  assert.equal(state.killed, 1);
  assert(!messages.some((m) => m.method === "thread/inject_items"));
  assert.equal(seen.length, 0);
});

test("对话协议限制根地址、模型编号、附件与未授权字段", () => {
  for (const host of [
    "http:///v1",
    "http://host:99999/v1",
    "http://user:secret@example.test/v1",
    "ftp://example.test/v1",
    "https://u:p@example.org",
    "file:///tmp",
    "https://host/v1?key=x",
    "https://example.org/#path",
    "https://host\\bad",
  ]) {
    assert.equal(modelHost.safeParse(host).success, false);
  }
  assert.equal(
    modelHost.parse("http://localhost:8080/v1/"),
    "http://127.0.0.1:8080/v1",
  );
  for (const models of [[], ["model", "model"], ["two models"]])
    assert.equal(
      request.safeParse({ op: "chatSaveProvider", data: { ...base, models } })
        .success,
      false,
    );
  const choice: ChatChoice = {
    providerId: randomUUID(),
    host: base.host,
    mode: "chat",
    protocol: "chat",
    effort: "auto",
    model: "model",
  };
  for (const file of [
    { type: "text", name: "../file", data: "a" },
    { type: "image/svg+xml", name: "demo.svg", data: "test" },
    { type: "text", name: "a", data: "", path: "/tmp" },
  ])
    assert.equal(
      request.safeParse({
        op: "chatSend",
        choice,
        input: { text: "", files: [file] },
      }).success,
      false,
    );
  assert.equal(
    request.safeParse({ op: "chatSend", choice, input, tools: ["shell"] })
      .success,
    false,
  );
});

test("对话自定义供应商支持任意 HTTP 和 HTTPS 站点并保留端口与网关路径", async (t) => {
  const { provider, call, seen, queue, end } = fixture(t);
  // 使用文档示例地址和 fetch 替身，覆盖公网地址格式，不连接外部站点。
  for (const host of [
    "http://203.0.113.20:23100/v1",
    "http://gateway.example.test:8080/team/v1",
    "http://[2001:db8::7]:9090/proxy",
    "http://inference:8080",
    "https://gateway.example.test:8443/custom/v1",
  ]) {
    assert.equal(modelHost.parse(host + "/"), host);
    const choice = await provider({ name: host, host, token: randomUUID() });
    const data = { id: choice.providerId, host, protocol: choice.protocol };
    queue.push(
      Response.json({ data: [{ id: choice.model }] }),
      answer(),
      answer(),
    );
    assert.deepEqual(await call({ op: "chatModels", data }), [choice.model]);
    await call({ op: "chatTest", data, model: choice.model });
    const thread = await call({ op: "chatSend", choice, input });
    assert.equal((await end(thread)).status, "已完成");
    assert.deepEqual(
      seen.slice(-3).map((r) => r.url),
      [
        host + "/models",
        host + "/chat/completions",
        host + "/chat/completions",
      ],
    );
  }
});

test("对话供应商密钥绑定、测试和目录隔离，停用与删除后不静默切换", async (t) => {
  const { provider, call, engine, db, seen, queue, end } = fixture(t);
  const token = randomUUID();
  const a = await provider({ token });
  const b = await provider({ name: "自定义", models: ["local"] });
  const id = a.providerId;
  const listed = await call({ op: "chatProviders" });
  assert.ok(listed[0].hasKey && listed[0].preferred === "model-A");
  assert.ok(
    !JSON.stringify(listed).includes(token) && !("cipher" in listed[0]),
  );
  assert.ok(!JSON.stringify(db.chatProviders()).includes(token));
  assert.equal(
    describeAction(
      { op: "chatSaveProvider", data: { ...base, token } },
      id,
      false,
    ),
    undefined,
  );
  await call({ op: "chatSaveProvider", data: { ...base, id, name: "改名" } });
  const access = { id, protocol: a.protocol, host: a.host };
  await assert.rejects(
    call({
      op: "chatModels",
      data: { ...access, host: "https://elsewhere.test" },
    }),
    /重新输入密钥/,
  );
  await assert.rejects(
    call({
      op: "chatSaveProvider",
      data: { ...base, id, protocol: "responses" },
    }),
    /重新输入密钥/,
  );
  assert.equal(seen.length, 0);
  queue.push(
    Response.json({ data: [{ id: "模型" }, { id: "模型" }, { invalid: 1 }] }),
    answer(),
    answer(),
  );
  assert.deepEqual(await call({ op: "chatModels", data: access }), ["模型"]);
  await call({ op: "chatTest", data: access, model: a.model });
  assert.equal((await call({ op: "chatList" })).threads.length, 0);
  assert.ok(
    seen[0].url === base.host + "/models" &&
      seen[1].url === base.host + "/chat/completions",
  );
  assert.ok(
    seen.every((x) => x.headers.get("authorization") === "Bearer " + token),
  );
  const thread = await call({ op: "chatSend", input, choice: a });
  assert.equal((await end(thread)).status, "已完成");
  assert.equal(
    JSON.stringify(await engine.handle({ op: "state" })).includes("生成示例"),
    false,
  );
  assert.doesNotMatch(JSON.stringify(engine.export()), /model|生成示例/);
  await call({ op: "chatDefault", id, model: "model-B" });
  await call({ op: "chatSaveProvider", data: { ...base, id, enabled: false } });
  assert.equal((await call({ op: "chatProviders" }))[1].preferred, b.model);
  await assert.rejects(
    call({ op: "chatSend", id: thread, choice: a, input }),
    /重新选择/,
  );
  await call({ op: "chatRemoveProvider", id });
  await assert.rejects(
    call({ op: "chatSend", id: thread, choice: a, input }),
    /已移除/,
  );
  await assert.rejects(
    call({ op: "chatSend", id: thread, choice: b, input }),
    /确认/,
  );
  assert.equal(seen.length, 3);
  queue.push(answer());
  await call({
    op: "chatSend",
    id: thread,
    choice: b,
    input,
    confirmHistory: true,
  });
  assert.equal((await end(thread)).status, "已完成");
  assert.ok(!seen.at(-1)!.headers.has("authorization"));
});

test("对话计划、多轮上下文、分支、跨项目搜索、分组归档与删除互相隔离", async (t) => {
  const { provider, call, db, seen, queue, end } = fixture(t);
  const choice = await provider();
  const projectId = await call({
    op: "chatProject",
    name: "产品",
    pinned: false,
  });
  queue.push(answer("旧回答"), answer("新回答"), answer("分支回答"));
  const id = await call({
    op: "chatSend",
    input,
    projectId,
    choice: { ...choice, mode: "plan", effort: "high" },
  });
  const first = await end(id);
  await call({
    op: "chatSend",
    id,
    choice,
    input: { ...input, text: "接着说" },
  });
  const second = await end(id);
  assert.equal(seen[0].body.reasoning_effort, "high");
  assert.match(JSON.stringify(seen[0].body), /Orbit/);
  assert.match(JSON.stringify(seen[0].body), /计划模式/);
  assert.doesNotMatch(JSON.stringify(seen[1].body), /计划模式/);
  const fork = await call({
    op: "chatFork",
    id,
    turnId: first.id,
    before: false,
  });
  const edited = await call({
    op: "chatFork",
    id,
    turnId: second.id,
    before: true,
  });
  assert.equal(db.chatTurns(edited).length, 1);
  await call({ op: "chatSend", id: fork, choice, input });
  await end(fork);
  assert.match(JSON.stringify(seen[2].body), /旧回答/);
  assert.doesNotMatch(JSON.stringify(seen[2].body), /接着说|新回答/);
  await call({
    op: "chatUpdate",
    id: fork,
    data: { title: "新标题", pinned: true, projectId: null },
  });
  for (const query of ["新标题", "分支回答"])
    assert.deepEqual(await call({ op: "chatSearch", query }), [fork]);
  assert.deepEqual(await call({ op: "chatSearch", query: "%" }), []);
  await call({ op: "chatArchiveProject", id: projectId });
  assert.ok(db.chatThread(id).archived && db.chatThread(fork).pinned);
  await assert.rejects(call({ op: "chatSend", id, choice, input }), /恢复/);
  await call({ op: "chatRemoveProject", id: projectId });
  assert.equal(db.chatThread(id).projectId, undefined);
  await call({ op: "chatDelete", id });
  assert.equal(db.chatTurns(id).length, 0);
  assert.equal(db.chatTurns(fork).length, 2);
});

test("对话三种协议解析增量、UTF-8 分包、附件和完成事件，忽略推理与工具元数据", async (t) => {
  const { provider, call, seen, queue, end } = fixture(t);
  const token = randomUUID();
  const prompt = {
    text: "分析",
    files: [
      { name: "demo.png", type: "image/png" as const, data: "YWJj" },
      { name: "demo.txt", type: "text" as const, data: "测试正文" },
    ],
  };
  const a = await provider({ token });
  const b = await provider({ name: "B", protocol: "responses", token });
  const c = await provider({ name: "C", protocol: "messages", token });
  queue.push(
    stream(
      { choices: [{ delta: { reasoning_content: "忽略" } }] },
      { choices: [{ delta: { content: "答" } }] },
      { choices: [{ delta: { content: "复" }, finish_reason: "stop" }] },
    ),
    stream(
      { type: "response.output_text.delta", delta: "答复" },
      { type: "response.completed", response: { output_text: "答复" } },
    ),
    stream(
      {
        type: "content_block_delta",
        delta: { type: "thinking_delta", thinking: "忽略" },
      },
      {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "答复" },
      },
      { type: "message_stop" },
    ),
  );
  for (const choice of [a, b, c]) {
    const last = await end(
      await call({ op: "chatSend", choice, input: prompt }),
    );
    assert.equal(last.reply, "答复");
    assert.equal(last.status, "已完成");
  }
  assert.ok(seen[1].url.endsWith("/responses") && seen[1].body.store === false);
  assert.ok(
    seen[2].url.endsWith("/messages") &&
      seen[2].headers.get("x-api-key") === token &&
      !seen[2].headers.has("authorization"),
  );
  for (const req of seen) assert.match(JSON.stringify(req.body), /测试正文/);
  assert.match(JSON.stringify(seen[0].body), /image_url/);
  assert.match(JSON.stringify(seen[1].body), /input_image/);
  assert.match(JSON.stringify(seen[2].body), /media_type/);
});

test("对话异常和断流不冒充成功，错误脱敏，重试只替换未完成轮次", async (t) => {
  const { provider, call, seen, queue, end, db } = fixture(t);
  const choice = await provider();
  queue.push(
    new Response("私有错误片段", { status: 401 }),
    Response.redirect("https://elsewhere.test"),
    new Response("私有错误片段"),
    stream({ choices: [{ delta: { content: "部分内容" } }] }),
    answer(),
  );
  const id = await call({ op: "chatSend", input, choice });
  for (const reason of [/认证/, /重定向/, /协议/, /完整/]) {
    const failed = await end(id);
    assert.equal(failed.status, "失败");
    assert.match(failed.error!, reason);
    assert.doesNotMatch(JSON.stringify(failed), /私有错误片段/);
    await call({ op: "chatSend", id, choice, input, retry: failed.id });
  }
  const last = await end(id);
  assert.equal(last.status, "已完成");
  assert.equal(db.chatTurns(id).length, 1);
  assert.equal(seen.length, 5);
  assert.doesNotMatch(JSON.stringify(seen.at(-1)!.body), /部分内容/);
  await assert.rejects(
    call({ op: "chatSend", id, choice, input, retry: last.id }),
    /已变化/,
  );
});

test("对话同会话互斥，停止后晚到回复无法覆盖重试，其他会话不受影响", async (t) => {
  const { provider, call, db, queue, end } = fixture(t);
  const choice = await provider();
  let pending: ReadableStreamDefaultController<Uint8Array>;
  queue.push(
    new Response(
      new ReadableStream({
        /** 挂起首轮请求，手动控制停止后的迟到响应。 */
        start(c) {
          pending = c;
        },
      }),
    ),
    answer(),
    answer(),
  );
  const id = await call({ op: "chatSend", choice, input });
  const turn = db.chatTurns(id)[0];
  await assert.rejects(call({ op: "chatSend", id, choice, input }), /先停止/);
  await assert.rejects(
    call({ op: "chatRemoveProvider", id: choice.providerId }),
    /先停止/,
  );
  const other = await call({ op: "chatSend", choice, input });
  assert.equal((await end(other)).status, "已完成");
  await call({ op: "chatStop", id, turnId: turn.id });
  assert.equal(db.chatTurns(id)[0].status, "已停止");
  await call({ op: "chatSend", id, choice, input, retry: turn.id });
  pending!.enqueue(
    Buffer.from(
      'data: {"choices":[{"delta":{"content":"旧请求"}}]}\n\ndata: [DONE]\n\n',
    ),
  );
  pending!.close();
  await call({ op: "chatStop", id, turnId: turn.id });
  assert.equal((await end(id)).reply, "模拟完成");
  assert.equal(db.chatTurns(id).length, 1);
});

test("对话回写失败保留内存结果且不自动重发，恢复后可继续", async (t) => {
  const { call, provider, queue, seen, end, db } = fixture(t);
  const choice = await provider();
  const write = db.putChatTurn.bind(db);
  let block = true;
  t.mock.method(
    db,
    "putChatTurn",
    (thread: string, turn: Parameters<Store["putChatTurn"]>[1]) => {
      if (block && turn.status === "已完成") throw Error("存储失败");
      write(thread, turn);
    },
  );
  queue.push(answer("待复制的结果"), answer("新内容"));
  const id = await call({ op: "chatSend", input, choice });
  const failed = await end(id);
  assert.equal(failed.reply, "待复制的结果");
  assert.match(failed.error!, /复制/);
  assert.equal(seen.length, 1);
  block = false;
  await call({ op: "chatSend", input, choice, id });
  assert.equal((await end(id)).status, "已完成");
  assert.equal(db.chatTurns(id)[0].status, "失败");
  assert.equal(seen.length, 2);
  assert.doesNotMatch(JSON.stringify(seen.at(-1)!.body), /待复制的结果/);
});

test("对话跨 v3 增表迁移只备份一次，重启标记中断不自动发送", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-chat-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "hub.sqlite");
  const initial = new Store(file);
  initial.setPrefs({ ...initial.settings(), pause: true });
  initial.close();
  const prior = new DatabaseSync(file);
  prior.exec(
    "DROP TABLE chat_turns; DROP TABLE chat_threads; DROP TABLE chat_projects; DROP TABLE chat_providers;",
  );
  prior.close();
  const migrated = new Store(file);
  assert.equal(migrated.settings().pause, true);
  const choice: ChatChoice = {
    providerId: randomUUID(),
    model: "a",
    mode: "chat",
    effort: "auto",
    host: base.host,
    protocol: "chat",
  };
  const id = randomUUID();
  migrated.putChatThread({
    id,
    choice,
    updated: 1,
    pinned: false,
    archived: false,
    title: "历史对话",
  });
  migrated.putChatTurn(id, {
    id: randomUUID(),
    input,
    time: 1,
    providerName: "网关",
    choice,
    status: "生成中",
    reply: "",
  });
  migrated.close();
  const { call, seen } = fixture(t, file);
  const old = await call({ op: "chatRead", id });
  assert.equal(old.turns[0].status, "已停止");
  assert.equal(seen.length, 0);
  assert.equal(
    readdirSync(dir).filter((name) => name.includes("backup-")).length,
    1,
  );
});

test("对话供应商目录限于根路径，价格匿名读取并按模型归一，拒绝重定向和异常响应", async (t) => {
  const { call, queue, seen, provider } = fixture(t);
  const choice = await provider({ token: randomUUID() });
  const data = {
    id: choice.providerId,
    host: choice.host,
    protocol: choice.protocol,
  };
  for (const catalogPath of [
    "//elsewhere/path",
    "https://elsewhere.test",
    "/../foo",
    "/a/./b",
    "/%2e%2e",
    "/models?key=test",
    "/models#key",
    "/a\\path",
  ]) {
    assert.equal(
      request.safeParse({ op: "chatModels", data: { ...data, catalogPath } })
        .success,
      false,
    );
  }
  for (const modelOptions of [
    [{ id: "unknown" }],
    [{ id: choice.model }, { id: choice.model }],
    [{ id: choice.model, host: "https://elsewhere.test" }],
    [{ id: choice.model, auth: "custom" }],
    [{ id: choice.model, inputPrice: -1 }],
  ]) {
    assert.equal(
      request.safeParse({
        op: "chatSaveProvider",
        data: { ...base, modelOptions },
      }).success,
      false,
    );
  }
  const url = "http://prices.test:8010/list";
  assert.equal(
    request.safeParse({ op: "chatPrices", url: "file:///prices.json" }).success,
    false,
  );
  assert.equal(
    request.safeParse({ op: "chatPrices", url, token: "no" }).success,
    false,
  );
  assert.equal(
    describeAction({ op: "chatPrices", url }, undefined, false),
    undefined,
  );
  queue.push(
    Response.json({ data: [{ id: choice.model }] }),
    Response.json({
      data: [
        { id: "model-A", input: 0, output: 1.5, secret: "ignored" },
        { id: "model-B", pricing: { prompt: "0.000001", completion: "2e-6" } },
        { id: "no-price", input: null, output: 5 },
        { id: "bad-price", input: -1, output: 1 },
      ],
    }),
    new Response(null, {
      status: 302,
      headers: { location: "https://other.test" },
    }),
    new Response("private"),
  );
  assert.deepEqual(
    await call({
      op: "chatModels",
      data: { ...data, catalogPath: "/gateway/catalog.json" },
    }),
    [choice.model],
  );
  assert.equal(seen[0].url, base.host + "/gateway/catalog.json");
  assert.ok(seen[0].headers.has("authorization"));
  assert.deepEqual(await call({ op: "chatPrices", url }), [
    { id: "model-A", inputPrice: 0, outputPrice: 1.5 },
    { id: "model-B", inputPrice: 1, outputPrice: 2 },
  ]);
  await assert.rejects(call({ op: "chatPrices", url }), /无法读取价格源/);
  await assert.rejects(call({ op: "chatPrices", url }), /必须返回 JSON/);
  assert.equal(seen.length, 4);
  for (const req of seen.slice(1)) {
    assert.equal(req.url, url);
    assert.equal([...req.headers].length, 0);
    assert.deepEqual(req.body, {});
  }
});

test("对话逐模型协议与认证用于实际发送和探测，禁用与项目限制由引擎兜底", async (t) => {
  const { call, seen, queue, provider, end } = fixture(t);
  const token = randomUUID();
  const options: ProviderInput["modelOptions"] = [
    {
      id: "model-A",
      name: "快速问答",
      protocol: "messages",
      auth: "bearer",
      inputPrice: 0.8,
    },
    { id: "model-B", disabled: true },
  ];
  const a = await provider({
    token,
    modelOptions: options,
    catalogPath: "/services",
    allowProjects: false,
  });
  const id = a.providerId;
  const projectId = await call({
    op: "chatProject",
    name: "本地项目",
    pinned: false,
  });
  const choice: ChatChoice = { ...a, protocol: "messages" };
  const p = (await call({ op: "chatProviders" }))[0];
  assert.ok(p.hasKey && p.preferred === a.model && p.allowProjects === false);
  assert.deepEqual(p.modelOptions, options);
  await assert.rejects(
    call({ op: "chatDefault", id, model: "model-B" }),
    /可用模型/,
  );
  await assert.rejects(
    call({ op: "chatSend", choice: { ...a, model: "model-B" }, input }),
    /重新选择/,
  );
  await assert.rejects(call({ op: "chatSend", choice: a, input }), /重新选择/);
  await assert.rejects(
    call({ op: "chatSend", choice, input, projectId }),
    /未允许项目/,
  );
  assert.equal(seen.length, 0);
  queue.push(
    Response.json({ content: [{ type: "text", text: "done" }] }),
    answer(),
    stream({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
  );
  const thread = await call({ op: "chatSend", choice, input });
  assert.equal((await end(thread)).status, "已完成");
  assert.equal(seen[0].url, base.host + "/messages");
  assert.ok(
    seen[0].headers.get("authorization") === "Bearer " + token &&
      !seen[0].headers.has("x-api-key"),
  );
  assert.equal(seen[0].body.model, "model-A");
  assert.ok(!JSON.stringify(seen[0].body).includes("快速问答"));
  await call({ op: "chatUpdate", id: thread, data: { projectId } });
  await assert.rejects(
    call({ op: "chatSend", id: thread, choice, input }),
    /未允许项目/,
  );
  const data = { id, host: a.host, protocol: a.protocol };
  assert.deepEqual(
    await call({ op: "chatTest", data, model: a.model, auth: "none" }),
    { streaming: false },
  );
  assert.ok(
    !seen[1].headers.has("authorization") && !seen[1].headers.has("x-api-key"),
  );
  assert.deepEqual(
    await call({ op: "chatTest", data, model: a.model, auth: "x-api-key" }),
    { streaming: true },
  );
  assert.ok(
    seen[2].headers.get("x-api-key") === token &&
      !seen[2].headers.has("authorization"),
  );
  assert.ok(!JSON.stringify(seen[2].body).includes(input.text));
  assert.equal((await call({ op: "chatRead", id: thread })).turns.length, 1);
  await call({
    op: "chatSaveProvider",
    data: {
      ...base,
      id,
      token: "",
      modelOptions: [{ id: "model-A", disabled: true }],
    },
  });
  const [updated] = await call({ op: "chatProviders" });
  assert.ok(!updated.hasKey && updated.preferred === "model-B");
  await call({
    op: "chatSaveProvider",
    data: {
      ...base,
      id,
      modelOptions: base.models.map((id) => ({ id, disabled: true })),
    },
  });
  assert.equal((await call({ op: "chatProviders" }))[0].preferred, undefined);
});
