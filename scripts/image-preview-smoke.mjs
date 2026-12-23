import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../apps/engine/src/store.ts";
import { desktopTest } from "./desktop-test.mjs";

const desktop = desktopTest();
let app;
try {
  // 使用仓库内的模拟对话截图。只写隔离数据库，外部打开和原生保存框都由替身接管。
  const store = new Store(join(desktop.profile, "hub.sqlite"));
  const id = randomUUID(),
    time = Date.now();
  const data = readFileSync("docs/TASK_0002/reply-light.png", "base64");
  const choice = {
    providerId: randomUUID(),
    protocol: "responses",
    host: "https://example.invalid",
    model: "demo",
    mode: "chat",
    effort: "auto",
  };
  store.putChatThread({
    id,
    choice,
    title: "图片复核",
    pinned: false,
    archived: false,
    updated: time,
  });
  store.putChatTurn(id, {
    id: randomUUID(),
    choice,
    time,
    providerName: "模拟",
    status: "已完成",
    input: {
      text: "核对这张图片",
      files: [{ name: "示例.png", type: "image/png", data }],
    },
    reply: "已收到截图。",
    generatedImages: ["data:image/png;base64," + data],
  });
  store.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  await app.evaluate(({ dialog, shell, BrowserWindow }, profile) => {
    BrowserWindow.getAllWindows()[0].setSize(1250, 950);
    globalThis.opened = [];
    dialog.showSaveDialog = async () => ({
      filePath: profile + "/preview.png",
      canceled: false,
    });
    shell.openPath = async (path) => {
      globalThis.opened.push(path);
      return "";
    };
  }, desktop.profile);
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (req) => {
    if (/^https?:/.test(req.url())) errors.push("意外联网");
  });
  /** 按可访问名称操作隔离窗口，避免和正文内同名内容混淆。 */
  const button = (name) => page.getByRole("button", { name, exact: true });
  const picture = page.locator(".picture-view .chat-image-large");
  const canvas = picture.locator("canvas");
  /** 取样实际画布，确认工具修改了期望的像素。 */
  const pixel = (x, y) =>
    canvas.evaluate(
      (el, [x, y]) =>
        Array.from(
          el.getContext("2d").getImageData(el.width * x, el.height * y, 1, 1)
            .data,
        ),
      [x, y],
    );
  /** 用相对位置验证不同缩放级别的指针换算。 */
  async function tap(x, y) {
    const box = await picture.boundingBox();
    await picture.click({ position: { x: box.width * x, y: box.height * y } });
  }
  await button("对话").click();
  await page
    .locator(".chat-link")
    .filter({ hasText: "图片复核" })
    .first()
    .click();
  const input = page.getByLabel("输入消息", { exact: true });
  await input.fill("已有说明");
  await button("放大查看 生成图片 1").click();
  await picture.waitFor();
  await page.screenshot({
    path: "test-results/image-preview.png",
    scale: "css",
  });
  const before = await picture.boundingBox();
  await button("放大图片").click();
  assert.ok((await picture.boundingBox()).width > before.width);
  await button("标注").click();
  await tap(0.5, 0.5);
  assert.deepEqual(await pixel(0.5, 0.5), [237, 65, 65, 255]);
  await button("撤销").click();
  await canvas.waitFor({ state: "detached" });
  await button("重做").click();
  await button("擦除").click();
  await tap(0.5, 0.5);
  assert.equal((await pixel(0.5, 0.5))[3], 0);
  await button("撤销").click();
  await button("添加评论").click();
  await tap(0.4, 0.4);
  await page.getByLabel("评论内容").fill("核对这个区域");
  await button("添加").click();
  assert.deepEqual((await pixel(0.4, 0.4)).slice(0, 3), [51, 78, 216]);
  await page.keyboard.press("Escape");
  await button("继续编辑").click();
  await button("调整大小").click();
  await page.getByLabel("图片宽度").fill("600");
  const height = Number(await page.getByLabel("图片高度").inputValue());
  await button("应用尺寸").click();
  assert.deepEqual(await canvas.evaluate((el) => [el.width, el.height]), [
    600,
    height,
  ]);
  await button("打开").click();
  await page.getByText("已保存并打开").waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.opened), [
    join(desktop.profile, "preview.png"),
  ]);
  assert.equal(
    readFileSync(join(desktop.profile, "preview.png")).readUInt32BE(16),
    600,
  );
  await page.getByLabel("图片说明").fill("请看标注");
  await button("加入草稿").click();
  assert.equal(await input.inputValue(), "已有说明\n请看标注");
  await button("预览 Orbit-图片.png").click();
  await button("移除背景").click();
  await tap(0.03, 0.04);
  assert.equal((await pixel(0.03, 0.04))[3], 0);
  await button("更新草稿").click();
  await button("预览 Orbit-图片-编辑.png").waitFor();
  assert.equal(await page.locator(".chat-composer .mention-label").count(), 1);
  await button("切换主题").click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await button("预览 示例.png").click();
  await button("调整大小").click();
  await page.screenshot({
    path: "test-results/image-preview-dark.png",
    scale: "css",
  });
  assert.ok(
    await page
      .locator(".picture-view")
      .evaluate(
        (el) =>
          el.scrollWidth === el.clientWidth &&
          el.scrollHeight === el.clientHeight,
      ),
  );
  await page.keyboard.press("Escape");
  await picture.waitFor({ state: "hidden" });
  assert.equal(await page.locator(".chat-composer .mention-label").count(), 1);
  // 从 @ 菜单选图片，应保留原格式和引用身份，只有确认才移除触发词。
  await input.fill("对比 @");
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("option", { name: /^文件/ }).click(),
  ]);
  await picker.setFiles("docs/TASK_0002/reply-dark.png");
  await button("加入引用").click();
  assert.equal(await input.inputValue(), "对比 ");
  const reference = page.locator('.chat-composer [data-reference="true"] img');
  assert.equal(await reference.evaluate((el) => el.naturalWidth), 920);
  await button("预览 reply-dark.png").click();
  await button("标注").click();
  await tap(0.55, 0.65);
  await page.keyboard.press("Escape");
  await button("放弃更改").click();
  await button("预览 reply-dark.png").waitFor();
  assert.equal(await page.locator(".chat-composer .mention-label").count(), 2);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 生成图、历史附件、缩放标注、评论、撤销重做、擦除、移除背景、尺寸、另存打开、草稿、引用和窄窗",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
