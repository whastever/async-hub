import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";

// 仅使用样例资料、独立主机目录、快捷键及系统凭据替身。全程不启动处理器或访问外部服务器。
const root = mkdtempSync(join(tmpdir(), "orbit-import-drafts-"));
process.env.HUB_TEST_SHORTCUTS = "isolated";
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root });
let app;
try {
  const db = new Store(join(sample.profile, "hub.sqlite"));
  try {
    db.putRecord("desktop:market", "local", {
      revision: 1,
      catalogs: [],
      installed: [
        {
          source: "local",
          origin: "测试来源",
          plugin: { name: "demo", version: "1.2.3", description: "测试", permissions: [] },
        },
      ],
    });
  } finally {
    db.close();
  }
  app = await sample.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ dialog, ipcMain }) => {
    globalThis.approve = false;
    globalThis.operations = [];
    dialog.showMessageBox = async (...args) => {
      const o = args.at(-1);
      return {
        response:
          globalThis.approve && o.message === "保存或替换本机配置？" ? 1 : (o.cancelId ?? 0),
      };
    };
    const handler = ipcMain._invokeHandlers.get("hub:call");
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", async (event, cmd) => {
      if (
        (cmd.op === "orbitMarket" && cmd.action.kind !== "read") ||
        (cmd.op === "localMcp" &&
          (!["save", "list"].includes(cmd.action.kind) || cmd.action.replace)) ||
        ["flowStart", "flowTrial", "flowAgentRemove"].includes(cmd.op)
      ) {
        globalThis.operations.push(cmd.op);
        throw Error("测试禁止执行");
      }
      return handler(event, cmd);
    });
  });
  /** 所有状态从实际业务通道读取，避免将页面文本当作持久化证据。 */
  const call = (cmd) => page.evaluate((q) => window.hub.call(q), cmd);
  /** 精确匹配按钮，防止触发设置外的同名操作。 */
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  /** 新一层确认或编辑窗始终在顶部。 */
  const sheet = () => page.locator("dialog[open]").last();
  /** 只在已打开的设置目录内换页。 */
  async function navigate(name) {
    const nav = page.getByRole("navigation", { name: "设置目录" });
    if (!(await nav.isVisible())) await button("设置").click();
    await button(name, nav).click();
    await page.getByRole("article", { name, exact: true }).waitFor();
  }
  /** 核对每个二次确认可取消、取消后不会转入，再发起独立确认。 */
  async function transfer(name, label) {
    await page
      .locator("summary")
      .getByText(name, { exact: true })
      .or(page.locator("summary").filter({ hasText: name }))
      .first()
      .click();
    await button(label).click();
    await button("取消", sheet()).click();
    await button(label).waitFor();
    await button(label).click();
    await button("确认转入", sheet()).click();
  }
  await page.locator("h1").filter({ hasText: "工作台" }).first().waitFor();
  const market = await call({ op: "orbitMarket", action: { kind: "read" } });
  await navigate("导入");
  const sources = {
    "plugin.json": { name: "demo", version: "2.0.0", enabled: true },
    "mcp.json": {
      mcpServers: {
        serverA: {
          url: "https://demo.invalid/task",
          headers: { Authorization: "ignored" },
          env: { VAR: "ignored" },
        },
      },
    },
    "agents.json": {
      name: "调研员",
      id: "reviewer",
      prompt: "核对字段",
      tools: ["模型"],
      model: "ignored",
    },
    "hooks.json": {
      hooks: { Before: [{ matcher: "Edit", hooks: [{ command: "echo hello", trusted: true }] }] },
    },
    "commands.json": { commands: { check: "核对差异" } },
  };
  await page.getByLabel("选择导出文件", { exact: true }).setInputFiles(
    Object.entries(sources).map(([name, value]) => ({
      name,
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(value)),
    })),
  );
  for (const title of ["插件", "MCP 服务器", "智能体", "钩子", "命令"])
    await page.getByLabel("导入" + title, { exact: true }).check();
  await button("预览所选内容").click();
  await sheet().getByRole("checkbox").check();
  await button("导入到本机", sheet()).click();
  await page.getByText("命令 · check", { exact: true }).waitFor();
  const initial = await call({ op: "dataImport", action: { kind: "read" } });
  assert.equal(initial.records.length, 5);
  assert(initial.records.every((r) => !r.review));
  assert(!JSON.stringify(initial).includes("ignored"));
  await transfer("插件 · demo", "送到插件列表核对");
  await page.getByText(/已送到插件设置/).waitFor();
  await transfer("钩子 · Before", "送到钩子列表核对");
  await page.getByText(/已送到钩子设置/).waitFor();
  await transfer("MCP 服务器 · serverA", "预填 MCP 服务器");
  assert.equal(await sheet().getByLabel("服务地址").inputValue(), "https://demo.invalid/task");
  assert.equal(await sheet().getByLabel("认证方式").inputValue(), "无");
  await button("保存为本机服务器", sheet()).click();
  await sheet()
    .getByText(/操作已取消/)
    .waitFor();
  const mcp = { op: "localMcp", action: { kind: "list" } };
  assert.equal((await call(mcp)).servers.length, 0);
  await app.evaluate(() => {
    globalThis.approve = true;
  });
  await button("保存为本机服务器", sheet()).click();
  await page.getByText(/已保存为本机服务器/).waitFor();
  const stored = (await call(mcp)).servers;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].target, "https://demo.invalid/task");
  assert.deepEqual(stored[0].tools, []);
  await button("预填 MCP 服务器").click();
  await button("确认转入", sheet()).click();
  await sheet()
    .getByText(/服务器名称重复/)
    .waitFor();
  assert(await button("保存为本机服务器", sheet()).isDisabled());
  await button("取消", sheet()).click();
  assert.deepEqual((await call(mcp)).servers, stored);
  console.log("09.02.06 预填、取消、重新确认、本机保存、同名保护通过");
  await transfer("智能体 · 调研员", "创建角色草稿");
  await sheet()
    .getByText(/独立草稿/)
    .waitFor();
  assert.equal(
    await sheet().getByRole("textbox", { name: "职责", exact: true }).inputValue(),
    "核对字段",
  );
  assert.equal(await sheet().locator("input[type=checkbox]:checked").count(), 0);
  assert.equal(await button("恢复内置配置", sheet()).count(), 0);
  await sheet().getByLabel("交付格式", { exact: true }).fill("表格");
  await sheet().getByLabel("默认验证方式", { exact: true }).fill("逐项核对");
  await sheet().getByLabel("人工举证", { exact: true }).check();
  await button("保存角色", sheet()).click();
  await page.getByText(/已新建 Orbit 角色/).waitFor();
  const agent = (await call({ op: "flowIndex" })).agents.find((a) => a.name === "调研员");
  assert(agent && agent.id !== "reviewer" && !agent.choice && agent.duty === "核对字段");
  assert.deepEqual(agent.tools, ["人工举证"]);
  console.log("09.02.07 独立角色草稿、新角色保存通过");
  await transfer("命令 · check", "转换为技能草稿");
  assert.equal(await sheet().getByLabel("执行说明", { exact: true }).inputValue(), "核对差异");
  await button("保存技能 v1", sheet()).click();
  await page.getByText(/已保存本机技能/).waitFor();
  const skill = (await call({ op: "flowSkills" })).find((s) => s.name === "check");
  assert(skill && skill.version === 1 && skill.instructions === "核对差异");
  assert.deepEqual(skill.tools, ["人工举证"]);
  console.log("09.02.09 命令转换、保存技能通过");
  for (const [kind, label] of [
    ["插件", "demo"],
    ["钩子", "Before"],
  ]) {
    await navigate(kind);
    const block = page.locator("section[aria-label='导入的" + kind + " · 本机核对']");
    await block.getByText(label + " · 待核对", { exact: true }).click();
    await block
      .getByText(kind === "插件" ? /测试来源 · 1\.2\.3 · 版本不同/ : /匹配 · Edit/)
      .waitFor();
    await button("标记已核对", block).click();
    await block.getByText(label + " · 已核对", { exact: true }).waitFor();
    const queued = await call({ op: "dataImport", action: { kind: "queue", category: kind } });
    assert.equal(queued.records.length, 1);
    assert.equal(queued.records[0].review, "已核对");
    await button("撤回到导入页", block).click();
    await block.waitFor({ state: "hidden" });
  }
  assert.deepEqual(await call({ op: "orbitMarket", action: { kind: "read" } }), market);
  assert.deepEqual(
    (await call({ op: "dataImport", action: { kind: "read" } })).records,
    initial.records,
  );

  await navigate("导入");
  const folder = join(root, "samples"),
    p = join(folder, "Codex", "profiles", "调研"),
    other = join(folder, "Claude", "Default");
  mkdirSync(join(p, "commands"), { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(
    join(p, "history.jsonl"),
    JSON.stringify({ session_id: "session", text: "仅此条" }),
  );
  writeFileSync(
    join(p, "settings.json"),
    JSON.stringify({ ui: { density: "compact", fullWidth: true }, token: "ignored" }),
  );
  writeFileSync(join(p, "commands", "proof.md"), "请核对证据");
  writeFileSync(join(other, "CLAUDE.md"), "其他档案不处理");
  await app.evaluate(({ dialog }, directory) => {
    globalThis.allow = "";
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    dialog.showMessageBox = async (...args) => {
      const message = args.at(-1).message;
      const ok = globalThis.allow === message;
      globalThis.allow = "";
      return { response: ok ? 1 : 0 };
    };
  }, folder);
  /** 每次只批准预期的一类本机确认，其他请求按取消处理。 */
  const allow = async (title) =>
    app.evaluate((_, label) => {
      globalThis.allow = label;
    }, title);
  /** 导入记录和持续授权由后端分别持有。 */
  const read = () => call({ op: "dataImport", action: { kind: "read" } });
  await button("识别应用和档案").click();
  await page.getByText(/已取消识别/).waitFor();
  await allow("仅识别这个目录中的应用和档案？");
  await button("识别应用和档案").click();
  const names = page.getByLabel("选择应用和档案");
  await names.waitFor();
  const list = await names.locator("option").allTextContents();
  assert.equal(list.length, 2);
  assert(list.some((v) => v.includes("Claude")));
  const index = list.findIndex((v) => v.includes("Codex") && v.includes("调研"));
  assert(index >= 0);
  await names.selectOption({ index });
  const sourcesGroup = page.locator("section[aria-label='应用与档案']");
  await sourcesGroup
    .locator("summary")
    .filter({ hasText: /聊天 · 已选/ })
    .click();
  const history = sourcesGroup.getByRole("checkbox", { name: /history.jsonl/ });
  await history.check();
  await names.selectOption({ index: 1 - index });
  assert(await button("仅导入所选文件").isDisabled());
  await names.selectOption({ index });
  if (!(await history.isVisible()))
    await sourcesGroup
      .locator("summary")
      .filter({ hasText: /聊天 · 已选/ })
      .click();
  assert(!(await history.isChecked()));
  await history.check();
  await sourcesGroup
    .locator("summary")
    .filter({ hasText: /设置 · 已选/ })
    .click();
  await sourcesGroup.getByRole("checkbox", { name: /settings.json/ }).check();
  await button("仅导入所选文件").click();
  await page.getByText(/已取消本次导入/).waitFor();
  assert.equal((await read()).records.length, 5);
  assert.equal((await call({ op: "chatList" })).threads.length, 0);
  await allow("仅读取勾选的文件并保存到本机？");
  await button("仅导入所选文件").click();
  await sourcesGroup.getByText(/可补充 2 项，跳过 1 项/).waitFor();
  assert.equal((await read()).sync, undefined);
  assert.equal((await call({ op: "chatList" })).threads.length, 1);
  await page.locator("summary").filter({ hasText: "设置 · settings.json" }).click();
  await button("补充尚未设置的偏好").click();
  await page.getByText(/已补充 2 项/).waitFor();
  assert.equal((await call({ op: "state" })).prefs.fullWidth, true);
  console.log("09.01.01、02、09.02.03 目录识别、换档清空、导入取消和映射读回通过");
  await page.getByRole("switch", { name: "保持导入内容同步", exact: true }).click();
  await page.getByLabel("同步类别", { exact: true }).selectOption("仅聊天");
  await button("授权同步所选档案").click();
  await page.getByText(/未开启同步/).waitFor();
  assert.equal((await read()).sync, undefined);
  await allow("允许持续读取这个目录？");
  await button("授权同步所选档案").click();
  const sync = page.locator("section[aria-label='自动同步']");
  await sync.getByText(/重复、已更改或已删除跳过 1 条/).waitFor();
  assert.deepEqual((await read()).sync.categories, ["聊天"]);
  assert.equal((await call({ op: "chatList" })).threads.length, 1);
  await page.getByLabel("同步类别", { exact: true }).selectOption("自定义");
  await sync.getByText(/未选择任何类别/).waitFor();
  assert(await button("授权同步所选档案").isDisabled());
  await page.getByLabel("同步命令", { exact: true }).check();
  await allow("允许持续读取这个目录？");
  await button("授权同步所选档案").click();
  await sync.getByText(/commands\/proof\.md .*新增待核对 1 条/).waitFor();
  assert.deepEqual((await read()).sync.categories, ["命令"]);
  await page.getByLabel("同步类别", { exact: true }).selectOption("全部及新增类别");
  await sync.getByText(/核对全部及未来新增/).waitFor();
  await allow("允许持续读取这个目录？");
  await button("授权同步所选档案").click();
  await sync.getByText(/settings\.json .*重复跳过 1 条/).waitFor();
  const full = await read();
  assert.equal(full.sync.categories.length, 10);
  assert.equal(full.records.length, 6);
  assert(full.records.every((r) => !r.source.includes("Claude")));
  await button("停止同步").click();
  await button("停止同步").waitFor({ state: "hidden" });
  assert.equal((await read()).sync, undefined);
  console.log("09.03.01–04 同源去重、范围重授权、取消与停止通过");
  assert.deepEqual(await app.evaluate(() => globalThis.operations), []);
  assert.deepEqual(errors, []);
  console.log("09.02.05、08 来源版本、钩子匹配、核对撤回与原始定义保留通过");
} finally {
  if (app) await app.close();
  rmSync(root, { recursive: true, force: true });
}
