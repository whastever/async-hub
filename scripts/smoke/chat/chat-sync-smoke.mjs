import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest(),
  file = join(desktop.profile, "hub.sqlite");
const id = randomUUID(),
  other = randomUUID(),
  errors = [];
let app,
  page,
  res,
  requests = 0,
  expected = "";
const server = createServer(async (req, reply) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  const messages = JSON.parse(text).messages;
  if (messages[0].content.includes("代用户")) {
    reply.end(
      JSON.stringify({
        choices: [
          { message: { content: "继续检查吗？" }, finish_reason: "stop" },
        ],
      }),
    );
    return;
  }
  requests++;
  res = reply;
  reply.writeHead(200, { "content-type": "text/event-stream" });
  write("流式首段。");
});
/** 仅把合成正文送到本次回环连接，预期正文独立累计。 */
function write(text, final = false) {
  expected += text;
  res.write(
    "data: " +
      JSON.stringify({
        choices: [
          { delta: { content: text }, ...(final && { finish_reason: "stop" }) },
        ],
      }) +
      "\n\n",
  );
  if (final) res.end();
}
/** 等待窗口真实处理到指定正文，无论该轮在不在视口。 */
async function current() {
  await page.waitForFunction(
    (value) =>
      document
        .querySelector(".chat-turn:last-child .chat-answer")
        ?.textContent.trim() === value,
    expected,
  );
}
/** 等待隔离主进程实际观测到指定竞态。 */
async function seen(flag) {
  await app.evaluate(async (_, name) => {
    const until = Date.now() + 8000;
    while (!globalThis.syncTest[name]) {
      if (Date.now() > until) throw Error("未进入" + name);
      await new Promise((done) => setTimeout(done, 20));
    }
  }, flag);
}
/** 只向隐藏测试窗口派发传输事件，不启停真实开发引擎。 */
async function signal(kind) {
  await app.evaluate(
    ({ BrowserWindow }, { kind, id }) =>
      BrowserWindow.getAllWindows()[0].webContents.send("hub:event", {
        kind,
        id,
      }),
    { kind, id },
  );
}
/** 以实际绘制帧为界再比较滚动位置。 */
async function painted() {
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done(true))),
      ),
  );
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const db = new Store(file);
  const choice = {
    providerId: randomUUID(),
    protocol: "chat",
    mode: "chat",
    model: "demo",
    host: "http://127.0.0.1:" + server.address().port + "/v1",
    effort: "auto",
  };
  db.putChatProvider({
    id: choice.providerId,
    name: "回环",
    enabled: true,
    protocol: "chat",
    host: choice.host,
    models: ["demo"],
  });
  db.setPrefs({ ...db.settings(), alerts: false });
  const ids = [];
  for (const [thread, title, count] of [
    [id, "流式翻页", 40],
    [other, "另一条短会话", 1],
  ]) {
    db.putChatThread({
      id: thread,
      choice,
      title,
      pinned: true,
      archived: false,
      updated: 1,
    });
    for (let i = 1; i <= count; i++) {
      const turn = randomUUID();
      if (thread === id) ids.push(turn);
      db.putChatTurn(thread, {
        id: turn,
        time: 1,
        choice,
        input: { text: "第 " + i + " 条问题", files: [] },
        reply: "历史回答 " + i,
        providerName: "回环",
        status: "已完成",
      });
    }
  }
  db.close();
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  await app.evaluate(({ ipcMain, BrowserWindow }, id) => {
    BrowserWindow.getAllWindows()[0].setSize(1050, 740);
    const handler = ipcMain._invokeHandlers.get("hub:call");
    const stats = (globalThis.syncTest = { heads: 0, frames: [], older: 0 });
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", async (e, c) => {
      const result = await handler(e, c);
      if (c.id !== id || !result.data) return result;
      if (c.op === "chatRead") {
        if (c.page?.before) {
          stats.older++;
          if (stats.hold) {
            stats.hold = false;
            await new Promise((resolve) => {
              stats.release = resolve;
            });
          }
        } else stats.heads++;
      }
      if (c.op === "chatProgress") {
        const d = result.data;
        stats.frames.push({
          kind: d.sync?.kind,
          length: d.reply.length,
          from: c.since?.revision,
          revision: d.revision,
        });
        // 丢掉一次成功的返回，同时把旧版本重复交给窗口，模拟跨进程乱序。
        if (stats.drop && stats.last) {
          stats.drop = false;
          stats.dropped = true;
          return stats.last;
        }
        stats.last = result;
      }
      return result;
    });
  }, id);
  const box = page.getByLabel("输入消息", { exact: true });
  const list = page.locator(".chat-transcript");
  const earlier = page.getByRole("button", {
    name: "加载更早的消息",
    exact: true,
  });
  const bottom = page.getByRole("button", { name: "滚动到底部", exact: true });
  const thread = page
    .locator(".chat-link")
    .filter({ hasText: "流式翻页" })
    .first();
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await thread.click();
  await earlier.waitFor();
  await box.fill("开始发送");
  await box.press("Enter");
  await page.getByText("流式首段。", { exact: true }).waitFor();
  await current();
  const initial = await app.evaluate(() => {
    globalThis.syncTest.hold = true;
    return globalThis.syncTest.heads;
  });
  await list.evaluate((el) => (el.scrollTop = 0));
  await bottom.waitFor();
  await earlier.click();
  await seen("release");
  write("补页在途。");
  await current();
  await app.evaluate(() => {
    globalThis.syncTest.drop = true;
  });
  write("被丢掉的片段。");
  await seen("dropped");
  assert.doesNotMatch(await list.innerText(), /被丢掉的片段/);
  write("后续片段。");
  await current();
  const gaps = await app.evaluate(() => {
    const s = globalThis.syncTest;
    s.release();
    return { heads: s.heads, frame: s.frames.at(-1) };
  });
  assert.equal(gaps.heads, initial);
  assert.equal(gaps.frame.kind, "append");
  assert.equal(gaps.frame.length, "被丢掉的片段。后续片段。".length);
  const row = page.locator("#chat-turn-" + ids[17]);
  await row.waitFor();
  await list.evaluate((el) => (el.scrollTop = 140));
  await bottom.waitFor();
  await box.focus();
  await painted();
  const top = (await row.boundingBox()).y;
  write("仍在回看。");
  await current();
  await painted();
  assert.ok(Math.abs((await row.boundingBox()).y - top) < 2);
  assert.equal(await box.evaluate((el) => document.activeElement === el), true);
  await page
    .locator(".chat-link")
    .filter({ hasText: "另一条短会话" })
    .first()
    .click();
  await earlier.waitFor({ state: "hidden" });
  write("切走期间。");
  await thread.click();
  await current();
  await row.waitFor();
  await painted();
  assert.ok(
    Math.abs((await row.boundingBox()).y - top) < 2,
    "切回时没有恢复原阅读位置",
  );
  await signal("offline");
  // 原状态行仍在末轮的语义树中。上翻时只在屏幕底部显示同一状态，不抢焦点或锚点。
  await page
    .locator("header .engine-brief")
    .filter({ hasText: "引擎离线" })
    .waitFor();
  const offline = "引擎已失联，等待核对本轮结果";
  await page
    .locator(".chat-stage-label")
    .filter({ hasText: offline })
    .waitFor();
  const pinned = page.locator(".chat-running-status");
  await pinned.filter({ hasText: offline }).waitFor();
  assert(
    await pinned.evaluate((el) => {
      const box = el.getBoundingClientRect(),
        view = document
          .querySelector(".chat-transcript")
          .getBoundingClientRect();
      const title = document
        .querySelector(".chat-stage-label")
        .getBoundingClientRect();
      return (
        box.top >= view.bottom - 1 &&
        box.bottom <= innerHeight &&
        title.top >= view.bottom
      );
    }),
  );
  assert.ok(Math.abs((await row.boundingBox()).y - top) < 2);
  write("重连后取回。");
  await signal("online");
  await current();
  await painted();
  assert.ok(Math.abs((await row.boundingBox()).y - top) < 2);
  await bottom.click();
  await bottom.waitFor({ state: "hidden" });
  await pinned.waitFor({ state: "hidden" });
  write("恢复跟随。".repeat(120));
  await current();
  await page.waitForFunction(() => {
    const el = document.querySelector(".chat-transcript");
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
  });
  write("完整结束。", true);
  await current();
  await page
    .getByRole("button", { name: "停止生成", exact: true })
    .waitFor({ state: "hidden" });
  await page
    .locator(".chat-turn:last-child .chat-total")
    .filter({ hasText: "已完成" })
    .waitFor();
  const sql = new DatabaseSync(file, { readOnly: true });
  const stored = JSON.parse(
    sql
      .prepare(
        "SELECT data FROM chat_turns WHERE thread=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(id).data,
  );
  sql.close();
  assert.equal(stored.reply, expected);
  assert.equal(stored.status, "已完成");
  assert.equal(
    await list.locator(".chat-turn:last-child .chat-answer").count(),
    1,
  );
  assert.equal(requests, 1);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 挂起补页同时生成、丢帧和重复帧只追赶缺失字符、切换锚点、离线恢复、不抢焦点、回底、SQLite 定稿一致，模型调用一次",
  );
} finally {
  await app?.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
