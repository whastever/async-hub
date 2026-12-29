import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app, stream;
const ready = Promise.withResolvers();
const server = createServer(async (req, res) => {
  let payload = "";
  for await (const chunk of req) payload += chunk;
  if (JSON.parse(payload).instructions?.includes("代用户")) {
    res.end(JSON.stringify({ output_text: "如何复核？" }));
    return;
  }
  stream = res;
  res.writeHead(200, { "content-type": "text/event-stream" });
  ready.resolve();
});
/** 保持一条回环流，逐段观测未定稿的预览。 */
function emit(delta) {
  stream.write(
    "data: " +
      JSON.stringify({ type: "response.output_text.delta", delta }) +
      "\n\n",
  );
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  app = await desktop.launch();
  const page = await app.firstWindow({ timeout: 18000 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (req) => {
    if (/^https?:/.test(req.url())) errors.push("意外联网");
  });
  page.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 180));
  });
  page.setDefaultTimeout(10000);
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  // 原生对话框、浏览器和文件管理器均用本轮替身，不接触真实应用或用户文件。
  await app.evaluate(({ dialog, shell }, profile) => {
    globalThis.actions = [];
    dialog.showOpenDialog = async () => ({
      filePaths: [process.cwd()],
      canceled: false,
    });
    dialog.showSaveDialog = async (_, options) => ({
      filePath: profile + "/" + options.defaultPath,
      canceled: false,
    });
    dialog.showMessageBox = async (_, options) => ({
      // 仅确认完整匹配测试站点、信任提示和规范地址的弹窗，其他请求仍一律取消。
      response: options.message === "在系统浏览器中打开？ · example.invalid" &&
        options.detail === "未登记的站点\nhttps://example.invalid\n\nhttps://example.invalid/" ? 1 : 0,
    });
    shell.openExternal = async (url) => {
      globalThis.actions.push(url);
    };
    shell.showItemInFolder = (file) => {
      globalThis.actions.push(file);
    };
  }, desktop.profile);
  await page.evaluate(async (port) => {
    await window.hub.call({ op: "pref", data: { alerts: false } });
    await window.hub.call({
      op: "chatSaveProvider",
      data: {
        name: "本机模拟",
        protocol: "responses",
        enabled: true,
        host: "http://127.0.0.1:" + port + "/v1",
        models: ["demo"],
      },
    });
  }, server.address().port);
  /** 只操作本测试的隔离窗口。 */
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("对话").click();
  const box = page.getByLabel("输入消息", { exact: true });
  await box.fill("整理发布步骤");
  await box.press("Enter");
  await button("停止生成").waitFor();
  await ready.promise;
  emit("## 发布准备\n\n检查 **代码");
  const answer = page.locator(".chat-answer");
  await answer.locator("strong").getByText("代码").waitFor();
  emit("** 和依赖。\n\n|阶段|状态|\n|---|---|\n|构建|通过|\n|验证");
  const cell = answer.locator("td").first();
  await cell.waitFor();
  const width = await cell.evaluate((el) => el.clientWidth);
  const tools = answer.getByRole("group", { name: "表格操作" });
  await answer.locator("h2").hover();
  if (await page.evaluate(() => matchMedia("(hover: hover)").matches))
    assert.equal(
      await tools.evaluate((el) => getComputedStyle(el).opacity),
      "0",
    );
  await cell.hover();
  assert.equal(await tools.evaluate((el) => getComputedStyle(el).opacity), "1");
  await button("放大表格").click();
  emit("|正在检查渲染、增量输出、复杂表格和长文本布局|\n|导出|=1+1|");
  await page.locator("dialog").getByText("=1+1").waitFor();
  await page.keyboard.press("Escape");
  await answer.getByText("=1+1").waitFor();
  assert.equal(await cell.evaluate((el) => el.clientWidth), width);
  emit("\n\n~~~ts\nconst ready = true;");
  await answer.locator("pre").filter({ hasText: "const ready" }).waitFor();
  await button("折叠代码").click();
  emit(
    '\n~~~\n\n> [!TIP]\n> 先检查构建结果。\n\n行内公式 $E=mc^2$。\n\n$$\n\\frac{a}{b}\n$$\n\n~~~json\n{"发布":{"阶段":3}}\n~~~\n\n~~~diff\n-旧版\n+新版\n~~~\n\n~~~mermaid\nflowchart LR\n A[构建] --> B[发布]\n~~~\n\n[说明](https://example.invalid/) · [源文件](README.md#L1)\n\n~~~mermaid\nsequenceDiagram\n A->>B: 确认\n~~~\n\n~~~mermaid\nunsupported\n~~~',
  );
  stream.end('data: {"type":"response.completed","response":{}}\n\n');
  await button("停止生成").waitFor({ state: "hidden" });
  await button("展开代码").click();
  await answer
    .locator(".chat-code")
    .first()
    .locator("code span[style]")
    .first()
    .waitFor();
  await answer.locator(".katex-display").waitFor();
  assert.equal(await answer.locator(".katex").count(), 2);
  await answer.locator('blockquote[data-notice="TIP"]').waitFor();
  await answer.locator(".reply-diff.add").waitFor();
  await answer.locator(".reply-diff.remove").waitFor();
  await answer.getByText("此图表无法预览", { exact: false }).first().waitFor();
  await button("放大查看 Mermaid 图表").nth(1).waitFor();
  await page.locator(".chat-transcript").evaluate((el) => (el.scrollTop = 0));
  await button("滚动到底部").waitFor();
  await page.screenshot({
    path: "test-results/reply-light.png",
    scale: "css",
  });
  const table = answer.locator(".chat-table table");
  assert.equal(
    await table.evaluate((el) => getComputedStyle(el).tableLayout),
    "auto",
  );
  await cell.hover();
  await button("放大表格").click();
  await page.locator("dialog td").first().waitFor();
  await page.keyboard.press("Escape");
  // 只检验传给系统的内容，避免覆盖用户剪贴板。
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (text) => {
      window.tableCopy = text;
    };
  });
  await cell.hover();
  await button("复制 Markdown 表格").click();
  assert.match(
    await page.evaluate(() => window.tableCopy),
    /^\|阶段\|状态\|[\s\S]*\|导出\|=1\+1\|$/,
  );
  await button("更多表格操作").press("Enter");
  await button("复制到 Excel").click();
  assert.match(await page.evaluate(() => window.tableCopy), /导出\t'=1\+1/);
  await button("导出 CSV").click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="导出 CSV"]')?.disabled === false,
  );
  assert.match(
    readFileSync(join(desktop.profile, "Orbit-表格.csv"), "utf8"),
    /"'=1\+1"/,
  );
  await page.keyboard.press("Escape");
  await button("导出 CSV").waitFor({ state: "hidden" });
  await button("自动换行").first().click();
  await answer.locator(".reply-wrap").waitFor();
  await button("折叠代码").first().click();
  await button("展开代码").click();
  await button("下载代码（TXT）").first().click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="下载代码（TXT）"]')?.disabled === false,
  );
  assert.equal(
    readFileSync(join(desktop.profile, "Orbit-代码.txt"), "utf8"),
    "const ready = true;",
  );
  await button("格式化").click();
  await button("树形").click();
  await answer.locator(".reply-json summary").nth(1).click();
  await answer.locator(".reply-json").getByText(/阶段/).waitFor();
  await button("在浏览器打开").click();
  await button("定位文件").click();
  await page.getByText("请先在工作区添加本地仓库。").waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await app.evaluate(() => globalThis.actions), [
    "https://example.invalid/",
  ]);
  const name = await page.evaluate(
    async () => (await window.hub.call({ op: "repoSelect" }))[0].name,
  );
  await button("定位文件").click();
  await button("在 " + name + " 中定位").click();
  await page.locator("dialog").waitFor({ state: "hidden" });
  assert.equal(
    await app.evaluate(() => globalThis.actions.at(-1)),
    join(process.cwd(), "README.md"),
  );
  await button("放大查看 Mermaid 图表").first().click();
  await button("适应窗口").click();
  await button("100% · 实际大小").click();
  await button("100%").click();
  await button("放大图片").click();
  await button("125%").waitFor();
  await button("打开选项").click();
  await button("下载 PNG").click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="打开选项"]')?.disabled === false,
  );
  assert.ok(readFileSync(join(desktop.profile, "Orbit-图片.png")).length > 100);
  await page.keyboard.press("Escape");
  await button("切换主题").click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 720),
  );
  await button("放大查看 Mermaid 图表")
    .first()
    .evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.screenshot({
    path: "test-results/reply-dark.png",
    scale: "css",
  });
  assert(await answer.evaluate((el) => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 流式补全、表格列宽与复制、代码、提示、公式、JSON、Diff、图表、链接与另存为",
  );
} finally {
  stream?.end();
  await app?.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
