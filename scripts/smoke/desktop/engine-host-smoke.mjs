import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";
import { acquireEngineLease } from "../../../apps/engine/src/data/engine-lease.ts";
import protocol from "../../../packages/protocol/src/index.ts";

const desktop = desktopTest(),
  file = join(desktop.profile, "hub.sqlite");
const errors = [],
  reads = [],
  token = randomUUID();
let app,
  page,
  sends = 0;
const server = createServer(async (req, res) => {
  for await (const _ of req) {
  }
  const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST" && pathname === "/v1/chat/completions") {
    sends++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"中断前的首段"}}]}\n\n');
    return;
  }
  if (req.method === "GET" && req.headers["private-token"] === token) {
    res.setHeader("content-type", "application/json");
    if (pathname === "/api/v4/user")
      return res.end('{"id":8,"username":"temporary"}');
    if (pathname === "/api/v4/merge_requests") {
      res.setHeader("x-next-page", "");
      if (searchParams.get("per_page") === "1") return res.end("[]");
      reads.push(res);
      return;
    }
  }
  res.writeHead(404).end();
});

/** 仅经主窗口受限桥操作业务。 */
function call(command) {
  return page.evaluate((c) => window.hub.call(c), command);
}
/** 真实任务的完成信号来自服务或进程，不用固定等待时间代替断言。 */
async function until(what, fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(100);
  }
  throw Error("未观察到" + what);
}
/** 重开窗口也必须符合自动化的隐藏和尺寸约束。 */
async function windowReady() {
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message));
  assert.ok(
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.setSize(920, 640);
      return !w.isVisible() && !w.isFocused();
    }),
  );
  await page.locator("h1").waitFor();
  await call({ op: "state" });
}
/** 后台状态和任务列表的 IPC 请求互相独立。 */
function status() {
  return call({ op: "engineStatus" });
}
/** 仅在本次独立 userData 进程内核对 PID、名称、类型和单实例条件，再给本次测试引擎发信号。 */
async function signal(pid, mode) {
  await app.evaluate(
    ({ app }, { pid, mode, root }) => {
      const engines = app
        .getAppMetrics()
        .filter((m) => m.name === "Orbit Engine" && m.type === "Utility");
      if (
        app.getPath("userData") !== root ||
        engines.length !== 1 ||
        engines[0].pid !== pid ||
        !Number.isInteger(pid) ||
        pid <= 1 ||
        pid === process.pid ||
        !["SIGSTOP", "SIGCONT", "SIGKILL"].includes(mode)
      )
        throw Error("未确认隔离引擎身份，拒绝发信号");
      process.kill(pid, mode);
    },
    { pid, mode, root: desktop.profile },
  );
}
/** 第二个真实 utilityProcess 只能尝试本次测试库，一旦出现意外就主动停掉它。 */
async function duplicate() {
  return app.evaluate(
    ({ app, utilityProcess }, file) =>
      new Promise((resolve, reject) => {
        if (file !== app.getPath("userData") + "/hub.sqlite")
          return reject(Error("拒绝使用非测试路径"));
        const child = utilityProcess.fork(
          app.getAppPath() + "/out/main/engine.cjs",
          [],
          { serviceName: "Orbit test duplicate" },
        );
        const wait = setTimeout(() => {
          child.kill();
          reject(Error("重复进程未退出"));
        }, 8500);
        child.on("message", (m) => {
          if (m.kind === "ready") child.postMessage({ kind: "stop" });
          if (m.kind === "stopped") child.postMessage({ kind: "exit" });
        });
        child.once("exit", (code) => {
          clearTimeout(wait);
          resolve(code);
        });
        child.postMessage({ kind: "init", file, version: app.getVersion() });
      }),
    file,
  );
}
/** 核对实际渲染后的行和完整身份，最小窗口不可溢出。 */
async function overview() {
  await page.getByRole("button", { name: /查看任务概览/ }).click();
  const card = page.getByRole("region", { name: "后台任务引擎" });
  await card.waitFor();
  assert.ok(await card.evaluate((e) => e.scrollWidth <= e.clientWidth + 1 &&
    e.querySelector(".engine-head").getBoundingClientRect().bottom <= e.querySelector("details").getBoundingClientRect().top));
  return card;
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = "http://127.0.0.1:" + server.address().port;
  app = await desktop.launch();
  await windowReady();
  await call({ op: "pref", data: { alerts: false, hint: true } });
  const conn = await call({
    op: "addService",
    data: { name: "回环查询", host, s: 0, token },
  });
  const props = {
    ...protocol.defaults,
    conn: conn.id,
    freq: 1,
    notify: false,
    at: String((new Date().getHours() + 2) % 24).padStart(2, "0") + ":00",
  };
  const id = await call({ op: "save", data: { ...props, name: "关窗后调度" } });
  const later = await call({
    op: "save",
    data: { ...props, name: "退出后不得调度" },
  });
  const providerId = await call({
    op: "chatSaveProvider",
    data: {
      name: "回环模型",
      host: host + "/v1",
      models: ["demo"],
      protocol: "chat",
      enabled: true,
    },
  });
  await app.close();
  app = undefined;
  // 只在测试引擎完全退出后，用独立测试数据设置两个到期时点，调度、读写、时间和请求均为真实路径。
  const db = new Store(file);
  const due = Date.now() + 6400,
    afterQuit = due + 39000;
  db.putTask({ ...db.task(id), due });
  db.putTask({ ...db.task(later), due: afterQuit });
  db.close();
  app = await desktop.launch();
  await windowReady();
  const first = await status(),
    owner = first.current;
  assert.equal(first.state, "正常");
  assert.equal(first.pid, app.process().pid);
  const thread = await call({
    op: "chatSend",
    choice: {
      providerId,
      host: host + "/v1",
      protocol: "chat",
      model: "demo",
      mode: "chat",
      effort: "auto",
    },
    input: { text: "不向状态区复制原文", files: [] },
  });
  await until("流式首段", async () =>
    (await call({ op: "chatRead", id: thread })).turns
      .at(-1)
      ?.reply.includes("中断前的首段"),
  );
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
  assert.equal(reads.length, 0);
  await until("关闭窗口后按时启动", () => reads.length, 14500);
  assert.ok(Date.now() >= due);
  await app.evaluate(({ app }) => app.emit("activate"));
  await windowReady();
  await page.reload();
  await page.locator("h1").waitFor();
  const work = await until("两项运行身份", async () => {
    const s = await status();
    return s.current.work.length === 2 && s;
  });
  assert.equal(work.current.instance, owner.instance);
  assert.equal(work.current.pid, owner.pid);
  assert.equal(work.main, first.main);
  assert.doesNotMatch(
    JSON.stringify(work),
    /不向状态区复制原文|中断前的首段|127\.0\.0\.1|private-token/,
  );
  const task = work.current.work.find((x) => x.kind === "监控");
  assert.equal(task.target, id);
  assert.equal(await call({ op: "run", id }), task.id);
  let card = await overview();
  await card.getByText(/关窗后调度/).waitFor();
  await card.getByText("查看原对话", { exact: true }).waitFor();
  await card.locator("summary").first().click();
  await card.getByText(new RegExp(owner.instance)).waitFor();
  if (process.argv.includes("--capture"))
    await page.screenshot({ path: "test-results/engine-owner.png" });
  assert.equal(reads.length, 1);
  reads[0].end("[]");
  await until("定时执行成功", async () =>
    (await call({ op: "state" })).logs.some(
      (x) => x.id === task.id && x.result === "成功" && x.way === "定时",
    ),
  );
  console.log(
    "通过 · 关窗调度、重开与重载保留对话和监控归属，手动触发复用同一运行",
  );
  assert.equal(await duplicate(), protocol.engineWriterExit);
  assert.equal((await status()).current.instance, owner.instance);
  await signal(owner.pid, "SIGSTOP");
  try {
    await card.getByText(/后台引擎 · 心跳延迟/).waitFor({ timeout: 22000 });
    const late = await status();
    assert.equal(late.current.pid, owner.pid);
    assert.equal(late.previous, undefined);
    assert.equal(await duplicate(), protocol.engineWriterExit);
    await page.reload();
    await page
      .locator(".orbit-start .engine-status")
      .getByText(/心跳延迟/)
      .first()
      .waitFor();
    assert.equal((await status()).current.instance, owner.instance);
    assert.equal(sends, 1);
    assert.equal(reads.length, 1);
  } finally {
    await signal(owner.pid, "SIGCONT");
  }
  await page.locator("h1").waitFor();
  assert.equal((await status()).current.instance, owner.instance);
  await until(
    "同一进程恢复心跳",
    async () => (await status()).state === "正常",
  );
  assert.equal(
    (await call({ op: "state" })).logs.filter((x) => x.task === id).length,
    1,
  );
  console.log(
    "通过 · 两次同库写入者被拒绝、缺失三个心跳只告警、渲染重载仍可核对、原代际恢复",
  );
  const running = await call({ op: "run", id });
  await until(
    "再次执行已采样",
    async () =>
      reads.length === 2 &&
      (await status()).current.work.some((x) => x.id === running),
  );
  // 消息到达首段后真实异常退出，必须能立即重新取得锁，不能残留非空日志。
  await signal(owner.pid, "SIGKILL");
  const restored = await until("引擎重启并清点中断", async () => {
    const s = await status();
    return s.state === "正常" && s.current.instance !== owner.instance && s;
  });
  assert.equal(restored.main, first.main);
  assert.equal(restored.previous.instance, owner.instance);
  assert.equal(restored.previous.work.length, 2);
  assert.ok(
    restored.recovered.some(
      (x) => x.kind === "监控" && x.id === running && x.stage === "已中断",
    ),
  );
  assert.ok(
    restored.recovered.some(
      (x) =>
        x.kind === "对话" &&
        x.target === thread &&
        x.stage === "已送达，答复未完整",
    ),
  );
  assert.equal(
    (await call({ op: "state" })).logs.filter((x) => x.task === id).length,
    2,
  );
  assert.equal(sends, 1);
  assert.equal(reads.length, 2);
  card = await overview();
  await card.getByText("已送达，答复未完整", { exact: true }).waitFor();
  await card.locator(".engine-history summary").click();
  await card.getByText(new RegExp(owner.instance)).waitFor();
  if (process.argv.includes("--capture"))
    await page.screenshot({ path: "test-results/engine-recovery.png" });
  await card.getByRole("button", { name: "查看原对话" }).first().click();
  await page.getByText("中断前的首段", { exact: true }).waitFor();
  console.log(
    "通过 · 引擎真实退出后新代际接管，回执定位原对话，未重复外发或重跑",
  );
  const final = await call({ op: "run", id });
  await until("退出前正在处理", () => reads.length === 3);
  assert.ok(Date.now() < afterQuit);
  await app.close();
  app = undefined;
  acquireEngineLease(file).close();
  assert.ok(Date.now() < afterQuit);
  await delay(afterQuit - Date.now() + 5500);
  const audit = new DatabaseSync(file, { readOnly: true });
  try {
    const runs = audit
      .prepare("SELECT data FROM runs")
      .all()
      .map((r) => JSON.parse(r.data));
    assert.equal(runs.length, 3);
    assert.equal(runs.find((x) => x.id === final)?.result, "已中断");
    assert.ok(runs.every((x) => x.task === id));
  } finally {
    audit.close();
  }
  assert.equal(sends, 1);
  assert.equal(reads.length, 3);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 显式退出在途写回中断，释放写入锁，跨过下一次到期和轮询周期无额外调度",
  );
} finally {
  if (app) await app.close().catch(() => {});
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, { force: true, recursive: true });
}
