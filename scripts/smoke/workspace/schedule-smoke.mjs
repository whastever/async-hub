import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";
import fixture from "../../../tests/workspace/schedule-fixture.ts";
import dates from "../../../packages/protocol/src/workspace/schedule.ts";

const isolated = desktopTest(),
  errors = [];
let app, page;
/** 按可访问名称定位视图切换和计划操作。 */
const button = (name) => page.getByRole("button", { name, exact: true });
/** 按稳定任务标识定位拖动前后的同一条排期。 */
const line = (key) => page.locator('.plan-line[data-key="' + key + '"]');
/** 跨视图与重启比较引擎返回的本地排期。 */
const read = () => page.evaluate(() => window.hub.call({ op: "workSchedule" }));
/** 所有拖动与键盘事件只在隐藏渲染页内派发。 */
async function open(width) {
  app = await isolated.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(
    ({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setSize(w, 720),
    width,
  );
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  await button("研发工作区").press("ArrowRight");
  await button("个人待办").click();
  await button("个人周排期").click();
  await page.locator(".plan-line[data-key]").first().waitFor();
}
/** 读实际栏宽后将指定日期的指针移至目标列，支持取消与越界。 */
async function drag(key, index, offset, mode = "commit") {
  const track = line(key).locator(".plan-track");
  await track.scrollIntoViewIfNeeded();
  const bounds = await track.boundingBox();
  const x = bounds.x + (bounds.width * (index + 0.5)) / 7,
    y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + (offset * bounds.width) / 7, y, { steps: 6 });
  await track.locator("output").waitFor();
  if (mode === "cancel") await page.keyboard.press("Escape");
  if (mode === "leave") await page.mouse.move(x, y + bounds.height + 10);
  await page.mouse.up();
}
/** 同时核对列宽和主题切换，不以截图替代日期与状态断言。 */
async function inspect(name) {
  const bad = await page
    .locator(
      ".plan-page,.plan-line,.plan-track,.plan-tile,.plan-lane,.plan-days",
    )
    .evaluateAll((rows) =>
      rows
        .filter((r) => r.scrollWidth > r.clientWidth + 1)
        .map((r) => r.className),
    );
  assert.deepEqual(bad, []);
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every(
        (w) => !w.isVisible() && !w.isFocused(),
      ),
    ),
    true,
  );
  await page.screenshot({
    path: "test-results/" + name + ".png",
    scale: "css",
    animations: "disabled",
  });
}
try {
  mkdirSync("test-results", { recursive: true });
  const db = new Store(join(isolated.profile, "hub.sqlite"));
  const setup = await fixture.scheduleFixture(db);
  const view = await setup.read(),
    monday = dates.weekOf(view.today);
  const before = [
    db.records("workspace"),
    db.checklist(),
    db.records("demand"),
  ];
  const bug = view.rows.find((r) => r.category === "Bug"),
    mr = view.rows.find((r) => r.action === setup.ticket),
    next = view.rows.find((r) => r.title === "交叉复测");
  const prior = {
    start: dates.moveDay(monday, -2),
    end: dates.moveDay(monday, 2),
  };
  await setup.save(mr, prior);
  setup.engine.close();
  await open(1120);
  assert.equal(
    await page.locator(".plan-line[data-key]").count(),
    view.rows.length,
  );
  assert.match(await line(mr.key).innerText(), /等别人/);
  assert.match(await line(next.key).innerText(), /前置已延期/);
  assert.match(await line(bug.key).innerText(), /拖动安排日期/);
  await drag(bug.key, 1, 2, "cancel");
  await drag(bug.key, 1, 2, "leave");
  assert.equal(
    (await read()).rows.find((r) => r.key === bug.key).period,
    undefined,
  );
  await drag(bug.key, 1, 2);
  await line(bug.key).locator(".plan-bar").waitFor();
  const created = {
    start: dates.moveDay(monday, 1),
    end: dates.moveDay(monday, 3),
  };
  assert.deepEqual(
    (await read()).rows.find((r) => r.key === bug.key).period,
    created,
  );
  await drag(mr.key, 1, 1);
  const after = {
    start: dates.moveDay(monday, -1),
    end: dates.moveDay(monday, 3),
  };
  await line(mr.key)
    .getByRole("button", { name: new RegExp(after.start + " 至 " + after.end) })
    .waitFor();
  assert.deepEqual(
    (await read()).rows.find((r) => r.key === mr.key).period,
    after,
  );
  await line(bug.key).locator(".plan-track").press("Shift+ArrowRight");
  const extended = { ...created, end: dates.moveDay(monday, 4) };
  await line(bug.key)
    .getByRole("button", {
      name: new RegExp(extended.start + " 至 " + extended.end),
    })
    .waitFor();
  await inspect("schedule-week");
  assert.ok(
    (await page.locator(".plan-labels").boundingBox()).y >=
      (await page.locator("header").first().boundingBox()).height,
  );
  await button("上一周").click();
  await line(mr.key).locator(".plan-bar").waitFor();
  assert.match(await line(mr.key).locator(".plan-bar").innerText(), /›/);
  await button("本周").click();
  await button("项目看板").click();
  await page.locator(".plan-lane").first().waitFor();
  assert.equal(await page.locator(".plan-tile").count(), view.rows.length);
  const waiting = page.getByRole("region", { name: "等别人", exact: true });
  assert.match(await waiting.innerText(), /!21/);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await page.emulateMedia({ colorScheme: "dark" });
  await inspect("schedule-board");
  assert.ok(
    await page
      .locator(".plan-tile")
      .first()
      .evaluate((e) => {
        const title = getComputedStyle(e.querySelector("b"))
          .color.match(/\d+/g)
          .map(Number);
        const background = getComputedStyle(e)
          .backgroundColor.match(/\d+/g)
          .map(Number);
        return title.slice(0, 3).every((x, i) => x > background[i]);
      }),
  );
  await page.locator(".plan-tile").filter({ hasText: "#43" }).click();
  const dialog = page.getByRole("dialog", { name: "本机排期" });
  await dialog.getByLabel("添加本地前置").selectOption(mr.key);
  await dialog.getByLabel("预计结束").fill(dates.moveDay(extended.start, -1));
  assert.equal(await button("保存排期").isDisabled(), true);
  await dialog.getByLabel("预计结束").fill(extended.end);
  await button("保存排期").click();
  await dialog.waitFor({ state: "hidden" });
  const edited = (await read()).rows.find((r) => r.key === bug.key);
  assert.deepEqual(edited.before, [mr.key]);
  assert.equal(edited.queue, bug.queue);
  await page.getByLabel("排期项目").selectOption(setup.space.id);
  assert.equal(
    await page.locator(".plan-tile > b").filter({ hasText: "!21" }).count(),
    1,
  );
  await button("个人周排期").click();
  await line(mr.key).waitFor();
  await inspect("schedule-compact");
  await app.close();
  await open(920);
  const persisted = (await read()).rows.find((r) => r.key === bug.key);
  assert.deepEqual(persisted, edited);
  await line(next.key).locator(".dev-click").click();
  assert.match(
    await page.getByRole("dialog", { name: "本机排期" }).innerText(),
    /画布依赖 · 整理证据/,
  );
  await button("取消").click();
  await app.close();
  app = undefined;
  const again = new Store(join(isolated.profile, "hub.sqlite"));
  try {
    assert.deepEqual(
      [again.records("workspace"), again.checklist(), again.records("demand")],
      before,
    );
  } finally {
    again.close();
  }
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 跨周拖动、取消越界、键盘改期、等待他人、依赖延期、同源去重、切换视图和重启，原单与画布保持不变",
  );
} catch (e) {
  if (page && !page.isClosed())
    console.error((await page.locator("body").innerText()).slice(-700), errors);
  throw e;
} finally {
  await app?.close();
  rmSync(isolated.profile, { recursive: true, force: true });
}
