import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { Store } from "../../../apps/engine/src/store.ts";
import { patchFixture } from "../../../tests/development/patch-fixture.ts";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app;
try {
  const root = join(desktop.profile, "synthetic");
  mkdirSync(root);
  const store = new Store(join(desktop.profile, "hub.sqlite"));
  const repo = patchFixture(store, root);
  store.close();
  const original = readFileSync(join(root, ".git/index"));
  app = await desktop.launch();
  const page = await app.firstWindow({ timeout: 18000 }),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  const tab = page.getByText("技能管理", { exact: true }).first();
  if (!(await tab.isVisible()))
    await page.getByText("智能体编排", { exact: true }).first().click();
  await tab.click();
  await page.getByRole("button", { name: "本地开发", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "本地开发" });
  /** 限定临时实例内的开发弹窗。 */
  async function click(name) {
    await sheet.getByRole("button", { name, exact: true }).click();
  }
  await click("检查注册测试");
  await sheet.getByText(/注册测试未派发/).waitFor();
  await sheet.getByLabel("补丁仓库").selectOption(repo);
  await sheet.getByLabel("相对路径").fill("main.txt\nsrc/new.txt");
  /** 两次使用实际工作树内容生成可核查的差异。 */
  async function prepare() {
    await click("冻结输入");
    await sheet.getByLabel(/main.txt.*有暂存变化/).check();
    await sheet
      .getByLabel("目标正文 · main.txt")
      .fill("staged\ncurrent\nadded\n");
    await click("预览补丁");
    await sheet.locator("pre").filter({ hasText: "+added" }).waitFor();
  }
  await prepare();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(980, 720),
  );
  assert(await sheet.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
  const exported = join(desktop.profile, "test.patch");
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, exported);
  await click("导出补丁");
  await sheet.getByText("补丁已另存").waitFor();
  assert.match(readFileSync(exported, "utf8"), /\+added/);
  await click("拒绝应用");
  await sheet.getByText(/已拒绝 · 未运行/).waitFor();
  assert.equal(
    readFileSync(join(root, "main.txt"), "utf8"),
    "staged\ncurrent\n",
  );
  await prepare();
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (_, m) => ({
      response:
        m.message.includes("仅应用") && m.detail.includes("main.txt") ? 1 : 0,
    });
  });
  await click("确认应用到工作树");
  await sheet.getByText(/已应用 · 必需自动测试未执行/).waitFor();
  assert.equal(
    readFileSync(join(root, "main.txt"), "utf8"),
    "staged\ncurrent\nadded\n",
  );
  await sheet.getByLabel("人工验证依据").fill("合成样本人工核实");
  await click("记录人工依据");
  await sheet.getByText(/本人记录 · 合成样本/).waitFor();
  assert.deepEqual(readFileSync(join(root, ".git/index")), original);
  assert(await sheet.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
  assert(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every(
        (w) => !w.isVisible() && !w.isFocused(),
      ),
    ),
  );
  assert.deepEqual(errors, []);
  await app.close();
  app = await desktop.launch();
  const resumed = await app.firstWindow({ timeout: 18000 });
  await resumed.locator("h1").waitFor();
  await resumed.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  const previous = await resumed.evaluate(async () => {
    const rows = await window.hub.call({ op: "patchHistory" });
    return {
      count: rows.length,
      state: (await window.hub.call({ op: "patchCheck", id: rows[0].id }))
        .verdict,
      enabled: (await window.hub.call({ op: "labCheck" })).enabled,
    };
  });
  assert.equal(previous.count, 2);
  assert.match(previous.state, /禁止签收/);
  assert.equal(previous.enabled, false);
  console.log(
    "PASS 隐藏桌面：隔离禁用、冻结、差异、另存、拒绝、确认、原件与索引回读、人工依据",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
