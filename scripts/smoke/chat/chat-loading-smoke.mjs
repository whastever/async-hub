import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app;
try {
  app = await desktop.launch();
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(6000);
  const nav = page.locator(".sidebar");
  const chat = nav.getByRole("button", { name: "对话", exact: true });
  const home = nav.getByRole("button", { name: "工作台", exact: true });
  const content = page.locator(".chat-page > .content");
  const input = page.getByLabel("输入消息", { exact: true });
  await home.waitFor();

  // 只拦截临时实例首次请求的本地对话分包。用实际渲染的占位检查位置，再模拟读取失败。
  await app.evaluate(({ session }) => {
    session.defaultSession.webRequest.onBeforeRequest((request, reply) => {
      if (/\/assets\/chat-[^/]+\.js$/.test(request.url))
        globalThis.failChunk = () => reply({ cancel: true });
      else reply({});
    });
  });
  await chat.click();
  const status = content.getByRole("status", { name: "正在打开对话" });
  const mark = status.locator(".orbit-loading");
  await mark.waitFor();
  await content.evaluate((el) =>
    Promise.all(
      el
        .getAnimations({ subtree: true })
        .filter((a) => a.effect.getTiming().iterations === 1)
        .map((a) => a.finished),
    ),
  );
  assert.equal(await status.innerText(), "");
  assert.equal(await mark.evaluate((el) => getComputedStyle(el).opacity), "1");
  const area = await content.boundingBox();
  const icon = await mark.boundingBox();
  assert(Math.abs(icon.x + icon.width / 2 - area.x - area.width / 2) < 1);
  assert(Math.abs(icon.y + icon.height / 2 - area.y - area.height / 2) < 1);

  await app.evaluate(({ session }) => {
    session.defaultSession.webRequest.onBeforeRequest(null);
    globalThis.failChunk();
  });
  await content.getByRole("alert").getByText("重试").click();
  await input.fill("未发送的草稿");
  await home.click();
  await page.locator(".workbench h1").waitFor();
  await chat.click();
  assert.equal(await input.inputValue(), "未发送的草稿");
  assert.equal(await status.count(), 0);
  assert.deepEqual(errors, []);
  console.log("通过 · 首次打开对话、正文居中、读取失败重试、再次进入保留草稿");
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
