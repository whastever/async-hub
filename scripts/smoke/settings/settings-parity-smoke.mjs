import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

// 只在临时目录中写模拟归档和本机偏好，扬声器、剪贴板、外链及仓库均与用户环境隔离。
const root = mkdtempSync(join(tmpdir(), "orbit-settings-"));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root });
const output = "test-results/task0022";
mkdirSync(output, { recursive: true });
const errors = [],
  passed = new Set();
const project = randomUUID();
let app, page, savedVoice;
const button = (name, parent = page) => parent.getByRole("button", { name, exact: true });
const field = (name) => page.getByLabel(name, { exact: true });
const visible = (name) =>
  page
    .getByText(name, { exact: typeof name === "string" })
    .first()
    .waitFor();
const sheet = () => page.locator("dialog[open]").last();
/** 异步偏好先经引擎写入再回到受控字段，等待回显以核对实际生效结果。 */
async function select(name, value) {
  const el = field(name);
  await el.selectOption(value);
  await page.waitForFunction(
    ([control, expected]) => control.value === expected,
    [await el.elementHandle(), value],
  );
}
const read = (name) => field(name).inputValue();
const copied = () => page.evaluate(() => window.testCopied);
const css = (prop, locator = page.locator("html")) =>
  locator.evaluate((el, key) => getComputedStyle(el).getPropertyValue(key).trim(), prop);
const mark = (...list) => {
  list.forEach((id) => {
    assert(!passed.has(id), id);
    passed.add(id);
  });
  console.log("✓", ...list);
};
/** 用相反的创建和归档时间及缺时间的旧数据检查排序字段。 */
function seed() {
  const db = new Store(join(sample.profile, "hub.sqlite"));
  db.putChatProject({ id: project, name: "示例项目", pinned: false });
  const choice = {
    providerId: randomUUID(),
    host: "http://127.0.0.1",
    protocol: "responses",
    model: "demo",
    mode: "chat",
    effort: "auto",
  };
  const now = Date.now();
  for (const [index, title] of ["Bravo", "Alpha", "Charlie"].entries())
    db.putChatThread({
      id: randomUUID(),
      choice,
      title,
      archived: true,
      pinned: false,
      projectId: index < 2 ? project : undefined,
      createdAt: index < 2 ? now - 100000 * (index + 1) : undefined,
      updated: now - 3000 + index,
      archivedAt: now - 3000 + index,
    });
  db.close();
}
/** 拦截外部调用。窗口与引擎的其他业务请求仍沿用真实预加载与 IPC 实现。 */
async function launch() {
  app = await sample.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(5500);
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 190)));
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  await app.evaluate(({ BrowserWindow, dialog, ipcMain, shell }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.webContents.setAudioMuted(true);
    win.setSize(1180, 850);
    // 真实主进程走到外链系统边界即停，用调用参数确认目标，不打开浏览器。
    Object.defineProperty(shell, "openExternal", {
      value: async (href) => {
        globalThis.externalTarget = href;
      },
    });
    dialog.showMessageBox = async (...args) => {
      globalThis.testDialog = args.at(-1);
      if (
        globalThis.confirmDocs &&
        args.at(-1).detail?.includes("https://learn.chatgpt.com/docs/extend/mcp?surface=cli")
      )
        return { response: 1 };
      return { response: args.at(-1).cancelId ?? 1 };
    };
    const handler = ipcMain._invokeHandlers.get("hub:call");
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", async (e, cmd) => {
      if (cmd.op === "voiceExample" && globalThis.failedVoice) return { error: "测试音源失效" };
      if (cmd.op === "pref" && cmd.data?.voiceName && globalThis.failedSave)
        return { error: "测试音色无法写入" };
      if (cmd.op === "chatCodexDirectory" && globalThis.mcpExample)
        return {
          data: {
            entries: [
              {
                key: "mcp:local",
                name: "待确认的示例",
                kind: "MCP",
                available: false,
                source: "临时配置",
                description: "未启用的示例服务",
              },
            ],
            warnings: [],
          },
        };
      if (cmd.op === "state" && globalThis.reviewSample === "empty") {
        const result = await handler(e, cmd);
        result.data.conns = [{ id: "fixture", s: 0, name: "已连接的 GitLab", active: true }];
        return result;
      }
      if (cmd.op === "reviewList" && globalThis.reviewSample) {
        if (globalThis.reviewSample === "empty") return { data: { targets: [], roles: [] } };
        if (globalThis.reviewSample === "error") return { error: "测试加载失败" };
        return {
          data: {
            roles: [],
            targets: Array.from({ length: 12 }, (_, i) => ({
              projectKey: "mr:" + i,
              repo: "repo-" + (i + 1),
              host: "gitlab.local",
              account: "验收账号",
            })),
          },
        };
      }
      return handler(e, cmd);
    });
  });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          window.testCopied = text;
        },
      },
    });
    window.startCount = 0;
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (...args) {
      window.startCount++;
      return start.apply(this, args);
    };
  });
}
/** 等待选中的开关值已回到渲染层，防止下一次点击覆盖未完成的保存。 */
async function toggle(name, on) {
  const control = page.getByRole("switch", { name, exact: true });
  if ((await control.isChecked()) !== on) await control.click();
  await page.getByRole("switch", { name, exact: true, checked: on }).waitFor();
}
/** 只使用当前设置目录的按钮，避免与侧栏同名入口混淆。 */
async function open(name) {
  await button(name, page.getByRole("navigation", { name: "设置目录" })).click();
  await page.getByRole("article", { name, exact: true }).waitFor();
}
/** 保留当前隔离实例的视觉证据，同时检测主区和对话框内容溢出。 */
async function check(name) {
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished),
    ),
  );
  const path = output + "/" + name + ".png";
  if (name.startsWith("compact-")) {
    // 非默认 zoom 下 Playwright 会再裁一次可见区。让主进程采集完整窗口。
    const encoded = await app.evaluate(async ({ BrowserWindow }) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      return image.toPNG({ scaleFactor: 1 }).toString("base64");
    });
    writeFileSync(path, Buffer.from(encoded, "base64"));
  } else await page.screenshot({ path, scale: "css" });
  const over = await page
    .locator(".settings-nav,.settings-content,main,dialog[open]")
    .evaluateAll((els) =>
      els
        .filter((e) => e.clientWidth && e.scrollWidth > e.clientWidth + 2)
        .map((e) => [e.className, e.scrollWidth, e.clientWidth]),
    );
  assert.deepEqual(over, [], name);
}
/** 等待设置页关闭弹层，避免相同按钮在动画期间重复命中。 */
async function finish(name) {
  await button(name, sheet()).click();
  await page.locator("dialog[open]").waitFor({ state: "detached" });
}
/** 在真实草稿、单独许可详情与减少动效环境中检查通用设置。 */
async function general() {
  await button("对话").click();
  const message = field("输入消息");
  const text = "# 草稿 [链接](https://example.org)\n~~~js\nconst x = 1\n~~~";
  await message.fill(text);
  await message.press("ArrowLeft");
  const pos = await message.evaluate((el) => el.selectionStart);
  assert.equal(pos, text.length - 1);
  await button("设置").click();
  await open("通用");
  await toggle("纯文本编辑模式", true);
  await toggle("编辑器提示", false);
  await button("对话").click();
  assert.equal(await message.inputValue(), text);
  assert.equal(await message.getAttribute("data-plain"), "true");
  assert.equal(await message.evaluate((el) => el.selectionStart), pos);
  assert.equal(await message.getAttribute("placeholder"), "输入消息");
  assert.equal(await page.getByText(/Shift Enter 换行/).count(), 0);
  await visible(/模型与集成.*供应商/);
  await message.press("Shift+ArrowLeft");
  const selection = await message.evaluate((el) => [el.selectionStart, el.selectionEnd]);
  assert.deepEqual(selection, [pos - 1, pos]);
  await button("设置").click();
  await open("通用");
  await toggle("纯文本编辑模式", false);
  await button("对话").click();
  assert.equal(await message.inputValue(), text);
  assert.deepEqual(await message.evaluate((el) => [el.selectionStart, el.selectionEnd]), selection);
  assert.equal(await message.getAttribute("placeholder"), "输入消息");
  await button("设置").click();
  await open("通用");
  await toggle("编辑器提示", true);
  mark("01.03.01", "01.03.04");
  await button("查看声明").click();
  await visible(/共 [1-9]\d+ 条声明/);
  await field("搜索第三方声明").fill("react");
  await button("查看许可 react").click();
  assert.match(await page.locator(".license-body").innerText(), /Permission is hereby granted/i);
  await check("license");
  await page.keyboard.press("Escape");
  await page.locator(".license-body").waitFor({ state: "detached" });
  assert.equal(await read("搜索第三方声明"), "react");
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "detached" });
  mark("01.15.01", "01.15.02");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert(await button("撒彩纸").isDisabled());
  await toggle("彩纸效果", true);
  assert.equal(await page.locator(".celebration").count(), 0);
  await button("撒彩纸").click();
  assert.equal(await page.locator(".celebration i").count(), 48);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(".celebration").waitFor({ state: "detached" });
  assert(await button("撒彩纸").isDisabled());
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await button("对话").click();
  await message.fill("/confetti");
  await message.press("Enter");
  await page.locator(".celebration").waitFor();
  assert.equal(await message.inputValue(), "");
  await button("设置").click();
  await open("通用");
  await toggle("彩纸效果", false);
  mark("01.16.01");
}
/** 等待主题主区同步后读取，避免仅核对下拉框的即时值。 */
async function mode(name, value) {
  await button(name).click();
  await page.waitForFunction(
    (v) => document.documentElement.style.getPropertyValue("--paper") === v,
    value,
  );
}
/** 检查明暗独立性、实时预览、错误输入和跨主题回读。 */
async function themes() {
  await open("外观");
  await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
  await button("浅色").click();
  await toggle("分别设置浅色与深色", true);
  await button("编辑浅色主题").click();
  const preview = page.locator(".scheme-preview");
  await select("主题预设", "薄荷");
  assert.equal(await css("--paper", preview), "#f5fcf8");
  assert.equal(await css("--paper"), "#ffffff");
  const originalRail = await css("background-color", preview.locator("aside"));
  await field("背景色值").fill("#fffef4");
  assert.equal(await css("--paper", preview), "#fffef4");
  assert.notEqual(await css("background-color", preview.locator("aside")), originalRail);
  await field("前景色值").fill("#fffef4");
  assert(await button("应用主题").isDisabled());
  await visible(/前景对比度不足/);
  await field("前景色值").fill("#132414");
  assert.equal(await css("--ink", preview), "#132414");
  const original = await css("--line", preview);
  await field("主题对比度").press("End");
  assert.notEqual(await css("--line", preview), original);
  await field("强调色值").fill("xyz");
  await visible(/六位十六进制/);
  assert(await button("应用主题").isDisabled());
  assert.equal(await css("--paper"), "#ffffff");
  await field("选择强调色").fill("#176047");
  assert.equal(await read("强调色值"), "#176047");
  const code = preview.locator("code");
  await code.locator("span[style]").first().waitFor();
  assert.match(await code.innerText(), /const minutes/);
  await select("预览代码语言", "python");
  await code.getByText("def", { exact: true }).waitFor();
  const before = await code.innerText();
  const initialColor = await css("color", code.locator("span[style]").first());
  await select("代码主题", "solarized");
  await page.waitForFunction((prev) => {
    const token = document.querySelector(".scheme-preview code span[style]");
    return token && getComputedStyle(token).color !== prev;
  }, initialColor);
  assert.equal(await code.innerText(), before);
  await check("appearance");
  await finish("应用主题");
  assert.equal(await css("--paper"), "#fffef4");
  mark("02.02.01", "02.04.02", "02.04.03", "02.04.04", "02.05.01");
  await button("编辑深色主题").click();
  await select("主题预设", "石墨");
  await code.locator("span[style]").first().waitFor();
  assert.match(await code.innerText(), /const minutes/);
  await select("预览代码语言", "python");
  await code.getByText("def", { exact: true }).waitFor();
  await check("dark-theme");
  await finish("应用主题");
  await mode("深色", "#191919");
  await button("编辑深色主题").click();
  await button("还原配色").click();
  await finish("应用主题");
  assert.equal(await css("--paper"), "#1e2230");
  await mode("浅色", "#fffef4");
  await toggle("分别设置浅色与深色", false);
  await toggle("分别设置浅色与深色", true);
  assert.equal(await css("--paper"), "#fffef4");
  mark("02.01.02", "02.03.01", "02.10.01");
  await field("界面字体").locator("option").nth(1).waitFor({ state: "attached" });
  const font = await field("界面字体").evaluate(
    (el) =>
      Array.from(el.options).find((o) => ["Arial", "Menlo", "Georgia"].includes(o.value))?.value ??
      el.options[1].value,
  );
  await select("界面字体", font);
  await page.waitForFunction(
    (f) => document.documentElement.style.getPropertyValue("--font").includes(f),
    font,
  );
  assert((await css("font-family", button("复制当前主题"))).includes(font));
  const ui = await field("界面字体样式").evaluate((el) => el.options[1]?.value);
  assert(ui, "样本字体应提供字形");
  await select("界面字体样式", ui);
  await select("内容字体样式", "bold");
  await select("代码字体样式", "italic");
  assert.equal(await css("--content-weight"), "700");
  assert.equal(await css("--code-style"), "italic");
  assert.equal(await read("界面字体样式"), ui);
  await button("复制当前主题").click();
  await visible("已复制浅色主题");
  const snapshot = JSON.parse(await copied());
  assert.equal(snapshot.uiFont, font);
  assert.equal(snapshot.uiStyle, ui);
  assert.equal(snapshot.palette.contrast, 100);
  assert.equal(snapshot.palette.syntax, "solarized");
  await mode("深色", "#1e2230");
  assert.equal(await read("界面字体"), "");
  await button("导入主题").click();
  const paste = field("Orbit 主题字符串");
  for (const [bad, error] of [
    ["invalid", /无法识别主题格式/],
    [JSON.stringify({ ...snapshot, uiFont: "fakeFont-XYZ123" }), /本机未安装字体/],
    [JSON.stringify({ ...snapshot, palette: { ...snapshot.palette, ink: "#34" } }), /无效色值/],
  ]) {
    await paste.fill(bad);
    await button("预览主题").click();
    await visible(error);
  }
  await paste.fill(JSON.stringify(snapshot));
  await button("预览主题").click();
  await select("目标主题模式", "dark");
  await finish("取消");
  assert.equal(await css("--paper"), "#1e2230");
  await button("导入主题").click();
  await paste.fill(JSON.stringify(snapshot));
  await button("预览主题").click();
  await select("目标主题模式", "dark");
  await finish("确认应用");
  await button("复制当前主题").click();
  await visible("已复制深色主题");
  assert(await field("强调色").locator('option[value="blue"]').isDisabled());
  assert.deepEqual(JSON.parse(await copied()), { ...snapshot, mode: "dark" });
  await mode("浅色", "#fffef4");
  await page.locator("html[data-theme=light]").waitFor();
  mark("02.06.01", "02.06.02", "02.07.01", "02.08.01", "02.09.04");
}

/** 检查应用偏好、系统媒体查询、差异提示和文稿排版的相互隔离。 */
async function reading() {
  await open("外观");
  await page.emulateMedia({ contrast: "no-preference", reducedMotion: "no-preference" });
  const marker = page.locator(".marker-preview .diff-prefix").last();
  const original = await marker.innerText();
  await select("差异标记", "color");
  await page.locator("html[data-diff=color]").waitFor();
  assert.equal(await css("color", marker), "rgba(0, 0, 0, 0)");
  await page.emulateMedia({ contrast: "more", reducedMotion: "reduce" });
  await page.locator("html[data-contrast=high][data-motion=reduce]").waitFor();
  assert.notEqual(await css("color", marker), "rgba(0, 0, 0, 0)");
  await select("减少动态效果", "allow");
  await select("高对比度模式", "normal");
  await page.locator("html[data-contrast=normal][data-motion=allow]").waitFor();
  await select("差异标记", "sign");
  await page.locator("html[data-diff=sign]").waitFor();
  assert.equal(await marker.innerText(), original);
  assert.notEqual(await css("color", marker), "rgba(0, 0, 0, 0)");
  await page.emulateMedia({ contrast: "no-preference", reducedMotion: "no-preference" });
  await select("减少动态效果", "reduce");
  await select("高对比度模式", "high");
  await page.locator("html[data-contrast=high][data-motion=reduce]").waitFor();
  await toggle("交互控件使用指针光标", false);
  assert.equal(await css("cursor", button("导入主题")), "default");
  await toggle("交互控件使用指针光标", true);
  assert.equal(await css("cursor", button("导入主题")), "pointer");
  await button("导入主题").click();
  assert.equal(await css("cursor", button("预览主题")), "default");
  await finish("取消");
  await select("高对比度模式", "system");
  await select("减少动态效果", "system");
  mark("02.11.01", "02.12.02", "02.12.03", "02.12.06");
  const trial = field("试写文稿");
  await trial.pressSequentially("abc...");
  assert.equal(await trial.inputValue(), "abc...");
  const chat = await css("font-size", page.locator(".appearance-preview textarea"));
  await select("页面内容字号", "19");
  await page.waitForFunction(
    () => document.documentElement.style.getPropertyValue("--page-size") === "19px",
  );
  assert.equal(await css("font-size", trial), "19px");
  assert.equal(await css("font-size", page.locator(".appearance-preview textarea")), chat);
  const width = await trial.evaluate((el) => el.clientWidth);
  await toggle("全宽页面", true);
  assert((await trial.evaluate((el) => el.clientWidth)) > width);
  assert.equal(await trial.inputValue(), "abc...");
  await toggle("智能标点", true);
  await trial.fill("");
  await trial.pressSequentially('"abc"...->');
  assert.equal(await trial.inputValue(), "“abc”…→");
  await trial.press("Enter");
  await trial.pressSequentially("git log --oneline");
  assert.equal(await trial.inputValue(), "“abc”…→\ngit log --oneline");
  await check("reading");
  await button("对话").click();
  await field("输入消息").fill("");
  await field("输入消息").pressSequentially("git log --oneline ...");
  assert.equal(await read("输入消息"), "git log --oneline ...");
  await field("输入消息").fill("");
  await button("打开需求画布").click();
  const canvas = page.getByRole("region", { name: "需求画布", exact: true });
  await canvas.getByLabel("需求目标").waitFor();
  await button("文案建图", canvas).click();
  const input = sheet().getByLabel("粘贴文案或写下大纲");
  await input.fill("# 消息中心\n目标：阅读消息\n- 消息列表");
  await input.press("End");
  await input.pressSequentially("...");
  assert.match(await input.inputValue(), /消息列表…/);
  assert.equal(await css("font-size", input), "19px");
  await button("预览建图", sheet()).click();
  await finish("采纳");
  await button("需求文稿", canvas).click();
  const paper = canvas.locator(".dm-paper");
  await paper.waitFor();
  assert.equal(await css("max-width", paper), "none");
  assert.equal(await css("font-size", canvas.locator(".dm-document")), "19px");
  assert.match(await paper.innerText(), /消息列表…/);
  await check("document");
  await button("设置").click();
  mark("02.14.01", "02.14.02", "02.14.03");
}
/** 在静音的隔离窗口记录 Web Audio 音源启动次数，不发送真实通知。 */
async function sound() {
  const starts = () => page.evaluate(() => window.startCount);
  await app.evaluate(({ Notification, app }) => {
    Notification.isSupported = () => true;
    if (process.platform === "darwin") {
      const file = app.getAppPath() + "/resources/notifications.node";
      process.getBuiltinModule("node:module").createRequire(file)(file).read = async () => "已允许";
    }
    globalThis.testToasts = [];
    const show = function () {
      globalThis.testToasts.push(this.silent);
      this.emit(globalThis.testFailure ? "failed" : "show");
    };
    Object.defineProperty(Notification.prototype, "show", { value: show });
  });
  await open("通知");
  await toggle("系统通知", true);
  const policy = await read("等待审批提醒");
  assert.equal(await field("通知提示音").locator("option").count(), 9);
  await select("通知提示音", "classic");
  await button("试听").click();
  await button("停止试听").click();
  const played = await starts();
  assert.equal(played, 1);
  assert.deepEqual(await app.evaluate(() => globalThis.testToasts), []);
  await button("测试通知").click();
  await page.waitForFunction(() => window.startCount === 2);
  assert.deepEqual(await app.evaluate(() => globalThis.testToasts), [true]);
  await app.evaluate(() => {
    globalThis.testFailure = true;
  });
  await page.evaluate(() => window.hub.call({ op: "noticeTest" }));
  await app.evaluate(() => {
    globalThis.testFailure = false;
  });
  await select("通知提示音", "system");
  await page.evaluate(() => window.hub.call({ op: "noticeTest" }));
  await select("通知提示音", "none");
  await page.evaluate(() => window.hub.call({ op: "noticeTest" }));
  assert.deepEqual(await app.evaluate(() => globalThis.testToasts), [true, true, false, true]);
  assert.equal(await starts(), 2);
  const beforeSnapshot = await starts();
  await button("试听").and(page.locator(":disabled")).waitFor();
  assert.equal(await read("等待审批提醒"), policy);
  await open("应用快照");
  await toggle("启用应用快照", true);
  await toggle("截取提示音", true);
  await button("截取 Orbit 页面").click();
  await field("快照遮盖区").waitFor();
  await finish("取消");
  assert.equal(await starts(), beforeSnapshot);
  await button("截取 Orbit 页面").click();
  await field("快照遮盖区").waitFor();
  await finish("加入对话草稿");
  assert.equal(await starts(), beforeSnapshot + 1);
  await button("设置").click();
  await open("应用快照");
  await toggle("截取提示音", false);
  await button("截取 Orbit 页面").click();
  await field("快照遮盖区").waitFor();
  await finish("加入对话草稿");
  assert.equal(await starts(), beforeSnapshot + 1);
  await button("设置").click();
  await open("通知");
  assert.equal(await read("通知提示音"), "none");
  mark("03.02.01", "03.02.02", "17.08.01");
}

/** 生成两秒 PCM 静音以驱动真实的浏览器解码、播放和定位。 */
function silence() {
  const data = Buffer.alloc(44 + 32000);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(16000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
}
/** 两个系统音色使用真实离线合成和播放。仅失败分支用替身。录音文件走原生媒体管线。 */
async function voice() {
  await open("语音");
  await button("选择音色").click();
  const voices = await field("本机音色").evaluate((el) =>
    Array.from(el.options).map((o) => o.value),
  );
  console.log("宿主语音枚举", voices.length);
  assert(voices.length >= 2, "需要至少两款已安装的本机语音");
  const first = voices.find((v) => /Tingting/.test(v)) ?? voices[0];
  const second =
    voices.find((v) => v !== first && /Samantha/.test(v)) ?? voices.find((v) => v !== first);
  await select("本机音色", first);
  await button("试听").click();
  await button("暂停").click({ timeout: 15000 });
  await check("voice");
  await button("继续").click();
  await button("暂停").waitFor();
  await select("本机音色", second);
  await button("试听").click();
  await button("暂停").waitFor({ timeout: 15000 });
  await finish("保存音色");
  savedVoice = second;
  assert.equal(
    await page.evaluate(async () => (await window.hub.call({ op: "state" })).prefs.voiceName),
    second,
  );
  await button("选择音色").click();
  assert.equal(await read("本机音色"), second);
  await select("本机音色", first);
  await app.evaluate(() => {
    globalThis.failedVoice = true;
  });
  await button("试听").click();
  await visible(/音色不可用，原设置未更改/);
  assert(await button("保存音色").isDisabled());
  await finish("取消");
  await app.evaluate(() => {
    globalThis.failedVoice = false;
  });
  await open("通知");
  await open("语音");
  await button("选择音色").click();
  assert.equal(await read("本机音色"), second);
  await select("本机音色", first);
  await app.evaluate(() => {
    globalThis.failedSave = true;
  });
  await button("保存音色").click();
  await visible("保存失败，原音色未更改。");
  await app.evaluate(() => {
    globalThis.failedSave = false;
  });
  await finish("取消");
  assert.equal(
    await page.evaluate(async () => (await window.hub.call({ op: "state" })).prefs.voiceName),
    second,
  );
  mark("04.03.02");
  const wav = silence();
  await field("选择录音与转录文本").setInputFiles([
    { name: "one.wav", mimeType: "audio/wav", buffer: wav },
    { name: "one.txt", mimeType: "text/plain", buffer: Buffer.from("单条转录样例") },
    { name: "two.wav", mimeType: "audio/wav", buffer: wav },
    { name: "two.txt", mimeType: "text/plain", buffer: Buffer.from("其他转录样例") },
    { name: "bad.wav", mimeType: "audio/wav", buffer: Buffer.from("bad") },
  ]);
  await button("查看全部录音（3）").click();
  const play = (name) =>
    button("回放", sheet().locator(".option").filter({ hasText: name })).click();
  await play("one.wav");
  await visible(/0:00 \/ 0:02/);
  const audio = page.locator("audio");
  const playback = await audio.evaluate(async (el) => {
    el.muted = true;
    await el.play();
    el.currentTime = 1;
    await new Promise((resolve) => el.addEventListener("seeked", resolve, { once: true }));
    el.pause();
    return { length: el.duration, time: el.currentTime };
  });
  assert.equal(playback.length, 2);
  assert(playback.time >= 1 && playback.time < 2);
  await visible(/0:01 \/ 0:02/);
  await button("复制转录文本").click();
  assert.equal(await copied(), "单条转录样例");
  await check("playback");
  await button("返回", sheet()).click();
  await play("bad.wav");
  await visible(/文件不可用或格式不受支持/);
  await button("返回", sheet()).click();
  await play("two.wav");
  await button("复制转录文本").click();
  assert.equal(await copied(), "其他转录样例");
  await finish("关闭");
  await open("通知");
  await open("语音");
  await button("查看全部录音（0）").waitFor();
  mark("04.12.02", "04.12.03");
}

/** 显示范围用模拟的第二块屏幕工作区复现，测试实例始终隐藏。 */
async function companion() {
  await open("迷你界面");
  await select("选择智能伙伴", "sprout");
  const preview = page.locator(".pet-preview img");
  await preview.waitFor();
  await button("刷新伙伴").click();
  await preview.waitFor();
  assert.equal(await read("选择智能伙伴"), "sprout");
  await field("伙伴大小").press("End");
  await page.locator('.pet-preview img[width="96"]').waitFor();
  await check("companion");
  const ready = app.waitForEvent("window", { timeout: 8000 });
  await button("显示或隐藏").click();
  const mini = await ready;
  await mini.getByText("点击数字查看详情").waitFor({ timeout: 6000 });
  assert.deepEqual(
    await mini.evaluate(async () => (await window.hub.call({ op: "desktopPulse" })).pet),
    { id: "sprout", size: 96 },
  );
  await mini.locator('.mini-companion img[width="96"]').waitFor({ timeout: 6000 });
  const bounds = await app.evaluate(({ BrowserWindow, screen }) => {
    const view = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().endsWith("#mini"),
    );
    const getDisplay = screen.getDisplayMatching;
    const display = getDisplay.call(screen, view.getBounds());
    try {
      const workArea = { x: 30, y: 80, width: 560, height: 310 };
      screen.getDisplayMatching = () => ({ ...display, workArea });
      screen.emit("display-metrics-changed", {}, display, ["workArea"]);
      return view.getBounds();
    } finally {
      screen.getDisplayMatching = getDisplay;
    }
  });
  assert(
    bounds.x >= 30 &&
      bounds.y >= 80 &&
      bounds.x + bounds.width <= 590 &&
      bounds.y + bounds.height <= 390,
  );
  assert(await mini.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1));
  await mini.screenshot({ path: output + "/mini.png", scale: "css" });
  await button("重置大小").click();
  await mini.locator('.mini-companion img[width="60"]').waitFor({ timeout: 5500 });
  await button("关闭迷你窗", mini).click();
  assert.equal(await read("伙伴大小"), "60");
  await page.evaluate(() => {
    window.oldDecode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async () => {
      throw Error("示例资源缺失");
    };
  });
  await button("刷新伙伴").click();
  await visible(/暂无可用伙伴/);
  await page.evaluate(() => {
    HTMLImageElement.prototype.decode = window.oldDecode;
  });
  await open("通知");
  await open("迷你界面");
  await field("选择智能伙伴").locator("option").nth(1).waitFor({ state: "attached" });
  assert.equal(await read("选择智能伙伴"), "none");
  mark("07.05.02", "07.08.01");
}
/** 分类不清搜索词。用另一个组的已改按键验证单组重置的边界。 */
async function shortcuts() {
  await open("键盘快捷键");
  await select("快捷键分类", "其他");
  assert.equal(await page.locator(".binding").count(), 2);
  await field("搜索快捷键").fill("新建对话");
  await visible(/没有匹配的窗口命令/);
  await select("快捷键分类", "全部");
  assert.equal(await read("搜索快捷键"), "新建对话");
  assert.equal(await page.locator(".binding").count(), 1);
  await field("搜索快捷键").fill("");
  await button("对话快捷键组").click();
  const key = button("修改新建对话快捷键");
  assert.equal(await key.count(), 0);
  await button("对话快捷键组").click();
  const original = await key.innerText();
  for (const [name, combo] of [
    ["新建对话", "b"],
    ["打开设置", "j"],
  ]) {
    await button("修改" + name + "快捷键").click();
    await field("录入组合键").press("Control+" + combo);
    await finish("保存");
  }
  await visible(/已自定义 1 项/);
  await button("恢复对话组预设").click();
  assert.match(await sheet().innerText(), /新建对话/);
  assert.doesNotMatch(await sheet().innerText(), /打开设置/);
  await finish("取消");
  assert.match(await key.innerText(), /B/);
  await button("恢复对话组预设").click();
  await check("shortcuts");
  await finish("确认恢复");
  assert.equal(await key.innerText(), original);
  assert.match(await button("修改打开设置快捷键").innerText(), /J/);
  mark("08.02.01", "08.06.01", "08.06.02");
}
/** 核对创建时间、归档时间和标题各自产生的顺序，验证分组与筛选可组合。 */
async function archive() {
  await open("已归档的聊天");
  await visible(/共 3 条/);
  const titles = () =>
    page
      .locator("article .option b")
      .filter({ hasText: /^(Alpha|Bravo|Charlie)$/ })
      .allTextContents();
  assert.deepEqual(await titles(), ["Charlie", "Alpha", "Bravo"]);
  await select("归档排序", "created");
  assert.deepEqual(await titles(), ["Bravo", "Alpha", "Charlie"]);
  await visible(/创建时间未知/);
  await select("归档排序", "title");
  assert.deepEqual(await titles(), ["Alpha", "Bravo", "Charlie"]);
  await select("归档分组", "project");
  await visible(/示例项目 · 2/);
  await visible(/独立对话 · 1/);
  await check("archive");
  await field("搜索归档标题").fill("brav");
  await visible(/示例项目 · 1/);
  assert.deepEqual(await titles(), ["Bravo"]);
  await select("归档分组", "none");
  assert.equal(await read("搜索归档标题"), "brav");
  assert.equal(await read("归档排序"), "title");
  mark("10.05.01", "10.06.01", "10.06.03");
  const before = Date.now();
  await open("设备存储");
  const time = page.locator("article time").first();
  const value = Date.parse(await time.getAttribute("datetime"));
  assert(value >= before && value <= Date.now());
  assert.match(await time.innerText(), /完整|部分|未|可用/);
  mark("11.01.02");
}

/** 列表和详情均走主进程确认。替身分别取消和确认，保留页面输入与所选服务。 */
async function browser() {
  await app.evaluate(() => {
    globalThis.mcpExample = true;
  });
  await open("插件");
  await page
    .getByRole("button", { name: /^MCP\b/ })
    .first()
    .click();
  await field("搜索MCP").fill("待确认");
  await button("打开 MCP 文档").click();
  const detail = await app.evaluate(async () => {
    for (let n = 0; n < 60 && !globalThis.testDialog?.detail?.includes("learn.chatgpt.com"); n++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    return globalThis.testDialog?.detail;
  });
  assert.match(detail, /https:\/\/learn\.chatgpt\.com\/docs\/extend\/mcp\?surface=cli/);
  assert.equal(await read("搜索MCP"), "待确认");
  assert.equal(await app.evaluate(() => globalThis.externalTarget), undefined);
  await button("查看 待确认的示例").click();
  await app.evaluate(() => {
    globalThis.confirmDocs = true;
  });
  await button("打开 MCP 文档", sheet()).click();
  await app.evaluate(async () => {
    for (let n = 0; n < 60 && !globalThis.externalTarget; n++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    globalThis.confirmDocs = false;
    globalThis.mcpExample = false;
  });
  assert.equal(
    await app.evaluate(() => globalThis.externalTarget),
    "https://learn.chatgpt.com/docs/extend/mcp?surface=cli",
  );
  await visible("未启用的示例服务");
  await check("mcp");
  await finish("完成");
  assert.equal(await read("搜索MCP"), "待确认");
  mark("13.03.08");
  await open("浏览器");
  await button("选择清除范围").click();
  assert(await button("核对范围").isDisabled());
  assert.equal(await read("清除时间范围"), "过去一小时");
  await field("目标浏览配置").fill("临时配置");
  assert.equal(await field("清除时间范围").locator("option").count(), 5);
  await select("清除时间范围", "所有时间");
  await field("浏览历史记录").check();
  await field("缓存的图片和文件").check();
  await button("核对范围").click();
  await button("复制清除清单").click();
  assert.equal(await copied(), "临时配置\n所有时间\n浏览历史记录\n缓存的图片和文件");
  await button("修改选择").click();
  assert(await field("缓存的图片和文件").isChecked());
  await check("browser");
  await finish("取消");
  await button("选择清除范围").click();
  assert.equal(await read("目标浏览配置"), "");
  assert(await button("核对范围").isDisabled());
  await finish("取消");
  mark("18.12.01");
}
/** 混合本机事件、两份重复声明和坏 JSON，检查问题按来源归类且不输出命令。 */
async function hooks() {
  await open("钩子");
  await select("只读评审完成", "banner");
  const section = page.getByRole("region", { name: "钩子详情与诊断" });
  await section.locator("summary").first().click();
  await visible(/只读评审完成 · 本机记录/);
  await visible(/只读评审完成 · 主窗口提示/);
  const task = { type: "command", command: "sample-confidential-token", timeout: 8 };
  const config = (hooks) =>
    Buffer.from(JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks }] } }));
  await field("选择钩子配置").setInputFiles([
    {
      name: "one.json",
      mimeType: "application/json",
      buffer: config([task, { type: "command", command: "other" }]),
    },
    { name: "two.json", mimeType: "application/json", buffer: config([task]) },
    { name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{") },
  ]);
  await visible(/one\.json · 2 个处理程序 · 0 个问题/);
  await visible(/two\.json · 1 个处理程序 · 1 个问题/);
  await visible(/bad\.json · 0 个处理程序 · 1 个问题/);
  for (const row of await section.locator("summary").all())
    if (await row.evaluate((el) => !el.parentElement.open)) await row.click();
  for (const match of [
    /匹配条件 · Bash/,
    /超时 · 8 秒/,
    /超时 · 600 秒（默认）/,
    /JSON 解析失败/,
    /不互相覆盖/,
  ])
    await visible(match);
  assert.doesNotMatch(await section.innerText(), /sample-confidential-token/);
  await check("diagnostics");
  await button("清除检查结果").click();
  assert.equal(await section.locator("details").count(), 1);
  mark("20.03.01", "20.03.05", "20.09.01");
}

/** 区分无授权目标、加载错误及搜索无结果；失效的历史项目不应进入仓库清单。 */
async function review() {
  await open("代码审查");
  await visible(/暂无已授权的审查仓库/);
  await toggle("打开审查时折叠测试文件", true);
  await open("通用");
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.reviewSample = "empty";
    BrowserWindow.getAllWindows()[0].webContents.send("hub:event", { kind: "refresh" });
  });
  await open("代码审查");
  await visible(/当前清单没有可供审查的仓库/);
  await open("通用");
  await app.evaluate(() => {
    globalThis.reviewSample = "error";
  });
  await open("代码审查");
  await visible(/审查仓库与模板载入失败/);
  await app.evaluate(() => {
    globalThis.reviewSample = "list";
  });
  await button("重试").click();
  await visible("repo-1");
  const repos = page.getByRole("region", { name: "审查仓库" });
  assert.equal(await repos.locator(".option").count(), 10);
  await button("下一页").click();
  assert.equal(await repos.locator(".option").count(), 2);
  await field("搜索审查仓库").fill("REPO-7");
  assert.equal(await repos.locator(".option").count(), 1);
  await button("选择仓库", repos).click();
  await button("已选择", repos).waitFor();
  await field("搜索审查仓库").fill("unknown");
  await visible("找不到匹配的仓库");
  await field("搜索审查仓库").fill("");
  assert.equal(await repos.locator(".option").count(), 10);
  await check("repos");
  assert(await field("打开审查时折叠测试文件").isChecked());
  mark("24.05.02");
}
/** 环境编辑只保存展示字段，验证退回、放弃、名称校验和操作图标。 */
async function environment() {
  await open("Worktrees");
  await button("编辑本地环境").click();
  const name = sheet().getByLabel(/环境名称/);
  await name.fill("临时方案");
  await button("高级选项").click();
  await sheet()
    .getByLabel(/环境说明/)
    .fill("仅作样例");
  await button("高级选项").click();
  await button("取消", sheet()).click();
  await button("继续编辑").click();
  assert.equal(await name.inputValue(), "临时方案");
  await button("高级选项").click();
  assert.equal(
    await sheet()
      .getByLabel(/环境说明/)
      .inputValue(),
    "仅作样例",
  );
  await page.keyboard.press("Escape");
  await finish("放弃更改");
  await button("编辑本地环境").click();
  assert.equal(await name.inputValue(), "本地环境");
  await name.fill("验收环境");
  await button("添加操作").click();
  assert(await button("保存", sheet()).isDisabled());
  await field("操作名称 1").fill("检查");
  for (const [value, label] of [
    ["run", "运行"],
    ["debug", "调试"],
    ["test", "测试"],
  ]) {
    await select("操作图标 1", value);
    await sheet()
      .locator('.action-sample svg[aria-label="' + label + '"]')
      .waitFor();
  }
  await check("environment");
  await finish("保存");
  await open("通用");
  await open("Worktrees");
  await visible("验收环境");
  await page.locator('.action-sample svg[aria-label="测试"]').waitFor();
  mark("26.05.05", "26.08.01");
}

/** 用同一临时资料目录重启后回读，确认关闭弹层和引擎退出均不丢设置。 */
async function persistence() {
  const prefs = () => page.evaluate(async () => (await window.hub.call({ op: "state" })).prefs);
  const before = await prefs();
  assert.equal(before.environmentDetails.actions[0].icon, "test");
  assert.equal(before.notificationSound, "none");
  assert.equal(before.miniPet, "none");
  assert.equal(before.voiceName, savedVoice);
  assert.equal(before.lightTheme.codeStyle, "italic");
  assert.equal(before.darkTheme.palette.surface, "#fffef4");
  assert.equal(before.pageSize, 19);
  assert.equal(before.bindings.settings, "Mod+J");
  assert.equal(before.hooks.review, "banner");
  assert.equal(before.collapseTestFiles, true);
  await app.close();
  await launch();
  assert.deepEqual(await prefs(), before);
  await button("设置").click();
  await open("外观");
  assert.equal(await read("页面内容字号"), "19");
  assert(await field("全宽页面").isChecked());
  await open("语音");
  await button("查看全部录音（0）").waitFor();
  console.log("✓ 重启回读设置、临时录音不留存");
}
/** 最小宽度与放大后逐页检查可访问性，避免滚动条挤掉操作。 */
async function compact() {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(920, 650));
  await open("外观");
  await toggle("分别设置浅色与深色", true);
  await button("编辑深色主题").click();
  await select("主题预设", "石墨");
  await finish("应用主题");
  await select("界面缩放", "120");
  await button("深色").click();
  await page.locator("html[data-theme=dark]").waitFor();
  await button("编辑深色主题").click();
  await check("compact-theme");
  await finish("取消");
  for (const name of [
    "通用",
    "外观",
    "通知",
    "语音",
    "迷你界面",
    "键盘快捷键",
    "已归档的聊天",
    "设备存储",
    "插件",
    "应用快照",
    "浏览器",
    "钩子",
    "代码审查",
    "Worktrees",
  ]) {
    await open(name);
    await check("compact-" + name);
  }
  console.log("✓ 窄窗口 120% 缩放 · 14 个设置入口");
}

try {
  seed();
  await launch();
  await button("设置").click();
  if (process.argv.includes("compact")) await compact();
  for (const checkGroup of [
    general,
    themes,
    reading,
    sound,
    voice,
    companion,
    shortcuts,
    archive,
    browser,
    hooks,
    review,
    environment,
  ]) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(checkGroup.name)) continue;
    console.log("检查", checkGroup.name);
    await checkGroup();
  }
  if (process.argv.length === 2) {
    assert.equal(passed.size, 48);
    await persistence();
    await compact();
  }
  assert.deepEqual(errors, []);
  console.log("通过", passed.size, "个设置检查点");
} catch (error) {
  if (page && !page.isClosed())
    await page.screenshot({ path: output + "/failure.png", scale: "css" }).catch(() => {});
  if (errors.length) console.error(errors);
  throw error;
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  rmSync(root, { recursive: true, force: true });
}
