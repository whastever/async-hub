import assert from "node:assert/strict";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { desktopTest } from "../../desktop-test.mjs";

// 用回环服务将公开摘要与正文分开发送，测试控制两阶段之间的用户输入。
const desktop = desktopTest();
const progress = "正在排查 Orbit 对话框的下一步建议";
const suggestion = "请补充键盘操作的验证步骤。";
// 延后补充请求的结果，核实桌面静默等待并允许用户先写草稿。
const generated = Promise.withResolvers();
// 让首轮保持在成功响应头之前，单独验证连接阶段。
const received = Promise.withResolvers();
let supplements = 0;
let app,
  response,
  count = 0;
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk.toString();
  const payload = JSON.parse(data);
  if (payload.instructions?.includes("代用户")) {
    supplements++;
    if (supplements === 1) generated.resolve(res);
    else res.end(JSON.stringify({ output_text: "如何复测？" }));
    return;
  }
  count++;
  response = res;
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (count === 1) { received.resolve(); return; }
  publish();
});

/** 首轮延后公开摘要，以便单独验证等待状态和计时。 */
function publish(){
  emit({
    type: "response.reasoning_summary_text.delta",
    item_id: "demo",
    summary_index: 0,
    delta: progress,
  });
}

/** 使用同一条流注入模拟事件，不触发真实模型。 */
function emit(event) {
  response.write("data: " + JSON.stringify(event) + "\n\n");
}

/** 只有桌面已经显示中间状态后才交付最终回复。 */
function finish(text, usage) {
  emit({ type: "response.output_text.delta", delta: text });
  emit({ type: "response.completed", response: { output_text: text, usage } });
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
        models: ["demo", "demo-2"],
      },
    });
  }, server.address().port);
  /** 按界面名称操作，覆盖键盘和按钮两种采纳路径。 */
  function button(name) {
    return page.getByRole("button", { name, exact: true });
  }
  const box = page.getByLabel("输入消息", { exact: true });
  const model = page.getByLabel("对话模型", { exact: true });
  const meter = button("上下文窗口");
  const context = page.locator(".chat-context");
  const preview = button("填入下一步建议");
  const live = page.getByRole("status").filter({ hasText: progress });
  const question = "检查对话框";
  await button("对话").click();
  await model.waitFor();
  assert.equal(await context.count(), 0, "没有用量时不应占用输入栏空间");
  await box.fill(question);
  await box.press("Enter");
  const statusLine = page.locator(".chat-generating");
  await statusLine.filter({hasText:"处理中"}).waitFor();
  await received.promise;
  assert.equal(await page.locator(".chat-stages, .chat-activity").count(), 0);
  // 模拟慢连接，响应头到达后仍应沿用发送时间。
  await statusLine.locator(".chat-elapsed").filter({hasText:/[1-9]\d* 秒/}).waitFor();
  response.flushHeaders();
  assert.equal(await statusLine.locator(".chat-stage-label").innerText(), "处理中");
  assert.doesNotMatch(await page.locator(".chat-turn").innerText(), /已准备上下文|已连接模型服务|等待模型响应/);
  await page.screenshot({ path: "test-results/chat-waiting.png", scale: "css" });
  assert(response);
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), question);
  await box.press("Enter");
  const queued = page.locator(".queue-row");
  await queued.filter({ hasText: question }).waitFor();
  assert.equal(count, 1);
  assert.equal(await button("引导").count(), 0);
  await button("删除排队消息").click();
  await queued.waitFor({ state: "hidden" });
  await box.focus();
  await box.press("ArrowDown");
  assert.equal(await box.inputValue(), "");
  publish();
  await live.waitFor();
  const current = page.locator(".chat-activity > summary");
  await current.filter({hasText:"处理中"}).waitFor();
  assert.match(await current.innerText(), /[1-9]\d* 秒/);
  assert.ok((await live.boundingBox()).y < (await current.boundingBox()).y);
  emit({type:"response.reasoning_summary_text.delta",item_id:"demo",summary_index:1,delta:"核对键盘操作与图片预览"});
  await page.locator(".chat-activity[open] li").nth(1).waitFor();
  await page.locator(".chat-activity > summary").click();
  await page.locator(".chat-latest").waitFor();
  await page.locator(".chat-activity > summary").click();
  await page.locator(".chat-activity[open] li").nth(1).waitFor();
  // 搜索开始和结束复用同一行，组内展开不影响外层摘要。
  const group = page.locator(".chat-operation summary");
  const rows = page.locator(".chat-operation-row");
  const query = "Orbit 桌面对话 " + "搜索关键词".repeat(30);
  for (const [id, text] of [["one", query], ["two", "键盘操作"]]) {
    const item = { type: "web_search_call", id, action: { type: "search", query: text } };
    emit({ type: "response.output_item.added", item });
    if (id === "one") {
      await group.waitFor();
      assert.equal(await rows.first().isVisible(), false);
      await group.click();
    }
    await rows.filter({ hasText: "正在搜索网页：" + text }).waitFor();
    emit({ type: "response.output_item.done", item });
    await rows.filter({ hasText: "已搜索网页：" + text }).waitFor();
  }
  await group.filter({ hasText: "已搜索网页 2 次" }).waitFor();
  await group.click();
  await rows.first().waitFor({ state: "hidden" });
  await page.locator(".chat-activity[open]").waitFor();
  await group.click();
  const long = rows.first().locator("span");
  assert.ok(await long.evaluate((el) => el.scrollWidth > el.clientWidth));
  await rows.first().click();
  assert.ok(await long.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await rows.first().click();
  assert.equal(await preview.count(), 0);
  assert.equal(await page.locator(".chat-answer").count(), 0);
  await page.screenshot({
    path: "test-results/chat-progress.png",
    scale: "css",
  });
  await group.click();
  emit({type:"response.output_text.delta",delta:"已整理"});
  await page.locator(".chat-activity > summary").filter({hasText:"正在生成回复"}).waitFor();
  // 生成结束时统计条替换原进度，正在阅读的首段应保持原位。
  const answer = page.locator(".chat-answer");
  await group.waitFor();
  await rows.first().waitFor({ state: "hidden" });
  const answerOffset = await answer.evaluate((el) => el.offsetTop);
  finish("输入框的交互。\n\n**下一步建议**：" + suggestion, {
    context_window: 128000,
    input_tokens: 97000,
    output_tokens: 338,
  });
  await preview.waitFor();
  await page.locator(".chat-receipt .chat-activity[open] > summary .chat-total").filter({hasText:"用时"}).waitFor();
  assert.equal(await page.locator(".chat-stages, .chat-elapsed").count(), 0);
  assert.equal(await answer.evaluate((el) => el.offsetTop), answerOffset);
  const stats = button("本轮统计");
  const panel = page.getByRole("tooltip");
  await meter.hover();
  await panel.waitFor();
  assert.match(await panel.innerText(), /已用 76%/);
  assert.match(await panel.innerText(), /剩余约 30,662/);
  await page.screenshot({ path: "test-results/chat-context.png", scale: "css" });
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await model.click();
  await page.getByRole("button", { name: "本机模拟 · demo-2", exact: true }).click();
  assert.equal(await context.count(), 0, "切换模型后不应沿用原模型的上下文");
  await page.getByRole("button", { name: "本机模拟 · demo", exact: true }).click();
  await page.keyboard.press("Escape");
  await meter.waitFor();
  await stats.hover();
  // 切回时圆环可能在原指针下重新出现，等跨越浮层间隙的延迟收起完成。
  await context.getByRole("tooltip").waitFor({ state: "hidden" });
  await panel.waitFor();
  assert.match(await stats.innerText(), /97.3K/);
  assert.match(await panel.innerText(), /输入\s*97K\s*输出\s*338/);
  assert.match(await panel.innerText(), /连接服务\s*[\d.]+s/);
  assert.match(await panel.innerText(), /准备上下文\s*[\d.]+m?s/);
  assert.match(await panel.innerText(), /操作\s*2 次/);
  await panel.screenshot({path: "test-results/chat-preparation.png", scale: "css"});
  assert.match(await panel.innerText(), /请求\s*1/);
  await panel.hover();
  await page.waitForTimeout(200);
  assert.ok(await panel.isVisible());
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await stats.focus();
  await panel.waitFor();
  await box.focus();
  await panel.waitFor({ state: "hidden" });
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
  assert.equal(await context.count(), 0, "新对话不应保留上个会话的上下文入口");
  assert.equal(await preview.count(), 0);
  assert.equal(await box.inputValue(), "");
  await page.locator(".chat-link").filter({ hasText: question }).click();
  assert.equal(await box.inputValue(), "保留我的草稿");
  assert.equal(await button("计划").count(), 0);
  await box.fill("/plan");
  await box.press("Tab");
  await page.locator('.chat-composer[data-plan="true"]').waitFor();
  assert.equal(await box.inputValue(), "");
  await box.fill("/chat");
  await box.press("Enter");
  await page.locator('.chat-composer[data-plan="false"]').waitFor();
  assert.equal(await box.inputValue(), "");
  await button("切换主题").click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await group.filter({ hasText: "已搜索网页 2 次" }).waitFor();
  assert.equal(await rows.count(), 2);
  await page
    .locator(".chat-activity li")
    .filter({ hasText: progress })
    .waitFor();
  assert.ok(
    await page
      .locator(".chat-composer")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
  await meter.hover();
  await panel.waitFor();
  assert.match(await panel.innerText(), /已用 76%/);
  await page.screenshot({ path: "test-results/chat-context-compact.png", scale: "css" });
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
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
  await box.press("Shift+ArrowUp");
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), "已写好的下一条消息");
  await box.press("End");
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), "第二轮");
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), question);
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), question);
  assert.equal(count, 2);
  assert.equal(supplements, 0);
  // 第二轮生成期间，仍可查看第一轮的用量，滚动对话区也应保持浮层。
  await meter.focus();
  const transcript = page.locator(".chat-transcript");
  /** 在真实滚动事件派发后检查浮层，不依赖自动跟随的精确帧数。 */
  async function scrollTranscript() {
    await transcript.evaluate(async (el) => {
      const end = el.scrollHeight - el.clientHeight;
      if (end < 1) throw new Error("窄窗未产生可滚动的对话记录");
      const moved = new Promise((resolve) =>
        el.addEventListener("scroll", resolve, { once: true }),
      );
      el.scrollTop = el.scrollTop > 0 ? 0 : end;
      await moved;
    });
  }
  await scrollTranscript();
  assert.ok(await meter.evaluate((el) => el === document.activeElement));
  assert.ok(await panel.isVisible(), "对话区滚动不应关闭仍有焦点的上下文窗口");
  await panel.waitFor();
  assert.match(await panel.innerText(), /已用 76%/);
  await scrollTranscript();
  finish("下一步：请检查会话切换。");
  await button("停止生成").waitFor({ state: "hidden" });
  assert.equal(await context.count(), 0, "最新回复没有用量时应移除旧入口和浮层");
  await panel.waitFor({ state: "hidden" });
  const unknown = page.locator(".chat-stats-trigger").last();
  await unknown.hover();
  await panel.waitFor();
  assert.match(await panel.innerText(), /输入\s*未知\s*输出\s*未知/);
  // 轮次统计按钮位于滚动区内，离开原位置后仍须关闭浮层。
  await scrollTranscript();
  await panel.waitFor({ state: "hidden" });
  await box.hover();
  await panel.waitFor({ state: "hidden" });
  await box.press("ArrowDown");
  assert.equal(await box.inputValue(), "第二轮");
  await box.press("ArrowDown");
  assert.equal(await box.inputValue(), "已写好的下一条消息");
  assert.equal(await preview.count(), 0);
  await box.fill("");
  assert.equal(await box.getAttribute("placeholder"), "请检查会话切换。");
  await box.fill("第一行\n第二行");
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), "第一行\n第二行");
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), "第二轮");
  await button("新建对话").click();
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), "");
  await page.locator(".chat-link").filter({ hasText: question }).click();
  await box.press("ArrowDown");
  assert.equal(await box.inputValue(), "第一行\n第二行");
  await box.fill("");
  await box.press("Tab");
  await box.press("Enter");
  await live.waitFor();
  // 插件失败要在整轮仍运行时可见，后续流式正文照常到达。
  const imageError = page.locator(".chat-operation summary").filter({ hasText: "内容审核未通过" });
  for (const id of ["first", "second"]) {
    emit({ type: "response.output_item.done", item: {
      type: "image_generation_call", id, status: "failed",
      error: { message: "Output blocked. Request " + id, code: "moderation_blocked" },
    }});
  }
  await imageError.waitFor();
  assert.equal(await imageError.innerText(), "生成图片 2 次 · 2 次失败 · 内容审核未通过");
  const issues = page.locator(".chat-operation-error");
  assert.equal(await issues.count(), 2);
  assert.equal(await issues.first().isVisible(), false);
  await imageError.click();
  assert.deepEqual(
    await issues.allInnerTexts(),
    ["first", "second"].map(id => "Output blocked. Request " + id + " (moderation_blocked)"),
  );
  await imageError.click();
  // 同一轮还有无关工具的独立错误，收起时不重复展示技术详情。
  emit({
    type: "response.mcp_call.failed",
    item_id: "another-tool",
    error: { code: "rate_limit_exceeded", message: "Too many requests" },
  });
  const toolError = group.filter({ hasText: "请求过于频繁" });
  await toolError.waitFor();
  assert.equal(await page.locator(".chat-operation-error:visible").count(), 0);
  assert.doesNotMatch(await page.locator(".chat-turn").last().innerText(), /Output blocked|Too many requests/);
  await page.screenshot({ path: "test-results/chat-actions.png", scale: "css" });
  await toolError.click();
  assert.deepEqual(await page.locator(".chat-operation-error:visible").allInnerTexts(), [
    "Too many requests (rate_limit_exceeded)",
  ]);
  await toolError.click();
  assert.equal(await button("停止生成").isVisible(), true);
  // 分两次送入同一行。第一格到达就应可读，不依赖下一次换行或回复定稿。
  const table = page.locator(".chat-turn").last().locator(".chat-table");
  emit({ type: "response.output_text.delta", delta: "|主题|说明|\n|---|---|\n|流式预览" });
  await table.getByText("流式预览", { exact: true }).waitFor();
  emit({
    type: "response.output_text.delta",
    delta: "|首行|\n" + "|工程实践|连续输出|\n".repeat(32),
  });
  await table.locator("tbody tr").nth(32).waitFor();
  await page.waitForFunction(() => {
    const el = document.querySelector(".chat-transcript");
    return el.scrollHeight - el.clientHeight - el.scrollTop < 2;
  });
  // 主动上翻后不抢回位置。点击回到底部后恢复跟随。
  await transcript.evaluate((el) => (el.scrollTop = 100));
  await button("滚动到底部").waitFor();
  emit({ type: "response.output_text.delta", delta: "|补充|继续生成|" });
  await table.getByText("继续生成", { exact: true }).waitFor();
  assert.equal(await transcript.evaluate((el) => el.scrollTop), 100);
  await button("滚动到底部").click();
  await button("滚动到底部").waitFor({ state: "hidden" });
  await button("停止生成").click();
  await button("重试").waitFor();
  assert.equal(await preview.count(), 0);
  await button("重试").click();
  await live.waitFor();
  await imageError.waitFor({state: "hidden"});
  const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 440 166" width="440" height="166">'+
    Array.from({length:13},(_,i)=>'<ellipse cx="'+(40+60*(i%7)+(i>=7?30:0))+'" cy="'+(i<7?45:121)+'" rx="23" ry="32" fill="#ffebc6" stroke="#a86e35"/>').join("")+'</svg>';
  finish(["![13个鸡蛋插画](data:image/svg+xml,"+encodeURIComponent(svg)+")",
    "![像素](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=)",
    "```svg\n"+svg+"\n```",
    "![外部图](https://example.invalid/blocked.png)",
    "![文件](file:///blocked.png)"].join("\n\n"));
  await button("停止生成").waitFor({ state: "hidden" });
  assert.equal(await preview.count(), 0);
  const images=page.locator(".chat-reply-image img");
  await images.nth(2).waitFor();
  await page.waitForFunction(()=>Array.from(document.querySelectorAll(".chat-reply-image img")).every(el=>el.naturalWidth>0));
  assert.equal(await images.count(),3);
  await button("放大查看 13个鸡蛋插画").click();
  await page.locator("dialog .chat-image-large").waitFor();
  await page.locator("dialog").evaluate(el=>Promise.all(el.getAnimations({subtree:true}).map(a=>a.finished)));
  assert(await page.locator("dialog .chat-image-large").evaluate(el=>el.clientWidth>440));
  await page.screenshot({path:"test-results/chat-zoom.png",scale:"css"});
  await page.keyboard.press("Escape");
  await page.locator("dialog .chat-image-large").waitFor({state:"hidden"});
  assert.equal(await page.locator(".chat-answer img:not([src^='data:image/'])").count(),0);
  await page.screenshot({path:"test-results/chat-images.png",scale:"css"});
  assert.equal(count, 4);
  const extra = await Promise.race([
    generated.promise,
    new Promise((_, reject) => setTimeout(() => reject(Error("未收到补充请求")), 5500).unref()),
  ]);
  assert.equal(await box.getAttribute("placeholder"), "输入消息，@ 引用资料，/ 命令");
  assert.equal(await preview.count(), 0);
  await box.fill("我先写自己的问题");
  const next = "能把插画改成横版吗？";
  extra.writeHead(200, { "content-type": "application/json" });
  extra.end(JSON.stringify({ output_text: next }));
  await page.waitForFunction(async () => {
    const [thread] = (await window.hub.call({ op: "chatList" })).threads;
    return !!(await window.hub.call({ op: "chatRead", id: thread.id })).turns.at(-1)?.prediction;
  });
  assert.equal(await box.inputValue(), "我先写自己的问题");
  assert.equal(await preview.count(), 0);
  await box.fill("");
  await preview.waitFor();
  await box.press("Tab");
  assert.equal(await box.inputValue(), next);
  assert.equal(count, 4);
  assert.equal(supplements, 1);
  await box.fill("暂存带附件的草稿");
  await page.getByLabel("选择附件", { exact: true }).setInputFiles({
    name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("草稿附件"),
  });
  const attachment = button("移除 draft.txt");
  await attachment.waitFor();
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), "请检查会话切换。");
  assert.equal(await attachment.count(), 0);
  await box.press("ArrowDown");
  assert.equal(await box.inputValue(), "暂存带附件的草稿");
  await attachment.waitFor();
  await box.press("ArrowUp");
  await box.press("Enter");
  await live.waitFor();
  await attachment.waitFor();
  assert.equal(await box.inputValue(), "暂存带附件的草稿");
  finish("已检查。\n下一步：请复测。", { input_tokens: 0, output_tokens: 0 });
  await button("停止生成").waitFor({ state: "hidden" });
  await meter.focus();
  await panel.waitFor();
  assert.match(await panel.innerText(), /已用约 0 Token/);
  assert.match(await panel.innerText(), /模型未返回窗口上限/);
  assert.doesNotMatch(await panel.innerText(), /%|128,000/);
  assert.equal(count, 5);
  assert.equal(supplements, 1);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 生成中方向键回填、多行与跨会话草稿恢复、实时摘要、计时、展开回看、内嵌图片、SVG 预览、Tab 与点击填入、焦点、命令、停止重试和请求次数",
  );
} finally {
  response?.end();
  await app?.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
