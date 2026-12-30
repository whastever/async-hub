import { ChatUpdates } from "../../../apps/engine/src/chat/chat-updates.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";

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
  // 失败、重试说明和再次失败必须按时间排列，连续同类操作仍可合并。
  const search = randomUUID();
  store.putChatThread({
    id: search,
    choice,
    title: "搜索失败复核",
    pinned: false,
    archived: false,
    updated: time + 2,
  });
  const repeated = {
    id: randomUUID(),
    choice,
    time,
    providerName: "本地 Codex",
    status: "已完成",
    input: { text: "核对发布时间", files: [] },
    reply: "暂时无法核对线上版本。",
    elapsedMs: 83000,
  };
  const queries = new ChatUpdates(repeated, () => {});
  queries.operation("search", "first", false, {
    query: "发布时间",
    status: "failed",
    publicError: "rate_limit first",
  });
  queries.step("comment", "我会换一个可用的数据来源。");
  queries.operation("search", "second", false, {
    query: "发布历史",
    status: "failed",
    publicError: "HTTP 429 second",
  });
  queries.step("explain", "再核对工作区内的版本号。");
  queries.operation("command", "version", false, { command: "git describe" });
  queries.operation("search", "third", false, {
    query: "版本号",
    status: "failed",
    publicError: "rate_limit third",
  });
  queries.step("retry", "服务仍未返回结果。");
  queries.operation("search", "fourth", false, {
    query: "发布公告",
    status: "failed",
    publicError: "timeout fourth",
  });
  store.putChatTurn(search, repeated);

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
  await outer.waitFor();
  assert.equal(await groups.count(), 0, "有正式答复时旧过程默认收起");
  assert.match(await outer.innerText(), /已完成.*1 次失败.*1 次未返回/s);
  await outer.click();
  await groups.nth(4).waitFor();
  assert.match(await page.locator(".chat-activity ol").innerText(), /我会先查看当前分支/);
  assert.equal(await page.locator(".chat-operation-row:visible").count(), 0);
  await outer.click();
  await groups.first().waitFor({ state: "hidden" });
  await outer.click();
  await groups.nth(4).waitFor();
  for (const group of await groups.all()) await group.click();
  assert.deepEqual(await groups.allInnerTexts(), [
    "已运行 2 条命令",
    "已搜索网页 4 次",
    "已读取文件 2 次 · 已搜索文件 1 次 · 已运行 1 条命令",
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
  assert.equal(await thumbs.count(),0);
  await page.getByRole("button",{name:"查看reply-light.png",exact:true}).click();
  await page.getByRole("button",{name:"查看过程图片 1",exact:true}).click();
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
  await outer.filter({hasText:"已完成 · 用时 1 分钟 12 秒"}).click();
  await timeline.getByText("已生成图片", {exact: true}).waitFor();
  assert.equal(await outer.innerText(), "已完成 · 用时 1 分钟 12 秒");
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
  await page.locator(".chat-link").filter({ hasText: "搜索失败复核" }).click();
  await outer.filter({hasText:"4 次失败"}).click();
  await timeline.getByText("我会换一个可用的数据来源。").waitFor();
  assert.equal(await groups.count(), 5);
  const order = await timeline.locator(":scope > li").allInnerTexts();
  assert.match(order[0], /请求过于频繁/);
  assert.match(order[1], /我会换一个可用的数据来源/);
  assert.match(order[2], /请求过于频繁/);
  assert.match(await groups.nth(3).innerText(), /请求过于频繁/);
  assert.match(await groups.nth(4).innerText(), /等待服务响应超时/);
  assert.doesNotMatch(await timeline.innerText(), /rate_limit|HTTP 429|timeout/);
  await groups.first().click();
  assert.deepEqual(await timeline.locator(".chat-operation-error:visible").allInnerTexts(), ["rate_limit first"]);
  await groups.nth(1).click();
  assert.deepEqual(
    await timeline.locator(".chat-operation-error:visible").allInnerTexts(),
    ["rate_limit first", "HTTP 429 second"],
  );
  const expanded = await timeline
    .locator(".chat-operation-row:visible")
    .allInnerTexts();
  assert.match(expanded[0], /发布时间/);
  assert.match(expanded[1], /发布历史/);
  assert.equal(expanded.length, 2);
  await page
    .locator(".chat-receipt")
    .screenshot({ path: "test-results/chat-repeated-errors.png", scale: "css" });
  console.log(
    "通过 · 命令、耗时、相邻分组、搜索、重试前后顺序、明细保留、失败和未返回",
  );

} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
