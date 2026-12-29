import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
const db = join(desktop.profile, "hub.sqlite");
const errors = [];
let app, page;

/** 写入同名模型，确保切换顺序后仍按供应商编号识别默认项。 */
function seed(names) {
  const store = new Store(db);
  try {
    for (const name of names)
      store.putChatProvider({
        id: randomUUID(),
        name,
        protocol: "messages",
        host: "https://example.invalid",
        models: ["demo", "second"],
        enabled: name !== "停用",
        ...(name === "乙" && { preferred: "demo" }),
        modelOptions: [],
        allowProjects: false,
      });
  } finally {
    store.close();
  }
}

/** 用同一临时用户目录验证重启后的展示偏好。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  page.on("pageerror", (e) => errors.push(e.message));
  await button("设置").click();
  await button("模型与集成").click();
  await button("排序 乙").waitFor();
}

/** 按可访问名称精确匹配按钮，避免误点检查连接。 */
function button(name) {
  return page.getByRole("button", { name, exact: true });
}

/** 对比设置行和默认下拉框，停用项只能在设置列表中出现。 */
async function checkSettings(names) {
  assert.deepEqual(
    await page.locator(".connection-row strong").allTextContents(),
    names,
  );
  const select = page.locator('select[aria-label="默认模型"]');
  assert.equal(await select.getAttribute("data-provider"), "乙");
  assert.deepEqual(
    await select
      .locator("optgroup")
      .evaluateAll((items) => items.map((p) => p.label)),
    names.filter((name) => name !== "停用"),
  );
}

try {
  seed(["甲", "乙", "停用", "丙"]);
  await launch();
  await checkSettings(["甲", "乙", "停用", "丙"]);
  await button("对话").click();
  await button("对话模型").click();
  assert.equal(await button("乙 · demo").getAttribute("aria-pressed"), "true");
  await button("甲 · second").click();
  await button("模型设置").click();
  await button("排序 丙").dragTo(button("排序 甲"));
  await checkSettings(["丙", "甲", "乙", "停用"]);
  await button("排序 甲").dragTo(button("排序 停用"));
  await checkSettings(["丙", "乙", "停用", "甲"]);
  await button("排序 乙").press("ArrowDown");
  await checkSettings(["丙", "停用", "乙", "甲"]);
  await page.locator(".connection-list").screenshot({
    path: "test-results/provider-order.png",
  });
  await button("对话").click();
  await button("对话模型").click();
  const picker = page.locator(".chat-model-picker:popover-open");
  await picker.locator(".chat-picker-group").first().waitFor();
  assert.deepEqual(
    await picker.locator(".chat-picker-label span").allTextContents(),
    ["丙", "乙", "甲"],
  );
  assert.deepEqual(
    await picker
      .locator(".model-rail div button")
      .evaluateAll((items) => items.map((b) => b.getAttribute("aria-label"))),
    ["定位供应商 丙", "定位供应商 乙", "定位供应商 甲"],
  );
  assert.equal(
    await button("甲 · second").getAttribute("aria-pressed"),
    "true",
  );
  await picker.screenshot({ path: "test-results/provider-order-chat.png" });
  await app.close();
  app = undefined;
  seed(["丁"]);
  await launch();
  await checkSettings(["丙", "停用", "乙", "甲", "丁"]);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 650),
  );
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await page.waitForFunction(() => innerWidth <= 920);
  await page.locator(".connection-list").screenshot({
    path: "test-results/provider-order-dark.png",
  });
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 供应商双向拖动、键盘、默认值、对话排序、停用过滤、重启与新增",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
