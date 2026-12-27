import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { desktopTest } from "./desktop-test.mjs";

const { Store } = createRequire(import.meta.url)("../apps/engine/src/store.ts");
const outer = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-summary-"));
process.env.HOME = outer;
process.env.CODEX_HOME = path.join(outer, "empty-codex");
const desktop = desktopTest({ parent: outer });
let app;
try {
  const projectId = randomUUID(),
    folderId = randomUUID(),
    gitId = randomUUID(),
    planId = randomUUID(),
    normalId = randomUUID(),
    devId = randomUUID(),
    id = randomUUID();
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(outer, "project-")));
  const stat = fs.lstatSync(folder, { bigint: true });
  const db = new Store(path.join(desktop.profile, "hub.sqlite"));
  db.putChatProject({
    id: projectId,
    name: "开发项目",
    pinned: false,
    primaryFolderId: folderId,
    folders: [
      {
        id: folderId,
        path: folder,
        identity: [stat.dev, stat.ino, stat.birthtimeNs].join("/"),
      },
    ],
  });
  const choice = {
    providerId: randomUUID(),
    model: "demo",
    mode: "chat",
    effort: "auto",
    protocol: "codex",
    host: "codex://local",
  };
  const snapshot = {
    folderId,
    name: "谈话",
    captured: Date.now(),
    files: 0,
    excluded: 0,
    direct: "auto_review",
  };
  const segment = randomUUID();
  db.putChatThread({
    id,
    choice,
    projectId,
    title: "文案验证",
    updated: Date.now(),
    pinned: true,
    archived: false,
    segment,
    snapshot,
  });
  /** 临时项目里构造连续对话、审批切换、工作树和中断记录。 */
  function addTurn(n, scope, status = "已完成", section = segment) {
    db.putChatTurn(id, {
      id: randomUUID(),
      time: Date.now() + n,
      input: { text: "示例提问 " + n, files: [] },
      reply: "示例回复",
      choice,
      providerName: "测试模型",
      status,
      segment: section,
      snapshot: scope,
    });
  }
  addTurn(1, snapshot);
  addTurn(2, snapshot);
  addTurn(3, { ...snapshot, direct: "user" });
  addTurn(4, { ...snapshot, direct: "user" }, "已停止");
  const tree = {
    ...snapshot,
    worktree: randomUUID(),
    name: "Worktree · 示例",
    direct: "full",
  };
  addTurn(5, tree, "失败", randomUUID());
  addTurn(6, { ...snapshot, direct: undefined }, "已完成", randomUUID());
  /** 只向隔离库写入合成会话，不连接供应商。 */
  function seed(threadId, title, mode, scope, data) {
    const model = { ...choice, mode };
    db.putChatThread({
      id: threadId,
      choice: model,
      projectId,
      title,
      updated: Date.now(),
      pinned: true,
      archived: false,
      segment,
      snapshot: scope,
    });
    db.putChatTurn(threadId, {
      id: randomUUID(),
      time: Date.now(),
      choice: model,
      providerName: "测试模型",
      snapshot: scope,
      segment,
      status: "已完成",
      input: { text: "整理项目资料", files: [] },
      reply: "已整理。",
      ...data,
    });
  }
  seed(gitId, "项目资料", "chat", snapshot, {
    input: {
      text: "整理项目资料，生成一份目录索引",
      files: [{ name: "目录说明.md", type: "text", data: "临时附件正文" }],
    },
    reply:
      "已按主题整理项目资料，生成了目录索引。\n\n[项目索引.md](docs/index.md) · [参考文档](https://example.org/guide)\n\n`[不是来源](https://example.invalid)`",
    plan: [
      { status: "completed", step: "检查目录结构" },
      { status: "completed", step: "整理项目资料" },
      { status: "completed", step: "生成目录索引" },
    ],
    operations: { 0: { kind: "search", state: "done" } },
    activity: ["已搜索网页：Markdown 目录规范"],
  });
  seed(planId, "计划示例", "plan", undefined, {
    reply: "## 整理方案\n1. 检查文件\n2. 按类型归档",
  });
  seed(normalId, "普通示例", "chat", undefined, {
    reply: "普通回答。",
    generatedImages: [
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    ],
  });
  const dev = {
    ...snapshot,
    direct: undefined,
    development: { kind: "edit", revision: 3 },
  };
  seed(devId, "副本示例", "chat", dev, {});
  db.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  // 真实状态读取由引擎测试覆盖，隐藏窗口只模拟运行授权和本地 Git 回执。
  await app.evaluate(
    (
      { ipcMain, BrowserWindow },
      { gitId, devId, snapshot, projectId, segment, dev },
    ) => {
      BrowserWindow.getAllWindows()[0].setSize(1560, 930);
      const original = ipcMain._invokeHandlers.get("hub:call");
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (e, cmd) => {
        if (cmd.op === "chatGitSummary") {
          if (cmd.id !== gitId) throw Error("误读其他项目");
          globalThis.gitReads = (globalThis.gitReads || 0) + 1;
          return {
            data: {
              branch: "main",
              total: 2,
              files: [
                { path: "docs/index.md", status: "A" },
                { path: "README.md", status: "M" },
              ],
            },
          };
        }
        const result = await original(e, cmd);
        if (cmd.op === "chatList")
          result.data.readAccess = [
            {
              ...snapshot,
              id: gitId,
              projectId,
              version: gitId,
              segment,
              account: "本地测试",
            },
            { ...dev, id: devId, projectId, version: devId, segment },
          ];
        return result;
      });
    },
    { gitId, devId, snapshot, projectId, segment, dev },
  );
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  /** 只点击当前窗口中精确匹配的按钮。 */
  const btn = (name) => page.getByRole("button", { name, exact: true });
  /** 从会话列表切换，等待正文和对应摘要都已更新。 */
  async function open(title) {
    await page
      .locator(".chat-history")
      .getByText(title, { exact: true })
      .first()
      .click();
    await page
      .locator(".chat-toolbar strong")
      .getByText(title, { exact: true })
      .waitFor();
    await page.locator(".chat-turn").first().waitFor();
  }
  await btn("对话").click();
  await page.getByText("文案验证", { exact: true }).first().click();
  const rows = page.locator(".chat-turn");
  await rows.nth(5).waitFor();
  const actual = await rows.evaluateAll((list) =>
    list.map((row) =>
      Array.from(row.querySelectorAll(".chat-segment"), (el) => el.innerText),
    ),
  );

  assert.deepEqual(actual.slice(0, 5), [
    ["谈话 · 直接开发 · 帮我审批"],
    [],
    ["谈话 · 直接开发 · 请求批准"],
    ["修改不会回滚"],
    ["Worktree · 示例 · 直接开发 · 完全访问权限 · 不带上文 · 修改不会回滚"],
  ]);
  assert.equal(actual[5].length, 1);
  assert.match(actual[5][0], /项目只读/);
  assert.equal(
    await rows.first().locator(".chat-segment").getAttribute("title"),
    "直接修改原文件",
  );
  console.log("6 轮文案检查通过");
  const panel = page.getByRole("complementary", { name: "对话摘要" });
  await open("项目资料");
  assert.equal(await app.evaluate(() => globalThis.gitReads), undefined);
  await btn("切换摘要").click();
  await panel.getByText("README.md").waitFor();
  await panel.getByText("参考文档").waitFor();
  assert.equal(await panel.getByText("不是来源").count(), 0);
  assert.equal(await panel.locator(".cs-step").count(), 3);
  assert.equal(await panel.getByText("项目索引.md").count(), 1);
  assert.equal(await panel.getByText("Markdown 目录规范").count(), 1);
  assert.equal(
    await panel.evaluate((el) => getComputedStyle(el).position),
    "static",
  );
  if (process.env.HUB_SUMMARY_PREVIEW)
    await page
      .locator(".chat-workspace")
      .screenshot({ path: process.env.HUB_SUMMARY_PREVIEW, scale: "css" });
  await btn("切换主题").click();
  await page.locator("html[data-theme=dark]").waitFor();
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await btn("刷新 Git 状态").click();
  await panel.getByText("README.md").waitFor();
  assert.equal(await app.evaluate(() => globalThis.gitReads), 2);
  await panel.getByText("目录说明.md").click();
  assert.equal(await page.getByLabel("引用正文").inputValue(), "临时附件正文");
  await page.getByRole("dialog").getByText("关闭", { exact: true }).click();
  await panel.locator("summary").filter({ hasText: "计划" }).click();
  assert.equal(await panel.locator(".cs-step").first().isVisible(), false);
  await open("计划示例");
  await panel
    .locator(".cs-section")
    .getByText("整理方案", { exact: true })
    .waitFor();
  assert.equal(await panel.getByText("README.md").count(), 0);
  await open("普通示例");
  await panel.locator(".chat-reply-image img").waitFor();
  assert.equal(await panel.getByText("目录说明.md").count(), 0);
  await open("副本示例");
  await panel.getByText("查看差异").waitFor();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 720),
  );
  await page.locator(".cs-backdrop").waitFor();
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await btn("关闭摘要").click();
  await panel.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log(
    "计划、来源、结果、Git、附件预览、切换会话、开发副本和窄窗收起通过",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  fs.rmSync(outer, { recursive: true, force: true });
}
