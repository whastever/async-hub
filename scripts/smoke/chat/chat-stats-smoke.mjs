import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";

const desktop = desktopTest();
let app;
try {
  // 临时会话包含一条只有阶段计时的旧回复和一条有完整统计的新回复。
  const store = new Store(join(desktop.profile, "hub.sqlite"));
  const time = Date.now() - 300000;
  const id = randomUUID();
  const choice = {
    providerId: randomUUID(),
    protocol: "codex",
    host: "codex://local",
    codexAuthId: randomUUID(),
    model: "gpt-6.3-astra",
    mode: "chat",
    effort: "auto",
  };
  store.putChatThread({
    id,
    choice,
    title: "旧回复复核",
    pinned: false,
    archived: false,
    updated: time,
  });
  const turn = {
    id: randomUUID(),
    choice,
    time,
    providerName: "本地 Codex",
    status: "已完成",
    elapsedMs: 94000,
    input: { text: "讨论几个技术分享选题", files: [] },
    reply: "可以从团队使用 AI 的实际案例讲起。",
    progress: {
      stage: "生成回复",
      since: time + 13400,
      firstTextMs: 13400,
      reasoningMs: 5900,
    },
  };
  store.putChatTurn(id, turn);
  // 旧轮没有准备计时，且没有可展开的操作。失败时只显示最后观察到的阶段。
  const failedId = randomUUID();
  store.putChatThread({
    id: failedId, choice, title: "异常阶段复核", pinned: false, archived: false, updated: time,
  });
  store.putChatTurn(failedId, {
    ...turn, id: randomUUID(), status: "失败", reply: "", elapsedMs: 500,
    error: "模拟连接中断", progress: {stage: "连接服务", since: time, reasoningMs: 0},
    stats: {connectionMs: 500, toolCalls: 0, toolMs: 0},
  });
  store.putChatTurn(id, {
    ...turn,
    id: randomUUID(),
    time: time + 100000,
    reply: "选一个团队实际遇到的问题，说明如何验证改动。",
    stats: {
      inputTokens: 9200,
      outputTokens: 1080,
      firstMessageMs: 3200,
      firstTextMs: 13400,
      toolMs: 0,
      toolCalls: 0,
      requests: 1,
    },
  });
  // 只在临时受管目录建立用量记录。第三轮有原生绑定，前两轮不能借用其数据。
  const homeKey = randomUUID();
  store.putCodexAccount({
    id: choice.codexAuthId,
    source: "managed",
    homeKey,
    identityKey: "fixture",
    name: "临时认证",
    status: "已登录",
    createdAt: time,
  });
  const old = { ...turn, id: randomUUID(), time: time + 200000 };
  const threadId = "01941f29-7c00-7000-8000-000000000001";
  const turnId = randomUUID();
  store.putChatTurn(id, old);
  store.putNativeBinding(id, old.id, {
    owner: id,
    threadId,
    turnId,
    account: "fixture",
    attachments: false,
    references: [],
    files: 0,
  });
  const dir = join(store.codexRoot(), homeKey, "sessions", "2025", "01", "01");
  mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "session_meta", payload: { id: threadId } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId, model_context_window: 128000 } },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "AgentMessage" },
      },
    },
    {
      type: "token_usage_record",
      payload: {
        thread_id: threadId,
        turn_id: turnId,
        response_id: "one",
        usage: { input_tokens: 8800, output_tokens: 2600 },
        turn_token_usage: { input_tokens: 8800, output_tokens: 2600 },
      },
    },
    { type: "event_msg", payload: { type: "task_complete", turn_id: turnId } },
  ];
  writeFileSync(
    join(dir, "rollout-2025-01-01T00-00-00-" + threadId + ".jsonl"),
    lines.map((line) => JSON.stringify(line)).join("\n"),
  );
  store.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(8500);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await page
    .locator(".chat-link")
    .filter({ hasText: "旧回复复核" })
    .first()
    .click();
  const stats = page.locator(".chat-stats-trigger");
  const panel = page.getByRole("tooltip");
  await stats.nth(2).filter({ hasText: "11.4K" }).waitFor();
  assert.equal(await page.locator(".chat-activity").count(), 0);
  assert.equal(await page.locator(".chat-receipt > .chat-total").first().innerText(), "已完成 · 用时 1 分钟 34 秒");
  for (const n of [2, 1, 0]) {
    await stats.nth(n).hover();
    await panel.waitFor();
    const title = await panel.innerText();
    assert.match(title, /13\.4s/);
    assert.match(title, /5\.9s/);
    assert.doesNotMatch(title, /连接服务|准备上下文/);
    if (n === 2) {
      assert.match(title, /输入\s*8\.8K\s*输出\s*2\.6K/);
      assert.match(title, /~27\.7 t\/s/);
      assert.match(title, /请求\s*1/);
    } else if (n === 1) {
      assert.match(title, /首条消息\s*3\.2s/);
      assert.match(title, /正文首字\s*13\.4s/);
      assert.match(title, /9\.2K/);
      assert.match(title, /~11\.5 t\/s/);
      assert.match(title, /请求\s*1/);
      assert.match(title, /模型响应\s*94s/);
      assert.match(title, /工具调用\s*0ms/);
    } else {
      assert.match(title, /此轮未保存/);
      assert.match(title, /总耗时\s*94s/);
      assert.doesNotMatch(title, /工具调用|模型响应|输出速率|请求/);
    }
    assert.doesNotMatch(title, /未知/);
    await panel.screenshot({
      path: "test-results/chat-stats-" + n + ".png",
      scale: "css",
    });
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
  }
  const meter = page.getByRole("button", { name: "上下文窗口" });
  await meter.focus();
  await panel.waitFor();
  assert.match(await panel.innerText(), /已用 8%/);
  assert.match(await panel.innerText(), /11,400.*128,000/);
  assert.match(await panel.innerText(), /剩余约 116,600/);
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  const turns = await page.evaluate(
    async (id) => (await window.hub.call({ op: "chatRead", id })).turns,
    id,
  );
  assert.equal(turns[2].stats, undefined);
  await page.locator(".chat-link").filter({hasText: "异常阶段复核"}).first().click();
  await page.getByText(/最后阶段 · 连接服务.*模拟连接中断/).waitFor();
  assert.equal(await page.locator(".chat-activity").count(), 0);
  await stats.focus();
  await panel.waitFor();
  assert.match(await panel.innerText(), /连接服务\s*0\.5s/);
  assert.doesNotMatch(await panel.innerText(), /准备上下文/);
  console.log("通过 · 已保存、缺失和本机补读的统计分开显示，补读未改写旧回复");
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
