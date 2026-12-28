import { ChatUpdates } from "../apps/engine/src/chat-updates.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "./desktop-test.mjs";
import { Store } from "../apps/engine/src/store.ts";

const desktop = desktopTest();
let app;
try {
  // 仅在临时会话模拟公开操作，验证分段回看及图片预览，不执行示例命令。
  const store = new Store(join(desktop.profile, "hub.sqlite"));
  const time = Date.now() - 300000;
  const id = randomUUID();
  const choice = {
    providerId: randomUUID(),
    protocol: "codex",
    host: "codex://local",
    codexAuthId: randomUUID(),
    model: "gpt-6.3-astra",
    mode: "chat",
    effort: "auto",
  };
  store.putChatThread({
    id,
    choice,
    title: "过程明细复核",
    pinned: false,
    archived: false,
    updated: time,
  });
  const turn = {
    id: randomUUID(),
    choice,
    time,
    providerName: "本地 Codex",
    status: "已完成",
    elapsedMs: 70000,
    input: {
      text: "帮我核对一下项目版本和发布记录",
      files: ["reply-light.png", "reply-dark.png"].map((name) => ({
        name,
        type: "image/png",
        data: readFileSync("docs/TASK_0002/" + name, "base64"),
      })),
    },
    reply: "已核对本地版本和更新记录。",
  };
  const updates = new ChatUpdates(turn, () => {});
  updates.step("comment", "我会先查看当前分支和最近的提交，再对照发布说明。");
  updates.operation("command", "c1", false, {
    command: "git status --short --branch",
    durationMs: 83,
  });
  updates.operation("command", "c2", false, {
    command: "git log -5 --oneline",
    durationMs: 5000,
  });
  updates.step("comment-search", "接下来，核对各平台的公开发布说明。");
  for (const query of [
    "Orbit 版本说明",
    "Orbit 桌面端 更新日志",
    "Orbit macOS 发行说明",
    "Orbit Windows 版本记录",
  ])
    updates.operation("search", query, false, { query });
  updates.step(
    "comment-files",
    "我会检查对话组件和统计条，再对照两张界面截图。",
  );
  updates.operation("command", "c5", false, {
    command: "cat chat.tsx chat-stats.tsx",
    commandActions: [{ type: "read" }, { type: "read" }],
  });
  updates.operation("command", "c6", false, {
    command: "rg 'chat-turn' chat.css",
    commandActions: [{ type: "search" }],
  });
  updates.operation("command", "c7", false, {
    command: "node scripts/check.mjs",
  });
  // 第一张来自本轮附件，第二张模拟引擎在回看时附加的工具截图。
  const screenshot = turn.input.files.pop();
  const [file] = turn.input.files;
  updates.operation("view", file.name, false, { path: "/demo/" + file.name });
  updates.operation("view", "tool", false, { path: "/demo/check.png" });
  updates.preview("tool", ["data:image/png;base64," + screenshot.data]);
  updates.step("comment-2", "接下来核对测试结果。");
  updates.operation("command", "c3", false, {
    command: "pnpm test:demo",
    status: "failed",
    durationMs: 1100,
  });
  updates.operation("command", "c4", true, { command: "pnpm build:demo" });
  turn.stats = updates.finishStats(turn.elapsedMs);
  store.putChatTurn(id, turn);
  // 独立会话回看一次生图，保留公开说明，不从本轮提问拼接操作标题。
  const poster = randomUUID();
  store.putChatThread({
    id: poster, choice, title: "生图说明复核", pinned: false, archived: false, updated: time + 1,
  });
  const drawing = {
    id: randomUUID(), choice, time, providerName: "本地 Codex", status: "已完成",
    input: { text: "帮我出一张 古典汉服与现代时装融合的 海报", files: [] },
    reply: "海报已完成。",
    elapsedMs: 72000,
  };
  const events = new ChatUpdates(drawing, () => {});
  events.step("intro", "我会把**交领和西装剪裁**融入同一套造型。");
  events.operation("search", "query", false, { query: "汉服交领" });
  events.step("next", "接下来制作竖版海报。");
  events.imageStep("poster", false, false, "data:image/png;base64," + screenshot.data);
  drawing.stats = events.finishStats(drawing.elapsedMs);
  store.putChatTurn(poster, drawing);
  store.close();
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(8500);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await page
    .locator(".chat-link")
    .filter({ hasText: "过程明细复核" })
    .first()
    .click();
  const outer = page.locator(".chat-activity > summary");
  const groups = page.locator(".chat-operation summary");
  await groups.nth(4).waitFor();
  assert.match(await page.locator(".chat-activity ol").innerText(), /我会先查看当前分支/);
  assert.equal(await page.locator(".chat-operation-row:visible").count(), 0);
  await outer.click();
  await groups.first().waitFor({ state: "hidden" });
  await outer.click();
  await groups.nth(4).waitFor();
  for (const group of await groups.all()) await group.click();
  assert.deepEqual(await groups.allInnerTexts(), [
    "已运行命令 2 次",
    "已搜索网页 4 次",
    "已读取文件 2 次 · 已搜索文件 1 次 · 已运行命令 1 次",
    "已查看 2 张图像",
    "命令执行 2 次 · 1 次失败 · 1 次未返回",
  ]);
  assert.match(
    await page.locator(".chat-activity ol").innerText(),
    /已运行 git log -5 --oneline · 5 秒/,
  );
  assert.match(
    await page.locator(".chat-activity ol").innerText(),
    /未返回 · 运行 pnpm build:demo/,
  );
  await groups.nth(0).click();
  assert.equal(await page.locator(".chat-operation-row:visible").count(), 9);
  const thumbs = page.locator(".chat-operation img[data-loaded]");
  await thumbs.nth(1).waitFor();
  await page.getByRole("button", {name:"放大查看 过程图片 1"}).click();
  await page.locator(".chat-image-large").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".chat-image-large").waitFor({ state: "hidden" });
  await groups.nth(2).click();
  await groups.nth(4).click();
  await groups.nth(0).click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1250, 1150),
  );
  await page.waitForFunction(() => window.innerWidth >= 1200);
  await page
    .locator(".chat-receipt")
    .screenshot({ path: "test-results/operations.png", scale: "css" });
  await page.locator(".chat-link").filter({ hasText: "生图说明复核" }).first().click();
  const timeline = page.locator(".chat-activity ol");
  await timeline.getByText("已生成图片", {exact: true}).waitFor();
  assert.equal(await outer.innerText(), "用时 1 分钟 12 秒");
  assert.equal(await page.locator(".chat-stages").count(), 0);
  assert.deepEqual(await timeline.locator("li").allInnerTexts(), [
    "我会把交领和西装剪裁融入同一套造型。",
    "已搜索网页：汉服交领",
    "接下来制作竖版海报。",
    "已生成图片",
  ]);
  assert.equal(await timeline.locator("strong").innerText(), "交领和西装剪裁");
  assert.equal(await timeline.locator("details").count(), 0);
  assert.equal(await page.locator(".chat-answer").innerText(), "海报已完成。");
  await outer.click();
  await timeline.waitFor({ state: "hidden" });
  await outer.click();
  await timeline.waitFor();
  await page.locator(".chat-receipt").screenshot({
    path: "test-results/drawing-activity.png", scale: "css",
  });
  console.log("通过 · 命令、耗时、分组、搜索、失败和未返回");
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
