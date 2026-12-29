import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
const question = "按照最简单的方式来";
const answer = [
  "可以先在**本机部署**，通过浏览器管理提醒渠道。",
  "",
  "## 搭建方案",
  "",
  "先完成最小配置，确认提醒能正常显示。",
  "",
  "- ✅ 用本地电脑运行",
  "- ✅ 通过网页管理",
  "- ✅ 支持站内提醒和邮件摘要",
  "",
  "启动服务后，在浏览器中打开以下地址。",
  "",
  "```text",
  "管理页面  http://localhost:3000",
  "消息列表  http://localhost:3000/messages",
  "```",
  "",
  "## 下一步",
  "",
  "先确认两件事。",
  "",
  "1. **先配置哪种提醒？**",
  "   - 站内提醒",
  "   - 邮件摘要",
  "2. **什么时候发送？**",
  "   - 收到消息时",
  "   - 每天下午汇总",
].join("\n");
let app;
try {
  const db = new Store(join(desktop.profile, "hub.sqlite"));
  const id = randomUUID();
  const choice = { providerId: randomUUID(), protocol: "chat", model: "gpt-4o",
    effort: "auto", mode: "chat", host: "http://127.0.0.1" };
  db.putChatThread({ id, choice, title: "提醒渠道讨论", pinned: false, archived: false, updated: Date.now() });
  db.putChatTurn(id, { id: randomUUID(), time: Date.now(), input: { text: question, files: [] },
    choice, providerName: "合成", reply: answer, status: "已完成" });
  db.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1560, 1180));
  const panel = page.locator(".dm-conversation");
  const log = panel.locator(".dm-log");
  /** 可选地保留测试窗口中的合成长回复，复核间距和选中态。 */
  async function inspect(name) {
    await log.evaluate(el => { el.scrollTop = 0; });
    await page.evaluate(() => document.fonts.ready);
    await log.evaluate(el => Promise.all(el.getAnimations({ subtree: true })
      .filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))));
    if (process.env.READING_SHOTS)
      await panel.screenshot({ path: join(process.env.READING_SHOTS, name + ".png"), scale: "css" });
    assert(await log.evaluate(el => el.scrollWidth <= el.clientWidth + 1), name);
  }
  /** 由原对话导入，保留可展开核对的来源和独立的需求范围。 */
  const click = name => page.getByRole("button", { name, exact: true }).click();
  await click("对话");
  await click("需求画布");
  await click("从对话整理");
  await click("提醒渠道讨论");
  await page.getByLabel(/第 1 轮/).check();
  await page.getByLabel("需求目标").fill("消息中心");
  await click("范围与资料");
  await page.getByLabel("需求限制").fill("本机部署，支持站内提醒和邮件摘要");
  await click("预览建立");
  await click("采纳");
  const reply = log.locator('[data-part="回复"]');
  const divider = page.getByRole("separator", { name: "调整画布宽度" });
  for (let i = 0; i < 7; i++) await divider.press("ArrowLeft");
  await reply.getByText("搭建方案", { exact: true }).click();
  await reply.locator("mark").waitFor();
  await inspect("light");
  const bubble = log.getByRole("button", { name: "提问 · " + question, exact: true });
  assert.equal(await bubble.innerText(), question);
  assert(!(await log.innerText()).includes(id.slice(0, 8)));
  assert.equal(await log.getByRole("button", { name: "解除关联" }).count(), 0);
  assert(await reply.evaluate(el => {
    const pick = el.querySelector("mark").getBoundingClientRect();
    return pick.right < el.querySelector(".chat-answer").getBoundingClientRect().left &&
      pick.left >= el.closest(".dm-log").getBoundingClientRect().left && getComputedStyle(el).boxShadow === "none";
  }));
  assert.equal(await reply.locator("li[data-list-icon]").count(), 3);
  assert(await reply.locator("li[data-list-icon]").first().evaluate(el => getComputedStyle(el).listStyleType === "none"));
  assert(await reply.locator("ol > li").first().evaluate(el => getComputedStyle(el).listStyleType !== "none"));
  await bubble.click();
  await bubble.locator("mark").waitFor();
  assert.equal(await bubble.locator("mark").innerText(), question);
  await inspect("question");
  const details = log.getByRole("button", { name:"第 1 轮详情与更多操作" });
  await details.click();
  await log.getByRole("button", { name: "解除关联" }).waitFor();
  assert((await log.innerText()).includes(id.slice(0, 8)));
  await details.click();
  await reply.getByRole("button", { name:"选中回复" }).press("Enter");
  await reply.locator("mark").waitFor();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  for (let i = 0; i < 13; i++) await divider.press("ArrowRight");
  await reply.getByRole("button", { name:"自动换行" }).click();
  await reply.locator("pre.reply-wrap").waitFor();
  assert.equal(await reply.getAttribute("data-selected"), "true");
  await inspect("dark");
  assert(await panel.evaluate(el => el.clientWidth < 360));
  assert(await log.locator(".dm-turn-tools").evaluate(el => el.clientHeight < 40));
  assert.deepEqual(errors, []);
  console.log("PASS 长回复、提问与键盘选中、列表标记、来源详情、窄栏深色");
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
