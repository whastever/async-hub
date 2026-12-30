import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

const require = createRequire(import.meta.url);
const { Store } = require("../../../apps/engine/src/store.ts");
const {
  identity,
} = require("../../../apps/engine/src/development/project-folders.ts");
const parent = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "orbit-source-")));
process.env.HOME = parent;
process.env.CODEX_HOME = join(parent, "codex");
const sample = desktopTest({ parent });
let app;
try {
  const projectId = randomUUID(),
    id = randomUUID();
  const folders = ["前端", "独立副本"].map((part) => {
    const path = join(parent, part);
    fs.mkdirSync(join(path, "src"), { recursive: true });
    fs.writeFileSync(
      join(path, "src/Order.ts"),
      Array.from({ length: 360 }, (_, i) => part + " 订单 " + (i + 1)).join(
        "\n",
      ),
    );
    fs.writeFileSync(
      join(path, "App.tsx"),
      "<script>globalThis.previewExecuted=true</script>",
    );
    fs.writeFileSync(join(path, ".env"), "不应列出");
    return { path, id: randomUUID(), identity: identity(path) };
  });
  const data = new Store(join(sample.profile, "hub.sqlite"));
  data.putChatProject({
    id: projectId,
    name: "选区验收",
    pinned: false,
    folders,
  });
  const choice = {
    protocol: "codex",
    providerId: randomUUID(),
    host: "codex://local",
    model: "demo",
    mode: "chat",
    effort: "auto",
  };
  data.putChatThread({
    id,
    projectId,
    title: "核对订单",
    pinned: true,
    archived: false,
    updated: Date.now(),
    choice,
  });
  data.putChatTurn(id, {
    id: randomUUID(),
    time: Date.now(),
    input: { text: "打开代码", files: [] },
    choice,
    providerName: "演练",
    reply: "[订单定位](src/Order.ts#L201)\n\n```sh\necho orbit-draft-only\n```",
    status: "已完成",
  });
  data.close();
  app = await sample.launch();
  const page = await app.firstWindow();
  await app.evaluate(({ dialog, BrowserWindow, ipcMain }) => {
    BrowserWindow.getAllWindows()[0].setSize(1170, 790);
    globalThis.prompts = 0;
    globalThis.sent = 0;
    globalThis.terminalRequests = 0;
    dialog.showMessageBox = async () => {
      globalThis.prompts++;
      return { response: 0 };
    };
    dialog.showMessageBoxSync = () => {
      globalThis.prompts++;
      return 0;
    };
    const handler = ipcMain._invokeHandlers.get("hub:call");
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", (e, m) => {
      if (m.op === "terminalRun") {
        globalThis.terminalRequests++;
        throw Error("测试期间禁止执行终端命令");
      }
      if (m.op === "chatSend" || m.op === "chatProjectSend") {
        globalThis.sent++;
        throw Error("不允许发送");
      }
      return handler(e, m);
    });
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(5200);
  /** 仅在当前临时窗口或抽屉内找按钮。 */
  const btn = (name, target = page) =>
    target.getByRole("button", { name, exact: true });
  const picker = page.getByRole("dialog", { name: "项目文件 · 只读" });
  const tree = picker.locator("nav");
  await btn("对话").click();
  await page
    .locator(".chat-history")
    .getByText("核对订单", { exact: true })
    .first()
    .click();
  await page.getByText(/orbit-draft-only/).first().waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("orbit:open-terminal")));
  assert.equal(await page.getByLabel("终端命令").inputValue(), "");
  await page.keyboard.press("Escape");
  await btn("项目文件树").click();
  await picker.getByLabel("项目源目录").selectOption(folders[0].id);
  await tree.getByText("src", { exact: true }).waitFor();
  assert.doesNotMatch(await tree.innerText(), /\.env|Order\.ts/);
  await tree.getByText("src", { exact: true }).click();
  await tree.getByText("Order.ts").click();
  await picker.getByLabel("行号", { exact: true }).fill("200");
  await btn("定位", picker).click();
  await picker.locator('[data-number="200"] code').waitFor();
  await btn("选择第 202 行", picker).click({ modifiers: ["Shift"] });
  assert.equal(await picker.locator("[data-selected=true]").count(), 3);
  await btn("引用第 200–202 行", picker).click();
  await picker.getByText("已加入当前对话草稿，尚未发送").waitFor();
  assert.equal(await picker.locator(".source-code code").count(), 160);
  assert(
    await picker
      .locator(".source-controls input")
      .evaluate((e) => e.offsetWidth < 100),
  );
  await page.screenshot({
    path: "test-results/source-lines.png",
    scale: "css",
  });
  await btn("在编辑器打开", picker).click();
  await picker.getByText(/已取消打开/).waitFor();
  assert.equal(await app.evaluate(() => globalThis.prompts), 1);
  await tree.getByText("App.tsx").click();
  await picker.getByText(/previewExecuted=true/).waitFor();
  assert(!(await page.evaluate(() => globalThis.previewExecuted)));
  assert.equal(await picker.locator(".source-tabs>div").count(), 2);
  await picker.getByLabel("项目源目录").selectOption(folders[1].id);
  assert.equal(await picker.locator(".source-tabs>div").count(), 0);
  await tree.getByText("src", { exact: true }).click();
  await tree.getByText("Order.ts").click();
  await picker.getByText("独立副本 订单 1", { exact: true }).waitFor();
  assert.doesNotMatch(await picker.locator(".source-code").innerText(), /前端/);
  fs.writeFileSync(join(folders[1].path, "src/Order.ts"), "外部编辑");
  await btn("引用第 1 行", picker).click();
  await picker.getByText(/文件版本已变化/).waitFor();
  await btn("重新载入文件", picker).click();
  await picker.getByText("外部编辑", { exact: true }).waitFor();
  await btn("关闭", picker).click();
  await page
    .getByText(/Order.ts · L200–202/)
    .first()
    .waitFor();
  console.log(
    "✓ 按层打开、跨页定位、行区间加入草稿、外部编辑器取消、切目录同名不串、外改阻断",
  );
  console.log("文件查看器实际尺寸",await app.evaluate(({ BrowserWindow }) => {
    const win=BrowserWindow.getAllWindows()[0];
    win.setSize(880, 690);
    return win.getSize();
  }));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.getByText("订单定位", { exact: true }).first().hover();
  await btn("在项目文件中查看").first().click();
  await picker.getByLabel("项目源目录").selectOption(folders[0].id);
  await picker.locator('[data-selected=true][data-number="201"]').waitFor();
  await page.screenshot({ path: "test-results/source-link.png", scale: "css" });
  assert(
    await picker
      .locator(".source-browser")
      .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
  );
  const result = await page.evaluate(
    ({ projectId, folders }) =>
      window.hub.call({
        op: "chatProject",
        id: projectId,
        name: "选区验收",
        pinned: false,
        folders: {
          draft: crypto.randomUUID(),
          previous: folders,
          selected: [folders[1]],
        },
      }),
    { projectId, folders: folders.map((f) => f.id) },
  );
  assert(result);
  await picker.getByText(/原目录已失效/).waitFor();
  assert.equal(await picker.locator(".source-code").count(), 0);
  assert.equal(await app.evaluate(() => globalThis.sent), 0);
  assert.equal(await app.evaluate(() => globalThis.terminalRequests), 0);
  assert.equal(
    fs.readFileSync(join(folders[1].path, "src/Order.ts"), "utf8"),
    "外部编辑",
  );
  assert.deepEqual(errors, []);
  console.log(
    "✓ 窄窗深色回复链接直达第 201 行，解绑清空视图，未执行项目脚本、未发送和未写回",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  fs.rmSync(parent, { recursive: true, force: true });
}
