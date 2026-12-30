import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdirSync,
  renameSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 示例目录、模型、会话和所有截图均在独立测试实例产生，不访问真实项目或账号。
const desktop = desktopTest(),
  first = join(desktop.profile, "web-base"),
  second = join(desktop.profile, "eos-taro"),
  knowledge = join(desktop.profile, "需求文档"),
  moved = join(desktop.profile, "web-base-moved");
const errors = [],
  requests = [];
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const suggest = JSON.stringify(body.messages[0]).includes("代用户");
  if (!suggest) requests.push(raw);
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            content: suggest ? "下一步是什么？" : "演练完成 · 验收记录",
          },
          finish_reason: "stop",
        },
      ],
    }),
  );
});
let app, page;
/** 仅选择可访问的精确名称，避免侧栏与详情中的同名按钮混用。 */
function button(name, root = page) {
  return root.getByRole("button", { name, exact: true });
}
/** 使用同一测试实例的实际业务桥命令，不绕过协议。 */
async function call(command) {
  return page.evaluate((command) => window.hub.call(command), command);
}
/** 设置窗口大小，截图保留真实渲染结果。 */
async function size(width, height) {
  await app.evaluate(
    ({ BrowserWindow }, { width, height }) =>
      BrowserWindow.getAllWindows()[0].setSize(width, height),
    { width, height },
  );
}
/** 只在测试进程替换原生目录选择器，从真实临时目录读写。 */
async function choose(paths) {
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({
      canceled: !paths.length,
      filePaths: paths,
    });
  }, paths);
}
/** 记录实际界面并确保容器没有横向溢出。 */
async function capture(selector, name) {
  const area = page.locator(selector);
  await area.waitFor();
  assert(
    await area.evaluate((el) => el.scrollWidth <= el.clientWidth + 2),
    selector + " 横向溢出",
  );
  await area.screenshot({
    path: "test-results/project-management-" + name + ".png",
    animations: "disabled",
  });
}
/** 用轮询确认本测试的真实回环响应已持久化。 */
async function finished(id) {
  await page.waitForFunction(
    async (id) =>
      (await window.hub.call({ op: "chatRead", id })).turns.at(-1)?.status ===
      "已完成",
    id,
  );
}
const projectPage = () => page.locator(".chat-project-page");
const sidebar = () => page.locator(".chat-history");
/** 进入项目而不是展开快捷列表。 */
async function openProject(name) {
  await button(name, sidebar()).click();
  await projectPage().getByRole("tab", { name: "会话", exact: true }).waitFor();
}

try {
  mkdirSync("test-results", { recursive: true });
  for (const dir of [first, second, knowledge]) mkdirSync(dir);
  writeFileSync(join(first, "guide.ts"), "源文件 A");
  writeFileSync(join(second, "guide.ts"), "源文件 B");
  writeFileSync(join(knowledge, "guide.md"), "合成知识目录");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(9000);
  page.on("pageerror", (e) => errors.push(e.message));
  // 后台窗口创建早于引擎就绪，首次写入偏好须等到工作台可用。
  await button("对话").waitFor();
  await size(1420, 880);
  await call({ op: "pref", data: { mode: 1, alerts: false } });
  const host = "http://127.0.0.1:" + server.address().port + "/v1";
  const providerId = await call({
    op: "chatSaveProvider",
    data: {
      name: "本机演练模型",
      enabled: true,
      protocol: "chat",
      models: ["demo"],
      host,
    },
  });
  await call({
    op: "chatSaveProvider",
    data: {
      name: "不允许项目的模型",
      enabled: true,
      allowProjects: false,
      protocol: "chat",
      models: ["demo"],
      host: host + "/other",
    },
  });
  const choice = {
    providerId,
    model: "demo",
    host,
    protocol: "chat",
    mode: "chat",
    effort: "auto",
  };
  await button("对话").click();
  // 新建、默认主目录以及系统选择器。
  await button("新建项目", sidebar()).click();
  await page.getByLabel("项目名称", { exact: true }).fill("商品中台");
  await choose([first, second]);
  await button("添加").click();
  await button("移除 eos-taro").waitFor();
  await button("创建项目").click();
  await page.getByText("在 商品中台 中开始对话").waitFor();
  const a = (await call({ op: "chatList" })).projects.find(
    (p) => p.name === "商品中台",
  ).id;
  const b = await call({ op: "chatProject", name: "Orbit", pinned: false });
  await call({ op: "chatProject", name: "研发笔记", pinned: false });
  const original = await call({ op: "chatProjectDetail", id: a });
  assert.equal(
    original.project.primaryFolderId,
    original.project.folders[0].id,
  );
  // 在两个项目各建同名会话，真实引擎管理状态；另建几个示例标题。
  const seeds = [];
  for (const [projectId, text] of [
    [a, "供价反馈 · 需求分析"],
    [a, "筛选条件回归"],
    [a, "表单校验方案"],
    [a, "供价单详情布局"],
    [a, "同名会话"],
    [b, "同名会话"],
  ]) {
    const id = await call({
      op: "chatSend",
      projectId,
      choice,
      input: { text, files: [] },
    });
    await finished(id);
    seeds.push(id);
  }
  await call({ op: "chatUpdate", id: seeds[0], data: { pinned: true } });
  const source = (await call({ op: "chatRead", id: seeds[2] })).turns[0];
  const branch = await call({
    op: "chatFork",
    id: seeds[2],
    turnId: source.id,
    before: false,
  });
  const globalSearch = sidebar().getByRole("searchbox", { name: "搜索对话" });
  await globalSearch.fill("同名会话");
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll(".chat-history .chat-link")).filter(
        (e) => e.querySelector("span")?.textContent === "同名会话",
      ).length === 2,
  );
  await button("折叠项目 商品中台", sidebar()).click();
  assert.equal(await button("展开项目 商品中台", sidebar()).getAttribute("aria-expanded"), "false");
  await button("展开项目 商品中台", sidebar()).click();
  await button("清除搜索", sidebar()).click();
  await button("折叠项目 商品中台", sidebar()).click();
  assert.equal(await projectPage().count(), 0);
  await button("展开项目 商品中台", sidebar()).click();
  await openProject("商品中台");
  await projectPage().locator(".project-session-row").nth(5).waitFor();
  assert.equal(await projectPage().locator(".project-session-row").count(), 6);
  assert.equal(
    await projectPage()
      .locator(".project-session-row")
      .first()
      .locator(".project-session-title")
      .innerText(),
    "供价反馈 · 需求分析",
  );
  await capture(".chat-workspace", "sessions-light");
  const search = page.getByRole("searchbox", { name: "搜索本项目会话" });
  await search.fill("同名会话");
  await page.waitForFunction(
    () => document.querySelectorAll(".project-session-row").length === 1,
  );
  await button("同名会话", projectPage()).click();
  await button("返回项目 商品中台").waitFor();
  await button("返回项目 商品中台").click();
  assert.equal(await search.inputValue(), "同名会话");
  await page.waitForFunction(
    () => document.querySelectorAll(".project-session-row").length === 1,
  );
  await search.fill("");
  await page.getByLabel("项目会话筛选").selectOption("分支");
  await projectPage()
    .getByRole("button", { name: "分支 · 表单校验方案", exact: true })
    .waitFor();
  await page.getByLabel("项目会话筛选").selectOption("未归档");
  // 已有会话的未发草稿也不随项目移动。
  await button("表单校验方案", projectPage()).click();
  await page
    .getByLabel("输入消息", { exact: true })
    .fill("不要带入另一项目的草稿");
  await button("返回项目 商品中台").click();
  // 项目会话移动后仍只影响自身；分支留在原项目。
  await button("管理对话 表单校验方案", projectPage()).click();
  await button("移动到项目", projectPage()).click();
  await button("Orbit", projectPage().locator(".chat-submenu:popover-open")).click();
  await page.getByText(/将「表单校验方案」移至「Orbit」/).waitFor();
  await button("确定").click();
  await page.waitForFunction(
    async ({ id, b }) =>
      (await window.hub.call({ op: "chatRead", id })).thread.projectId === b,
    { id: seeds[2], b },
  );
  assert.equal(
    (await call({ op: "chatRead", id: branch })).thread.projectId,
    a,
  );
  await openProject("Orbit");
  await button("表单校验方案", projectPage()).click();
  assert.equal(
    await page.getByLabel("输入消息", { exact: true }).inputValue(),
    "",
  );
  await openProject("商品中台");
  // 项目草稿在本窗口隔离，返回后原草稿仍在。
  await button("新建对话", projectPage()).click();
  const editor = page.getByLabel("输入消息", { exact: true });
  await editor.fill("商品中台的待发草稿");
  await page.getByLabel("对话项目").selectOption(b);
  assert.equal(await editor.inputValue(), "");
  await editor.fill("Orbit 草稿");
  await page.getByLabel("对话项目").selectOption(a);
  assert.equal(await editor.inputValue(), "商品中台的待发草稿");
  await editor.fill("");
  // 进入资料页，修改主目录并保留原授权。
  await openProject("商品中台");
  await projectPage()
    .getByRole("tab", { name: "源文件夹", exact: true })
    .click();
  await button("设为主目录 eos-taro", projectPage()).click();
  await button("保存更改", projectPage()).click();
  await page.waitForFunction(async (a) => {
    const p = (await window.hub.call({ op: "chatProjectDetail", id: a }))
      .project;
    return p.primaryFolderId === p.folders[1].id;
  }, a);
  await projectPage().getByText("主目录", { exact: true }).waitFor();
  await capture(".chat-workspace", "folders-light");
  await projectPage()
    .getByRole("tab", { name: "项目指令", exact: true })
    .click();
  await page
    .getByLabel("项目指令内容")
    .fill("引用接口时注明来源；明确验收边界。");
  await button("保存指令").click();
  await page.getByRole("status").filter({ hasText: "已保存 v1" }).waitFor();
  await capture(".chat-workspace", "instructions-light");
  // 候选确认后才可以从当前项目选择，不自动发送。
  await projectPage()
    .getByRole("tab", { name: "项目记忆", exact: true })
    .click();
  await page.getByLabel("记忆主题").fill("验收规则");
  await page.getByLabel("记忆内容").fill("对比两端实际值");
  await page.getByLabel("依据说明").fill("示例项目评审");
  await button("添加候选").click();
  await button("确认记忆").click();
  await projectPage()
    .getByText(/验收规则 · 事实 v2 · 已确认/)
    .waitFor();
  await button("新建对话", projectPage()).click();
  await editor.fill("核对@");
  await page.getByRole("option", { name: /^项目指令/ }).click();
  const hits = page.getByRole("listbox", { name: "项目指令列表" });
  await hits.getByRole("option", { name: /项目指令/ }).click();
  await page.getByLabel("引用正文").waitFor();
  assert.match(
    await page.getByLabel("引用正文").inputValue(),
    /引用接口时注明来源/,
  );
  const before = requests.length;
  await button("加入引用").click();
  assert.equal(requests.length, before);
  await editor.fill("请核对@");
  await page.getByRole("option",{name:/^记忆/}).click();
  await page.getByRole("option",{name:/验收规则/}).click();
  await button("加入引用").click();
  await button("查看本轮材料").click();
  await page.getByText(/项目记忆 · v2 · .*长期/).waitFor();
  await button("核对后发送").click();
  await page.getByText("演练完成 · 验收记录", { exact: true }).waitFor();
  await page.waitForFunction(
    async (a) => !(await window.hub.call({ op: "chatList" })).running.length,
    a,
  );
  assert.match(requests.at(-1), /引用接口时注明来源/);
  assert.match(requests.at(-1),/对比两端实际值/);
  // 修改版本后资源页列出旧引用的失效理由。
  await button("返回项目 商品中台").click();
  await projectPage().getByRole("tab",{name:"项目记忆",exact:true}).click();
  await projectPage().getByText("受影响的引用").click();
  await projectPage().getByText(/对话历史 · .*1 处 · 当前版本/).waitFor();
  await button("纠错").click();
  await page.getByLabel("依据说明").fill("修订验收要求");
  await page.getByLabel("记忆内容").fill("只对比已确认事实");
  await button("保存纠错候选").click();
  await projectPage().getByText(/验收规则 · 事实 v3 · 候选/).waitFor();
  await projectPage().getByText("受影响的引用").click();
  await projectPage().getByText(/对话历史 · .*1 处 · 已失效/).waitFor();
  await projectPage()
    .getByRole("tab", { name: "项目指令", exact: true })
    .click();
  await page
    .getByLabel("项目指令内容")
    .fill("新版：引用接口需写明来源与版本。");
  await button("保存指令").click();
  await page.getByRole("status").filter({ hasText: "已保存 v2" }).waitFor();
  renameSync(first, moved);
  await button("设置").click();
  await button("资源管理").click();
  await page
    .locator(".project-resource-head")
    .getByText("1 个不可用", { exact: true })
    .waitFor();
  await capture(".settings", "resources-light");
  await page.getByLabel("源文件夹状态").selectOption("missing");
  await button("管理源文件夹 商品中台").click();
  await choose([moved]);
  await button("重新绑定 web-base").click();
  await button("移除 web-base-moved").waitFor();
  await button("保存更改").click();
  await page.getByText("未找到匹配的项目", { exact: true }).waitFor();
  assert.equal(readFileSync(join(moved, "guide.ts"), "utf8"), "源文件 A");
  await page.getByRole("tab", { name: "知识目录", exact: true }).click();
  await page.getByLabel("知识资料项目").selectOption(original.scope);
  await choose([knowledge]);
  await button("授权知识目录").click();
  await page.getByText("需求文档", { exact: true }).waitFor();
  await page
    .locator(".management-row .badge")
    .filter({ hasText: /^已授权$/ })
    .waitFor();
  await capture(".settings", "knowledge-light");
  await page.getByRole("tab", { name: "引用与权限", exact: true }).click();
  await page.getByText("当前版本已变化，请重新选择", { exact: true }).waitFor();
  await page.getByText("可用于项目", { exact: true }).waitFor();
  await capture(".settings", "references-light");
  await button("数据与迁移").click();
  await page
    .getByLabel("本机数据占用概览")
    .getByText("2 个", { exact: true })
    .waitFor();
  await capture(".settings", "data-light");
  await button("查看保护信息").click();
  await page
    .getByRole("dialog")
    .getByText("同机保护副本", { exact: true })
    .waitFor();
  await page.keyboard.press("Escape");
  await button("管理备份与恢复").click();
  await button("恢复演练").click();
  await page.getByText("取消演练不影响当前数据", { exact: false }).waitFor();
  await button("取消", page.getByRole("dialog").last()).click();
  await page.keyboard.press("Escape");
  // 重启后主目录仍在；知识授权已经失效，窄窗和深色均可使用。
  await app.close();
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(9000);
  page.on("pageerror", (e) => errors.push(e.message));
  await button("对话").waitFor();
  await size(920, 640);
  await call({ op: "pref", data: { mode: 2 } });
  const after = await call({ op: "chatProjectDetail", id: a });
  assert.equal(after.project.primaryFolderId, original.project.folders[1].id);
  await button("设置").click();
  await button("资源管理").click();
  await page.getByRole("tab", { name: "知识目录", exact: true }).click();
  await page
    .locator(".management-row .badge")
    .filter({ hasText: /^待修复$/ })
    .waitFor();
  await page.getByRole("tab", { name: "源文件夹", exact: true }).click();
  await capture(".settings", "resources-dark");
  await button("数据与迁移").click();
  await page
    .getByLabel("本机数据占用概览")
    .getByText("2 个", { exact: true })
    .waitFor();
  await capture(".settings", "data-dark");
  await button("对话").click();
  await openProject("商品中台");
  await projectPage().getByRole("tab", { name: "会话", exact: true }).click();
  await capture(".chat-workspace", "sessions-dark");
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 项目详情、同名项目内搜索、返回筛选、分支移动、草稿隔离、主目录、指令及记忆、统一资源、备份入口、容量、重启权限与两种主题",
  );
} finally {
  await app?.close().catch(() => {});
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
