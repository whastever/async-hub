import assert from "node:assert/strict";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { desktopTest } from "./desktop-test.mjs";

// 用回环服务将公开摘要与正文分开发送，测试控制两阶段之间的用户输入。
const desktop = desktopTest();
const progress = "正在排查 Orbit 对话框的下一步建议";
const suggestion = "请补充键盘操作的验证步骤。";
let app,
  response,
  count = 0;
const server = createServer(async (req, res) => {
  for await (const _ of req) {
  }
  count++;
  response = res;
  res.writeHead(200, { "content-type": "text/event-stream" });
  emit({
    type: "response.reasoning_summary_text.delta",
    item_id: "demo",
    summary_index: 0,
    delta: progress,
  });
});

/** 使用同一条流注入模拟事件，不触发真实模型或额外预测。 */
function emit(event) {
  response.write("data: " + JSON.stringify(event) + "\n\n");
}

/** 只有桌面已经显示中间状态后才交付最终回复。 */
function finish(text) {
  emit({ type: "response.output_text.delta", delta: text });
  emit({ type: "response.completed", response: { output_text: text } });
  response.end();
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  app = await desktop.launch();
  const page = await app.firstWindow({ timeout: 18000 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(5500);
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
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
  /** 按界面名称操作，覆盖键盘和按钮两种采纳路径。 */
  function button(name) {
    return page.getByRole("button", { name, exact: true });
  }
  const box = page.getByLabel("输入消息", { exact: true });
  const preview = button("填入下一步建议");
  const live = page.getByRole("status").filter({ hasText: progress });
  const question = "检查对话框";
  await button("对话").click();
  await box.fill(question);
  await box.press("Enter");
  await live.waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await page.locator(".chat-answer").count(), 0);
  await page.screenshot({
    path: "test-results/chat-progress.png",
    scale: "css",
  });
  finish("已整理输入框的交互。\n\n**下一步建议**：" + suggestion);
  await preview.waitFor();
  assert.equal(await box.getAttribute("placeholder"), suggestion);
  assert.equal(await box.inputValue(), "");
  assert.ok(await button("发送消息").isDisabled());
  assert.ok(
    !(await page.locator(".chat-answer").innerText()).includes(progress),
  );
  await page.screenshot({
    path: "test-results/chat-followup.png",
    scale: "css",
  });
  await box.press("Enter");
  await box.press("Shift+Tab");
  assert.equal(await box.inputValue(), "");
  await box.press("Tab");
  assert.equal(await box.inputValue(), suggestion);
  assert.ok(
    await box.evaluate(
      (el) =>
        el === document.activeElement && el.selectionStart === el.value.length,
    ),
  );
  await box.fill("保留我的草稿");
  await box.press("Tab");
  assert.equal(await box.inputValue(), "保留我的草稿");
  assert.ok(await box.evaluate((el) => el !== document.activeElement));
  await button("新建对话").click();
  assert.equal(await preview.count(), 0);
  assert.equal(await box.inputValue(), "");
  await page.locator(".chat-link").filter({ hasText: question }).click();
  assert.equal(await box.inputValue(), "保留我的草稿");
  await box.fill("/plan");
  await box.press("Tab");
  assert.equal(await button("计划").getAttribute("aria-pressed"), "true");
  assert.equal(await box.inputValue(), "");
  await button("计划").click();
  await button("切换主题").click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await page.locator(".chat-activity summary").click();
  await page
    .locator(".chat-activity li")
    .filter({ hasText: progress })
    .waitFor();
  assert.ok(
    await page
      .locator(".chat-composer")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
  await page.screenshot({
    path: "test-results/chat-followup-compact.png",
    scale: "css",
  });
  await preview.click();
  assert.equal(await box.inputValue(), suggestion);
  await box.fill("");
  await box.press("Escape");
  assert.equal(await preview.count(), 0);
  await box.press("Tab");
  assert.equal(await box.inputValue(), "");
  assert.equal(count, 1);

  await box.fill("第二轮");
  await box.press("Enter");
  await live.waitFor();
  await box.fill("已写好的下一条消息");
  finish("下一步：请检查会话切换。");
  await button("停止生成").waitFor({ state: "hidden" });
  assert.equal(await box.inputValue(), "已写好的下一条消息");
  assert.equal(await preview.count(), 0);
  await box.fill("");
  assert.equal(await box.getAttribute("placeholder"), "请检查会话切换。");
  await box.press("Tab");
  await box.press("Enter");
  await live.waitFor();
  await button("停止生成").click();
  await button("重试").waitFor();
  assert.equal(await preview.count(), 0);
  await button("重试").click();
  await live.waitFor();
  finish("本轮没有可继续的步骤。");
  await button("停止生成").waitFor({ state: "hidden" });
  assert.equal(await preview.count(), 0);
  assert.equal(count, 4);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 实时摘要、展开回看、Tab 与点击填入、焦点、草稿、切换、命令、停止重试和请求次数",
  );
} finally {
  response?.end();
  await app?.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
