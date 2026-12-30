import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { rmSync } from "node:fs";
import assert from "node:assert/strict";

const desktop = desktopTest();
let app;
try {
  const store = new Store(join(desktop.profile, "hub.sqlite"));
  const codexAuthId = randomUUID(),
    providerId = randomUUID();
  const models = [
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-astra",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-5.6-luna",
    "legacy",
  ];
  const choice = {
    providerId,
    codexAuthId,
    protocol: "codex",
    host: "codex://local",
    model: models[0],
    mode: "chat",
    effort: "high",
    speed: "standard",
  };
  store.putCodexAccount({
    id: codexAuthId,
    name: "模拟",
    status: "已登录",
    source: "local",
    identityKey: "test",
    createdAt: Date.now(),
  });
  // 两家小目录复用同一个模型编号，验证定位和选择仍按供应商区分。
  for (const name of ["设计工作室", "研发网关"]) {
    store.putChatProvider({
      id: randomUUID(),
      name,
      protocol: "responses",
      host: "https://example.invalid",
      models: [choice.model],
      enabled: true,
      modelOptions: [],
      allowProjects: false,
    });
  }
  store.putChatProvider({
    id: providerId,
    name: "Codex",
    protocol: "codex",
    codexAuthId,
    host: choice.host,
    models,
    preferred: choice.model,
    enabled: true,
    modelOptions: [],
    allowProjects: false,
  });
  store.putChatProvider({
    id: randomUUID(),
    name: "网关",
    protocol: "messages",
    host: "https://example.invalid",
    models: ["demo"],
    enabled: true,
    modelOptions: [],
    allowProjects: false,
  });
  store.putChatThread({
    id: randomUUID(),
    choice,
    title: "恢复速度测试",
    pinned: false,
    archived: false,
    updated: Date.now(),
  });
  store.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // 隔离目录、技能和发送调用，防止冒烟触发本机登录或付费请求。
  await app.evaluate(({ ipcMain }, models) => {
    const handler = ipcMain._invokeHandlers.get("hub:call");
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", (e, c) => {
      if (c.op === "chatCodexModes")
        return {
          data: [
            { name: "计划", mode: "plan" },
            { name: "普通对话", mode: "default" },
          ],
        };
      if (c.op === "chatCodexEfforts")
        return {
          data: models.map((model) =>
            model === "legacy"
              ? { model, efforts: ["low"] }
              : {
                  model,
                  efforts: [
                    "low",
                    "medium",
                    "high",
                    "xhigh",
                    "max",
                    "ultra",
                    "persistent",
                  ],
                  runtime: {
                    version: "0.180.0-test",
                    managed: false,
                    identified: true,
                    projectReady: false,
                    image: true,
                  },
                  defaultEffort: "high",
                  fastTier: "priority",
                  defaultSpeed: "fast",
                },
          ),
        };
      if (c.op.startsWith("chatCodex") || c.op === "chatSend")
        return { data: [] };
      return handler(e, c);
    });
  }, models);
  /** 精确匹配操作名称，避免误点同名模型的其他入口。 */
  function button(name) {
    return page.getByRole("button", { name, exact: true });
  }
  const trigger = button("对话模型");
  const picker = page.locator(".chat-model-picker:popover-open");
  const slider = page.getByRole("slider", { name: "推理强度" });
  /** 确认面板未被窗口裁切，并记录入口与面板的相对位置。 */
  async function capture(name) {
    await picker.locator(".chat-picker-heading").waitFor();
    // 等待选中态和深浅主题的颜色过渡结束，截图只保留稳定状态。
    await picker.evaluate((el) =>
      Promise.all(
        el
          .getAnimations({ subtree: true })
          .map((a) => a.finished.catch(() => {})),
      ),
    );
    const box = await picker.boundingBox();
    const size = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    assert.ok(
      box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= size.width &&
        box.y + box.height <= size.height,
      JSON.stringify({ name, box, size }),
    );
    await page.screenshot({
      path: "test-results/picker-" + name + ".png",
      scale: "css",
    });
  }
  await button("对话").click();
  await trigger.locator(".lucide-zap").waitFor();
  await trigger.click();
  await slider.waitFor();
  assert.equal(await slider.getAttribute("aria-valuetext"), "High");
  assert.equal(await button("快速").getAttribute("aria-pressed"), "true");
  assert.equal(await button("恢复默认").count(), 0);
  const rows = picker.locator(".chat-picker-rows");
  const groups = rows.locator(".chat-picker-group");
  assert.equal(await groups.count(), 4);
  assert.equal(await rows.locator(".chat-model-row").count(), 13);
  assert.equal(await rows.locator('[aria-pressed="true"]').count(), 1);
  assert.deepEqual(
    await rows.evaluate((el) => {
      const style = getComputedStyle(el);
      return [style.borderTopWidth, style.borderRadius, style.boxShadow];
    }),
    ["0px", "0px", "none"],
  );
  assert.ok(await rows.evaluate((el) => el.scrollHeight > el.clientHeight));
  const details = picker.locator(".model-capabilities");
  /** 检查可见状态、证据和说明，无需原生账号。 */
  async function capability(scope, label, status, reason) {
    const row = scope.locator("dl>div").filter({ hasText: label });
    assert.equal(await row.locator("dt b").innerText(), status);
    assert.match(await row.locator("dd").innerText(), reason);
  }
  await capture("fast");
  await details.locator("summary").click();
  await capability(details, "图片输入", "支持", /输入类型/);
  await capability(details, "原生提问", "支持", /Codex/);
  await capability(details, "原生续聊", "不可用", /临时线程/);
  await details.locator("summary").click();
  await button("定位供应商 网关").click();
  await picker
    .locator(
      '.model-rail button[aria-current="location"][aria-label="定位供应商 网关"]',
    )
    .waitFor();
  assert.ok(await rows.evaluate((el) => el.scrollTop > 0));
  assert.equal(await groups.count(), 4);
  assert.match(await trigger.innerText(), /Codex/);
  assert.equal(await slider.getAttribute("aria-valuetext"), "High");
  await rows.evaluate((el) => {
    el.scrollTop = 0;
  });
  await picker
    .locator(
      '.model-rail button[aria-current="location"][aria-label="定位供应商 设计工作室"]',
    )
    .waitFor();
  await button("定位供应商 研发网关").click();
  await page.keyboard.press("ArrowDown");
  assert.match(
    await picker.locator(".chat-model-row:focus").getAttribute("aria-label"),
    /Codex/,
  );
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  assert.match(await trigger.innerText(), /研发网关/);
  await details.locator("summary").click();
  await capability(details, "原生提问", "不可用", /responses/);
  await capability(details, "原生续聊", "不可用", /原生操作/);
  await capability(details, "图片输入", "未验证", /未明确声明/);
  assert.equal(await button("快速").count(), 0);
  await button("Codex · gpt-6.3-astra").click();
  await trigger.locator(".lucide-zap").waitFor();
  await button("定位供应商 设计工作室").click();
  await button("标准").click();
  assert.equal(await trigger.locator(".lucide-zap").count(), 0);
  await capture("standard");
  await button("恢复默认").click();
  await slider.press("End");
  assert.equal(await slider.getAttribute("aria-valuetext"), "Persistent");
  await button("搜索模型").click();
  const search = page.getByLabel("搜索全部供应商和模型");
  await search.fill("astra");
  assert.equal(await groups.count(), 3);
  await search.fill("研发网关");
  assert.equal(await groups.count(), 1);
  await search.fill("not-found");
  await picker.getByText("没有匹配的模型").waitFor();
  await search.fill("lega");
  assert.equal(await picker.locator(".chat-model-row").count(), 1);
  await button("Codex · legacy").click();
  assert.equal(await button("快速").count(), 0);
  await button("定位供应商 网关").click();
  assert.match(await trigger.innerText(), /legacy/);
  await button("网关 · demo").click();
  assert.equal(await slider.count(), 0);
  await picker.getByRole("button", { name: /定位供应商 Codex/ }).click();
  await button("Codex · gpt-6.3-astra").click();
  await trigger.locator(".lucide-zap").waitFor();
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "hidden" });
  await page
    .locator(".chat-link")
    .filter({ hasText: "恢复速度测试" })
    .first()
    .click();
  await trigger.click();
  await button("恢复默认").waitFor();
  assert.equal(await button("标准").getAttribute("aria-pressed"), "true");
  await button("快速").click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 650),
  );
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await page.waitForFunction(() => innerWidth <= 920);
  await capture("compact");
  await details.locator("summary").click();
  await details.locator("dl>div").last().scrollIntoViewIfNeeded();
  assert.ok(
    await details.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await capture("capabilities");
  await page.keyboard.press("Escape");
  const controls = page.locator(".chat-controls").last();
  assert.ok(
    await controls.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await page
    .getByLabel("选择附件", { exact: true })
    .setInputFiles("docs/TASK_0002/reply-light.png");
  await button("预览 reply-light.png").click();
  await page.locator(".picture-view .chat-model-trigger").click();
  await capture("preview");
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "hidden" });
  assert.ok(await page.locator(".picture-view").isVisible());
  await page.keyboard.press("Escape");
  await page.locator(".picture-view").waitFor({ state: "hidden" });
  await page.locator(".chat-composer textarea").fill("/plan");
  await page.getByRole("option", { name: /\/plan/ }).click();
  await trigger.click();
  await details.locator("summary").click();
  await capability(details, "开发审批", "不可用", /计划模式/);
  await capability(details, "即时引导", "不可用", /计划模式/);
  await page.keyboard.press("Escape");
  await trigger.press("Enter");
  await picker.locator(".chat-model-row:focus").waitFor();
  await page.keyboard.press("ArrowDown");
  assert.match(
    await picker.locator(".chat-model-row:focus").innerText(),
    /6.2-Astra/,
  );
  await button("模型设置").click();
  await picker.waitFor({ state: "hidden" });
  await button("编辑 Codex").waitFor();
  await page
    .getByRole("navigation", { name: "设置目录" })
    .getByRole("button", { name: "模型能力", exact: true })
    .click();
  await button("读取 Codex 目录").click();
  const matrix = page
    .locator(".model-evidence section")
    .filter({ hasText: models[0] });
  const local = matrix.filter({ hasText: "Codex · gpt-" });
  await local.locator("summary").click();
  await capability(local, "原生提问", "支持", /Codex/);
  const http = matrix.filter({ hasText: "研发网关" });
  await http.locator("summary").click();
  await capability(http, "原生提问", "不可用", /responses/);
  await page.screenshot({
    path: "test-results/picker-matrix.png",
    scale: "css",
  });
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 连续分组、锚点定位、跨组键盘和同名模型、速率继承与恢复、推理滑杆、搜索、供应商、窄窗和图片预览",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
