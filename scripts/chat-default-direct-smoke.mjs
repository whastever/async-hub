import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { desktopTest } from "./desktop-test.mjs";

const { Store } = createRequire(import.meta.url)("../apps/engine/src/store.ts");
const outer = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-default-direct-"));
process.env.HOME = outer;
process.env.CODEX_HOME = path.join(outer, "empty-codex");
const desktop = desktopTest({ parent: outer });
let app;
try {
  const projectId = randomUUID(),
    folderId = randomUUID(),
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
  db.putChatThread({
    id,
    choice,
    projectId,
    title: "旧普通对话",
    updated: Date.now(),
    pinned: false,
    archived: false,
  });
  db.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  // 使用实际会话和项目列表，仅模拟模型和授权发送回执，避免访问本机凭据与真实目录。
  await app.evaluate(
    ({ ipcMain }, { choice, version }) => {
      const handler = ipcMain._invokeHandlers.get("hub:call");
      const calls = (globalThis.testCalls = []);
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (e, cmd) => {
        if (cmd.op === "chatProviders")
          return {
            data: [
              {
                id: choice.providerId,
                name: "测试模型",
                host: choice.host,
                protocol: "codex",
                models: [choice.model],
                preferred: choice.model,
                enabled: true,
                hasKey: false,
              },
            ],
          };
        if (cmd.op === "chatCodexEfforts")
          return { data: [{ model: choice.model, efforts: ["auto"] }] };
        if (cmd.op === "chatAccessSet") {
          calls.push([
            cmd.op,
            cmd.mode,
            cmd.folderId,
            cmd.approval,
            cmd.primaryOnly,
            cmd.id,
          ]);
          if (!cmd.id) return { error: "测试目录不可用" };
          return {
            data: { version, projectId: cmd.projectId, direct: cmd.approval },
          };
        }
        if (cmd.op === "chatProjectSend" || cmd.op === "chatSend") {
          calls.push([cmd.op, cmd.version === version, cmd.plainChat === true]);
          return { error: "已记录发送方式" };
        }
        return handler(e, cmd);
      });
    },
    { choice, version: randomUUID() },
  );
  /** 限定到当前窗口的准确按钮名，避免同名项目菜单。 */
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("输入消息", { exact: true });
  await btn("对话").click();
  await page.getByText("旧普通对话", { exact: true }).first().click();
  await btn("直接开发").waitFor();
  await input.fill("统计当前目录下的文件");
  await page.locator(".chat-send:enabled").waitFor();
  await input.press("Enter");
  await page.getByText("已记录发送方式", { exact: true }).waitFor();
  await btn("在 开发项目 中新建对话").click();
  await btn("直接开发").waitFor();
  await input.fill("准备开发");
  await page.locator(".chat-send:enabled").waitFor();
  await input.press("Enter");
  await page.getByText("测试目录不可用", { exact: true }).waitFor();
  assert.equal(await input.inputValue(), "准备开发");
  await btn("直接开发").click();
  assert.equal(await page.getByText(/只使用对话和主动添加的资料/).count(), 0);
  await btn("切换到普通对话").click();
  await btn("普通对话").waitFor();
  await page.locator(".chat-send:enabled").waitFor();
  await input.press("Enter");
  await page.getByText("已记录发送方式", { exact: true }).waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.testCalls), [
    ["chatAccessSet", "direct", folderId, "auto_review", true, id],
    ["chatProjectSend", true, false],
    ["chatAccessSet", "direct", folderId, "auto_review", true, undefined],
    ["chatSend", false, true],
  ]);
  console.log(
    "旧会话回车直接开发、新项目草稿校验失败不降级、主动改回普通对话通过",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  fs.rmSync(outer, { recursive: true, force: true });
}
