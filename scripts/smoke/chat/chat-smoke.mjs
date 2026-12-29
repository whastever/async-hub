import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 只使用随机端口、本次生成的测试凭据和临时配置，不访问真实供应商或钥匙串。
const desktop = desktopTest();
const token = randomUUID();
const errors = [];
const requests = [];
// 单独统计补充请求，原对话的历史长度和模型断言仍只检查用户发送的轮次。
const suggestions = [];
let slow = true;
const server = createServer(async (req, res) => {
  if (req.url === "/custom/v1/pricing") {
    if (
      req.headers.authorization ||
      req.headers["x-api-key"] ||
      req.headers.cookie
    )
      errors.push("价格源携带了认证信息");
    return res.end(
      JSON.stringify({ data: [{ id: "model-a", input: 0.45, output: 1.2 }] }),
    );
  }
  if (req.headers.authorization !== "Bearer " + token) {
    res.writeHead(401);
    res.end();
    return;
  }
  if (req.url === "/custom/v1/catalog/list")
    return res.end(
      JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }),
    );
  if (req.url !== "/custom/v1/chat/completions") {
    res.writeHead(404);
    res.end();
    return;
  }
  let data = "";
  for await (const chunk of req) data += chunk;
  const { model, messages } = JSON.parse(data);
  const text = messages.at(-1).content;
  if (messages[0].content.includes("代用户")) {
    suggestions.push({ model, messages });
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ choices: [{ message: { content: "能列出验证步骤吗？" }, finish_reason: "stop" }] }));
  }
  requests.push({
    model,
    count: messages.length,
    plan: messages[0].content.includes("计划模式"),
    file: Array.isArray(text),
  });
  if (model === "bad-model") {
    res.writeHead(404);
    return res.end();
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (text === "测试中止" && slow) {
    slow = false;
    res.write('data: {"choices":[{"delta":{"content":"开始生成"}}]}\n\n');
    return;
  }
  const content = messages[0].content.includes("计划模式")
    ? "## 开发计划\n\n1. 先核对输入和边界。\n2. 分步实现并检查结果。"
    : "下面是**最小示例**。\n\n~~~ts\nconst ready = true;\n~~~\n\n可以继续补充验证步骤。";
  res.write(
    "data: " +
      JSON.stringify({ choices: [{ delta: { content } }] }) +
      "\r\n\r\n",
  );
  res.end("data: [DONE]\n\n");
});
let app, page;

/** 启动同一组后台测试实例并进入对话页。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(5500);
  page.on("pageerror", () => errors.push("页面异常"));
  await button("对话").click();
  await field("输入消息").waitFor();
}

/** 使用可见的业务名称操作，避免依赖具体图标。 */
function button(name) {
  return page.getByRole("button", { name, exact: true });
}
/** 使用可访问名称查找表单字段。 */
function field(name) {
  return page.getByLabel(name, { exact: true });
}
/** 同时核对横向溢出和按钮可达性，再留存模拟数据截图。 */
async function capture(name) {
  await page.waitForTimeout(250);
  const ok = await page.evaluate(() =>
    [
      "body",
      "main",
      ".chat-main",
      ".chat-history",
      ".chat-controls",
      ".settings",
      ".settings-content",
      ".provider-editor",
      ".model-rows",
      ".provider-form",
      ".connection-list",
      ".sheetbody",
    ].every((selector) => {
      const el = document.querySelector(selector);
      return !el || el.scrollWidth <= el.clientWidth + 1;
    }),
  );
  await page.screenshot({
    path: "test-results/chat-" + name + ".png",
    scale: "css",
  });
  assert.ok(ok, "窗口横向溢出 · " + name);
}
/** 提交一轮普通消息并等待最后一条完成。 */
async function send(text) {
  const count = await page.locator(".chat-turn").count();
  await field("输入消息").fill(text);
  await field("输入消息").press("Enter");
  await page.locator(".chat-turn").nth(count).locator(".chat-answer").waitFor();
  await button("停止生成").waitFor({ state: "hidden" });
}

/** 列表不默认打开表单，每次弹窗只载入目标记录，输入和目录不能跨弹窗保留。 */
async function openProvider(name) {
  assert.equal(await page.locator(".provider-editor").count(), 0);
  await button(name ? "编辑 " + name : "新增供应商").click();
  await page
    .getByRole("dialog", {
      name: name ? "编辑供应商 · " + name : "新增供应商",
      exact: true,
    })
    .waitFor();
  assert.equal(await field("供应商名称").inputValue(), name ?? "");
  assert.ok(!(await field("API Key").inputValue()));
  assert.equal(await page.locator(".model-found").count(), 0);
  if (!name) assert.equal(await page.locator(".model-item").count(), 0);
}

/** 保存成功应回到列表，并销毁当前弹窗。 */
async function saveProvider() {
  await button("保存供应商").click();
  await page.locator(".provider-editor").waitFor({ state: "detached" });
}

/** 窄窗口只滚动表单，背景、弹窗标题及底部操作始终原位。 */
async function checkProviderScroll() {
  const body = page.locator("dialog.wide[open] > .sheet > .sheetbody");
  const fixed = page.locator(
    "main > header, .settings-nav, #settings-title, dialog.wide[open] > .sheet > .sheethead, dialog.wide[open] > .sheet > .sheetfoot",
  );
  /** 同时采集外框坐标和背景滚动位置，避免只检查滚动条是否可见。 */
  const positions = () =>
    fixed.evaluateAll((nodes) => [
      ...nodes.map((el) => el.getBoundingClientRect().y),
      document.querySelector(".settings-content").scrollTop,
    ]);
  const before = await positions();
  await body.evaluate((el) => (el.scrollTop = el.scrollHeight));
  assert.ok(await body.evaluate((el) => el.scrollTop > 0));
  assert.deepEqual(await positions(), before);
  assert.ok(
    await page
      .locator("main")
      .evaluate((el) => el.scrollHeight === el.clientHeight),
  );
  assert.ok(
    await button("保存供应商").evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight;
    }),
  );
  await button("取消").click();
  assert.equal(await page.locator(".provider-editor").count(), 0);
}

/** 用更高的测试视口完整记录长表单，截完恢复原生窗口尺寸。 */
async function captureProviders() {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Emulation.setDeviceMetricsOverride", {
      width: 1560,
      height: 1540,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const panel = page.locator("dialog.wide[open]");
    await panel.locator(".sheetbody").evaluate((el) => (el.scrollTop = 0));
    await panel.screenshot({
      path: "test-results/chat-provider-full.png",
      scale: "css",
    });
  } finally {
    await session.send("Emulation.clearDeviceMetricsOverride");
    await session.detach();
  }
}
/** 等待确认按钮出现后操作对话菜单。 */
async function manage(title, action) {
  await button("管理对话 " + title).click();
  await button(action).click();
}

/** 用文档示例地址验证 HTTP 提示不阻止保存和重新打开，全程不向该地址发起请求。 */
async function checkHttpProvider() {
  const host = "http://203.0.113.20:23100/v1";
  const prices = "http://prices.example.test:8080/catalog.json";
  await button("模型与集成").click();
  await openProvider();
  await field("供应商名称").fill("示例网关");
  await field("服务地址").fill(host);
  await field("价格源地址").fill(prices);
  await field("API Key").fill(randomUUID());
  await field("手工模型 ID").fill("demo");
  await button("添加").click();
  await page.getByText(/HTTP 会明文传输密钥和对话，建议使用 HTTPS/).waitFor();
  await saveProvider();
  await button("编辑 示例网关").waitFor();
  await button("对话").click();
  await button("模型与集成").click();
  await openProvider("示例网关");
  assert.equal(await field("服务地址").inputValue(), host);
  assert.equal(await field("价格源地址").inputValue(), prices);
  await page.getByText("替换 API Key", { exact: true }).waitFor();
  await button("取消").click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1390, 900),
  );
  await page
    .getByRole("group", { name: "示例网关", exact: true })
    .getByText(/密钥已保存/)
    .waitFor();
  await capture("http");
}

try {
  mkdirSync("test-results", { recursive: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = "http://127.0.0.1:" + server.address().port + "/custom/v1";
  await launch();
  await capture("empty");
  await field("输入消息").fill("未发送的草稿");
  await button("配置模型").click();
  assert.deepEqual(await page.locator(".settings h2").allTextContents(), [
    "模型与集成",
  ]);
  await openProvider();
  await field("供应商名称").fill("未保存的配置");
  await page.keyboard.press("Escape");
  await button("继续编辑").click();
  assert.equal(await field("供应商名称").inputValue(), "未保存的配置");
  await button("取消").click();
  await button("放弃更改").click();
  await button("数据与迁移").click();
  await button("导入").waitFor();
  assert.equal(await field("供应商名称").count(), 0);
  await button("模型与集成").click();
  await openProvider();
  await field("快捷模板").selectOption({ index: 2 });
  assert.equal(await field("默认接口协议").inputValue(), "responses");
  await field("快捷模板").selectOption({ index: 0 });
  await field("供应商名称").fill("本地测试");
  await button("更换图标").click();
  const logos = page.locator(".provider-icon-options img");
  assert.ok((await logos.count()) > 0);
  assert.ok(await logos.evaluateAll(async (items) => {
    await Promise.all(items.map((img) => img.decode()));
    return items.every((img) => img.naturalWidth === 64 && img.naturalHeight === 64 &&
      img.src.startsWith("data:image/png;base64,") && img.src.length <= 32768);
  }));
  await field("搜索供应商图标").fill("月之暗面");
  await button("Kimi").click();
  await page.locator(".provider-brand img").waitFor();
  await button("更换图标").click();
  assert.equal(await button("Kimi").getAttribute("aria-pressed"), "true");
  await field("搜索供应商图标").fill("qWeN");
  await button("通义千问").waitFor();
  await field("搜索供应商图标").press("Escape");
  await button("更换图标").waitFor();
  assert.equal(await field("供应商名称").inputValue(), "本地测试");
  await button("恢复默认").click();
  await field("上传供应商图标").setInputFiles(resolve("resources/icon.png"));
  await page.locator(".provider-brand img").waitFor();
  await button("恢复默认").click();
  await page.locator(".provider-brand img").waitFor({ state: "hidden" });
  await field("上传供应商图标").setInputFiles(resolve("resources/icon.png"));
  await page.locator(".provider-brand img").waitFor();
  await field("模型目录路径").fill("/catalog/list");
  await field("服务地址").fill(host);
  await field("API Key").fill(token);
  await button("获取模型").click();
  await button("model-a").click();
  await button("model-b").click();
  await field("手工模型 ID").fill("bad-model");
  await button("添加").click();
  await button("展开 model-a").click();
  await field("显示名称 model-a").fill("通用对话");
  await field("价格源地址").fill(host + "/pricing");
  await button("更新价格").click();
  await page.getByText(/已更新 1 个模型/).waitFor();
  assert.equal(await field("输入单价 model-a").inputValue(), "0.45");
  await button("能力探测").click();
  await button("开始探测").click();
  await page.getByText(/2 个模型请求成功，1 个失败/).waitFor();
  await page.getByText(/收到 SSE 流式回复/).waitFor();
  await button("启用 bad-model").click();
  await field("筛选模型状态").selectOption("disabled");
  assert.equal(await page.locator(".model-item").count(), 1);
  await field("筛选模型状态").selectOption("all");
  await field("搜索模型名称").fill("通用对话");
  assert.equal(await page.locator(".model-item").count(), 1);
  await field("搜索模型名称").fill("");
  await button("收起 model-a").click();
  await button("查看输入的密钥").click();
  assert.equal(await field("API Key").getAttribute("type"), "text");
  await button("隐藏输入的密钥").click();
  await button("关闭").click();
  await button("继续编辑").click();
  assert.ok((await field("API Key").inputValue()) === token);
  await button("验证真实请求").click();
  await page.getByText("model-a 连接成功", { exact: true }).waitFor();
  await saveProvider();
  await button("编辑 本地测试").waitFor();
  await page.locator(".connection-list img").waitFor();
  await openProvider("本地测试");
  await button("能力探测").click();
  await button("开始探测").click();
  await page.getByText(/2 个模型请求成功，0 个失败/).waitFor();
  await captureProviders();
  await button("取消").click();
  await button("检查连接 本地测试").click();
  await page.getByText("目录可访问 · 2 个模型").waitFor();
  await capture("providers");
  await openProvider("本地测试");
  await capture("settings");
  await button("取消").click();
  assert.equal(
    await page
      .getByRole("combobox", { name: "默认模型" })
      .locator("option")
      .count(),
    2,
  );
  await page
    .getByRole("combobox", { name: "默认模型" })
    .selectOption({ index: 1 });
  await button("对话").click();
  assert.equal(await field("输入消息").inputValue(), "未发送的草稿");
  await button("新建项目").click();
  await page.getByRole("textbox", { name: "项目名称" }).fill("工作台");
  await button("创建项目").click();
  await page.getByText("在 工作台 中开始对话").waitFor();
  await field("输入消息").fill("/");
  await page.getByRole("option", { name: /\/plan/ }).click();
  await page.locator('.chat-composer[data-plan="true"]').waitFor();
  await send("设计开发步骤");
  await button("按此计划继续").waitFor();
  await button("填入下一步建议").waitFor();
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].model, "model-b");
  assert.equal(suggestions[0].messages.length, 2);
  assert.ok(requests.at(-1).plan && requests.at(-1).model === "model-b");
  await button("按此计划继续").click();
  await field("选择附件").setInputFiles({
    name: "demo.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("测试文本"),
  });
  await button("移除 demo.txt").waitFor();
  await send("提供最小示例");
  assert.ok(
    !requests.at(-1).plan &&
      requests.at(-1).count === 4 &&
      requests.at(-1).file,
  );
  await button("复制代码").waitFor();
  await capture("thread");
  await manage("设计开发步骤", "置顶对话");
  await page.getByText("置顶", { exact: true }).waitFor();
  await manage("设计开发步骤", "重命名");
  await page.getByRole("textbox", { name: "重命名对话" }).fill("实现计划");
  await button("确定").click();
  await button("管理对话 实现计划").waitFor();
  await field("搜索对话").fill("最小示例");
  await button("管理对话 实现计划").waitFor();
  await field("搜索对话").fill("没有匹配的内容");
  await page.getByText("未找到匹配的对话").waitFor();
  await button("清除搜索").click();
  await button("从这里创建分支").first().click();
  await button("管理对话 分支 · 实现计划").waitFor();
  await page
    .locator(".chat-toolbar strong")
    .filter({ hasText: "分支 · 实现计划" })
    .waitFor();
  assert.equal(await page.locator(".chat-turn").count(), 1);
  // 分支沿用分出时的计划模式，确认计划后再用普通对话验证停止和重试。
  await button("按此计划继续").click();
  await field("输入消息").fill("测试中止");
  await button("发送消息").click();
  await page.getByText("开始生成").waitFor();
  await button("停止生成").click();
  await button("重试").click();
  await button("复制代码").waitFor();
  assert.equal(requests.at(-1).count, 4);
  await manage("分支 · 实现计划", "归档对话");
  await button("确定").click();
  await button("管理对话 分支 · 实现计划").waitFor({ state: "hidden" });
  await button("已归档的对话").click();
  await page
    .locator(".chat-link")
    .filter({ hasText: "分支 · 实现计划" })
    .click();
  await page.locator(".chat-restore button").click();
  await field("输入消息").waitFor();
  await button("切换主题").click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await capture("compact");
  assert.equal(
    await page.locator(".chat-transcript").count(),
    1,
    "归档恢复后仅保留一个消息区",
  );
  assert.ok(
    await page
      .locator(".chat-transcript")
      .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2),
    "缩窄窗口后最新消息仍可见",
  );
  await button("模型与集成").click();
  await openProvider("本地测试");
  await capture("settings-compact");
  await checkProviderScroll();
  await app.close();
  app = undefined;
  await launch();
  await page
    .locator(".chat-link")
    .filter({ hasText: "分支 · 实现计划" })
    .click();
  await button("复制代码").waitFor();
  await send("重启后继续");
  assert.equal(requests.at(-1).count, 6);
  await manage("分支 · 实现计划", "删除对话");
  await button("确认删除").click();
  await button("管理对话 分支 · 实现计划").waitFor({ state: "hidden" });
  await button("管理对话 实现计划").waitFor();
  await page.locator(".chat-link").filter({ hasText: "实现计划" }).click();
  await button("复制代码").waitFor();
  await button("模型与集成").click();
  await openProvider("本地测试");
  await page.locator(".provider-brand img").waitFor();
  await button("展开 model-a").click();
  assert.equal(await field("显示名称 model-a").inputValue(), "通用对话");
  assert.equal(await field("输出单价 model-a").inputValue(), "1.2");
  await button("收起 model-a").click();
  await field("供应商名称").fill("网关甲");
  await page.keyboard.press("Escape");
  await button("继续编辑").click();
  await button("清除密钥").click();
  await button("撤销清除").click();
  await field("服务地址").fill(host + "/another");
  await button("验证真实请求").click();
  await page.getByRole("alert").filter({ hasText: "重新填写密钥" }).waitFor();
  await field("服务地址").fill(host);
  await button("验证真实请求").click();
  await page.getByText("model-a 连接成功", { exact: true }).waitFor();
  await button("展开 model-a").click();
  await page
    .locator(".model-catalog")
    .evaluate((el) => el.scrollIntoView({ block: "center" }));
  await capture("editor");
  await field("允许项目使用此供应商").uncheck();
  await saveProvider();
  await button("编辑 网关甲").waitFor();
  await button("对话").click();
  await page.getByText(/为可用供应商勾选/).waitFor();
  await field("输入消息").fill("项目内不可发送");
  assert.ok(await button("发送消息").isDisabled());
  await field("输入消息").fill("");
  await button("模型与集成").click();
  await openProvider("网关甲");
  await field("允许项目使用此供应商").check();
  await saveProvider();
  await openProvider();
  await field("供应商名称").fill("网关乙");
  await field("服务地址").fill(host);
  await field("API Key").fill(token);
  await field("手工模型 ID").fill("custom-model");
  await button("添加").click();
  await saveProvider();
  await button("编辑 网关乙").waitFor();
  assert.equal(await page.locator(".connection-row").count(), 2);
  await openProvider("网关甲");
  await field("供应商名称").fill("未保存的名称");
  await field("API Key").fill(randomUUID());
  await button("取消").click();
  await button("放弃更改").click();
  await openProvider("网关乙");
  assert.equal(await page.locator(".model-item").count(), 1);
  await button("展开 custom-model").waitFor();
  await field("允许项目使用此供应商").uncheck();
  await saveProvider();
  await button("对话").click();
  await button("复制代码").waitFor();
  await field("对话模型").click();
  await page.locator(".chat-model-row").first().waitFor();
  assert.equal(await page.locator(".chat-model-row").count(), 2);
  await page.keyboard.press("Escape");
  await button("模型与集成").click();
  await openProvider("网关乙");
  await field("允许项目使用此供应商").check();
  await saveProvider();
  await button("对话").click();
  await field("对话模型").click();
  await button("定位供应商 网关乙").click();
  await button("网关乙 · custom-model").click();
  await page.keyboard.press("Escape");
  await field("输入消息").fill("切换供应商");
  const count = requests.length;
  await button("发送消息").click();
  await button("取消").click();
  assert.equal(requests.length, count);
  await button("发送消息").click();
  await button("确认并发送").click();
  await page.locator(".chat-turn").nth(2).locator(".chat-answer").waitFor();
  assert.ok(
    requests.length === count + 1 && requests.at(-1).model === "custom-model",
  );
  await field("输入消息").press(
    process.platform === "darwin" ? "Meta+n" : "Control+n",
  );
  await page.getByText("今天想聊点什么？").waitFor();
  await field("输入消息").fill("/plan");
  await field("输入消息").press("Enter");
  await page.getByText("一起制定计划").waitFor();
  assert.equal(requests.length, count + 1);
  await field("输入消息").fill("新项目草稿");
  await field("对话项目").selectOption({ index: 1 });
  assert.equal(await field("输入消息").inputValue(), "");
  await field("对话项目").selectOption({ index: 0 });
  assert.equal(await field("输入消息").inputValue(), "新项目草稿");
  await field("对话项目").selectOption({ index: 1 });
  await button("模型与集成").click();
  await openProvider("网关乙");
  await button("删除供应商").click();
  await button("确认删除").waitFor();
  await page.keyboard.press("Escape");
  await button("确认删除").waitFor({ state: "detached" });
  assert.equal(await field("供应商名称").inputValue(), "网关乙");
  await button("删除供应商").click();
  await button("确认删除").click();
  await button("编辑 网关乙").waitFor({ state: "hidden" });
  await openProvider("网关甲");
  await field("供应商名称").fill("未保存名称");
  await button("取消").click();
  await button("放弃更改").click();
  await button("管理归档").click();
  await page.getByText("暂无归档对话").waitFor();
  await button("新建对话").click();
  await page.locator(".chat-link").filter({ hasText: "实现计划" }).click();
  await page.getByText("原模型不可用，请重新选择对话模型").waitFor();
  assert.ok(await button("发送消息").isDisabled());
  assert.equal(requests.length, count + 1);
  await checkHttpProvider();
  assert.equal(errors.length, 0);
  console.log(
    "通过 · 公网 HTTP 地址保存与回显、供应商独立弹窗与局部滚动、模板与自定义目录、价格、逐模型设置及探测、供应商与默认模型、计划、多轮附件、全文搜索、置顶改名、分支、停止重试、归档恢复、重启、独立删除、切换供应商确认及快捷键",
  );
} finally {
  if (app) await app.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
