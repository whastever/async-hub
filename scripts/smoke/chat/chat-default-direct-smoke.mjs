import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

const { Store } = createRequire(import.meta.url)("../../../apps/engine/src/store.ts");
const outer = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-default-direct-"));
process.env.HOME = outer;
process.env.CODEX_HOME = path.join(outer, "empty-codex");
const desktop = desktopTest({ parent: outer });
let app;
try {
  const projectId = randomUUID(),
    folderId = randomUUID(),
    newId = randomUUID(),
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
  // 为模拟的首轮回执预留独立编号，避免取到旧会话本来就有的未发草稿。
  db.putChatThread({
    id: newId, choice, projectId, title: "首轮会话", updated: Date.now(),
    pinned: false, archived: false,
  });
  db.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  // 使用实际会话和项目列表，仅模拟模型和授权发送回执，避免访问本机凭据与真实目录。
  await app.evaluate(
    ({ ipcMain }, { choice, version, newId }) => {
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
        // 让授权回执停在可控位置，停止后再放行，验证迟到的成功不会发出正文。
        if (cmd.op === "chatAccessCancel") {
          if (cmd.requestId !== globalThis.checkId) throw Error("停止请求编号不匹配");
          globalThis.cancelled = true;
          return {};
        }
        if (cmd.op === "chatAccessSet" && globalThis.hold) {
          globalThis.checkId = cmd.requestId;
          await new Promise(resolve => { globalThis.resumeCheck = resolve; });
          return { data: { version, projectId: cmd.projectId, direct: cmd.approval } };
        }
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
        if (cmd.op === "chatProjectSend" && globalThis.success) {
          if (!cmd.requestId || cmd.requestId !== globalThis.checkId) throw Error("授权和发送编号不匹配");
          globalThis.sent = cmd;
          return { data: cmd.id ?? newId };
        }
        if (cmd.op === "chatRead" && globalThis.sent && cmd.id === (globalThis.sent.id ?? newId)) {
          const reply = await handler(e, cmd);
          reply.data.turns = [{
            id: version, choice, input: globalThis.sent.input, providerName: "测试模型",
            status: "已完成", reply: "本轮已完成", time: Date.now(),
          }];
          return reply;
        }
        if (cmd.op === "chatProjectSend" || cmd.op === "chatSend") {
          calls.push([cmd.op, cmd.version === version, cmd.plainChat === true]);
          return { error: "已记录发送方式" };
        }
        return handler(e, cmd);
      });
    },
    { choice, version: randomUUID(), newId },
  );
  /** 限定到当前窗口的准确按钮名，避免同名项目菜单。 */
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("输入消息", { exact: true });
  await btn("对话").click();
  await page.getByText("旧普通对话", { exact: true }).first().click();
  await btn("直接开发").waitFor();
  await btn("帮我审批").click();
  await page.getByRole("menuitemradio", { name: "请求批准" }).click();
  await btn("请求批准").waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.testCalls), []);
  await input.fill("统计当前目录下的文件");
  await page.locator(".chat-send:enabled").waitFor();
  await input.press("Enter");
  await page.getByText("已记录发送方式", { exact: true }).waitFor();
  await btn("在 开发项目 中新建对话").click();
  await btn("直接开发").waitFor();
  await input.fill("准备开发");
  await page.locator(".chat-send:enabled").waitFor();
  await page.clock.install();
  for (const key of ["Escape", "click", "timeout"]) {
    await app.evaluate(() => {
      globalThis.hold = true;
      globalThis.cancelled = false;
    });
    if (key === "click") await input.press("Enter");
    else await btn("发送消息").click();
    await btn("停止生成").waitFor();
    assert.equal(await input.inputValue(), "");
    assert.deepEqual(await page.locator(".chat-bubble").allTextContents(), ["准备开发"]);
    assert.equal(await page.locator(".chat-generating").count(), 1);
    assert.equal(await page.locator(".chat-intro").count(), 0);
    assert.equal(await btn("编辑并创建分支").count(), 0);
    await page.keyboard.press("Enter");
    if (key === "Escape") await page.keyboard.press(key);
    else if (key === "timeout") {
      await page.clock.fastForward(120001);
      await page.getByText(/项目权限检查超时/).waitFor();
    } else await btn("停止生成").click();
    await page.locator(".chat-send:enabled:not(.stop)").waitFor();
    assert.equal(await input.inputValue(), "准备开发");
    assert.equal(await page.locator(".chat-turn").count(), 0);
    await app.evaluate(() => {
      if (!globalThis.cancelled || !globalThis.checkId) throw Error("未按请求取消授权");
      globalThis.hold = false;
      globalThis.resumeCheck();
    });
  }
  // 新对话模拟收到正式会话编号，回读期间不能退回欢迎页或出现重复提问。
  await app.evaluate(() => { globalThis.hold = globalThis.success = true; });
  await input.fill("统计当前目录下的文件");
  await input.press("Enter");
  await btn("停止生成").waitFor();
  await page.evaluate(() => {
    const root = document.querySelector(".chat-main");
    globalThis.badTransition = false;
    globalThis.transition = new MutationObserver(() => {
      if (root.querySelector(".chat-intro") || root.querySelectorAll(".chat-bubble").length !== 1)
        globalThis.badTransition = true;
    });
    globalThis.transition.observe(root, { childList: true, subtree: true });
  });
  await app.evaluate(() => globalThis.resumeCheck());
  await page.getByText("本轮已完成", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => {
    globalThis.transition.disconnect();
    return globalThis.badTransition;
  }), false);
  assert.equal(await input.inputValue(), "");
  await app.evaluate(() => {
    globalThis.hold = globalThis.success = false;
    globalThis.sent = undefined;
  });
  await btn("在 开发项目 中新建对话").click();
  await btn("直接开发").waitFor();
  await input.fill("准备开发");
  await page.locator(".chat-send:enabled").waitFor();
  await input.press("Enter");
  await page.getByText("测试目录不可用", { exact: true }).waitFor();
  assert.equal(await input.inputValue(), "准备开发");
  await btn("直接开发").click();
  assert.equal(await page.getByText(/只使用对话和主动添加的资料/).count(), 0);
  await page.getByRole("menuitemradio",{name:"直接开发",exact:true}).click();
  const keep=page.getByRole("checkbox",{name:/保留本轮变更快照/});
  assert.equal(await keep.isChecked(),false);
  await keep.check();
  await btn("返回工作方式").click();
  await page.getByRole("menuitemradio",{name:"直接开发",exact:true}).click();
  assert.equal(await keep.isChecked(),false);
  await btn("返回工作方式").click();
  await page.getByRole("menuitem", { name: "切换到普通对话" }).click();
  await btn("普通对话").waitFor();
  await page.locator(".chat-send:enabled").waitFor();
  await input.press("Enter");
  await page.getByText("已记录发送方式", { exact: true }).waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.testCalls), [
    ["chatAccessSet", "direct", folderId, "user", true, id],
    ["chatProjectSend", true, false],
    ["chatAccessSet", "direct", folderId, "auto_review", true, undefined],
    ["chatSend", false, true],
  ]);
  // 切换到旧会话再回来，准备中的提问不能显示在另一会话。正式结果只展示一次。
  await btn("在 开发项目 中新建对话").click();
  await page.getByText("旧普通对话", { exact: true }).first().click();
  await btn("直接开发").waitFor();
  await app.evaluate(() => { globalThis.hold = globalThis.success = true; });
  await input.fill("等待授权的旧会话");
  await page.locator(".chat-send:enabled").waitFor();
  await input.press("Enter");
  await btn("停止生成").waitFor();
  await btn("在 开发项目 中新建对话").click();
  await btn("普通对话").waitFor();
  assert.equal(await page.locator(".chat-turn").count(), 0);
  assert.equal(await input.inputValue(), "准备开发");
  await page.getByText("旧普通对话", { exact: true }).first().click();
  await btn("停止生成").waitFor();
  await app.evaluate(() => globalThis.resumeCheck());
  await page.getByText("本轮已完成", { exact: true }).waitFor();
  assert.deepEqual(await page.locator(".chat-bubble").allTextContents(), ["等待授权的旧会话"]);
  assert.equal(await input.inputValue(), "");
  assert.equal(await btn("停止生成").count(), 0);
  console.log("即时显示、停止与 Esc、超时、迟到回执、切换会话、正式轮次替换、失败保留草稿和普通对话通过");
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  fs.rmSync(outer, { recursive: true, force: true });
}
