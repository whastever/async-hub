import assert from "node:assert/strict";
import { once } from "node:events";
import { rmSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { desktopTest } from "../../desktop-test.mjs";

// 用已有的两张示例图模拟回环网关返回的预览和成图，不调用外部服务。
const desktop = desktopTest();
const light = readFileSync("docs/TASK_0002/reply-light.png", "base64");
const dark = readFileSync("docs/TASK_0002/reply-dark.png", "base64");
let app, response;
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  if (JSON.parse(data).instructions?.includes("代用户")) {
    res.end(JSON.stringify({ output_text: "需要调整图片吗？" }));
    return;
  }
  response = res;
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const id of ["left", "right"])
    emit({
      type: "response.output_item.added",
      item: { type: "image_generation_call", id },
    });
});

/** 只在界面确认上一阶段后才发出下一条事件。 */
function emit(event) {
  response.write("data: " + JSON.stringify(event) + "\n\n");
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
  /** 用可访问名称定位对话和预览按钮。 */
  function button(name) {
    return page.getByRole("button", { name, exact: true });
  }
  const box = page.getByLabel("输入消息", { exact: true });

  await button("对话").click();
  await box.fill("生成两张不同主题的界面示例");
  await box.press("Enter");
  const cards = page.locator(".chat-drawing");
  const ready = page.locator(
    ".chat-turn-images .chat-reply-image img[data-loaded]",
  );
  await cards.nth(1).waitFor();
  assert.equal(await cards.locator(".orbit-loading").count(), 2);
  await page.locator(".chat-generating .orbit-loading").waitFor();
  assert.equal(await page.locator(".chat-stage-label").innerText(), "正在生成图片 · 2 项");
  assert.equal(await page.locator(".chat-stages, .chat-activity").count(), 0);
  assert.equal(await page.locator(".chat-generating").count(), 1);
  const estimates = cards.locator(".chat-image-estimate");
  assert.equal(await estimates.count(), 2);
  assert.match(await estimates.first().getAttribute("title"), /默认时长/);
  await estimates.first().filter({ hasText: /约 [1-9]\d*%/ }).waitFor();
  await page.screenshot({ path: "test-results/drawing.png", scale: "css" });
  const partial = {
    type: "response.image_generation_call.partial_image",
    item_id: "left",
  };
  emit({ ...partial, partial_image_index: 1, partial_image_b64: dark });
  emit({ ...partial, partial_image_index: 0, partial_image_b64: light });
  const preview = cards.locator("img");
  await preview.waitFor();
  const first = {
    type: "image_generation_call",
    id: "right",
    status: "completed",
    result: light,
  };
  emit({ type: "response.output_item.done", item: first });
  await ready.waitFor();
  await page.getByText("已生成 · 100%", {exact:true}).waitFor();
  assert.equal(await cards.count(), 1);
  assert.equal(await page.locator(".chat-stage-label").innerText(), "正在生成图片");
  await page.locator(".chat-turn-images > .chat-drawing:first-child").waitFor();
  assert.ok((await preview.getAttribute("src")).endsWith(dark));
  await button("切换主题").click();
  await page.screenshot({
    path: "test-results/drawing-preview.png",
    scale: "css",
  });
  await ready.click();
  const large = page.locator(".picture-view .chat-image-large");
  await large.waitFor();
  await page.keyboard.press("Escape");
  await large.waitFor({ state: "hidden" });
  const second = { ...first, id: "left", result: dark };
  emit({ type: "response.output_item.done", item: second });
  await ready.nth(1).waitFor();
  await cards.first().waitFor({ state: "hidden" });
  await button("停止生成").waitFor();
  emit({ type: "response.completed", response: { output: [first, second] } });
  response.end();
  await button("停止生成").waitFor({ state: "hidden" });
  assert.equal(await page.locator(".chat-activity[open]").count(), 0);
  assert.equal(await ready.count(), 2, "收纳过程不应隐藏成图");
  await page.locator(".chat-activity > summary").click();
  await page.getByText("已生成 2 张图像", { exact: true }).waitFor();
  assert.equal(await page.locator(".chat-operation-row").count(), 0);
  assert.equal(await ready.count(), 2);
  assert.ok((await ready.first().getAttribute("src")).endsWith(dark));
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await box.fill("再生成两张");
  await box.press("Enter");
  await cards.nth(1).waitFor();
  assert.equal(await page.locator(".chat-stage-label").innerText(), "正在生成图片 · 2 项");
  assert.match(await estimates.first().getAttribute("title"), /近期生图耗时/);
  await estimates.nth(1).filter({hasText:"约 95%"}).waitFor();
  assert.equal(await estimates.filter({hasText:"100%"}).count(), 0);
  emit({ ...partial, partial_image_index: 0, partial_image_b64: light });
  await preview.waitFor();
  assert.ok(
    await cards.evaluateAll((nodes) =>
      nodes.every(
        (node) => node.getBoundingClientRect().right <= window.innerWidth,
      ),
    ),
  );
  await button("停止生成").click();
  await cards.first().waitFor({ state: "hidden" });
  assert.equal(await ready.count(), 2);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 两张占位、按序更新预览、提前放大、重复定稿、窄窗停止清理",
  );
} finally {
  server.close();
  server.closeAllConnections();
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
