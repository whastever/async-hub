import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";
import fixtures from "../../../tests/workspace/delivery-fixture.ts";

const isolated = desktopTest(),
  errors = [],
  sample = fixtures.sampleCheckouts();
let app, page;
/** 按完整按钮名区分历史与当前版本操作。 */
const button = (name) => page.getByRole("button", { name, exact: true });
/** 通过当前窗口的引擎复核冻结后的清单。 */
const call = (cmd) => page.evaluate((m) => window.hub.call(m), cmd);
/** 每次打开同一份临时库，保持隐藏并从真实菜单进入。 */
async function open() {
  app = await isolated.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(9000);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1080, 720),
  );
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  await button("研发工作区").press("ArrowRight");
  await button("需求工作区").click();
  await button("固定交付版本").waitFor();
}
/** 比对对话框内当前可用宽度，标题、长提交和子模块路径均需换行。 */
async function fit() {
  const issues = await page
    .locator("dialog[open] .edition-list, dialog[open] .edition-list article")
    .evaluateAll((rows) =>
      rows
        .filter((x) => x.scrollWidth > x.clientWidth + 1)
        .map((x) => x.className),
    );
  assert.deepEqual(issues, []);
  assert(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every(
        (w) => !w.isVisible() && !w.isFocused(),
      ),
    ),
  );
}
try {
  mkdirSync("test-results", { recursive: true });
  const db = new Store(join(isolated.profile, "hub.sqlite"));
  const { id, space } = await fixtures.deliverySetup(db, sample);
  const chat = await fixtures.deliveryChat(db, sample.h5.path);
  const builds = fixtures.deliveryProofs(db, sample);
  const seed = fixtures.deliveryEngine(db);
  await seed.call({
    op: "workSave",
    data: { ...space, threads: [chat.id], runs: [builds.h5.id, builds.web.id] },
  });
  const canvas = randomUUID(),
    create = {
      canvas,
      revision: 0,
      requestId: randomUUID(),
      action: { kind: "新建", goal: "桌面版本核对", scope: "不公开内容" },
    };
  const review = await seed.call({ op: "demandPreview", ...create });
  await seed.call({
    op: "demandDecide",
    ...create,
    accept: true,
    ticket: review.ticket,
  });
  seed.engine.close();
  await open();
  await button("固定交付版本").click();
  const panel = page.getByRole("dialog", { name: "固定交付版本" });
  for (const name of ["web", "A", "B", "h5"]) {
    const card = panel
      .locator("section.dev-card")
      .filter({ has: page.getByText(name, { exact: true }) });
    await card.getByRole("checkbox").check();
    if (name === "web") {
      await card
        .getByLabel("关联 MR")
        .selectOption({ label: "demo/web !21 → main" });
      await card.getByLabel("需求画布").selectOption(canvas);
      await card.getByLabel("需求节点").selectOption(canvas);
    } else await card.getByLabel("目标分支").fill("main");
    if (name === "web" || name === "h5")
      await card.getByLabel("指定构建").selectOption(builds[name].id);
    if (name === "h5") {
      await card
        .getByLabel("关联 MR")
        .selectOption({ label: "demo/h5 !23 → main" });
      await card.getByLabel("开发对话").selectOption(chat.id);
    }
  }
  await fit();
  await button("预览版本").click();
  await button("确认固定").waitFor();
  assert.equal(await call({ op: "deliveryRead", id }), null);
  const preview = page.getByRole("dialog", { name: "确认交付版本" });
  const table = await preview.innerText();
  for (const text of [
    "父仓提交中的指针 " + sample.a.base,
    "子仓当前提交 " + sample.a.head,
    "交付提交",
    chat.turn.slice(0, 8),
    canvas.slice(0, 8),
    "未提交 1 项",
  ])
    assert(table.includes(text), text);
  await fit();
  // 模拟用户在确认前切换分支，保留旧预览时不得写入新状态。
  sample.web.branch("main");
  await button("确认固定").click();
  await panel.getByText(/请重新预览/).waitFor();
  assert.equal(await call({ op: "deliveryRead", id }), null);
  sample.web.branch("feature");
  await button("预览版本").click();
  await button("确认固定").click();
  await button("完成").click();
  const before = await call({ op: "deliveryRead", id });
  assert.equal(before.trees.length, 4);
  await app.close();
  sample.web.branch("main");
  await open();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await button("查看清单 v1").click();
  const history = page.getByRole("dialog", { name: "交付版本" });
  await history.getByText(sample.web.head, { exact: true }).first().waitFor();
  await history
    .getByText(/未提交 1 项/)
    .first()
    .click();
  await history.getByText(/工作树 M readme.txt/).waitFor();
  assert.deepEqual(await call({ op: "deliveryRead", id, version: 1 }), before);
  await fit();
  await page.screenshot({
    path: "test-results/delivery-version.png",
    scale: "css",
  });
  await button("只读预检").click();
  const pre = history.getByRole("region", { name: "版本预检" });
  await pre.getByText("子模块 A · 已变化").waitFor();
  await pre.getByText(/实际版本未知/).waitFor();
  await pre.getByText(/未提交 1 项/).waitFor();
  await pre
    .getByText(/远端现状未知/)
    .first()
    .waitFor();
  assert.match(
    await pre.getByRole("article", { name: "h5 预检" }).innerText(),
    /构建 · 一致/,
  );
  await fit();
  await button("重新预检").click();
  await pre.getByText("子模块 A · 已变化").waitFor();
  await pre.getByText("子模块 A · 已变化").scrollIntoViewIfNeeded();
  await page.screenshot({
    path: "test-results/delivery-check.png",
    scale: "css",
  });
  assert.deepEqual(await call({ op: "deliveryRead", id, version: 1 }), before);
  await button("关闭清单").click();
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 四份工作树、MR、轮次和节点、预览后切分支拒绝、读回旧版与小窗复核",
  );
} catch (e) {
  if (page && !page.isClosed())
    console.error((await page.locator("body").innerText()).slice(-1100));
  throw e;
} finally {
  await app?.close();
  sample.close();
  rmSync(isolated.profile, { recursive: true, force: true });
}
