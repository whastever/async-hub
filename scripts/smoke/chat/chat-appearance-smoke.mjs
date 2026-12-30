import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { defaultChatAppearance } from "../../../packages/protocol/src/chat/chat-appearance.ts";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app, page;
const errors = [];

/** 只放入合成历史和测试图片，整个复核不发送模型请求。 */
function seed() {
  const db = new Store(join(desktop.profile, "hub.sqlite"));
  try {
    const id = randomUUID(),
      time = Date.now();
    const choice = {
      providerId: randomUUID(),
      host: "http://127.0.0.1",
      protocol: "responses",
      model: "demo",
      mode: "chat",
      effort: "auto",
    };
    db.setPrefs({ ...db.settings(), mode: 1, alerts: false });
    db.putChatProvider({
      id: choice.providerId,
      name: "本机模拟",
      enabled: true,
      protocol: choice.protocol,
      host: choice.host,
      models: [choice.model],
    });
    db.putChatThread({
      id,
      choice,
      title: "对话排版复核",
      pinned: false,
      archived: false,
      updated: time,
    });
    db.putChatTurn(id, {
      id: randomUUID(),
      time,
      choice,
      status: "已完成",
      providerName: "本机模拟",
      input: { text: "我想做一个消息中心，包含实时推送。", files: [] },
      reply:
        "### 消息中心\n\n先确认通知渠道。\n\n然后接入推送。\n\n~~~js\nconst count = 60\n~~~",
      generatedImages: [
        "data:image/png;base64," +
          readFileSync("docs/TASK_0002/reply-light.png", "base64"),
      ],
    });
  } finally {
    db.close();
  }
}

/** 重启时沿用同一个临时用户目录，验证偏好来自保存的数据。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(7500);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (req) => {
    if (/^https?:/.test(req.url())) errors.push("外观设置不应联网");
  });
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
}

/** 通过可访问名称选择按钮，避免误触同名文字。 */
function button(name) {
  return page.getByRole("button", { name, exact: true });
}

/** 通过设置目录打开外观分组。 */
async function openAppearance() {
  await page.getByTitle("设置", { exact: true }).click();
  await button("外观").click();
  await page.getByRole("article", { name: "外观", exact: true }).waitFor();
}

/** 核对真实计算样式，覆盖 CSS 继承、局部覆盖及行高换算。 */
async function checkType(selector, size, line, family) {
  const node = page.locator(selector).first();
  await node.waitFor({ state: "attached" });
  const actual = await node.evaluate((el) => {
    const css = getComputedStyle(el);
    return [css.fontSize, parseFloat(css.lineHeight), css.fontFamily];
  });
  assert.equal(actual[0], size + "px", selector);
  assert.ok(
    Math.abs(actual[1] - size * line) < 0.01,
    selector + " 行高 " + actual[1],
  );
  assert.match(actual[2], family, selector);
}

/** 从引擎读回偏好，避免把本地预览当成持久化成功。 */
async function prefs() {
  return page.evaluate(
    async () => (await window.hub.call({ op: "state" })).prefs,
  );
}

/** 检查窄窗布局并保存本轮的渲染结果。 */
async function shot(name) {
  assert.ok(
    await page
      .locator(".settings-content")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
  await page.screenshot({
    path: "test-results/appearance-" + name + ".png",
    scale: "css",
    animations: "disabled",
  });
}

/** 以实际聊天区为基准，核对新对话、已有回复与输入框在三档下的可用宽度。 */
async function checkChatWidth() {
  const field = page.getByLabel("对话宽度", { exact: true });
  const main = page.locator(".chat-main");
  const composer = main.locator(".chat-composer");
  const answer = main.locator(".chat-turn .chat-answer").first();
  const original = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getSize(),
  );
  assert.equal((await prefs()).chatWidth, undefined);
  for (const [mode, limit] of [["standard", 736], ["wide", 1024], ["full", null]]) {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1800, 900));
    if (mode === "standard") assert.equal(await field.inputValue(), mode);
    else await field.selectOption(mode);
    await page.locator(`html[data-chat-width="${mode}"]`).waitFor();
    if (mode !== "standard") assert.equal((await prefs()).chatWidth, mode);
    await button("对话").click();
    await button("新建对话").click();
    await main.locator(".chat-intro").waitFor();
    const area = await main.boundingBox();
    const expected = limit ?? area.width - 32;
    assert.equal((await composer.boundingBox()).width, expected);
    await page.locator(".chat-link").filter({ hasText: "对话排版复核" }).first().click();
    await answer.waitFor();
    for (const element of [composer, answer]) {
      const box = await element.boundingBox();
      assert.equal(box.width, expected);
      assert.ok(Math.abs(box.x - area.x - (area.width - expected) / 2) < 1);
    }
    console.log("对话宽度", mode, area.width, expected);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(920, 640));
    await page.waitForFunction(() => window.innerWidth <= 920);
    // 窄窗下侧栏会收起，同一帧读取，避免跨布局比较。
    const narrow = await main.evaluate(async (el) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        width: el.clientWidth,
        scroll: el.scrollWidth,
        input: el.querySelector(".chat-composer").getBoundingClientRect().width,
        reply: el.querySelector(".chat-turn .chat-answer").getBoundingClientRect().width,
      };
    });
    assert.ok(narrow.input <= narrow.width - 32);
    assert.equal(narrow.reply, narrow.input);
    assert.equal(narrow.scroll, narrow.width);
    await openAppearance();
  }
  await app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size),
    original,
  );
}

try {
  seed();
  await launch();
  await openAppearance();
  await checkChatWidth();
  const font = page.getByRole("combobox", { name: "对话字体" });
  const status = page.locator(".appearance-status");
  const save = button("保存");
  const menu = page.getByRole("listbox", { name: "对话字体候选" });
  const loaded = page
    .locator(".appearance-font-note")
    .filter({ hasText: "款本机字体" });
  await loaded.waitFor();
  assert.equal((await prefs()).chatAppearance, undefined);
  assert.equal(await save.isDisabled(), true);
  assert.equal(await page.getByLabel("本机字体名称").count(), 0);
  await checkType(
    ".appearance-preview .chat-answer p",
    15,
    1.75,
    /PingFang SC/,
  );
  await checkType(".appearance-preview textarea", 15, 1.6, /PingFang SC/);
  await shot("default");
  await button("展开对话字体候选").click();
  await menu.getByRole("option", { name: "宋体", exact: true }).click();
  await checkType(".appearance-preview .chat-bubble", 15, 1.72, /Songti SC/);
  assert.equal(await save.isEnabled(), true);
  // 连续调整、失焦和切页均不能触发原先的自动保存。
  await button("通用").click();
  await button("外观").click();
  await loaded.waitFor();
  assert.equal(await font.inputValue(), "系统默认");
  assert.equal((await prefs()).chatAppearance, undefined);
  await font.click();
  const fonts = await page.evaluate(() =>
    window.hub.call({ op: "localFonts" }),
  );
  assert.ok(fonts.length > 0);
  assert.equal(
    new Set(fonts.map((f) => f.family.toLowerCase())).size,
    fonts.length,
  );
  assert.equal(await menu.getByRole("option").count(), fonts.length + 4);
  assert.ok(
    fonts.every(
      (item) => Object.keys(item).sort().join(",") === "family,label",
    ),
  );
  await font.fill("不存在的字体名-do-not-save");
  await menu.getByText("没有匹配的字体").waitFor();
  await font.press("Escape");
  assert.equal(await font.inputValue(), "系统默认");
  assert.equal(await save.isDisabled(), true);
  // 用本机真实条目验证本地化名称与原名都能查到同一字体。
  const selected =
    fonts.find((item) => item.family === "PingFang SC") ??
    fonts.find((item) => item.family === "Arial") ??
    fonts[0];
  await font.click();
  await font.fill(selected.label.split("-")[0]);
  const option = menu
    .getByRole("option")
    .filter({ hasText: selected.family })
    .first();
  await option.waitFor();
  await shot("search");
  await option.click();
  assert.ok((await font.inputValue()).includes(selected.family));
  await font.click();
  await font.fill(selected.family.toLowerCase());
  await option.waitFor();
  await font.press("Enter");
  assert.ok((await font.inputValue()).includes(selected.family));
  assert.equal((await prefs()).chatAppearance, undefined);
  const family = new RegExp(
    '^"' + selected.family.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"',
  );
  await page.getByLabel("预览输入框").fill("这里可以试写，看看字号是否合适。");
  for (const [name, steps] of [
    ["正文字号", 3],
    ["正文行高", 3],
    ["输入字号", 2],
    ["输入行高", 2],
    ["代码字号", 2],
  ]) {
    const slider = page.getByRole("slider", { name });
    for (let i = 0; i < steps; i++) await slider.press("ArrowRight");
  }
  await checkType(".appearance-preview .chat-answer p", 18, 1.9, family);
  await checkType(".appearance-preview textarea", 17, 1.7, family);
  await checkType(".appearance-preview code", 15, 1.65, /Menlo/);
  await button("宽松").click();
  assert.equal((await prefs()).chatAppearance, undefined);
  await shot("draft");
  await save.click();
  await status.filter({ hasText: "已保存到本机" }).waitFor();
  assert.equal(await save.isDisabled(), true);
  const saved = (await prefs()).chatAppearance;
  assert.deepEqual(saved, {
    font: { local: selected.family },
    size: 18,
    inputSize: 17,
    lineHeight: 1.9,
    inputLineHeight: 1.7,
    codeSize: 15,
    spacing: "relaxed",
  });
  await shot("custom");
  await button("切换主题").click();
  await page.locator("html[data-theme=dark]").waitFor();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await shot("compact");
  await font.click();
  await font.fill(selected.family.split(" ")[0]);
  await option.waitFor();
  assert.ok(
    await menu.evaluate(
      (el) =>
        el.getBoundingClientRect().right <=
        document.querySelector(".appearance-preview").getBoundingClientRect()
          .left,
    ),
    "窄窗字体列表不能遮住预览",
  );
  await shot("compact-search");
  await font.press("Escape");
  await page.getByRole("slider", { name: "正文字号" }).press("End");
  await checkType(".appearance-preview .chat-answer p", 24, 1.9, family);
  for (const name of ["输入字号", "正文行高", "输入行高", "代码字号"])
    await page.getByRole("slider", { name }).press("End");
  await checkType(".appearance-preview textarea", 24, 2.25, family);
  await checkType(".appearance-preview .chat-code pre", 22, 1.65, /Menlo/);
  await checkType(".appearance-preview code", 22, 1.65, /Menlo/);
  assert.ok(
    await page
      .locator(".appearance-preview textarea")
      .evaluate(
        (el) =>
          el.getBoundingClientRect().bottom <=
          el.closest(".settings-content").getBoundingClientRect().bottom,
      ),
    "最大字号下仍能直接使用试写区",
  );
  await page.locator(".appearance-preview code").scrollIntoViewIfNeeded();
  await shot("large");
  await page.getByRole("slider", { name: "正文字号" }).press("Home");
  await button("恢复默认").click();
  assert.equal(await font.inputValue(), "系统默认");
  assert.deepEqual((await prefs()).chatAppearance, saved);
  await save.click();
  await status.filter({ hasText: "已保存到本机" }).waitFor();
  assert.deepEqual((await prefs()).chatAppearance, defaultChatAppearance);
  assert.equal((await prefs()).mode, 2);
  assert.equal((await prefs()).alerts, false);
  await font.click();
  await menu.getByRole("option", { name: "等宽字体", exact: true }).click();
  await page.getByRole("slider", { name: "正文字号" }).press("ArrowRight");
  await page.getByRole("slider", { name: "正文行高" }).press("ArrowRight");
  await page.getByRole("slider", { name: "输入行高" }).press("ArrowRight");
  await page.getByRole("slider", { name: "代码字号" }).press("ArrowRight");
  await page.getByRole("slider", { name: "输入字号" }).press("ArrowRight");
  await save.click();
  await status.filter({ hasText: "已保存到本机" }).waitFor();
  // 保存后再调一次，验证离开时不写回未保存的草稿。
  await page.getByRole("slider", { name: "输入字号" }).press("End");
  await button("对话").click();
  assert.equal((await prefs()).chatAppearance.inputSize, 16);
  await app.close();
  await launch();
  await openAppearance();
  assert.equal(await page.getByLabel("对话宽度", { exact: true }).inputValue(), "full");
  assert.equal(
    await page.getByRole("combobox", { name: "对话字体" }).inputValue(),
    "等宽字体",
  );
  assert.equal(await page.getByLabel("预览输入框").inputValue(), "");
  assert.equal((await prefs()).chatAppearance.size, 16);
  await button("对话").click();
  await page
    .locator(".chat-link")
    .filter({ hasText: "对话排版复核" })
    .first()
    .click();
  await checkType(".chat-turn .chat-answer p", 16, 1.8, /Menlo/);
  await checkType(".chat-turn .chat-bubble", 16, 1.8, /Menlo/);
  await checkType(".chat-turn .chat-code pre", 14, 1.65, /Menlo/);
  await checkType(".chat-turn .chat-answer code", 14, 1.65, /Menlo/);
  await checkType(".chat-composer textarea", 16, 1.65, /Menlo/);
  await checkType(".chat-controls .chat-plan", 13, 1.5, /PingFang SC/);
  assert.equal(
    await page
      .locator(".chat-turn .chat-answer h3")
      .evaluate((el) => getComputedStyle(el).fontSize),
    "17px",
  );
  assert.equal(await page.locator(".chat-context").count(), 0);
  await button("查看生成图片 1").click();
  await button("放大查看 生成图片 1").click();
  await checkType(".picture-draft textarea", 16, 1.65, /Menlo/);
  await page.keyboard.press("Escape");
  await button("生成需求画布 · 1 轮").click();
  await checkType(".dm-composer textarea", 16, 1.65, /Menlo/);
  await checkType(".dm-log .chat-answer p", 16, 1.8, /Menlo/);
  // 模拟旧版手填中文字体名称，重新打开设置后仍应选中同一字体。
  const legacy = { ...defaultChatAppearance, font: { local: selected.label } };
  await page.evaluate(
    (chatAppearance) =>
      window.hub.call({ op: "pref", data: { chatAppearance } }),
    legacy,
  );
  await page.reload();
  await openAppearance();
  const restored = page.getByRole("combobox", { name: "对话字体" });
  await page
    .locator(".appearance-font-note")
    .filter({ hasText: "款本机字体" })
    .waitFor();
  assert.ok((await restored.inputValue()).includes(selected.family));
  assert.equal(await button("保存").isDisabled(), true);
  assert.deepEqual((await prefs()).chatAppearance, legacy);
  await button("重置界面偏好").click();
  await page.locator('html[data-chat-width="standard"]').waitFor();
  assert.equal(await page.getByLabel("对话宽度", { exact: true }).inputValue(), "standard");
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 本机字体搜索和选择、实时预览、显式保存、未保存切页、恢复默认、重启、对话、图片预览及画布讨论",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
