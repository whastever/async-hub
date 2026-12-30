import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";
import { ChatUpdates } from "../../../apps/engine/src/chat/chat-updates.ts";

// 供应商只提供测试帧。IPC、窗口绘制、进度检查点、重启与交接列表均走产品实现。
const desktop = desktopTest(),
  file = join(desktop.profile, "hub.sqlite");
const errors = [],
  id = randomUUID();
let app,
  page,
  response,
  calls = 0;
/** 逐帧发送，等待桌面确认后才继续。 */
function frame(event) {
  response.write("data: " + JSON.stringify(event) + "\n\n");
}
const server = createServer(async (req, res) => {
  for await (const _ of req) {
  }
  calls++;
  response = res;
  res.writeHead(200, { "content-type": "text/event-stream" });
  frame({ type: "response.created", sequence_number: 0, response: { id: "local" } });
  frame({
    type: "response.output_item.added",
    sequence_number: 1,
    item: {
      id: "x",
      type: "web_search_call",
      status: "in_progress",
      action: { type: "search", query: "临时核对" },
    },
  });
});
/** 在同一临时目录重开原会话，不创建模型连接测试或使用日常账号。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await page.locator(".chat-link").filter({ hasText: "定稿核对" }).first().click();
  await page.locator(".chat-turn").first().waitFor();
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const db = new Store(file),
    providerId = randomUUID(),
    host = "http://127.0.0.1:" + server.address().port + "/v1";
  const choice = {
    providerId,
    host,
    protocol: "responses",
    model: "demo",
    mode: "chat",
    effort: "auto",
  };
  db.putChatProvider({
    id: providerId,
    name: "回环",
    host,
    protocol: "responses",
    enabled: true,
    models: ["demo", "next"],
  });
  db.putChatThread({ id, title: "定稿核对", choice, updated: 1, archived: false, pinned: true });
  const first = {
    id: randomUUID(),
    time: 1,
    choice,
    input: { text: "公开提问", files: [] },
    reply: "工具依赖回复",
    providerName: "回环",
    status: "已完成",
  };
  const updates = new ChatUpdates(first, () => {});
  updates.operation("tool", "tool", false, { name: "fixture" });
  for (let i = 0; i < 120; i++) updates.step("message:" + i, "进度" + i);
  assert.equal(first.omittedActivity.done, 1);
  db.putChatTurn(id, first);
  db.putChatTurn(id, {
    id: randomUUID(),
    time: 2,
    choice,
    input: { text: "普通提问", files: [] },
    reply: "可交接内容",
    providerName: "回环",
    status: "已完成",
  });
  db.close();
  await launch();
  await page.getByRole("button", { name: "文字交接", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "文字交接" });
  await sheet.getByLabel("交接接收方").selectOption({ label: "回环 · next" });
  await sheet.getByText("第 2 轮 · 回复", { exact: true }).waitFor();
  assert.equal(await sheet.getByText("第 1 轮 · 提问", { exact: true }).count(), 1);
  assert.equal(await sheet.getByText("第 1 轮 · 回复", { exact: true }).count(), 0);
  await sheet.getByRole("button", { name: "取消交接" }).click();
  assert.equal(calls, 0);
  await page.evaluate(
    ({ id, choice }) =>
      window.hub.call({ op: "chatSend", id, choice, input: { text: "核对定稿", files: [] } }),
    { id, choice },
  );
  await page.locator(".chat-stage-label").filter({ hasText: "搜索" }).waitFor();
  const sql = new DatabaseSync(file, { readOnly: true });
  try {
    const deadline = Date.now() + 5000;
    const read = sql.prepare(
      "SELECT stage,checkpoint,partial FROM chat_delivery WHERE thread=? AND closed IS NULL",
    );
    while (!read.get(id)?.checkpoint?.includes("联网搜索") && Date.now() < deadline)
      await new Promise((done) => setTimeout(done, 50));
    const record = read.get(id);
    assert.equal(record.stage, "accepted");
    assert.equal(record.partial, "");
    assert.equal(JSON.parse(record.checkpoint).progress.stage, "联网搜索");
    assert.ok(!record.checkpoint.includes("临时核对"));
  } finally {
    sql.close();
  }
  frame({
    type: "response.output_item.done",
    sequence_number: 2,
    item: { id: "x", type: "web_search_call", status: "completed" },
  });
  frame({
    type: "response.output_text.delta",
    sequence_number: 3,
    item_id: "m",
    delta: "临时首段",
  });
  await page.getByText("临时首段", { exact: true }).waitFor();
  frame({
    type: "response.completed",
    sequence_number: 5,
    response: {
      id: "local",
      status: "completed",
      output: [{ type: "message", id: "m", content: [{ type: "output_text", text: "修订定稿" }] }],
    },
  });
  response.end();
  await page.getByText("修订定稿", { exact: true }).waitFor();
  assert.equal(await page.getByText("临时首段", { exact: true }).count(), 0);
  await app.close();
  app = undefined;
  await launch();
  await page.getByText("修订定稿", { exact: true }).waitFor();
  assert.equal(calls, 1);
  assert.deepEqual(errors, []);
  console.log("通过 · 工具淘汰后交接排除、无正文公开阶段、缺帧定稿、重开一致，回环仅一次");
} finally {
  await app?.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
