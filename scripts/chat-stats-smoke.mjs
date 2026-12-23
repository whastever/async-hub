import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "./desktop-test.mjs";
import { Store } from "../apps/engine/src/store.ts";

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
  store.putChatTurn(id, {
    ...turn,
    id: randomUUID(),
    time: time + 100000,
    reply: "选一个团队实际遇到的问题，说明如何验证改动。",
    stats: {
      inputTokens: 9200,
      outputTokens: 1080,
      firstTextMs: 13400,
      toolMs: 0,
      toolCalls: 0,
      requests: 1,
    },
  });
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
  for (const n of [1, 0]) {
    await stats.nth(n).hover();
    await panel.waitFor();
    const title = await panel.innerText();
    assert.match(title, /13\.4s/);
    assert.match(title, /5\.9s/);
    if (n === 1) {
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
  console.log("通过 · 新旧对话分开显示、未记录数据与零耗时区分");
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
