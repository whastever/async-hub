import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

const { Store } = createRequire(import.meta.url)("../../../apps/engine/src/store.ts");
const outer = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-chat-menu-"));
process.env.HOME = outer;
process.env.CODEX_HOME = path.join(outer, "empty-codex");
const desktop = desktopTest({ parent: outer });
let app;
try {
  // 测试目录、会话和附件均为临时数据，不连接供应商。
  const db = new Store(path.join(desktop.profile, "hub.sqlite"));
  const projectId = uuid(),
    other = uuid(),
    blank = uuid();
  /** 按现有目录身份格式建立测试绑定。 */
  function root(name) {
    const dir = path.join(desktop.profile, name);
    fs.mkdirSync(dir);
    const stat = fs.lstatSync(dir, { bigint: true });
    return {
      id: uuid(),
      path: dir,
      identity: [stat.dev, stat.ino, stat.birthtimeNs].join("/"),
    };
  }
  const primary = root("网页版"),
    extra = root("桌面端"),
    single = root("设计");
  db.putChatProject({
    id: projectId,
    name: "商品中台",
    pinned: false,
    folders: [primary, extra],
    primaryFolderId: primary.id,
  });
  db.putChatProject({
    id: other,
    name: "设计规范",
    pinned: false,
    folders: [single],
  });
  db.putChatProject({ id: blank, name: "未绑定", pinned: false });
  const choice = {
    providerId: uuid(),
    model: "demo",
    protocol: "chat",
    host: "https://example.invalid/v1",
    mode: "chat",
    effort: "auto",
  };
  db.putChatProvider({
    id: choice.providerId,
    name: "测试",
    host: choice.host,
    models: ["demo"],
    enabled: true,
    protocol: choice.protocol,
  });
  const title = "筛选条件回归";
  const target = uuid();
  for (const [id, project, name] of [
    [target, projectId, title],
    [uuid(), other, title],
    [uuid(), null, "当前会话"],
  ]) {
    db.putChatThread({
      id,
      projectId: project,
      title: name,
      updated: Date.now(),
      pinned: false,
      archived: false,
      choice,
    });
    for (let n = 1; n <= 2; n++) {
      db.putChatTurn(id, {
        id: uuid(),
        choice,
        time: Date.now() + n,
        providerName: "测试",
        status: "已完成",
        input: { text: (id === target ? "需求" : "其他") + n, files: [] },
        reply: "**回答** " + n,
        activity: ["不复制工具日志"],
      });
    }
  }
  db.close();
  app = await desktop.launch();
  // Finder 与剪贴板只能命中测试替身，禁止更改用户剪贴板或打开真实窗口。
  await app.evaluate(({ shell, BrowserWindow }) => {
    globalThis.locations = [];
    shell.showItemInFolder = (path) => globalThis.locations.push(path);
    BrowserWindow.getAllWindows()[0].setSize(920, 760);
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const side = page.locator(".chat-history");
  const menu = page.locator(".chat-menu:not(.chat-submenu):popover-open");
  const sub = page.locator(".chat-submenu:popover-open");
  const button = (name, scope = page) =>
    scope.getByRole("button", { name, exact: true });
  /** 等待定位请求到达主进程替身，不假设目录校验的耗时。 */
  async function expectLocations(expected) {
    for (let i = 0; i < 100; i++) {
      const paths = await app.evaluate(() => globalThis.locations);
      if (paths.length >= expected.length)
        return assert.deepEqual(paths, expected);
      await page.waitForTimeout(25);
    }
    assert.fail("没有收到文件管理器定位请求");
  }
  const editor = page.getByLabel("输入消息", { exact: true });
  const finder =
    process.platform === "darwin" ? "在 Finder 中显示" : "在文件管理器中显示";
  await button("对话").click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        async writeText(text) {
          window.copied = text;
        },
      },
    });
  });
  await side.getByTitle("当前会话", { exact: true }).click();
  await editor.fill("未发送的草稿");
  const project = button("商品中台", side);
  const targetRow = project
    .locator("..")
    .locator("..")
    .locator(".chat-children .chat-link")
    .first();
  await targetRow.click({ button: "right" });
  await button("复制", menu).hover();
  await sub.waitFor();
  assert.equal(await editor.inputValue(), "未发送的草稿");
  fs.mkdirSync("test-results", { recursive: true });
  const box = await menu.boundingBox(),
    flyout = await sub.boundingBox();
  assert(box && flyout && flyout.x > box.x);
  await page.screenshot({
    path: "test-results/chat-thread-menu.png",
    clip: {
      x: box.x - 6,
      y: box.y - 6,
      width: flyout.x + flyout.width - box.x + 12,
      height: box.height + 12,
    },
  });
  await button("复制对话内容", sub).click();
  await page.getByText("已复制对话内容").waitFor();
  assert.equal(
    await page.evaluate(() => window.copied),
    "我：\n需求1\n\n助手：\n**回答** 1\n\n我：\n需求2\n\n助手：\n**回答** 2",
  );
  await menu.waitFor({ state: "hidden" });
  await targetRow.press("Shift+F10");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  await button("复制对话标题", sub).waitFor();
  await page.keyboard.press("ArrowLeft");
  await sub.waitFor({ state: "hidden" });
  await page.keyboard.press("ArrowRight");
  await button("复制对话标题", sub).waitFor();
  await page.keyboard.press("Enter");
  await page.waitForFunction((title) => window.copied === title, title);
  assert.equal(await editor.inputValue(), "未发送的草稿");
  console.log("同名会话右键、标题和多轮正文复制、键盘与草稿隔离通过");
  await project.click({ button: "right" });
  await button("项目设置", menu).hover();
  await menu.screenshot({ path: "test-results/chat-project-menu.png" });
  await button(finder, menu).hover();
  await sub.waitFor();
  await sub.getByRole("button", { name: /^桌面端/ }).click();
  await expectLocations([extra.path]);
  await button("管理项目 设计规范", side).click();
  await button(finder, menu).click();
  await expectLocations([extra.path, single.path]);
  await button("未绑定", side).click({ button: "right" });
  await menu.locator('button[title="请先绑定源文件夹"]').waitFor();
  assert(await button(finder, menu).isDisabled());
  await page.keyboard.press("Escape");
  await project.click({ button: "right" });
  await button(finder, menu).hover();
  await sub.waitFor();
  fs.renameSync(extra.path, extra.path + "-旧");
  fs.mkdirSync(extra.path);
  await sub.getByRole("button", { name: /^桌面端/ }).click();
  await page.getByText(/源文件夹不可用，请检查项目绑定/).waitFor();
  await assert.rejects(
    page.evaluate(
      ({ projectId, folderId }) =>
        window.hub.call({ op: "chatFolderReveal", projectId, folderId }),
      { projectId, folderId: single.id },
    ),
  );
  await expectLocations([extra.path, single.path]);
  console.log("单目录、多目录、未绑定、跨项目和同路径替换保护通过");
  await project.click({ button: "right" });
  await button("项目设置", menu).click();
  const detail = page.locator(".chat-project-page");
  const tab = (name) => detail.getByRole("tab", { name, exact: true });
  await detail.getByText("项目名称", { exact: true }).waitFor();
  await tab("会话").click();
  const row = detail.locator(".project-session-row");
  const bounds = await row.boundingBox();
  await row.click({
    button: "right",
    position: { x: bounds.width - 4, y: 12 },
  });
  const edge = await menu.boundingBox();
  assert(edge.x + edge.width <= bounds.x + bounds.width);
  await button("移动到项目", menu).click();
  await sub.waitFor();
  assert((await sub.boundingBox()).x < edge.x);
  await button("设计规范", sub).click();
  await page.getByText(/将「筛选条件回归」移至「设计规范」/).waitFor();
  await button("取消").click();
  await project.click({ button: "right" });
  await button("项目设置", menu).click();
  await detail.getByText("项目名称", { exact: true }).waitFor();
  assert.equal(await tab("设置").getAttribute("aria-selected"), "true");
  await side.getByTitle("当前会话", { exact: true }).click();
  assert.equal(await editor.inputValue(), "未发送的草稿");
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await targetRow.click({ button: "right" });
  await menu.screenshot({ path: "test-results/chat-thread-menu-dark.png" });
  await button("归档对话", menu).click();
  await button("取消").click();
  await targetRow.click({ button: "right" });
  await button("删除对话", menu).click();
  await button("取消").click();
  await targetRow.waitFor();
  assert.deepEqual(errors, []);
  console.log("项目设置直达、项目页右键、移动目标、归档与删除取消通过");
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  fs.rmSync(outer, { recursive: true, force: true });
}
