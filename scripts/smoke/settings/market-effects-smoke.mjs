import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { orbitMarket } from "../../../apps/engine/src/extensions/orbit-market.ts";
import { desktopTest } from "../../desktop-test.mjs";
// 只在隔离用户目录写入演示清单，联网请求使用合成对象。用户浏览器、账号和第三方应用均不访问。
const root = mkdtempSync(join(tmpdir(), "orbit-test-market-"));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root }),
  plugin = {
    name: "演示",
    description: "示例文本",
    version: "1.0.0",
    permissions: ["技能"],
    instructions: "阅读文档。",
  };
let app, page;
const errors = [];
/** 使用真实引擎在临时库写入已有插件和更新候选。 */
async function seed() {
  const db = new Store(join(sample.profile, "hub.sqlite"));
  try {
    const location = {
      name: "虚构市场",
      repository: "sample/example",
      ref: "main",
      path: "plugins",
    };
    const next = { ...plugin, permissions: ["技能", "钩子"], version: "2.0.0" };
    const market = await orbitMarket(
      db,
      { kind: "add", revision: 0, location },
      true,
      async () => Response.json({ plugins: [plugin] }),
    );
    const source = market.catalogs[0].id;
    await orbitMarket(db, {
      kind: "install",
      name: plugin.name,
      revision: 1,
      source,
    });
    await orbitMarket(
      db,
      { kind: "refresh", source, revision: 2 },
      true,
      async () => Response.json({ plugins: [next] }),
    );
  } finally {
    db.close();
  }
}
/** 测试仅保留本机业务调用。替换连接目录，阻止访问真实来源。 */
async function launch() {
  app = await sample.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ ipcMain, dialog, BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setSize(1200, 880);
    dialog.showMessageBox = async () => ({ response: 0 });
    const handler = ipcMain._invokeHandlers.get("hub:call");
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", (e, c) => {
      if (c.op === "chatCodexDirectory")
        return {
          data: {
            entries: [
              {
                kind: "应用",
                key: "b".repeat(64),
                name: "本机演示",
                source: "测试",
                available: true,
                description: "模拟",
              },
            ],
            warnings: [],
          },
        };
      if (c.op === "orbitMarket" && ["add", "refresh"].includes(c.action.kind))
        return { error: "禁止真实联网" };
      return handler(e, c);
    });
  });
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
}
const click = (name, scope = page) =>
  scope.getByRole("button", { name, exact: typeof name === "string" }).click();
const see = (pattern) =>
  page.getByText(pattern, { exact: false }).first().waitFor();
const fill = (label, text) =>
  page.getByLabel(label, { exact: true }).fill(text);
const tab = (name) =>
  click(new RegExp("^" + name), page.getByRole("group", { name: "插件分类" }));
const summary = (pattern) =>
  page.locator("summary").filter({ hasText: pattern }).first().click();
const read = () =>
  page.evaluate(() =>
    window.hub.call({ op: "orbitMarket", action: { kind: "read" } }),
  );
try {
  await seed();
  await launch();
  await click("设置");
  await click("插件", page.getByRole("navigation", { name: "设置目录" }));
  await fill("搜索市场来源", "sample");
  await summary(/虚构市场.*1 项可升级/);
  await click("核对升级");
  await see("新增权限声明 · 钩子");
  await click("确认升级插件");
  await see("演示 · 已安装 2.0.0");
  assert.equal((await read()).installed[0].plugin.version, "2.0.0");
  await click("移除已保存的来源");
  await click("确认移除来源");
  await see("没有匹配的已保存市场");
  assert.equal((await read()).installed.length, 1);
  await summary(/演示 · 已安装/);
  await click("检查并另存技能");
  await click("保存技能 v1");
  await see("已另存本机技能");
  await tab("技能");
  await page.getByLabel("本机技能版本").selectOption({ label: "演示" });
  await click("编辑技能");
  await fill("执行说明", "第二版说明");
  await click("保存技能 v2");
  await see("当前版本 2");
  const versions = await page.evaluate(() =>
    window.hub.call({ op: "flowSkills" }),
  );
  assert.deepEqual(
    versions
      .filter((x) => x.name === "演示")
      .sort((a, b) => a.version - b.version)
      .map((x) => x.instructions),
    ["阅读文档。", "第二版说明"],
  );
  console.log(
    "✓ 13.01.04、13.07.02、13.08.01–04 来源检索、版本权限差异、升级与保留安装、另存技能和 v2 历史",
  );
  await tab("插件");
  await click("创建插件");
  await fill("插件名称", "本机包");
  await fill("插件说明", "演示用途");
  await click("下一步");
  await fill("可选的技能正文", "本机说明");
  await click("创建到 Orbit");
  await see("本机包 · 已安装 1.0.0");
  await click("浏览目录");
  const folder = mkdtempSync(join(root, "local-"));
  writeFileSync(
    join(folder, "plugin.json"),
    JSON.stringify({ ...plugin, name: "本机目录包" }),
  );
  await page.getByLabel("选择插件目录", { exact: true }).setInputFiles(folder);
  await see("权限声明 · 技能");
  await click("安装", page.locator("dialog[open]").last());
  await see("已安装 本机目录包");
  await click("返回管理");
  await summary(/本机目录包 · 已安装/);
  await see(/来源 · 本机目录/);
  const view = await read();
  assert.equal(view.installed.length, 3);
  await tab("应用");
  await click("断开连接");
  await click("仅断开 Orbit");
  await see("Orbit 已停用");
  assert.equal(
    (await page.evaluate(() => window.hub.call({ op: "state" }))).prefs
      .codexItems["b".repeat(64)],
    "off",
  );
  assert.deepEqual(errors, []);
  console.log(
    "✓ 13.01.05、13.09.02、13.02.02 创建与安装声明式包、返回管理页、停用本机应用连接",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  rmSync(root, { recursive: true, force: true });
}
