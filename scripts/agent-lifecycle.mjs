import { desktopTest } from "./desktop-test.mjs";
import { rmSync } from "node:fs";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

// 仅检查隔离开发构建，临时凭据、隐藏窗口，不接入真实数据。
const desktop = desktopTest();
let app;
/** 只观察本次测试实例的任务引擎。 */
async function worker() {
  const ids = await app.evaluate(({ app }) =>
    app
      .getAppMetrics()
      .filter((m) => m.type === "Utility" && m.name === "Orbit Engine")
      .map((m) => m.pid),
  );
  assert.equal(ids.length, 1);
  return ids[0];
}
/** 等待渲染桥和引擎握手完成。 */
async function ready(page) {
  await page.locator("h1").waitFor({ timeout: 15000 });
  await page
    .getByText("正在连接任务引擎…")
    .waitFor({ state: "hidden", timeout: 15000 });
  return page.evaluate(() => window.hub.call({ op: "state" }));
}
/** 保留原生菜单行为，仅在测试进程持有最新托盘引用。 */
async function tray() {
  await app.evaluate(({ Tray }) => {
    const original = Tray.prototype.setContextMenu;
    /** 捕获下一次刷新后的菜单。 */
    Tray.prototype.setContextMenu = function (menu) {
      globalThis.testMenu = menu;
      return original.call(this, menu);
    };
  });
}
/** 等待工序结束后正常退出，强制终止或长时间未应答都视为失败。 */
async function quit() {
  const proc = app.process();
  const started = Date.now();
  await app.close();
  app = undefined;
  if (proc.exitCode === null)
    await new Promise((resolve) => proc.once("exit", resolve));
  assert.equal(proc.exitCode, 0);
  console.log("正常退出", Date.now() - started, "ms");
}
try {
  app = await desktop.launch();
  const page = await app.firstWindow({ timeout: 18000 });
  await ready(page);
  const pid = await worker();
  await tray();
  await page.evaluate(() =>
    window.hub.call({
      op: "pref",
      data: { hint: true, alerts: false, pause: false },
    }),
  );
  for (
    let i = 0;
    i < 100 && !(await app.evaluate(() => !!globalThis.testMenu));
    i++
  )
    await sleep(50);
  const closed = page.waitForEvent("close");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].close(),
  );
  await closed;
  assert.equal(
    await app.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
    ),
    0,
  );
  assert.equal(await worker(), pid);
  await app.evaluate(() => globalThis.testMenu.items[2].click());
  for (
    let i = 0;
    i < 100 &&
    !(await app.evaluate(
      () => globalThis.testMenu.items[2].label === "恢复全局调度",
    ));
    i++
  )
    await sleep(50);
  assert.equal(
    await app.evaluate(() => globalThis.testMenu.items[2].label),
    "恢复全局调度",
  );
  const next = app.waitForEvent("window");
  await app.evaluate(() => globalThis.testMenu.items[0].click());
  assert.equal((await ready(await next)).prefs.pause, true);
  assert.equal(await worker(), pid);
  console.log("关窗、无窗口托盘操作、同引擎重连通过");
  await quit();
  app = await desktop.launch();
  assert.equal(
    (await ready(await app.firstWindow({ timeout: 18000 }))).prefs.pause,
    true,
  );
  assert.notEqual(await worker(), pid);
  console.log("独立实例重启读回通过");
  await quit();
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  rmSync(desktop.profile, { recursive: true, force: true });
}
