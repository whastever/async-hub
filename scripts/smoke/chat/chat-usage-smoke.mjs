import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";
const test = desktopTest();
const id = randomUUID(),
  projectId = randomUUID(),
  providerId = randomUUID(),
  errors = [];
let app,
  page,
  invocations = 0;
// 回环网关只返回合成回执，真实发送次数与 SQLite 明细逐项对照。
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const calls = ++invocations;
  if (calls === 1) {
    res.writeHead(429);
    res.end();
    return;
  }
  const suggestion = JSON.parse(body).messages[0].content.includes("代用户");
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "x-request-id": "server-local-" + calls,
  });
  /** 流尾的用量帧与正文属于同一次请求。 */
  const frame = (data) => res.write("data: " + JSON.stringify(data) + "\n\n");
  frame({
    model: "demo",
    choices: [{ delta: { content: suggestion ? "怎样复查？" : "本轮回答" } }],
    ...(calls === 2
      ? { usage: { prompt_tokens: 90, completion_tokens: 10 } }
      : {}),
  });
  frame({ model: "demo", choices: [{ delta: {}, finish_reason: "stop" }] });
  if (calls !== 4)
    frame({
      choices: [],
      usage: suggestion
        ? { prompt_tokens: 7, completion_tokens: 3 }
        : { prompt_tokens: 80, completion_tokens: 70 },
    });
  res.end("data: [DONE]\n\n");
});
/** 只连接隐藏测试窗口。 */
async function launch() {
  app = await test.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1080, 780),
  );
  await page.locator("h1").waitFor();
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
}
/** 所有统计通过主窗口公开的只读命令取得。 */
const call = (m) => page.evaluate((m) => window.hub.call(m), m);
/** 区分用量页与对话区中名称相近的操作。 */
const btn = (name) => page.getByRole("button", { name, exact: true });
/** 每次打开详情后重新定位当前用量对话框。 */
const dialog = () => page.getByRole("dialog");
/** 已确认终态后才能重试同一气泡。 */
async function finished() {
  await page.waitForFunction(
    async () => !(await window.hub.call({ op: "chatList" })).running.length,
  );
  return (await call({ op: "chatRead", id })).turns.at(-1);
}
/** 从真实设置入口打开，复核主窗口最近操作不受影响。 */
async function open() {
  await btn("设置").click();
  await btn("模型与集成").click();
  await btn("用量中心").click();
  await dialog()
    .getByText(/本机已观察 4 条 · 160 Token/)
    .waitFor();
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const db = new Store(join(test.profile, "hub.sqlite"));
  const choice = {
    providerId,
    host: "http://127.0.0.1:" + server.address().port + "/v1",
    mode: "chat",
    effort: "auto",
    protocol: "chat",
    model: "demo",
  };
  db.putChatProvider({
    id: providerId,
    host: choice.host,
    protocol: "chat",
    name: "计量演练",
    enabled: true,
    models: ["demo"],
    modelOptions: [{ id: "demo", inputPrice: 1, outputPrice: 2 }],
  });
  db.putChatProject({ id: projectId, name: "用量演练项目", pinned: true });
  db.putChatThread({
    id,
    projectId,
    title: "回执核对",
    pinned: true,
    archived: false,
    updated: Date.now(),
    plainChat: true,
    choice,
  });
  db.close();
  await launch();
  const send = {
    op: "chatSend",
    id,
    choice,
    input: { text: "核对计量", files: [] },
  };
  await call(send);
  const failed = await finished();
  assert.equal(failed.status, "失败");
  await call({ ...send, retry: failed.id, suggest: true });
  const success = await finished();
  assert.equal(success.status, "已完成");
  assert.equal(success.stats.inputTokens,80);
  assert.equal(success.stats.outputTokens,70);
  await page.waitForFunction(
    async (id) =>
      (await window.hub.call({ op: "chatRead", id })).turns.at(-1).prediction,
    id,
  );
  await call(send);
  await finished();
  await btn("对话").click();
  await page
    .locator(".chat-link")
    .filter({ hasText: "回执核对" })
    .first()
    .click();
  await page.locator("#chat-turn-" + success.id + " .usage-inline").click();
  await dialog()
    .getByText(/本机已观察 3 条 · 160 Token/)
    .waitFor();
  await dialog().locator("summary").filter({ hasText: "重试" }).click();
  await dialog()
    .getByText(/输入 80 · 输出 70/)
    .waitFor();
  assert.doesNotMatch(
    await dialog().innerText(),
    /server-local|核对计量|本轮回答/,
  );
  await page.screenshot({
    path: "test-results/usage-detail.png",
    scale: "css",
  });
  await page.keyboard.press("Escape");
  await open();
  await dialog()
    .getByText(/用量未知 2 条/)
    .waitFor();
  await dialog()
    .getByText(/额度未知/)
    .waitFor();
  await page.getByLabel("用量项目").selectOption(projectId);
  await dialog().locator("summary").first().waitFor();
  await page.getByLabel("用量模型").selectOption("demo");
  await dialog().locator("summary").first().waitFor();
  await page.getByLabel("请求用途").selectOption({ label: "后台追问" });
  await dialog()
    .getByText(/本机已观察 1 条 · 10 Token/)
    .waitFor();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 660),
  );
  await page.emulateMedia({ colorScheme: "dark" });
  await dialog().locator("summary").click();
  assert(
    await dialog()
      .locator(".usage-center")
      .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
  );
  await page.screenshot({
    path: "test-results/usage-center.png",
    scale: "css",
  });
  await page.getByLabel("统计日期").fill("2000-01-01");
  await dialog()
    .getByText(/此范围没有/)
    .waitFor();
  await app.close();
  await launch();
  await open();
  // 仅为本轮隐藏窗口模拟一个可读额度的账号，不触碰用户的登录目录。
  await app.evaluate(({ ipcMain }) => {
    const handler = ipcMain._invokeHandlers.get("hub:call");
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", async (e, m) => {
      if (m.op === "chatQuota")
        return {
          data: {
            time: Date.now(),
            account: "quota-test",
            windows: [
              {
                kind: "主窗口",
                minutes: 300,
                used: 84,
                reset: Date.now() + 1000,
              },
            ],
          },
        };
      const reply = await handler(e, m);
      if (m.op === "chatUsage") reply.data.providers[0].quota = true;
      return reply;
    });
  });
  await btn("刷新明细").click();
  await btn("读取当前额度").click();
  await dialog()
    .getByText(/剩余额度较低/)
    .waitFor();
  await dialog()
    .getByText(/额度窗口已重置/)
    .waitFor();
  assert.equal(invocations, 4);
  assert.deepEqual(errors, []);
  console.log(
    "✓ 回环四次实际 HTTP 调用，三条同提交回执与一次未知，日期、模型、项目、用途筛选，浅深色与重启回读",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  server.closeAllConnections();
  server.close();
  rmSync(test.profile, { recursive: true, force: true });
}
