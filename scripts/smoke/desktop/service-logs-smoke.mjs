import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { once } from "node:events";
import { createServer } from "node:net";
import fs from "node:fs";
import { dirname, delimiter, join } from "node:path";
import assert from "node:assert/strict";
import { desktopTest } from "../../desktop-test.mjs";
const { Store } = createRequire(import.meta.url)(
  "../../../apps/engine/src/store.ts",
);
const sample = desktopTest();
const home = sample.profile;
process.env.HOME = home;
process.env.CODEX_HOME = join(home, "codex");
process.env.PATH = dirname(process.execPath) + delimiter + process.env.PATH;
process.env.npm_config_offline = "true";
process.env.npm_config_cache = join(home, "npm-cache");
let app;
/** 隔离的两个项目使用同一脚本名与不同目录、端口和实际刷新内容。 */
async function prepare(db, name) {
  const path = join(home, name),
    id = randomUUID();
  fs.mkdirSync(path);
  fs.writeFileSync(
    join(path, "package.json"),
    JSON.stringify({
      name,
      version: "1.0.0",
      scripts: { dev: "node dev.cjs" },
    }),
  );
  fs.writeFileSync(
    join(path, "dev.cjs"),
    [
      "const name=" + JSON.stringify(name) + ";",
      'const srv=require("node:http").createServer((req,res)=>res.end(name));',
      'srv.listen(Number(process.env.PORT),"127.0.0.1",()=>{',
      'for(let i=0;i<110;i++)console.log(name+" 行 "+i);',
      'console.error("password=never-print");',
      'let i=0; setInterval(()=>console.log(name+" LIVE "+(++i)),400);});',
    ].join("\n"),
  );
  db.putRecord("repo", id, {
    id,
    name,
    path,
    time: 1,
    branch: "demo",
    upstream: "",
    sha: "",
    files: [],
    submodules: [],
  });
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  const spec = {
    id: randomUUID(),
    repo: id,
    port,
    script: "dev",
    manager: "npm",
  };
  db.putRecord("service", spec.id, spec);
  return {
    name,
    port,
    release: () => new Promise((resolve) => reserve.close(resolve)),
    spec,
    title: name + " · " + port,
  };
}
try {
  const db = new Store(join(home, "hub.sqlite"));
  const a = await prepare(db, "orbit-web"),
    b = await prepare(db, "orbit-build");
  db.close();
  await Promise.all([a.release(), b.release()]);
  app = await sample.launch();
  const page = await app.firstWindow(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(8500);
  await app.evaluate(({ BrowserWindow, dialog, ipcMain }, root) => {
    BrowserWindow.getAllWindows()[0].setSize(1250, 865);
    globalThis.terminalRequests = 0;
    const handler = ipcMain._invokeHandlers.get("hub:call");
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", (e, m) => {
      if (m.op === "terminalRun") globalThis.terminalRequests++;
      return handler(e, m);
    });
    dialog.showMessageBox = async (_w, o) => ({
      response:
        o.message === "启动本地服务？" &&
        o.detail.startsWith(root) &&
        o.detail.includes("npm run dev")
          ? 1
          : 0,
    });
  }, home);
  /** 通过现有用户界面启动和停止服务。 */
  const btn = (name, scope = page) =>
    scope.getByRole("button", { name, exact: true });
  /** 按服务名称定位对应进程，避免分屏后依赖顺序。 */
  const row = (x) => page.locator(".dev-row").filter({ hasText: x.name });
  /** 在指定服务的只读区核对日志是否串行显示。 */
  const pane = (x) => page.getByRole("region", { name: x.title + " 只读输出" });
  /** 以引擎返回的全部服务状态核对进程生命周期。 */
  const statuses = () =>
    page.evaluate(() => window.hub.call({ op: "serviceStatus" }));
  await btn("自动化").click();
  await btn("本地服务").click();
  for (const x of [a, b]) {
    await btn("启动服务", row(x)).click();
    await btn("运行日志", row(x)).click();
    await pane(x).getByText(/LIVE/).first().waitFor();
    assert.equal(
      await (await fetch("http://127.0.0.1:" + x.port)).text(),
      x.name,
    );
  }
  await btn("并排查看 " + a.title).click();
  const divider = page.getByRole("separator", { name: "调整日志分屏" });
  await divider.press("ArrowRight");
  assert.equal(await divider.getAttribute("aria-valuenow"), "55");
  const rect = await divider.boundingBox();
  await page.mouse.move(rect.x + 5, rect.y + 5);
  await page.mouse.down();
  await page.mouse.move(rect.x - 50, rect.y + 5, { steps: 5 });
  await page.mouse.up();
  assert(Number(await divider.getAttribute("aria-valuenow")) < 55);
  const before = await statuses();
  assert.equal(before.length, 2);
  assert.notEqual(before[0].instance, before[1].instance);
  for (const state of before) {
    assert.equal(state.lines.length, 100);
    assert.doesNotMatch(JSON.stringify(state), /never-print/);
    assert(state.total > 100);
  }
  await page.getByLabel("搜索 " + a.title).fill("live");
  await pane(a).locator("mark").first().waitFor();
  assert.doesNotMatch(await pane(a).innerText(), /orbit-build|行 109/);
  assert.doesNotMatch(await pane(b).innerText(), /orbit-web/);
  await page
    .locator(".service-logs")
    .screenshot({ path: "test-results/services-wide.png", scale: "css" });
  console.log(
    "窄窗口实际尺寸",
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setSize(840, 680);
      return win.getSize();
    }),
  );
  await page.emulateMedia({ colorScheme: "dark" });
  console.log(
    "可用宽度",
    await page.locator(".service-log-grid").evaluate((e) => e.clientWidth),
  );
  await page
    .locator('.service-divider[aria-orientation="horizontal"]')
    .waitFor();
  await divider.press("ArrowUp");
  await divider.press("Enter");
  assert.equal(await divider.getAttribute("aria-valuenow"), "50");
  await page
    .locator(".service-logs")
    .screenshot({ path: "test-results/services-stack.png", scale: "css" });
  await page.locator(".service-log-grid").scrollIntoViewIfNeeded();
  const boxes = await page
    .locator(".service-output:visible")
    .evaluateAll((rows) =>
      rows.map((e) => {
        const { top, bottom } = e.getBoundingClientRect();
        return {
          visible: top >= 0 && bottom <= window.innerHeight + 1,
          top,
          bottom,
          windowHeight: window.innerHeight,
          lines: e.querySelector(".service-lines").clientHeight,
        };
      }),
    );
  assert.equal(boxes.length, 2);
  assert(
    boxes.every((x) => x.visible && x.lines >= 50),
    JSON.stringify(boxes),
  );
  assert.equal(await btn("跟随中").count(), 2);
  await pane(b).locator(".service-lines").press("Home");
  await btn("回到底部", pane(b)).click();
  await btn("跟随中", pane(b)).waitFor();
  await btn("关闭日志 " + b.title).click();
  assert.equal(await pane(b).count(), 0);
  assert.equal(await page.getByLabel("搜索 " + a.title).inputValue(), "live");
  for (const x of [a, b])
    assert.equal(
      await (await fetch("http://127.0.0.1:" + x.port)).text(),
      x.name,
    );
  await btn("运行日志", row(b)).click();
  await btn("停止实例", row(a)).click();
  await btn("启动服务", row(a)).click();
  await btn("运行日志", row(a)).click();
  await pane(a).getByText(/LIVE/).first().waitFor();
  const now = await statuses();
  assert.notEqual(
    now.find((s) => s.id === a.spec.id).instance,
    before.find((s) => s.id === a.spec.id).instance,
  );
  assert.equal(
    now.find((s) => s.id === b.spec.id).instance,
    before.find((s) => s.id === b.spec.id).instance,
  );
  assert.equal(await page.getByLabel("搜索 " + a.title).inputValue(), "");
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("orbit:open-terminal", {
        detail: { repo: "other", command: "echo injected" },
      }),
    ),
  );
  assert.equal(await page.getByLabel("终端命令").inputValue(), "");
  assert.equal(await page.getByLabel("运行目录").inputValue(), "");
  assert.equal(await app.evaluate(() => globalThis.terminalRequests), 0);
  await page.getByLabel("终端命令").fill("echo test");
  await btn("核对并执行").click();
  await page
    .getByText(/已取消执行/)
    .first()
    .waitFor();
  await page.keyboard.press("Escape");
  for (const x of [a, b]) await btn("停止实例", row(x)).click();
  await page.waitForFunction(async () =>
    (await window.hub.call({ op: "serviceStatus" })).every(
      (s) => s.state === "已停止",
    ),
  );
  await page.evaluate((data) => window.hub.call({ op: "serviceSave", data }), {
    ...a.spec,
    repo: b.spec.repo,
  });
  assert.deepEqual(
    (await statuses()).map((x) => x.id),
    [b.spec.id],
  );
  assert.deepEqual(errors, []);
  await app.close();
  app = await sample.launch();
  const next = await app.firstWindow();
  await next.locator("h1").waitFor();
  assert.deepEqual(
    await next.evaluate(() => window.hub.call({ op: "serviceStatus" })),
    [],
  );
  console.log(
    "✓ 双项目真实回环服务、独立搜索、拖动/键盘及窄屏、关闭与重启、终端事件隔离、配置改绑与重启清空",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  fs.rmSync(home, { recursive: true, force: true });
}
