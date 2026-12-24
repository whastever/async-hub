import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../apps/engine/src/store.ts";
import { desktopTest } from "./desktop-test.mjs";

const desktop = desktopTest();
const model = "gpt-6.3-astra";
let app;
try {
  // 同名模型分别绑定两份临时认证。只操作选择器，不连接 Codex 或发送消息。
  const store = new Store(join(desktop.profile, "hub.sqlite"));
  const ids = ["个人", "工作", "禁止项目使用"].map((name, index) => {
    const id = randomUUID(), codexAuthId = randomUUID();
    store.putCodexAccount({
      id: codexAuthId, source: "managed", homeKey: randomUUID(),
      name: name + "认证", identityKey: randomUUID(), status: "已登录", createdAt: Date.now(),
    });
    store.putChatProvider({
      id, codexAuthId, name: name + " Codex", protocol: "codex", host: "codex://local",
      enabled: true, allowProjects: index !== 2, preferred: index === 1 ? model : undefined,
      models: [model, "chat-only"],
      modelOptions: index === 0 ? [{ id: model, name: "Astra" }] : [],
    });
    return id;
  });
  store.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(6500);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 920));
  const region = page.getByRole("region", { name: "需求画布", exact: true });
  const home = region.getByLabel("首轮讨论模型");
  const node = region.getByLabel("咨询接收方");
  const input = region.getByLabel("讨论输入");
  const send = region.getByRole("button", { name: "发送消息" });
  /** 关闭重进才刷新供应商。使用同一窗口检验各节点草稿的独立性。 */
  async function open() {
    const entry = page.getByRole("button", { name: "打开需求画布", exact: true });
    if (!(await entry.isVisible()))
      await page.getByRole("button", { name: "研发工作区", exact: true }).first().click();
    await entry.click();
    await home.waitFor();
  }
  /** 与对话相同的供应商标记、分组、模型别名及 Esc 取消选择。 */
  async function checkMenu(picker, name) {
    await picker.click();
    assert(await picker.evaluate((el) => el.matches(":open")));
    if (process.env.CANVAS_MODEL_SHOTS) {
      await picker.evaluate(el => Promise.all(el.parentElement.getAnimations({ subtree: true })
        .filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))));
      await page.screenshot({ path: join(process.env.CANVAS_MODEL_SHOTS, name + ".png"), scale: "css" });
    }
    await page.keyboard.press("Escape");
    assert(!await picker.evaluate((el) => el.matches(":open")));
    assert.deepEqual(await picker.locator("optgroup").evaluateAll((groups) =>
      groups.map((g) => [g.label, ...Array.from(g.children, (o) => o.textContent)])),
      [["个人 Codex · 个人认证", "Astra"], ["工作 Codex · 工作认证", model]]);
    assert.equal(await picker.getAttribute("data-provider"), "工作 Codex");
    assert.equal(await picker.inputValue(), JSON.stringify([ids[1], model]));
  }
  await open();
  await checkMenu(home, "home");
  assert.match(await region.locator(".dm-start-hint").innerText(), /工作认证/);
  await region.getByRole("button", { name: "预览消息中心示例" }).click();
  await region.getByRole("button", { name: "采纳", exact: true }).click();
  await checkMenu(node, "node");
  assert.match(await region.locator(".chat-hint").innerText(), /工作认证/);
  // 窄栏中供应商名可缩短，完整模型名不应覆盖下拉箭头。
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1030, 720));
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await checkMenu(node, "node-narrow");
  assert(await node.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 920));
  await input.fill("保留这份草稿");
  await node.selectOption(JSON.stringify([ids[0], model]));
  await region.locator(".chat-hint").getByText(/个人认证/).waitFor();
  assert(await send.isEnabled());
  await region.locator(".dm-map [aria-label='技术选型']").click();
  await region.locator(".dm-rail-title").getByText("技术选型", { exact: true }).waitFor();
  assert.equal(await node.getAttribute("data-provider"), "工作 Codex");
  await region.locator(".dm-map [aria-label='前端交互']").click();
  await region.locator(".dm-rail-title").getByText("前端交互", { exact: true }).waitFor();
  assert.equal(await node.getAttribute("data-provider"), "个人 Codex");
  assert.equal(await input.inputValue(), "保留这份草稿");

  // 全局默认项未通过画布校验时，不可在同名的两个账号间擅自选择。
  await region.getByLabel("关闭", { exact: true }).click();
  await page.evaluate((id) => window.hub.call({ op: "chatDefault", id, model: "chat-only" }), ids[1]);
  await open();
  assert.equal(await home.inputValue(), "");
  await region.locator(".dm-rows .dm-result").first().click();
  await region.locator(".dm-map [aria-label='技术选型']").click();
  await region.locator(".dm-rail-title").getByText("技术选型", { exact: true }).waitFor();
  assert.equal(await node.inputValue(), "");
  await input.fill("还没有选择账号");
  assert(await send.isDisabled());

  // 即使只剩一个候选，原草稿的账号失效后仍须明确重选。
  await region.getByLabel("关闭", { exact: true }).click();
  await page.evaluate((id) => window.hub.call({ op: "chatRemoveProvider", id }), ids[0]);
  await open();
  assert.equal(await home.getAttribute("data-provider"), "工作 Codex");
  await region.locator(".dm-rows .dm-result").first().click();
  await region.locator(".dm-map [aria-label='前端交互']").click();
  await region.locator(".dm-rail-title").getByText("前端交互", { exact: true }).waitFor();
  assert.equal(await input.inputValue(), "保留这份草稿");
  assert.equal(await node.inputValue(), "");
  assert.match(await node.locator("option:checked").innerText(), /重选/);
  assert(await send.isDisabled());
  await node.selectOption(JSON.stringify([ids[1], model]));
  assert(await send.isEnabled());
  assert.deepEqual(errors, []);
  console.log("PASS 画布模型分组、认证、默认选中、准入范围、节点草稿与原账号失效");
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
