import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { desktopTest } from "../../desktop-test.mjs";

// 多次启动复用本次独有的 profile，回环服务只记录用户测试文本，不触及真实账号。
const desktop = desktopTest();
const calls = [],
  errors = [];
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const payload = JSON.parse(raw);
  if (payload.messages[0].content.includes("代用户")) {
    res.end(
      JSON.stringify({
        choices: [
          { message: { content: "试着核对。" }, finish_reason: "stop" },
        ],
      }),
    );
    return;
  }
  calls.push(payload.messages.at(-1).content);
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (calls.length === 1) {
    res.write('data: {"choices":[{"delta":{"content":"收到的部分答复"}}]}\n\n');
    return;
  }
  res.end(
    'data: {"choices":[{"delta":{"content":"已处理"},"finish_reason":"stop"}]}\n\n',
  );
});
let app, page;
/** 按可访问名称定位操作，避免点到其他会话的同名菜单。 */
function button(name) {
  return page.getByRole("button", { name, exact: true });
}
/** 每次启动均采用隐藏实例，等待引擎的真实状态回复。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await launch();
  await page.evaluate(async (port) => {
    await window.hub.call({ op: "pref", data: { alerts: false } });
    await window.hub.call({
      op: "chatSaveProvider",
      data: {
        host: "http://127.0.0.1:" + port + "/v1",
        name: "本机队列",
        models: ["demo"],
        protocol: "chat",
        enabled: true,
      },
    });
  }, server.address().port);
  await button("对话").click();
  let box = page.getByLabel("输入消息", { exact: true });
  await box.fill("队列重启核对");
  await box.press("Enter");
  await page.getByText("收到的部分答复", { exact: true }).waitFor();
  await page.getByText("排队内容和附件存本机").waitFor();
  for (const text of ["第一条", "第二条", "第三条"]) {
    await box.fill(text);
    await box.press("Enter");
    await page.locator(".queue-row").filter({ hasText: text }).waitFor();
    await page.waitForFunction(
      () => !document.querySelector(".chat-composer textarea").value,
    );
  }
  assert.deepEqual(calls, ["队列重启核对"]);
  await app.close();
  app = undefined;
  await launch();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 680),
  );
  await button("对话").click();
  await page
    .locator(".chat-link")
    .filter({ hasText: "队列重启核对" })
    .first()
    .click();
  // 分别阻断领取回包和确认请求。引擎和窗口真实退出，只有 IPC 边界使用替身。
  for (const beforeReceipt of [true, false]) {
    await page.getByText(/重启后已暂停/).waitFor();
    await app.evaluate(({ ipcMain }, beforeReceipt) => {
      const invoke = ipcMain._invokeHandlers.get("hub:call");
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (e, cmd) => {
        if (beforeReceipt && cmd.op === "chatQueueTake") {
          const result = await invoke(e, cmd);
          globalThis.held = result.data?.input?.text;
        } else if (!beforeReceipt && cmd.op === "chatQueue" && cmd.action === "remove") {
          globalThis.held = "确认";
        } else return invoke(e, cmd);
        return new Promise(() => {});
      });
    }, beforeReceipt);
    await page.locator(".queue-row").last().getByRole("button", { name: "取回草稿" }).click();
    const deadline = Date.now() + 5000;
    while (!(await app.evaluate(() => globalThis.held)) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(await app.evaluate(() => globalThis.held), beforeReceipt ? "第三条" : "确认");
    assert.equal(
      await page.locator(".chat-composer textarea").inputValue(),
      beforeReceipt ? "" : "第三条",
    );
    await app.close();
    app = undefined;
    await launch();
    await button("对话").click();
    await page.locator(".chat-link").filter({ hasText: "队列重启核对" }).first().click();
  }
  const inbox = page.getByRole("region", { name: "待发消息" });
  await inbox.getByText(/重启后已暂停/).waitFor();
  await page.getByText("已送达，答复未完整", { exact: true }).waitFor();
  await page.getByText("收到的部分答复", { exact: true }).waitFor();
  assert.deepEqual(calls, ["队列重启核对"]);
  const rows = inbox.locator(".queue-row");
  const names = rows.locator(":scope > span");
  assert.deepEqual(
    await names.allInnerTexts(),
    ["第一条", "第二条", "第三条"].map((n) => "demo · " + n),
  );
  await page.screenshot({
    path: "test-results/queue-restart.png",
    scale: "css",
  });
  await rows.nth(2).getByLabel("更多操作").click();
  await rows.nth(2).getByLabel("上移").click();
  await rows.nth(1).filter({ hasText: "第三条" }).waitFor();
  await rows.first().getByLabel("更多操作").click();
  await rows.first().getByLabel("编辑", { exact: true }).click();
  await inbox.getByLabel("编辑排队消息").fill("修订后的第一条");
  await inbox.getByRole("button", { name: "保存", exact: true }).click();
  await rows.first().filter({ hasText: "修订后的第一条" }).waitFor();
  await rows.last().getByRole("button", { name: "取回草稿" }).click();
  box = page.getByLabel("输入消息", { exact: true });
  await page.waitForFunction(
    () => document.querySelector(".chat-composer textarea").value === "第二条",
  );
  assert.equal(await box.inputValue(), "第二条");
  await rows.nth(2).waitFor({state:'detached'});
  assert.equal(await rows.count(), 2);
  assert.deepEqual(calls, ["队列重启核对"]);
  await button("核对后继续").click();
  await inbox.waitFor({ state: "hidden" });
  await page.getByText("已处理", { exact: true }).nth(1).waitFor();
  assert.deepEqual(calls, ["队列重启核对", "修订后的第一条", "第三条"]);
  assert.equal(await box.inputValue(), "第二条");
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 真实重启暂停、部分答复、三条原序、移动、修改、取回、显式继续、请求次数与草稿隔离",
  );
} finally {
  await app?.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
