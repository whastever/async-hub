import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "electron-vite";
import { desktopTest } from "../../desktop-test.mjs";
import { isolatedBuild } from "../../dev-isolated.mjs";
import { buildDaily, startDaily } from "../../start-daily.mjs";

// 应用包使用临时数据库和凭据替身。进程标识与页面内存同时验证，避免把重载当作无打扰。
const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-daily-test-")));
process.env.HOME = root;
process.env.HUB_TEST_SHORTCUTS = "isolated";
process.env.HUB_TEST_WINDOW = "hidden";

/** 等到页面通过预加载桥读到真实引擎的偏好，再核对当前实例身份。 */
async function ready(app, name) {
  const page = await app.firstWindow({ timeout: 18000 });
  await page.locator(".brand").waitFor({ timeout: 15000 });
  const info = await app.evaluate(({ app, BrowserWindow }) => ({
    name: app.getName(),
    locked: app.hasSingleInstanceLock(),
    hidden: BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
    engines: app
      .getAppMetrics()
      .filter((m) => m.name === app.getName() + " Engine")
      .map((m) => m.pid),
  }));
  assert.equal(info.name, name);
  assert.ok(info.locked && info.hidden);
  assert.equal(info.engines.length, 1);
  assert.equal(await page.locator(".development-badge").count(), Number(name === "Orbit Dev"));
  const prefs = await page.evaluate(async () => (await window.hub.call({ op: "state" })).prefs);
  return { page, prefs, pid: app.process().pid, engine: info.engines[0] };
}

let dev, daily;
try {
  const development = isolatedBuild();
  await build({ ...development.config, logLevel: "error" });
  const separate = desktopTest({ parent: root, isolatedEntry: development.stage });
  dev = await separate.launch();
  const before = await ready(dev, "Orbit Dev");
  await before.page.evaluate(() => {
    window.dailyBuildProbe = true;
  });
  assert.ok(before.prefs.pause);

  const output = await buildDaily();
  assert.notEqual(output.stage, development.stage);
  const test = desktopTest({ parent: root, executablePath: output.executable });
  assert.notEqual(test.profile, separate.profile);
  let launches = 0;
  await startDaily(
    output,
    async (current) => {
      assert.equal(current, output);
      assert.ok(existsSync(output.executable));
      if (++launches === 1) {
        daily = await test.launch();
        const first = await ready(daily, "Orbit");
        assert.ok(!first.prefs.pause && first.prefs.alerts);
        await first.page.evaluate(() => window.hub.call({ op: "pref", data: { alerts: false } }));
        await test.secondLaunch(daily);
        return test.secondLaunch(daily, true);
      }
      assert.equal(launches, 2);
      daily = await test.launch();
      const next = await ready(daily, "Orbit");
      assert.equal(next.prefs.alerts, false);
      await daily.close();
      daily = undefined;
      return 0;
    },
    async () => {
      await daily.close();
      daily = undefined;
      return true;
    },
  );
  assert.equal(launches, 2);
  assert.equal(existsSync(output.stage), false);
  const after = await ready(dev, "Orbit Dev");
  assert.equal(after.pid, before.pid);
  assert.equal(after.engine, before.engine);
  assert.ok(await after.page.evaluate(() => window.dailyBuildProbe));
  assert.deepEqual(after.prefs, before.prefs);
  console.log(
    "通过 · 独立打包、旧锁识别、同包重试、日用偏好保留、开发进程与页面未重启、临时产物清理",
  );
} finally {
  await daily?.close();
  await dev?.close();
  rmSync(root, { recursive: true, force: true });
}
