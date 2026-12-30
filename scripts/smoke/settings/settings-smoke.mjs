import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 测试实例不连接用户的 Codex 配置，不注册全局按键，不触发系统通知和真实麦克风。
const cliHome = mkdtempSync(join(tmpdir(), "orbit-test-cli-"));
process.env.CODEX_HOME = cliHome;
const sample = desktopTest(),
  errors = [];
const output = "test-results/task0021";
mkdirSync(output, { recursive: true });
let app, page;
// 只有此处的回环服务能收到对话。记录是否出现人工未选的指令，不保留正文。
let received = 0,
  leaked = false;
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (/先列出影响范围|先验证再交付|手工校订的转写/.test(body)) leaked = true;
  const completion = body.includes("本机消息") && !body.includes("代用户");
  if (completion) received++;
  response.setHeader("Content-Type", "application/json");
  response.end(
    JSON.stringify({
      choices: [
        {
          message: { content: completion ? "本机响应完成" : "下一步是什么？" },
          finish_reason: "stop",
        },
      ],
    }),
  );
});
const button = (name, root = page) => root.getByRole("button", { name, exact: true });
const field = (name) => page.getByLabel(name, { exact: true });
/** 页面切换后同时确认唯一活动模块与横向滚动边界。 */
async function open(name) {
  const nav = page.getByRole("navigation", { name: "设置目录" });
  await button(name, nav).click();
  await page.getByRole("article", { name, exact: true }).waitFor();
  assert.equal(await nav.locator('[aria-current="page"]').textContent(), name);
}
/** 只保存隔离样本截图，记录窄窗口的内容可用宽度。 */
async function check(name) {
  await page.evaluate(
    () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished),
    ),
  );
  const over = await page
    .locator(".settings-nav,.settings-nav-list,.settings-content,main")
    .evaluateAll((nodes) =>
      nodes
        .filter((n) => n.scrollWidth > n.clientWidth + 2)
        .map((n) => [n.className, n.scrollWidth, n.clientWidth]),
    );
  // 非默认缩放时从当前测试窗口直接获取可见范围，避免重复套用页面缩放。
  if (name.startsWith("zoom")) {
    const encoded = await app.evaluate(async ({ BrowserWindow }) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      return image.toPNG({ scaleFactor: 1 }).toString("base64");
    });
    writeFileSync(output + "/" + name + ".png", Buffer.from(encoded, "base64"));
  } else await page.screenshot({ path: output + "/" + name + ".png", scale: "css" });
  assert.deepEqual(over, [], name + " 横向溢出");
  console.log("✓ " + name);
}
/** 在有滚动条的完整目录中，验证搜索框固定、选中项留白和独立的拖动区域。 */
async function checkSettingsNav() {
  const nav = page.getByRole("navigation", { name: "设置目录" });
  const list = nav.locator(".settings-nav-list");
  const handle = page.getByRole("separator", { name: "调整设置目录宽度" });
  const search = await field("搜索设置").boundingBox();
  const active = await nav.locator('[aria-current="page"]').boundingBox();
  const bounds = await list.boundingBox();
  const edge = bounds.x + (await list.evaluate((el) => el.clientWidth));
  assert.ok(search.y + search.height < bounds.y);
  assert.ok(active.x + active.width < edge);
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
  assert.ok(await list.evaluate((el) => el.scrollTop > 0));
  assert.deepEqual(await field("搜索设置").boundingBox(), search);
  await list.evaluate((el) => (el.scrollTop = 0));

  const initial = await nav.boundingBox();
  const box = await handle.boundingBox();
  assert.ok(box.x >= initial.x + initial.width);
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y, { steps: 4 });
  await page.mouse.up();
  assert.equal((await nav.boundingBox()).width, initial.width + 40);
  await handle.press("ArrowLeft");
  assert.equal((await nav.boundingBox()).width, initial.width + 32);
  await handle.dblclick();
  assert.equal((await nav.boundingBox()).width, initial.width);
  console.log("✓ 设置目录滚动、拖动、键盘微调与复位");
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = "http://127.0.0.1:" + server.address().port + "/v1";
  app = await sample.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 90)));
  await button("设置").click();
  await check("general");
  await checkSettingsNav();
  await field("发送消息按键").selectOption("modified");
  await button("优先引导").click();
  await open("键盘快捷键");
  await button("修改新建对话快捷键").click();
  await field("录入组合键").press("Control+k");
  await page.getByText(/与「全局搜索」冲突/).waitFor();
  await field("录入组合键").press("Control+b");
  await button("保存").click();
  await page.locator("dialog[open]").waitFor({ state: "detached" });
  await field("搜索快捷键").fill("Ctrl B");
  assert.equal(await page.locator(".binding").count(), 1);
  await check("keyboard");
  await open("外观");
  await field("强调色").selectOption("green");
  await field("列表密度").selectOption("compact");
  await button("深色").click();
  await page
    .locator('html[data-theme="dark"][data-accent="green"][data-density="compact"]')
    .waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(920, 650));
  await check("appearance-dark");
  await open("通知");
  await field("等待审批提醒").selectOption("background");
  await page.getByText("任务通知偏好与工作时段", { exact: true }).click();
  await check("alerts-dark");
  await open("迷你界面");
  const launch = app.waitForEvent("window", { timeout: 7500 });
  await button("显示或隐藏").click();
  const mini = await launch;
  await mini.getByText("点击数字查看详情").waitFor({ timeout: 6000 });
  assert(
    await mini.evaluate(() =>
      window.hub.call({ op: "state" }).then(
        () => false,
        () => true,
      ),
    ),
  );
  assert(
    await mini.evaluate(() =>
      window.hub.call({ op: "pref", data: { alerts: false } }).then(
        () => false,
        () => true,
      ),
    ),
  );
  assert.deepEqual(
    await mini.evaluate(async () =>
      Object.keys(await window.hub.call({ op: "desktopPulse" })).sort(),
    ),
    ["builds", "checking", "failed", "mode", "pinned", "running", "waiting"],
  );
  await mini.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
  await mini.screenshot({ path: output + "/mini.png", scale: "css" });
  await button("关闭迷你窗", mini).click();
  await open("钩子");
  await field("只读评审完成").selectOption("record");
  await page.locator(".option").filter({ hasText: "只读评审完成" }).getByText("模拟").click();
  await page.getByText(/模拟 · 只读评审完成 · 仅写入/).waitFor();
  await check("hooks-dark");
  await open("设备存储");
  await page.getByText("SQLite 主库与预写日志", { exact: true }).waitFor();
  await check("disk-dark");
  await button("管理工作树").click();
  await page.getByText("暂无工作树", { exact: true }).waitFor();
  await check("worktrees");
  await open("当前配置");
  await page.getByText("未选择模型", { exact: true }).waitFor();
  await check("effective");
  await open("模型能力");
  await check("models");
  await open("数据管理");
  await page.getByText("暂无启用的模型。").waitFor();
  await check("privacy");
  await open("浏览器");
  await field("可信站点地址").fill("https://git.example.org/bad");
  assert(await button("添加站点").isDisabled());
  await field("可信站点地址").fill("https://git.example.org");
  await button("添加站点").click();
  await button("移除 https://git.example.org").waitFor();
  await field("网页打开方式").selectOption("trusted");
  await page.waitForFunction(
    async () => (await window.hub.call({ op: "trayState" })).prefs.browserMode === "trusted",
  );
  assert(
    await page.evaluate(() =>
      window.hub.call({ op: "replyBrowse", url: "https://git.example.org.invalid/" }).then(
        () => false,
        (e) => e.message.includes("拦截"),
      ),
    ),
  );
  await check("browser");
  const project = await page.evaluate(() =>
    window.hub.call({ op: "chatProject", name: "样例项目", pinned: false }),
  );
  await open("个性化");
  await button("编辑模板").click();
  await field("回答语言").selectOption("简体中文");
  await field("模板补充说明").fill("先列出影响范围");
  await button("保存模板").click();
  await page.getByText(/保存成功/).waitFor();
  await field("模板适用项目").selectOption(project);
  await button("创建项目覆盖").click();
  await field("输出格式").selectOption("分点清单");
  await button("保存模板").click();
  await page.getByText(/已覆盖默认模板/).waitFor();
  await check("personal");
  await open("Git");
  await field("事项编号").fill("TASK-0021");
  await page.getByText("feat/TASK-0021-settings", { exact: true }).waitFor();
  await check("git");
  await open("代码审查");
  await button("编辑模板").click();
  await field("最低严重度").selectOption("中等及以上");
  await field("模板角色").selectOption({ index: 1 });
  await button("保存模板").click();
  await page.getByText(/保存成功/).waitFor();
  await check("review");
  await open("导入");
  await page.locator('input[aria-label="选择指令文件"]').setInputFiles([
    { name: "AGENTS.md", mimeType: "text/markdown", buffer: Buffer.from("先验证再交付") },
    { name: "agents.MD", mimeType: "text/markdown", buffer: Buffer.from("重名的指令") },
  ]);
  await page.getByText(/重名跳过/).waitFor();
  await check("import");
  await button("确认导入 1 份").click();
  await page.getByText("AGENTS.md · 已导入", { exact: true }).waitFor();
  const skill = join(realpathSync(cliHome), "SKILL.md");
  writeFileSync(skill, "---\nname: sample\ndescription: 示例说明\n---\n核对样例");
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, skill);
  await button("选择技能").click();
  await button("导入技能").click();
  await page.getByText(/已保存到能力中心/).waitFor();
  await button("选择技能").click();
  await page.getByText(/相同技能版本已存在/).waitFor();
  await check("skill");
  await button("对话").click();
  await field("输入消息").fill("已有内容");
  // 组合键模式允许单独回车换行，组字、重复按键均保留给输入法或控件。
  const consumed = await field("输入消息").evaluate((editor) =>
    [
      {},
      { ctrlKey: true, isComposing: true },
      { ctrlKey: true, repeat: true },
      { shiftKey: true },
    ].map(
      (extra) =>
        !editor.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...extra }),
        ),
    ),
  );
  assert.deepEqual(consumed, [false, false, false, false]);
  await button("偏好与指令").click();
  await page.getByText(/先列出影响范围/).waitFor();
  await button("加入草稿").click();
  assert.match(await field("输入消息").inputValue(), /^已有内容[\s\S]*先列出影响范围$/);
  await button("偏好与指令").click();
  await field("选择本轮指令").selectOption("1");
  await button("加入草稿").click();
  assert.match(await field("输入消息").inputValue(), /先验证再交付$/);
  await check("draft");
  await button("设置").click();
  assert(
    await page.evaluate(() =>
      window.hub.call({ op: "captureOrbit" }).then(
        () => false,
        () => true,
      ),
    ),
  );
  await open("应用快照");
  await field("启用应用快照").click();
  await button("截取 Orbit 页面").waitFor();
  await check("snapshot-settings");
  await open("Git");
  await field("事项编号").fill("TASK-0021");
  // 在预览图手动遮盖范围外放置合成密码框，核对首帧已隐藏并在截图后恢复。
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "test-private-input";
    input.type = "password";
    input.style.cssText =
      "position:fixed;left:4vw;top:4vh;width:12vw;height:12vh;z-index:99999;background:#ff00ff";
    document.body.append(input);
  });
  await button("截取 Orbit 页面").click();
  const canvas = field("快照遮盖区");
  await canvas.waitFor();
  await page.getByText(/自动隐藏 [1-9]/).waitFor();
  assert.equal(
    await canvas.evaluate((c) => {
      const color = c
        .getContext("2d")
        .getImageData(Math.floor(c.width / 10), Math.floor(c.height / 10), 1, 1).data;
      return color[0] > 230 && color[1] < 30 && color[2] > 230;
    }),
    false,
  );
  assert(await page.locator("#test-private-input").isVisible());
  await page.locator("#test-private-input").evaluate((input) => input.remove());
  const box = await canvas.boundingBox();
  assert(box && box.width > 200);
  /** 在输出画布中间绘制遮盖，核对撤销和最终附件编码后的实际像素。 */
  async function mask() {
    await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.39);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.64, { steps: 5 });
    await page.mouse.up();
    await page.getByText(/手动遮盖 1 处/).waitFor();
  }
  await mask();
  await button("撤销遮盖").click();
  await page.getByText(/手动遮盖 0 处/).waitFor();
  await mask();
  await check("redaction");
  await button("加入对话草稿").click();
  const attachment = page.locator(".mention-label img");
  await attachment.waitFor();
  assert.match(await field("输入消息").inputValue(), /先验证再交付$/);
  const pixel = await attachment.evaluate(async (image) => {
    await image.decode();
    const output = document.createElement("canvas");
    output.width = image.naturalWidth;
    output.height = image.naturalHeight;
    const ctx = output.getContext("2d");
    ctx.drawImage(image, 0, 0);
    return Array.from(
      ctx.getImageData(Math.floor(output.width / 2), Math.floor(output.height / 2), 1, 1).data,
    );
  });
  assert.deepEqual(pixel, [16, 24, 39, 255]);
  await check("snapshot-draft");
  await page.keyboard.press("Control+Shift+s");
  await canvas.waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "预览应用快照" }).waitFor({ state: "detached" });
  assert.equal(await attachment.count(), 1);
  await button("设置").click();
  await open("已归档的聊天");
  await field("归档项目筛选").selectOption(project);
  await field("归档时间筛选").selectOption("30");
  await check("archived");
  await open("数据与迁移");
  await button("查看已归档聊天").click();
  await field("归档项目筛选").selectOption(project);
  await field("归档时间筛选").selectOption("7");
  await check("archive");
  await button("设置").click();
  await open("插件");
  await button("权限总览").click();
  await page.getByText("应用与 MCP 权限总览").waitFor();
  await check("tools");
  await open("语音");
  await field("启用按键听写").click();
  await field("识别语言").selectOption("en-US");
  await page.waitForFunction(
    async () => (await window.hub.call({ op: "trayState" })).prefs.voiceLanguage === "en-US",
  );
  if (process.platform === "darwin") {
    // 替身只存在于隔离进程中，未声明语音权限的开发宿主绝不调用系统授权。
    assert.equal(
      await page.evaluate(() => window.hub.call({ op: "voiceAccess", action: "status" })),
      "runtime",
    );
    await app.evaluate(({ app, BrowserWindow }) => {
      const file = app.getAppPath() + "/resources/dictation.node";
      const addon = process.getBuiltinModule("node:module").createRequire(file)(file);
      let state = "idle";
      addon.run = (action, language) => {
        if (action === "start") {
          if (language !== "en-US") throw Error("语言错误");
          state = "listening";
        }
        if (action === "stop") state = "done";
        if (action === "cancel") state = "idle";
        return { state, text: state === "idle" ? "" : "sample voice", permission: "ready" };
      };
      Object.defineProperty(BrowserWindow.getAllWindows()[0], "isFocused", { value: () => true });
    });
    await button("重新检查").click();
    await page.getByText(/麦克风和语音识别已授权/).waitFor();
    await check("voice");
  }
  await page.evaluate(
    (host) =>
      window.hub.call({
        op: "chatSaveProvider",
        data: {
          name: "本机示例",
          protocol: "chat",
          host,
          enabled: true,
          models: ["example-a", "example-b"],
        },
      }),
    host,
  );
  await open("模型能力");
  await page.getByText("本机示例 · example-a", { exact: true }).waitFor();
  await check("models-configured");
  await open("当前配置");
  await page.getByText(host, { exact: true }).waitFor();
  await check("effective-configured");
  await page.keyboard.press("Control+Shift+s");
  await canvas.waitFor();
  await button("加入对话草稿").click();
  await page.waitForFunction(() => document.querySelectorAll(".mention-label img").length === 2);
  if (process.platform === "darwin") {
    await page.keyboard.press("Control+Shift+d");
    await page.getByText("正在听写", { exact: true }).waitFor();
    await page.keyboard.press("Control+Shift+d");
    await page.getByText(/请核对转写结果/).waitFor();
    await field("听写文本").fill("手工校订的转写");
    await button("加入草稿").click();
    assert.match(await field("输入消息").inputValue(), /手工校订的转写$/);
    await button("开始听写").click();
    await page.getByText("正在听写", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "按键听写" }).waitFor({ state: "detached" });
    assert.match(await field("输入消息").inputValue(), /手工校订的转写$/);
  }
  await button("分配评审").click();
  await button("套用评审模板").click();
  await field("本次评审要求").waitFor();
  assert.match(await field("本次评审要求").inputValue(), /中等及以上/);
  await button("保存任务草稿").click();
  await page.getByText("已选材料", { exact: true }).click();
  await page.locator("details[open] pre").filter({ hasText: "中等及以上" }).waitFor();
  await check("review-draft");
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "智能体任务 · 只读评审" }).waitFor({ state: "detached" });
  assert.equal((await page.evaluate(() => window.hub.call({ op: "chatList" }))).threads.length, 0);
  await button("设置").click();
  const prefs = await page.evaluate(async () => (await window.hub.call({ op: "state" })).prefs);
  assert.equal(prefs.sendKey, "modified");
  assert.equal(prefs.followUpMode, "steer");
  assert.equal(prefs.bindings.newChat, "Mod+B");
  assert.equal(prefs.chatApproval, "background");
  assert.equal(prefs.hooks.review, "record");
  assert.deepEqual(errors, []);
  await app.close();
  app = await sample.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 90)));
  await button("对话").click();
  assert.equal(received, 0);
  // 通知的投递和点击均由测试进程内的替身完成。模拟主窗口处于后台。
  await app.evaluate(({ Notification, BrowserWindow, app }) => {
    Object.defineProperty(BrowserWindow.getAllWindows()[0], "isFocused", { value: () => false });
    Notification.isSupported = () => true;
    if (process.platform === "darwin") {
      const file = app.getAppPath() + "/resources/notifications.node";
      const addon = process.getBuiltinModule("node:module").createRequire(file)(file);
      addon.read = async () => "已允许";
    }
    Notification.prototype.show = function () {
      globalThis.noticeForTest = this;
      this.emit("show");
    };
  });
  await page.evaluate(() =>
    window.hub.call({ op: "pref", data: { alerts: true, chatComplete: "background" } }),
  );
  await field("输入消息").fill("本机消息");
  await field("输入消息").press("Enter");
  assert.equal(await field("输入消息").inputValue(), "本机消息\n");
  await field("输入消息").press("Control+Enter");
  await page.getByText("本机响应完成", { exact: true }).first().waitFor();
  await page.waitForFunction(async () => {
    const list = await window.hub.call({ op: "chatList" });
    return list.threads.length === 1 && !list.running.length;
  });
  assert.equal(received, 1);
  assert.equal(leaked, false);
  const chat = await page.evaluate(
    async () => (await window.hub.call({ op: "chatList" })).threads[0],
  );
  await page.keyboard.press("Control+b");
  await page.getByText("本机响应完成", { exact: true }).first().waitFor({ state: "hidden" });
  assert.equal(await app.evaluate(() => globalThis.noticeForTest?.body), "对话生成完成");
  await app.evaluate(() => globalThis.noticeForTest.emit("click"));
  await page.getByText("本机响应完成", { exact: true }).first().waitFor();
  console.log("✓ 组合键单次发送、未选指令隔离与后台通知定位");
  await page.keyboard.press("Control+b");
  await page.getByText("本机响应完成", { exact: true }).first().waitFor({ state: "hidden" });
  await page.evaluate(
    async ({ project, id }) => {
      await window.hub.call({
        op: "chatUpdate",
        id,
        data: { projectId: project, title: "归档测试" },
      });
      await window.hub.call({ op: "chatUpdate", id, data: { archived: true } });
    },
    { project, id: chat.id },
  );
  await button("设置").click();
  await open("已归档的聊天");
  await field("归档项目筛选").selectOption("none");
  await page.getByText(/没有匹配的归档聊天/).waitFor();
  await field("归档项目筛选").selectOption(project);
  await field("归档时间筛选").selectOption("7");
  await field("搜索归档标题").fill("测试");
  await button("恢复对话").waitFor();
  await check("archive-project");
  await button("恢复对话").click();
  await page.getByText(/已恢复到对话列表/).waitFor();
  const restoredChat = await page.evaluate(
    async (id) => (await window.hub.call({ op: "chatRead", id })).thread,
    chat.id,
  );
  assert(!restoredChat.archived && !restoredChat.archivedAt && restoredChat.projectId === project);
  assert.equal(leaked, false);
  await open("当前配置");
  await field("查看对话配置").selectOption(chat.id);
  await page.getByText("会话保存的选择", { exact: false }).waitFor();
  await button("打开此对话").click();
  await page.getByText("本机响应完成", { exact: true }).first().waitFor();
  await button("样例项目", page.locator(".chat-history")).click();
  await page.locator(".chat-project-page").getByRole("tab", { name: "设置", exact: true }).click();
  await button("Git 模板").click();
  assert.equal(await field("模板适用项目").inputValue(), project);
  await check("git-project");
  await open("个性化");
  await field("模板适用项目").selectOption(project);
  await page.getByText(/已覆盖默认模板/).waitFor();
  await open("浏览器");
  assert.equal(await field("网页打开方式").inputValue(), "trusted");
  await button("移除 https://git.example.org").waitFor();
  await open("外观");
  await field("界面缩放").selectOption("120");
  await page.waitForFunction(() => window.innerWidth < 800);
  await check("zoom");
  await open("键盘快捷键");
  await check("zoom-keys");
  await field("搜索设置").fill("语音");
  await field("搜索设置").press("Enter");
  await field("识别语言").waitFor();
  assert.equal(await field("识别语言").inputValue(), "en-US");
  const restored = await page.evaluate(async () => (await window.hub.call({ op: "state" })).prefs);
  assert.equal(restored.sendKey, "modified");
  assert.equal(restored.followUpMode, "steer");
  assert.equal(restored.hooks.review, "record");
  assert.equal(restored.snapshotEnabled, true);
  assert.equal(restored.bindings.newChat, "Mod+B");
  assert.deepEqual(errors, []);
  console.log("✓ 重启持久化与设置搜索");
} catch (e) {
  if (page && !page.isClosed())
    await page.screenshot({ path: output + "/failure.png", scale: "css" }).catch(() => {});
  console.error(errors);
  throw e;
} finally {
  await app?.close();
  server.close();
  rmSync(cliHome, { recursive: true, force: true });
  rmSync(sample.profile, { recursive: true, force: true });
}
