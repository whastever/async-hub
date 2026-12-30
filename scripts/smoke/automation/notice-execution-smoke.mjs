import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";
import { Engine } from "../../../apps/engine/src/engine.ts";
import protocol from "../../../packages/protocol/src/index.ts";
const { initialRule } = protocol;

const isolated = desktopTest(),
  errors = [];
let app, page;
try {
  const path = join(isolated.profile, "hub.sqlite");
  let now = new Date(2026, 11, 21, 9, 59).getTime();
  const store = new Store(path);
  const engine = new Engine(
    store,
    {
      notify: assert.fail,
      open: assert.fail,
      unlock: assert.fail,
      seal: assert.fail,
      /** 此阶段只准备数据库，不关联真实窗口。 */
      refresh() {},
    },
    () => now,
  );
  const pattern = randomUUID(),
    id = randomUUID();
  // 定时事件由真实引擎按本地日历产生。只提供一份临时中性模板，禁用通知及外部服务。
  store.setPrefs({ ...store.settings(), pause: false, alerts: false });
  store.putRecord("demandPattern", pattern, {
    id: pattern,
    version: 1,
    steps: [
      {
        slot: 1,
        kind: "人工",
        required: true,
        deps: [],
        inputs: [],
        sign: true,
        automatic: false,
        skills: [],
      },
    ],
  });
  const data = {
    ...initialRule("日报草稿", id),
    at: "10:00",
    notify: false,
    draft: { pattern, version: 1, limit: 1 },
    name: "发布前端自检",
  };
  await engine.handle({ op: "ruleSave", data, enabled: true });
  now += 120000;
  engine.tick();
  engine.tick();
  const [log] = (await engine.handle({ op: "ruleIndex" })).logs;
  const original = await engine.handle({ op: "noticeExecution", id: log.id });
  assert.equal(original.stage, "等待处理");
  // 关闭临时全局调度，真实应用启动时不补发跨日动作。
  store.setPrefs({ ...store.settings(), pause: true });
  engine.close();
  mkdirSync("test-results", { recursive: true });
  /** 以隐藏小窗读回同一 SQLite，验证实际提醒和运行详情。 */
  async function launch() {
    app = await isolated.launch();
    page = await app.firstWindow();
    page.setDefaultTimeout(6000);
    page.on("pageerror", (e) => errors.push(e.message));
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(920, 640),
    );
    await button("自动化").click();
    await page
      .getByText(/发布前端自检/)
      .first()
      .waitFor();
  }
  /** 按可访问名称定位提醒与规则操作。 */
  const button = (name) => page.getByRole("button", { name, exact: true });
  /** 经当前窗口的公开桥读取隔离实例，重启后不复用旧页面。 */
  const call = (cmd) => page.evaluate((m) => window.hub.call(m), cmd);
  await launch();
  await button("提醒时间线").click();
  const panel = page.getByRole("dialog", { name: "为什么没提醒" });
  await panel.getByRole("button", { name: "查看本次运行" }).first().click();
  const view = page.getByRole("dialog", { name: "本次运行" });
  await view.getByText("等待处理", { exact: true }).waitFor();
  await view.locator("summary").click();
  assert.match(await view.innerText(), new RegExp(original.origin.dedup));
  assert.equal(
    await view.evaluate((n) => n.scrollWidth <= n.clientWidth + 1),
    true,
  );
  await view.locator("summary").click();
  await view.getByRole("button", { name: "刷新记录" }).click();
  await view.getByText("新建需求草稿", { exact: true }).waitFor();
  await page.screenshot({ path: "test-results/notice-run.png", scale: "css" });
  assert.equal((await call({ op: "ruleIndex" })).logs.length, 1);
  await view.getByRole("button", { name: "查看需求" }).click();
  await page.getByRole("dialog", { name: "需求画布" }).waitFor();
  const board = await call({ op: "demandRead", canvas: log.id });
  assert.equal(board.suggestions[0].state, "待处理");
  assert.equal(board.work.attempts.length, 0);
  await app.close();
  await launch();
  await button("暂停").click();
  await page.getByText(/发布前端自检.*已暂停/).waitFor();
  await page
    .locator(".dev-page")
    .getByRole("button", { name: "执行记录", exact: true })
    .click();
  await button("查看本次运行").click();
  const reopened = page.getByRole("dialog", { name: "本次运行" });
  await reopened.getByText(/当前已停用/).waitFor();
  await reopened.getByText(/模板 v1 · 已替代/).waitFor();
  assert.equal((await call({ op: "ruleIndex" })).logs.length, 1);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 隔离调度、同一事件重复节拍、时间线到执行、核对摘要、跳转需求、重启与停用复查",
  );
} catch (e) {
  if (page && !page.isClosed())
    console.error((await page.locator("body").innerText()).slice(-900));
  throw e;
} finally {
  await app?.close();
  rmSync(isolated.profile, { recursive: true, force: true });
}
