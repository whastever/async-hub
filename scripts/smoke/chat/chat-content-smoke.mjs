import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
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
// 模拟独立账号留下的末轮回执，实际通过引擎、受管目录和 IPC 分片回读。
const recovery = randomUUID(),
  homeKey = randomUUID(),
  codexAuthId = randomUUID(),
  attempt = randomUUID();
const threadId = "01941f29-7c00-7000-8000-000000000001";
const native = { ...choice, protocol: "codex", host: "codex://local", codexAuthId };
db.putCodexAccount({
  id: codexAuthId,
  source: "managed",
  homeKey,
  identityKey: "fixture",
  name: "临时",
  plan: "",
  displayEmail: "",
  checkedAt: 1,
  status: "已登录",
  createdAt: 1,
});
db.putChatThread({
  id: recovery,
  title: "回执详情",
  choice: native,
  archived: false,
  pinned: true,
  updated: 1,
});
db.putChatTurn(recovery, {
  id: turn,
  time: 1,
  providerName: "临时",
  choice: native,
  status: "已停止",
  input: { text: "核对", files: [] },
  reply: "片段",
});
const dispatch = db.delivery.start(recovery, turn, "demo", "send");
db.delivery.record(dispatch, "writing");
db.delivery.record(dispatch, "accepted");
db.delivery.finish(dispatch, false);
db.putNativeBinding(recovery, turn, {
  owner: recovery,
  threadId,
  turnId: "",
  account: "fixture",
  homeKey,
  identityKey: "fixture",
  attachments: false,
  references: [],
  files: 0,
  pending: { choice: native, through: "", attempt },
});
const folder = join(db.codexRoot(), homeKey, "sessions", "2025", "01", "01");
mkdirSync(folder, { recursive: true });
const original = "文".repeat(95000) + tail;
writeFileSync(
  join(folder, "rollout-2025-01-01T00-00-00-" + threadId + ".jsonl"),
  [
    { type: "session_meta", payload: { id: threadId } },
    { type: "event_msg", payload: { type: "task_started", turn_id: attempt } },
    {
      type: "event_msg",
      payload: { type: "task_complete", turn_id: attempt, last_agent_message: original },
    },
  ]
    .map((x) => JSON.stringify(x))
    .join("\n"),
);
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
  const count = (await meter()).parts.length;
  await page.locator(".chat-link").filter({ hasText: "回执详情" }).first().click();
  await button("展开原生最终答复").waitFor();
  const summary = (await meter()).heads.at(-1);
  assert.ok(!summary.leak && summary.bytes < 6000);
  assert.equal(summary.refs[0].kind, "receipt");
  assert.equal((await meter()).parts.length, count);
  await button("展开原生最终答复").click();
  await page.locator(".chat-recovered-reply").filter({ hasText: tail }).waitFor();
  const chunks = (await meter()).parts.slice(count);
  assert.equal(chunks.length, Math.ceil(Buffer.byteLength(original) / 49152));
  assert.ok(chunks.every((x) => x.key === summary.refs[0].key && x.length <= 65536));
  assert.equal((await meter()).sent, 0);
  console.log("回执首屏字节", summary.bytes, "分片", chunks.length);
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
