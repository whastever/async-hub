import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { blank } from "../../../packages/protocol/src/extensions/server-settings.ts";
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
    toolDeclarations: [
      {
        name: "audit",
        access: "read",
        inputs: ["file"],
        description: "核对文件",
      },
    ],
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
    const next = {
      ...plugin,
      permissions: ["技能", "钩子"],
      version: "2.0.0",
      toolDeclarations: [
        {
          ...plugin.toolDeclarations[0],
          access: "write",
          inputs: ["file", "mode"],
        },
      ],
      dependencies: [{ name: "rules", version: "3.0.0" }],
    };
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
    let revision = 0;
    ipcMain.handle("hub:call", (e, c) => {
      if (c.op === "chatCodexTools") {
        const first = ++revision === 1;
        return {
          data: [
            {
              source: c.source,
              name: "inspect",
              label: "应用 · 本机演示",
              ruleKey: "d".repeat(64),
              key: (first ? "1" : "2").repeat(64),
              readOnly: first,
              reusable: false,
              schema: '{"type":"object"}',
              description: "受控目录",
            },
          ],
        };
      }
      if (c.op === "chatToolManual") return { error: "仅验证预览，不准提交" };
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
  await see("定义变化 · audit");
  await see(/声明只读.*声明写入.*file、mode/);
  await see("新增依赖 · rules 3.0.0");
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
  await click("引用与升级");
  await see("说明有变化");
  await see("新增适用工具");
  assert.equal(await page.getByLabel("查看引用的版本").inputValue(), "1");
  await click("关闭", page.locator("dialog[open]").last());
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
  await page.getByLabel("启用 本机演示", { exact: true }).click();
  await click("查看 本机演示");
  await click("连接并读取工具");
  await click("刷新工具");
  await summary(/刷新后.*项变化/);
  await see(/inspect.*只读.*可能写入/);
  await click("预览调用");
  await see("来源与定义 · 222222222222");
  await click("关闭", page.locator("dialog[open]").last());
  await click("断开连接");
  await click("仅断开 Orbit");
  await see("Orbit 已停用");
  assert.equal(
    (await page.evaluate(() => window.hub.call({ op: "state" }))).prefs
      .codexItems["b".repeat(64)],
    "off",
  );
  await localProbe();
  assert.deepEqual(errors, []);
  console.log(
    "✓ 13.01.05、13.09.02、13.02.02 创建与安装声明式包、返回管理页、停用本机应用连接",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  rmSync(root, { recursive: true, force: true });
}

/** 回环服务使用真实握手与分页调用链，只替换独立 Electron 实例的原生确认按钮。 */
async function localProbe() {
  let changed = false;
  const calls = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const { method, id, params } = JSON.parse(text);
    if (!id) {
      res.writeHead(202).end();
      return;
    }
    if (method === "tools/call") calls.push(params.arguments);
    const result =
      method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
        : method === "tools/list"
          ? {
              tools: [
                {
                  name: "audit",
                  annotations: { readOnlyHint: !changed },
                  inputSchema: {
                    type: "object",
                    properties: { path: { type: "string" } },
                  },
                },
              ],
            }
          : { content: [{ type: "text", text: "回环已收到" }] };
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    await app.evaluate(({ dialog, BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(920, 640);
      let cancel = true;
      dialog.showMessageBox = async (_win, { message, detail }) => {
        if (["保存或替换本机配置？", "重新连接并检查工具？"].includes(message))
          return { response: 1 };
        if (
          message !== "使用指定工具？" ||
          !detail.includes("最终参数") ||
          !detail.includes('"path": "demo"')
        )
          return { response: 0 };
        if (cancel) {
          cancel = false;
          return { response: 0 };
        }
        return { response: 1 };
      };
    });
    await page.evaluate(
      (config) =>
        window.hub.call({ op: "localMcp", action: { kind: "save", config } }),
      { ...blank, name: "loop", mode: "流式 HTTP", url },
    );
    await tab("MCP");
    await click("连接并检查");
    await see("1 项工具变化");
    await click("手动使用工具");
    await see("服务声称只读");
    const dialog = page.getByRole("dialog", { name: "调用 · loop" });
    await dialog.locator("textarea").fill('{"path":"demo"}');
    await click("核对调用");
    await dialog.getByText("操作已取消").waitFor();
    assert.equal(calls.length, 0);
    changed = true;
    await click("核对调用");
    await dialog.getByText(/工具定义或来源已变化/).waitFor();
    assert.equal(calls.length, 0);
    await click("关闭", dialog);
    await click("连接并检查");
    await summary(/项工具变化/);
    await see("声称只读 → 可能写入");
    await click("手动使用工具");
    await see("可能写入，请核对操作");
    await dialog.locator("textarea").fill('{"path":"demo"}');
    await click("核对调用");
    await see("回环已收到");
    assert.deepEqual(calls, [{ path: "demo" }]);
    assert.ok(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    await click("关闭", dialog);
    await app.close();
    await launch();
    const reread=await page.evaluate(()=>window.hub.call({op:"localMcp",action:{kind:"list"}}));
    assert.equal(reread.servers[0].definitions[0].readOnly,false);
    assert.equal((await read()).installed.find(x=>x.plugin.name==="演示").plugin.version,"2.0.0");
    assert.equal(calls.length,1,"重启不自动调用");
    console.log(
      "✓ 09c 市场声明、技能版本对比，920 宽窗口取消、定义变化拦截、重连后只提交一次",
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
