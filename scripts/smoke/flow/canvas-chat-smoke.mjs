import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { rmSync } from "node:fs";
import assert from "node:assert/strict";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app, page;
try {
  const db = new Store(join(desktop.profile, "hub.sqlite"));
  const choice = {
    protocol: "chat",
    model: "gpt-4o",
    effort: "auto",
    host: "http://127.0.0.1",
    mode: "chat",
    providerId: randomUUID(),
  };
  const id = randomUUID();
  db.putChatThread({
    id,
    choice,
    title: "消息讨论",
    pinned: false,
    archived: false,
    updated: Date.now(),
  });
  for (const [i, text] of [
    "我想做一个消息中心，包含需求范围、实时推送和前端交互。",
    "新增接口设计、开发联调和测试验收",
    "先不做客户端",
  ].entries()) {
    db.putChatTurn(id, {
      id: randomUUID(),
      time: Date.now() + i,
      input: { text, files: [] },
      choice,
      providerName: "合成",
      reply: "本轮只确认范围。",
      status: "已完成",
    });
  }
  db.close();
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1440, 940),
  );
  const sheet = page.locator(".orbit-board");
  /** 使用可见的用户操作，避免直接调用写入命令。 */
  const click = (name, base = sheet) =>
    base.getByRole("button", { name, exact: true }).click();
  /** 等待界面与实际保存的讨论目标一致。 */
  async function enter(name) {
    await click(name, sheet.locator(".dm-map"));
    await sheet
      .locator(".dm-rail-title")
      .getByText(name, { exact: true })
      .waitFor();
  }
  /** 从引擎读回真实画布，检查节点和消息归属。 */
  async function read() {
    return page.evaluate(async () => {
      const [entry] = await window.hub.call({ op: "demandIndex" });
      return window.hub.call({ op: "demandRead", canvas: entry.id });
    });
  }
  const input = sheet.getByLabel("讨论输入");
  /** 用真实输入框回车触发命令。 */
  async function send(text) {
    await input.fill(text);
    await input.press("Enter");
  }
  await click("对话", page);
  await page.locator(".chat-link").filter({ hasText: "消息讨论" }).click();
  await page.getByLabel("输入消息").fill("普通页未发送");
  await click("生成需求画布 · 3 轮", page);
  await sheet.locator(".dm-tile").first().waitFor();
  assert.equal(await sheet.locator(".dm-tile").count(), 7);
  await enter("前端交互");
  await send("拆成消息列表、消息详情和已读管理");
  await click("撤销");
  await sheet
    .locator('.dm-map [aria-label="消息列表"]')
    .waitFor({ state: "detached" });
  assert.equal((await read()).nodes.length, 7);
  await send("拆成消息列表、消息详情和已读管理");
  await enter("实时推送");
  await send("拆成技术选型、断线重连和消息补偿");
  await enter("消息补偿");
  await input.fill("草稿只属于补偿");
  await enter("前端交互");
  assert.equal(await input.inputValue(), "");
  await sheet.locator(".orbit-context summary").click();
  await sheet
    .locator(".orbit-context button")
    .filter({ hasText: "原聊天第 1 轮" })
    .click();
  await sheet
    .locator(".dm-log mark")
    .filter({ hasText: "我想做一个消息中心" })
    .waitFor();
  await enter("前端交互");
  if (process.env.CANVAS_SHOTS)
    await page.screenshot({ path: "canvas-live.png", scale: "css" });
  await send("探索通信模块重构");
  await click("采纳");
  await sheet.getByText(/返回出发点/).click();
  await sheet.getByText(/返回出发点/).waitFor({ state: "hidden" });
  await sheet
    .locator(".dm-log mark")
    .filter({ hasText: "拆成消息列表" })
    .waitFor();
  await send("改成 SSE");
  await click("预览新增决定");
  await click("采纳");
  await sheet
    .locator(".dm-log")
    .getByText(/改成 SSE/)
    .waitFor();
  await send("改成 WebSocket");
  await sheet.getByRole("button", { name: /比较替代 .*改成 SSE/ }).click();
  await sheet
    .locator(".dm-card")
    .getByText(/替代原决定/)
    .waitFor();
  assert.equal((await read()).marks.length, 1);
  await click("采纳");
  await sheet
    .locator(".dm-log")
    .getByText(/改成 WebSocket/)
    .waitFor();
  const revised = await read();
  assert.equal(revised.work.replaced[0].previous, revised.marks[0].id);
  await enter("消息补偿");
  assert.equal(await input.inputValue(), "草稿只属于补偿");
  const map = sheet.locator(".dm-map");
  await map
    .getByRole("button", { name: "消息补偿", exact: true })
    .dragTo(map.getByRole("button", { name: "接口设计", exact: true }));
  await sheet
    .locator(".dm-card")
    .getByText(/继承的背景/)
    .waitFor();
  await click("拒绝");
  await sheet.locator(".dm-card").waitFor({ state: "hidden" });
  const view = await read();
  assert.equal(
    view.nodes.find((n) => n.name === "消息补偿").parent,
    view.nodes.find((n) => n.name === "实时推送").id,
  );
  await click("收起 实时推送");
  assert.equal(
    await map.getByRole("button", { name: "消息补偿", exact: true }).count(),
    0,
  );
  await click("展开 实时推送");
  await send("把消息补偿移到接口设计下面");
  await sheet.locator(".dm-card").getByText(/继承的背景/).waitFor();
  await click("采纳");
  await sheet.locator(".dm-card").waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector('[aria-label="讨论输入"]').value === "");
  const moved = await read();
  assert.equal(
    moved.nodes.find((n) => n.name === "消息补偿").parent,
    moved.nodes.find((n) => n.name === "接口设计").id,
  );
  await map.getByRole("button", { name: "消息列表", exact: true }).dblclick();
  await sheet.getByLabel("节点名称").fill("全部消息");
  await sheet.getByLabel("节点名称").press("Enter");
  await map.getByRole("button", { name: "全部消息", exact: true }).waitFor();
  await click("依赖");
  await click("放大");
  await sheet.evaluate((el) => {
    el.style.maxWidth = "600px";
  });
  await click("返回画布");
  await sheet.locator(".dm-conversation").waitFor({ state: "hidden" });
  await enter("已读管理");
  await click("返回画布");
  await map.waitFor();
  await click("关闭");
  assert.equal(await page.getByLabel("输入消息").inputValue(), "普通页未发送");
  assert.deepEqual(errors, []);
  console.log(
    "PASS 对话直达、拆解撤销、节点隔离、来源与探索、拖动预览、改名、窄屏往返",
  );
} catch (e) {
  if (page)
    console.log(
      (await page.locator("body").innerText()).slice(0, 590),
      await page
        .locator('[aria-label="讨论输入"]')
        .inputValue()
        .catch(() => ""),
    );
  throw e;
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
