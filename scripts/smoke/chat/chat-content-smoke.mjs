import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

// 限定到本次 profile。用两份同号历史和真实 IPC 验证内容编号、逐片返回和旧页面失效。
const desktop = desktopTest();
const file = join(desktop.profile, "hub.sqlite");
const id = randomUUID(),
  other = randomUUID(),
  turn = randomUUID();
const db = new Store(file);
const choice = {
  providerId: randomUUID(),
  protocol: "chat",
  host: "https://model.test",
  mode: "chat",
  model: "demo",
  effort: "auto",
};
const data = "甲乙丙丁🌍".repeat(6000);
const png = readFileSync("resources/icon.png", "base64");
const tail = "末尾只应在展开后出现";
for (const [current, title] of [
  [id, "详情核对"],
  [other, "详情分支"],
]) {
  db.putChatThread({
    id: current,
    title,
    choice,
    archived: false,
    pinned: true,
    updated: 1,
    ...(current === other && { parentId: id }),
  });
  db.putChatTurn(current, {
    id: turn,
    choice,
    time: 1,
    providerName: "测试模型",
    status: "已完成",
    elapsedMs: 5000,
    input: {
      text: data + tail + "提问",
      files: [
        { name: "引用正文.txt", type: "text", data: data + tail + "附件" },
      ],
    },
    reply: data + tail + "回复",
    activity: ["已运行本机测试\n" + data + tail + "工具"],
    operations: { 0: { kind: "command", state: "done" } },
    generatedImages: ["data:image/png;base64," + png],
  });
}
db.close();
let app;
const errors = [];
try {
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (req) => {
    if (/^https?:/.test(req.url())) errors.push("预览不应联网");
  });
  await app.evaluate(
    ({ ipcMain, BrowserWindow }, { tail }) => {
      BrowserWindow.getAllWindows()[0].setSize(940, 690);
      const original = ipcMain._invokeHandlers.get("hub:call");
      const meter = (globalThis.details = { heads: [], parts: [], sent: 0 });
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (e, cmd) => {
        const result = await original(e, cmd);
        if (cmd.op === "chatRead" && result.data) {
          const text = JSON.stringify(result.data);
          meter.heads.push({
            bytes: Buffer.byteLength(text),
            leak: text.includes(tail) || text.includes("base64,"),
            refs: result.data.turns[0].content,
          });
        }
        if (cmd.op === "chatContent" && result.data)
          meter.parts.push({ key: cmd.key, length: result.data.data.length });
        if (cmd.op === "chatSend") meter.sent++;
        return result;
      });
    },
    { tail },
  );
  /** 以现有可访问文案定位按钮，避免触发整段复制和发送。 */
  function button(name) {
    return page.getByRole("button", { name, exact: true });
  }
  /** 只读本次隔离实例的计量结果，证据不包含原始返回值。 */
  function meter() {
    return app.evaluate(() => globalThis.details);
  }
  await button("对话").click();
  await page
    .locator(".chat-link")
    .filter({ hasText: "详情核对" })
    .first()
    .click();
  await button("展开完整回复").waitFor();
  const before = await meter();
  const head = before.heads.at(-1);
  assert.ok(head.bytes < 6000 && !head.leak);
  assert.equal(head.refs.length, 5);
  assert.equal(before.parts.length, 0);
  const key = head.refs.find((r) => r.kind === "file").key;
  const refused = await page.evaluate(
    async ({ other, turn, key }) => {
      try {
        await window.hub.call({
          op: "chatContent",
          id: other,
          turn,
          key,
          offset: 0,
        });
        return false;
      } catch {
        return true;
      }
    },
    { other, turn, key },
  );
  assert.ok(refused);
  await button("展开完整回复").click();
  await page
    .locator(".chat-answer")
    .filter({ hasText: tail + "回复" })
    .waitFor();
  // 点击前位于底部，回复展开后不应把用户直接带到数千行之外。
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
      ),
  );
  assert.ok(
    await page
      .locator(".chat-transcript")
      .evaluate((el) => el.scrollHeight - el.scrollTop > el.clientHeight * 2),
  );
  const selected = await meter();
  const expected = head.refs.find((r) => r.kind === "reply");
  assert.equal(selected.parts.length, Math.ceil(expected.bytes / 49152));
  assert.ok(
    selected.parts.every((p) => p.key === expected.key && p.length <= 65536),
  );
  await button("展开完整提问").click();
  await page
    .locator(".chat-bubble")
    .filter({ hasText: tail + "提问" })
    .waitFor();
  await page.locator(".chat-activity > summary").click();
  await button("查看完整操作记录").click();
  await page.locator(".chat-operation > details > summary").click();
  await page
    .locator(".chat-operation-row")
    .filter({ hasText: tail + "工具" })
    .waitFor();
  await button("切换主题").click();
  await button("查看生成图片 1").click();
  await button("放大查看 生成图片 1").click();
  await page.locator(".chat-image-large").waitFor();
  await page.keyboard.press("Escape");
  await button("预览 引用正文.txt").click();
  assert.equal(
    await page.getByLabel("引用正文", { exact: true }).inputValue(),
    data + tail + "附件",
  );
  await page.getByRole("dialog").getByText("关闭", { exact: true }).click();
  // 在临时库制造页面持有老编号、另一窗口已清理的并发边界。清理票据保护另有独立用例。
  const sql = new DatabaseSync(file);
  sql
    .prepare(
      "UPDATE chat_turns SET data=json_set(data,'$.input.files',json('[]')) WHERE thread=? AND id=?",
    )
    .run(id, turn);
  sql.close();
  await button("预览 引用正文.txt").click();
  await page.getByRole("alert").filter({ hasText: "已失效" }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page
    .locator(".chat-link")
    .filter({ hasText: "详情分支" })
    .first()
    .click();
  await button("展开完整回复").waitFor();
  await button("预览 引用正文.txt").click();
  assert.equal(
    await page.getByLabel("引用正文", { exact: true }).inputValue(),
    data + tail + "附件",
  );
  await page.getByRole("dialog").getByText("关闭", { exact: true }).click();
  assert.ok(
    await page
      .locator(".chat-transcript")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  assert.equal((await meter()).sent, 0);
  mkdirSync("test-results", { recursive: true });
  await page.screenshot({
    path: "test-results/content-summary.png",
    scale: "css",
  });
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 首屏 " +
      head.bytes +
      " B、五项独立引用、跨分支拒绝、UTF-8、工具、图片、正文和清理失效，未发送",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
