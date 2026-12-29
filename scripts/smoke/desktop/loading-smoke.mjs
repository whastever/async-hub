import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app;

/** 等待隔离进程收到读请求，让返回时机由用例控制。 */
async function pending(count = 1) {
  for (let i = 0; i < 100; i++) {
    if (await app.evaluate((_, n) => globalThis.reads.length >= n, count))
      return;
    await sleep(50);
  }
  assert.fail("未收到工作台快照请求");
}

/** 用最新请求返回快照或错误，允许旧请求随后完成。 */
async function reply(error) {
  await pending();
  await app.evaluate((_, message) => {
    globalThis.reads.pop()(
      message ? { error: message } : { data: globalThis.fixture },
    );
  }, error);
}

/** 只向当前隐藏窗口模拟引擎或通知事件。 */
async function signal(kind, id) {
  await app.evaluate(
    ({ BrowserWindow }, event) => {
      BrowserWindow.getAllWindows()[0].webContents.send("hub:event", event);
    },
    { kind, id },
  );
}

try {
  app = await desktop.launch(true);
  const db = join(desktop.profile, "hub.sqlite-wal");
  for (let i = 0; i < 100 && !existsSync(db); i++) await sleep(50);
  assert.ok(existsSync(db));
  assert.equal(app.windows().length, 0, "登录自启应静默");
  await app.evaluate(({ app }) => app.emit("activate"));
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(7500);
  const home = page.locator(".workbench h1");
  const splash = page.locator(".orbit-start .orbit-loading");
  await home.waitFor();
  // 用本次临时空库的快照作为替身，不接触用户配置或更改正式 IPC。
  const snapshot = await page.evaluate(() => window.hub.call({ op: "state" }));
  await app.evaluate(({ ipcMain }, state) => {
    globalThis.fixture = state;
    globalThis.reads = [];
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", (_, command) =>
      command.op === "state"
        ? new Promise((resolve) => globalThis.reads.push(resolve))
        : { error: "测试不执行其他业务操作" },
    );
  }, snapshot);
  await page.reload();
  await pending();
  await splash.waitFor();
  assert.equal(await page.locator(".app").count(), 0);
  assert.match(
    await splash.evaluate((el) => getComputedStyle(el).backgroundImage),
    /orbit-loading/,
  );
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({
      path: "test-results/orbit-start-" + colorScheme + ".png",
      scale: "css",
    });
  }
  await reply("测试读取失败");
  await page.getByText("测试读取失败", { exact: true }).waitFor();
  await page.getByRole("button", { name: "重试" }).click();
  await splash.waitFor();
  await pending();
  await signal("navigate", "desk:palette");
  await pending(2);
  await reply();
  await home.waitFor();
  await page.locator(".search-results").waitFor();
  await reply("已过期的错误");
  await signal("refresh");
  await pending();
  assert.equal(await splash.count(), 0);
  assert.equal(await page.getByText("已过期的错误").count(), 0);
  await reply("测试后台断线");
  await page.getByText("测试后台断线").waitFor();
  await home.waitFor();
  await app.evaluate(() => {
    // 只切换顶栏正在检查的显示状态，不触发真实检查。
    globalThis.fixture.summary = {
      ...globalThis.fixture.summary,
      busy: ["test"],
    };
  });
  await signal("online");
  await reply();
  await page.getByText("测试后台断线").waitFor({ state: "hidden" });
  assert.equal(await splash.count(), 0);
  await page.locator("header .actions .orbit-loading").waitFor();
  await page.locator(".task-status .orbit-loading").waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 静默登录、首屏等待、失败重试、通知定位、旧响应、刷新及恢复",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
