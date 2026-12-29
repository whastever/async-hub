import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

const root = mkdtempSync(join(tmpdir(), "orbit-startup-"));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root });
const project = randomUUID(),
  thread = randomUUID();
let app, page;
try {
  const db = new Store(join(sample.profile, "hub.sqlite"));
  try {
    db.setPrefs({
      ...db.settings(),
      alerts: false,
      preferenceDrafts: { launchView: "新聊天", language: "English" },
      appliedPreferences: { suggestions: true },
    });
    db.putChatProject({ id: project, name: "样例项目", pinned: false, folders: [] });
    db.putChatThread({
      id: thread,
      projectId: project,
      title: "样例会话",
      choice: {
        providerId: randomUUID(),
        model: "demo",
        protocol: "codex",
        host: "codex://local",
        mode: "chat",
        effort: "high",
      },
      archived: false,
      pinned: false,
      updated: Date.now(),
    });
  } finally {
    db.close();
  }
  app = await sample.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ ipcMain, BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true);
    const handler = ipcMain._invokeHandlers.get("hub:call");
    globalThis.active = true;
    globalThis.requests = 0;
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", async (e, cmd) => {
      if (cmd.op === "updateCheck") {
        globalThis.requests++;
        return {
          data: { ticket: "test", version: "1.1.0-beta.1", newer: true, notes: "离线预发布样本" },
        };
      }
      if (cmd.op === "updateDownload" || cmd.op === "updatePage" || cmd.op === "updateVerify")
        throw Error("不应调用外部服务");
      if (cmd.op === "upgradeStatus")
        return {
          data: {
            quick: true,
            database: 1,
            active: Number(globalThis.active),
            checks: 0,
            builds: 0,
            messages: Number(globalThis.active),
            flows: 0,
            services: 0,
            unconfirmed: 0,
          },
        };
      return handler(e, cmd);
    });
  });
  /** 只在独立测试资料中写偏好，等待读回。 */
  const save = async (preferenceDrafts, extras = {}) => {
    await page.evaluate((data) => window.hub.call({ op: "pref", data }), {
      preferenceDrafts,
      ...extras,
    });
    await page.waitForFunction(async (values) => {
      const { prefs } = await window.hub.call({ op: "state" });
      return Object.entries(values).every(([k, v]) => prefs.appliedPreferences?.[k] === v);
    }, preferenceDrafts);
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page
    .locator("h1")
    .getByText("工作台")
    .or(page.locator("h1").filter({ hasText: "工作台" }))
    .first()
    .waitFor();
  await button("忽略建议").click();
  await button("撤销忽略").click();
  await button("继续 · 样例会话").click();
  await page.waitForFunction((id) => localStorage.getItem("orbit.last-project") === id, project);
  await save({ launchView: "上次打开的项目" });
  await page.reload();
  await page.locator(".chat-project.current").waitFor();
  const keys = {
    "标签页 2": "Mod+Alt+2",
    "标签页 9": "Mod+Alt+9",
    "侧栏聊天 1": "Mod+Alt+1",
    "最近聊天 1": "Mod+Alt+3",
  };
  await save({}, { desktopKeys: keys });
  await page.getByRole("tab", { name: "会话", selected: true }).waitFor();
  /** 查询当前前端是否已经回读新组合，未生效时不向系统发送按键。 */
  async function invoke(digit) {
    await page.waitForFunction((n) => {
      const key = new KeyboardEvent("keydown", {
        key: n,
        code: "Digit" + n,
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        altKey: true,
      });
      return !document.body.dispatchEvent(key);
    }, digit);
  }
  await invoke("2");
  await page.getByRole("tab", { name: "源文件夹", selected: true }).waitFor();
  assert(
    await page.evaluate(() =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Digit9",
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          altKey: true,
        }),
      ),
    ),
  );
  await invoke("1");
  await page.locator(".chat-entry.current .chat-link:not(.project-link)").waitFor();
  await page.locator(".chat-project .project-link").click();
  await page.locator(".chat-project.current").waitFor();
  await invoke("3");
  await page.locator(".chat-entry.current .chat-link:not(.project-link)").waitFor();
  console.log("✓ 工作区标签切换、越界不截获、侧栏与最近聊天数字命令");
  await page.evaluate(() => localStorage.setItem("orbit.last-project", "unknown"));
  await page.reload();
  await page.getByText(/上次项目不可用/).waitFor();
  console.log("✓ 旧预设隔离、首页建议忽略恢复、再次打开测试项目及失效回退");
  await save({ suggestions: false, language: "English", menuBar: false });
  await page.waitForFunction(() => document.documentElement.lang === "en");
  assert.equal(await page.locator("h1").first().innerText(), "Dashboard");
  assert.equal(await button("Continue · 样例会话").count(), 0);
  await button("Settings").click();
  await page.getByPlaceholder("Search settings").waitFor();
  await page.getByText("Display language", { exact: true }).first().waitFor();
  assert(
    await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()?.items.some((i) => i.label === "Dashboard"),
    ),
  );
  await save({ language: "简体中文", menuBar: true, launchView: "新聊天" });
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
  await page.reload();
  await page.getByLabel("输入消息", { exact: true }).waitFor();
  assert.equal(await page.locator(".chat-entry.current").count(), 0);
  console.log("✓ 主菜单、导航和设置控件切换，启动进入独立草稿");
  await save({ launchView: "智能伙伴" });
  await page.reload();
  await page.getByText("请先选择智能伙伴，再打开迷你窗口。").waitFor();
  await save({ installIdle: true, updateChannel: "测试版" }, { miniPet: "sprout" });
  await page.reload();
  await page.waitForFunction(() => window.hub.call({ op: "miniWindow", action: "status" }));
  await page.evaluate(() => window.hub.call({ op: "miniWindow", action: "hide" }));
  console.log("✓ 无伙伴转设置，有伙伴启动独立迷你窗口");
  await button("设置").click();
  await button("关于").click();
  await button("版本更新与校验").click();
  await button("检查测试版").click();
  await button("取消等待").waitFor();
  await button("取消等待").click();
  assert.equal(await app.evaluate(() => globalThis.requests), 0);
  await button("检查测试版").click();
  await button("取消等待").waitFor();
  await app.evaluate(() => (globalThis.active = false));
  await page.getByText("离线预发布样本", { exact: true }).waitFor();
  assert.equal(await app.evaluate(() => globalThis.requests), 1);
  assert.deepEqual(errors, []);
  console.log("✓ 等待空闲前无检查，取消队列与空闲后仅检查一次，网络和任务状态均为替身");
} catch (e) {
  if (page && !page.isClosed())
    console.log(
      await page.evaluate(() => ({
        title: document.querySelector("h1")?.innerText,
        project: document.querySelector(".chat-project")?.className,
        summary: document.body.innerText.slice(0, 390),
      })),
    );
  throw e;
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  rmSync(root, { recursive: true, force: true });
}
