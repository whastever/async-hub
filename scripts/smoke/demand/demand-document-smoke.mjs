import assert from "node:assert/strict";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
const errors = [],
  received = [];
const outline = [
  "# 消息中心",
  "目标：让用户及时看到未读消息",
  "范围：首版只做站内提醒",
  "交付：消息中心页面",
  "验收：阅读后未读数即时更新",
  "待澄清：已读状态需要跨设备同步吗？",
  "- 消息列表",
  "  交付：列表页面",
  "  验收：最新的消息排在最前",
  "  - 空状态",
  "- 未读提醒",
].join("\n");
const answer =
  "目标：减少遗漏重要的通知\n交付：未读角标\n验收：未读数为零时隐藏\n- 提醒频率\n  待澄清：是否限制每日次数？";
// 只使用本机合成问答，不上传工作区数据或使用系统凭据。
const server = createServer(async (req, res) => {
  let text = "";
  for await (const p of req) text += p;
  const { messages } = JSON.parse(text);
  received.push(messages);
  const content = messages[0].content.includes("中文文稿")
    ? answer
    : "只在有未读消息时显示角标。";
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      model: "gpt-4o",
      choices: [{ message: { content }, finish_reason: "stop" }],
    }),
  );
});
let app, page;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  app = await desktop.launch();
  page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(7000);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1440, 920),
  );
  const region = page.getByRole("region", { name: "需求画布", exact: true });
  const doc = region.locator(".dm-document");
  const dialog = page.locator("dialog[open]").last();
  /** 使用实际显示名称，避免工具面板内的同名控件干扰检查。 */
  const click = (name, scope = region) =>
    scope.getByRole("button", { name, exact: true }).click();
  /** 仅检查合成测试画布，确认用户实际保存的内容。 */
  const read = () =>
    page.evaluate(async () => {
      const { call } = window.hub;
      const rows = await call({ op: "demandIndex" });
      assertSingle(rows);
      return call({ op: "demandRead", canvas: rows[0].id });
      /** 每次采纳仍须在唯一的需求中演进。 */
      function assertSingle(items) {
        if (items.length !== 1) throw Error("画布数量异常");
      }
    });
  /** 只在显式指定时导出隐藏窗口的合成界面。 */
  async function inspect(name) {
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((x) => x instanceof CSSTransition)
          .map((x) => x.finished.catch(() => {})),
      ),
    );
    for (const el of await page
      .locator(
        ".dm-document:visible,.dm-writer:visible,.orbit-head:visible,.dm-map-context:visible",
      )
      .all())
      assert(
        await el.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
        name + " 横向溢出",
      );
    if (process.env.CANVAS_SHOTS)
      await (name === "narrow" ? region : page).screenshot({
        path: "document-" + name + ".png",
        scale: "css",
      });
  }
  /** 等待采纳后的服务回读，而非只检查弹层是否消失。 */
  async function revision(n) {
    await region
      .locator(".orbit-identity small")
      .filter({ hasText: new RegExp("^r" + n + "$") })
      .first()
      .waitFor({ state: "attached" });
    assert.equal((await read()).revision, n);
  }
  /** 本机输入、预览与采纳不请求模型。 */
  await click("打开需求画布", page);
  await region.getByLabel("需求目标").waitFor();
  await click("文案建图");
  await dialog.getByLabel("粘贴文案或写下大纲").fill(outline);
  await dialog.getByText("将新增 3 个子项").waitFor();
  await inspect("outline");
  await click("预览建图", dialog);
  await click("返回编辑", dialog);
  assert.equal(await dialog.locator("textarea").inputValue(), outline);
  await click("预览建图", dialog);
  await click("采纳", dialog);
  await revision(1);
  const tiles = region.locator(".dm-tile");
  assert.equal(await tiles.count(), 4);
  assert.equal(received.length, 0);
  await click("需求文稿");
  await doc.getByText("已读状态需要跨设备同步吗？", { exact: true }).waitFor();
  await inspect("paper");
  await click("回应问题", doc);
  await dialog.getByLabel("批注内容").fill("先只在当前设备同步");
  await click("保存到节点", dialog);
  await revision(2);
  await doc.getByText("已回应", { exact: true }).waitFor();
  assert.equal(await doc.getByRole("button", { name: "回应问题" }).count(), 0);
  await click("完善内容", doc.getByLabel("未读提醒 的文稿操作"));
  await dialog.getByLabel("名称", { exact: true }).fill("未读角标");
  await dialog.getByLabel("交付", { exact: true }).fill("角标");
  await click("预览修改", dialog);
  await click("采纳", dialog);
  await revision(3);
  await click("图上查看", doc.getByLabel("未读角标 的文稿操作"));
  await region.locator('.dm-tile.chosen [aria-label="未读角标"]').waitFor();
  await click("为未读角标添加子项");
  await dialog.locator("textarea").fill("- 数量显示");
  await click("预览建图", dialog);
  await click("采纳", dialog);
  await revision(4);
  await region.locator('.dm-tile [aria-label="数量显示"]').waitFor();
  await click("补充", region.getByLabel("节点快捷操作"));
  await dialog.getByLabel("批注内容").fill("独立的本机备注");
  await click("保存到节点", dialog);
  await revision(5);
  await click("需求文稿");
  await doc.getByText("独立的本机备注").waitFor();
  await click("回看修订", doc);
  await click("上一修订", doc);
  await doc
    .locator(".dm-revision-diff")
    .getByText(/数量显示/)
    .waitFor();
  await click("上一修订", doc);
  await doc.locator("del").filter({ hasText: "未读提醒" }).first().waitFor();
  await inspect("history");
  await click("批注此版本", doc.getByLabel("未读角标 的文稿操作"));
  await dialog.getByLabel("批注内容").fill("针对改名后的内容");
  await click("保存到节点", dialog);
  await revision(6);
  assert.equal((await read()).annotations.at(-1).at, 3);
  await click("回到最新", doc);
  await doc.getByText("针对改名后的内容").waitFor();
  await click("画布", region.locator(".orbit-actions"));
  await click("全部需求");
  await click("关闭");
  // 打开新一轮工作区后再选择临时模型，验证本机批注不会进入咨询正文。
  await page.evaluate(async (port) => {
    const { call } = window.hub;
    const id = await call({
      op: "chatSaveProvider",
      data: {
        name: "本机测试",
        enabled: true,
        protocol: "chat",
        models: ["gpt-4o"],
        host: "http://127.0.0.1:" + port,
      },
    });
    await call({ op: "chatDefault", id, model: "gpt-4o" });
  }, server.address().port);
  await click("打开需求画布", page);
  await region.locator(".dm-directory .dm-result").first().click();
  await region.locator('.dm-tile [aria-label="未读角标"]').click();
  await region
    .locator(".dm-rail-title")
    .getByText("未读角标", { exact: true })
    .waitFor();
  const editor = region.getByLabel("讨论输入");
  await editor.fill("未读为零时隐藏");
  await editor.press("Enter");
  await revision(7);
  await click("选中回复", region.locator(".dm-log"));
  await click("记为决定");
  await region.getByPlaceholder("决定理由").fill("减少阅读干扰");
  await click("更新预览");
  await click("采纳", region.locator(".dm-card"));
  await revision(8);
  await click("AI 梳理");
  await dialog.getByLabel("粘贴文案或写下大纲").waitFor();
  assert.equal(await dialog.locator("textarea").inputValue(), answer);
  assert.equal((await read()).nodes.length, 5);
  assert.equal(received.length, 2);
  assert.match(received[1][1].content, /减少阅读干扰/);
  assert.doesNotMatch(
    JSON.stringify(received),
    /独立的本机备注|针对改名后的内容/,
  );
  await dialog.locator("textarea").fill(answer.replace("提醒频率", "频率限制"));
  await click("预览建图", dialog);
  await click("采纳", dialog);
  await revision(10);
  await region.locator('.dm-tile [aria-label="频率限制"]').waitFor();
  await tiles
    .getByText("决定 · 只在有未读消息时显示角标。", { exact: true })
    .waitFor();
  await tiles
    .getByText("待澄清 · 是否限制每日次数？", { exact: true })
    .waitFor();
  await region.getByRole("button", { name: "已整理到画布 · r10" }).waitFor();
  await inspect("map");
  await click("结论");
  assert.equal(await tiles.locator(".dm-tile-conclusion").count(), 0);
  await click("结论");
  await click("需求文稿");
  await doc.getByText("依据 · 减少阅读干扰").waitFor();
  await click("决定 1", doc);
  await inspect("decisions");
  await click("回到原话", doc);
  await region
    .locator(".dm-log [data-part='回复'][data-selected=true]")
    .first()
    .waitFor();
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await region.evaluate((el) => (el.style.maxWidth = "470px"));
  await click("返回画布");
  await click("需求文稿");
  await doc.getByText("是否限制每日次数？", { exact: true }).waitFor();
  await click("待澄清 1", doc);
  await inspect("narrow");
  await region.evaluate((el) => (el.style.maxWidth = ""));
  await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
  await click("全部 6", doc);
  await click(
    "转为决定",
    doc.locator(".dm-doc-note").filter({ hasText: "先只在当前设备同步" }),
  );
  assert.equal(
    await dialog.getByLabel("决定内容").inputValue(),
    "先只在当前设备同步",
  );
  await dialog.getByLabel("决定依据").fill("跨设备同步留待下阶段核对");
  await click("预览决定", dialog);
  await click("采纳", dialog);
  await revision(11);
  await doc.getByText("依据 · 跨设备同步留待下阶段核对").waitFor();
  await click("查看原批注", doc);
  await click("节点历史", doc.getByLabel("未读角标 的文稿操作"));
  await click("r3 · 编辑", doc.locator(".dm-node-history"));
  await doc.locator("del").filter({ hasText: "未读提醒" }).first().waitFor();
  await click("定位当时的节点", doc);
  await doc
    .locator("[data-selected=true]")
    .getByRole("heading", { name: /未读角标/ })
    .waitFor();
  await click("回到最新", doc);
  await click("关联要求", doc.getByLabel("消息列表 的文稿操作"));
  const coverage = region.getByRole("region", { name: "原始要求覆盖表" });
  assert.equal(
    await coverage.getByLabel("要求内容").inputValue(),
    "最新的消息排在最前",
  );
  assert(
    await coverage.getByRole("checkbox", { name: /消息列表/ }).isChecked(),
  );
  await click("预览覆盖变化", coverage);
  await click("采纳", region.locator(".dm-card"));
  await revision(12);
  assert.equal((await read()).coverage.rows[0].tasks[0].name, "消息列表");
  if (await coverage.isVisible()) await click("收起要求覆盖", coverage);
  if (!(await doc.isVisible())) await click("需求文稿");
  await click(
    "带入讨论",
    doc.locator(".dm-doc-note").filter({ hasText: "独立的本机备注" }),
  );
  await page.waitForFunction(() =>
    document
      .querySelector('[aria-label="讨论输入"]')
      ?.value?.includes("独立的本机备注"),
  );
  assert.equal(received.length, 2);
  assert.equal((await read()).work, undefined);
  assert.deepEqual(errors, []);
  console.log(
    "PASS 文案建图、图文双向修改、修订批注、澄清回应、AI 梳理、决策来源、窄窗深色、批注转决定、关联要求、带入讨论",
  );
} catch (e) {
  if (page && process.env.CANVAS_SHOTS)
    await page
      .screenshot({ path: "document-error.png", scale: "css" })
      .catch(() => {});
  throw e;
} finally {
  await app?.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
