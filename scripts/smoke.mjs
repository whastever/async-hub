import { _electron as electron } from "playwright";
import { createServer } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

// 每次测试独立的本地证书、数据库和随机令牌，绝不修改系统信任和用户实际配置。
const dir = mkdtempSync(join(tmpdir(), "hub-e2e-"));
const key = join(dir, "key.pem"),
  cert = join(dir, "ca.pem"),
  cfg = join(dir, "test.cnf");
const profile = join(dir, "profile"),
  token = randomUUID();
writeFileSync(
  cfg,
  "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\n",
);
execFileSync(
  "openssl",
  [
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-x509",
    "-days",
    "1",
    "-config",
    cfg,
    "-keyout",
    key,
    "-out",
    cert,
  ],
  { stdio: "pipe" },
);
mkdirSync("test-results", { recursive: true });
const executablePath = process.env.HUB_APP;
// 重签名的测试包可独立验证其余流程，不访问系统钥匙串。仅测试驱动持有临时密钥。
const isolatedVault = process.env.HUB_TEST_VAULT === "isolated";
const testKey = randomUUID();
const requests = [],
  errors = [];
// 仅挂起隔离服务的特定一页，确保中断发生在引擎尚未提交快照时。
let holdSecondPage = false,
  blocked = false;
let second = false,
  partial = false,
  host;
/** 测试服务只接受指定的 GET 路径和随机令牌，按阶段模拟新增、更新与第二页故障。 */
function handler(req, res) {
  const u = new URL(req.url, host);
  const end = u.pathname;
  const zen = end.startsWith("/api.php/");
  requests.push([req.method, end]);
  res.setHeader("Content-Type", "application/json");
  if (
    req.method !== "GET" ||
    req.headers[zen ? "token" : "private-token"] !== token
  ) {
    res.writeHead(401);
    res.end("{}");
    return;
  }
  const page = Number(u.searchParams.get("page") || 1);
  const product = { id: 2, name: "示例项目" };
  let data;
  if (end === "/api/v4/user") data = { id: 8, username: "demo" };
  else if (end === "/api/v4/merge_requests") {
    if (page === 2 && holdSecondPage) {
      blocked = true;
      return;
    }
    if (page === 2 && partial) {
      res.writeHead(403);
      res.end("{}");
      return;
    }
    if (u.searchParams.get("reviewer_id") !== "8") {
      res.writeHead(400);
      res.end("{}");
      return;
    }
    const multi = second && u.searchParams.get("per_page") !== "1";
    res.setHeader("X-Next-Page", multi && page === 1 ? "2" : "");
    data = [
      {
        project_id: 1,
        iid: page,
        title: page === 1 ? "更新文档目录" : "新增列表筛选",
        web_url: host + "/demo/docs/-/merge_requests/" + page,
        updated_at: "2026-01-04",
        source_branch: "feature",
        target_branch: "main",
        author: { name: "Demo" },
        draft: false,
        sha: second ? "bbb" : "aaa",
        state: "opened",
      },
    ];
  } else if (end === "/api.php/v1/user")
    data = { profile: { id: "3", account: "demo" } };
  else if (end === "/api.php/v1/products")
    data = { page, limit: 1, total: 1, products: [product] };
  else if (end === "/api.php/v1/products/2/bugs")
    data = {
      page,
      limit: 1,
      total: 1,
      bugs: [
        {
          id: 7,
          title: "窗口缩小时标签换行",
          assignedTo: { account: "demo" },
          story: 42,
          status: second ? "active" : "resolved",
          pri: 2,
        },
      ],
    };
  else {
    res.writeHead(404);
    res.end("{}");
    return;
  }
  res.end(JSON.stringify(data));
}
const server = createServer(
  { key: readFileSync(key), cert: readFileSync(cert) },
  handler,
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
host = "https://127.0.0.1:" + server.address().port;
const args = [
  ...(executablePath ? [] : [resolve(".")]),
  "--user-data-dir=" + profile,
];
const env = { ...process.env, NODE_EXTRA_CA_CERTS: cert };
delete env.ELECTRON_RUN_AS_NODE;
let app, page;
/** 启动真实 Electron，并在任何写操作前核验数据目录。 */
async function launch(login = false) {
  app = await electron.launch({
    args: login ? [...args, "--login-start"] : args,
    env,
    executablePath,
    timeout: 25000,
  });
  const info = await app.evaluate(({ app }) => ({
    dir: app.getPath("userData"),
    pack: app.isPackaged,
  }));
  assert.equal(realpathSync(info.dir), realpathSync(profile));
  assert.equal(info.pack, Boolean(executablePath));
  if (isolatedVault) {
    await app.evaluate(({ safeStorage }, password) => {
      const crypto = process.getBuiltinModule("node:crypto");
      const key = crypto.createHash("sha256").update(password).digest();
      // 只替换本次 Playwright 启动的临时进程中的凭据服务，不修改分发的程序。
      Object.defineProperties(safeStorage, {
        isAsyncEncryptionAvailable: { value: async () => true },
        encryptStringAsync: {
          value: async (value) => {
            const iv = crypto.randomBytes(12),
              cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
            const data = Buffer.concat([
              cipher.update(value, "utf8"),
              cipher.final(),
            ]);
            return Buffer.concat([iv, cipher.getAuthTag(), data]);
          },
        },
        decryptStringAsync: {
          value: async (blob) => {
            const cipher = crypto.createDecipheriv(
              "aes-256-gcm",
              key,
              blob.subarray(0, 12),
            );
            cipher.setAuthTag(blob.subarray(12, 28));
            return {
              result: Buffer.concat([
                cipher.update(blob.subarray(28)),
                cipher.final(),
              ]).toString("utf8"),
            };
          },
        },
      });
    }, testKey);
    console.log("测试替身 · 临时凭据服务");
  }
  if (login) {
    for (let i = 0; i < 100 && !(await engines()).length; i++) await sleep(50);
    assert.equal((await engines()).length, 1);
    // 先等到引擎打开临时数据库，再检查登录时没有弹出窗口。
    for (let i = 0; i < 80 && !existsSync(join(profile, "hub.sqlite-wal")); i++)
      await sleep(50);
    assert.ok(existsSync(join(profile, "hub.sqlite-wal")));
    assert.equal(
      await app.evaluate(
        ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
      ),
      0,
    );
    await secondLaunch();
  }
  await ready(await app.firstWindow({ timeout: 18000 }));
  assert.equal((await engines()).length, 1);
  console.log("已启动", info.pack ? "安装包" : "开发构建");
}
/** 只定位当前隔离应用的任务子进程，排除其他应用及网络服务。 */
async function engines() {
  return app.evaluate(({ app }) =>
    app
      .getAppMetrics()
      .filter((m) => m.type === "Utility" && m.name === "Async Hub Engine")
      .map((m) => m.pid),
  );
}
/** 第二次启动应立即退出，并让已有托盘实例显示主窗口。 */
async function secondLaunch() {
  const child = spawn(app.process().spawnfile, args, { env, stdio: "ignore" });
  const [code] = await once(child, "exit", {
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(code, 0);
  assert.equal(
    await app.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
    ),
    1,
  );
}
/** 在翻页时中止本次测试的专属引擎，验证重启和补查都不会破坏已完成的结果。 */
async function recovery(task) {
  await call("pref", { data: { alerts: false } });
  partial = false;
  const previous = await call("list", { id: task.id });
  const before = await call("state");
  const [old] = await engines();
  assert.ok(old > 0);
  holdSecondPage = true;
  const run = await call("run", { id: task.id });
  for (let i = 0; i < 100 && !blocked; i++) await sleep(50);
  assert.ok(blocked, "第二页应已被测试服务拦住");
  assert.deepEqual(await engines(), [old]);
  process.kill(old, "SIGTERM");
  holdSecondPage = false;
  for (let i = 0; i < 160; i++) {
    const current = await engines();
    if (
      current.length === 1 &&
      current[0] !== old &&
      (await call("state").catch(() => null))
    )
      break;
    await sleep(50);
  }
  const after = await engines();
  assert.equal(after.length, 1);
  assert.notEqual(after[0], old);
  const restored = await call("state");
  assert.equal(restored.logs.find((x) => x.id === run)?.result, "已中断");
  assert.deepEqual(await call("list", { id: task.id }), previous);
  assert.equal(restored.items.length, before.items.length);
  // 只在临时库构造已错过的定点计划，不调整系统时钟或写入真实业务数据。
  const db = new DatabaseSync(join(profile, "hub.sqlite"));
  const due = Math.floor(Date.now() / 60000) * 60000 - 75 * 60000;
  try {
    const row = db.prepare("SELECT data FROM tasks WHERE id=?").get(task.id);
    const missed = new Date(due);
    const at = [missed.getHours(), missed.getMinutes()]
      .map((n) => String(n).padStart(2, "0"))
      .join(":");
    const updated = { ...JSON.parse(row.data), on: true, freq: 1, at, due };
    db.prepare("UPDATE tasks SET data=? WHERE id=?").run(
      JSON.stringify(updated),
      task.id,
    );
  } finally {
    db.close();
  }
  await app.evaluate(({ powerMonitor }) => {
    powerMonitor.emit("resume");
    powerMonitor.emit("resume");
  });
  const next = await until((s) =>
    s.logs.some(
      (x) => x.task === task.id && x.plan === due && x.result === "成功",
    ),
  );
  assert.equal(next.logs.length, restored.logs.length + 1);
  assert.equal(
    next.logs.filter((x) => x.plan === due && x.way === "补查").length,
    1,
  );
  assert.equal(next.tasks.find((t) => t.id === task.id).error, undefined);
  assert.deepEqual(await call("list", { id: task.id }), previous);
  console.log("模拟登录启动、进程中断、保留快照、恢复补查和重复事件合并通过");
}
/** 收集页面异常，等待真正可交互的工作台。 */
async function ready(w) {
  page = w;
  page.setDefaultTimeout(7000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error")
      console.error(m.text().replaceAll(token, "***").slice(0, 280));
  });
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
}
/** 测试和窗口只使用相同的受限业务桥。 */
async function call(op, data = {}) {
  return page.evaluate((m) => window.hub.call(m), { op, ...data });
}
/** 等待执行结束，避免依赖固定的网络耗时。 */
async function until(fn) {
  for (let i = 0; i < 100; i++) {
    const s = await call("state");
    if (fn(s)) return s;
    await sleep(80);
  }
  throw Error("执行未按时完成");
}
/** 按可访问名称触发按钮，覆盖实际焦点和按键处理。 */
async function click(name, scope = page) {
  await scope.getByRole("button", { name, exact: true }).first().press("Enter");
}
/** 写入仅用于测试的连接，验证系统加密、账号识别及弹窗状态。 */
async function connect(zen) {
  if (zen) await page.getByTitle("集成服务").click();
  await click("添加连接");
  const dlg = page.getByRole("dialog").last();
  if (zen) await click("禅道", dlg);
  await dlg.getByLabel("连接名称").fill(zen ? "项目管理" : "代码托管");
  await dlg.getByLabel("服务根地址").fill(host);
  await dlg.getByLabel("访问令牌").fill(token);
  await click("测试连接", dlg);
  await dlg.getByText(/已验证读取权限/).waitFor();
  await click("保存连接", dlg);
  await dlg.waitFor({ state: "hidden" });
  console.log("完成服务验证和加密保存", zen ? "ZenTao" : "GitLab");
}
/** 使用四步向导试查并保存，再发起首次正式执行。 */
async function wizard(zen) {
  await page.getByTitle("任务管理").click();
  await click("新建任务");
  const dlg = page.getByRole("dialog").last();
  if (zen) await dlg.getByRole("button", { name: /禅道 Bug/ }).click();
  await dlg.getByLabel("任务名称").fill(zen ? "我的缺陷" : "我的审核");
  for (let i = 0; i < 2; i++) await click("下一步", dlg);
  await click("仅手动", dlg);
  await click("下一步", dlg);
  await click("试查", dlg);
  await dlg.getByText(/匹配 1 条/).waitFor();
  assert.equal((await call("state")).logs.length, zen ? 1 : 0);
  await click("保存任务", dlg);
  await click("立即执行", page.getByRole("dialog", { name: "任务详情" }));
  const s = await until(
    (s) => s.logs.length === (zen ? 2 : 1) && s.logs.every((r) => r.end),
  );
  assert.ok(s.logs.every((r) => r.result === "成功"));
  assert.equal(s.items.length, 0);
  console.log("完成首次检查，基准静默", zen ? "ZenTao" : "GitLab");
}

try {
  await launch();
  const perm = await call("permission");
  console.log("通知授权", perm.permission);
  if (process.platform === "darwin")
    assert.ok(
      ["尚未询问", "已拒绝", "已允许", "静默允许"].includes(perm.permission),
    );
  assert.equal(perm.boot, false);
  assert.ok(perm.encrypted, "凭据保护不可用");
  // 测试进程中捕获真实托盘菜单，保留菜单原有行为；不持久化任何应用调试开关。
  await app.evaluate(({ Tray }) => {
    const original = Tray.prototype.setContextMenu;
    /** 记录最近一份托盘菜单以便验证其各项动作。 */
    Tray.prototype.setContextMenu = function (menu) {
      globalThis.testMenu = menu;
      return original.call(this, menu);
    };
  });
  await call("pref", { data: { hint: true, alerts: false } });
  await page.screenshot({
    animations: "disabled",
    scale: "css",
    path: "test-results/start.png",
  });
  await connect(false);
  await connect(true);
  await wizard(false);
  await wizard(true);
  second = true;
  assert.equal(await call("all"), 2);
  const state = await until(
    (s) => s.logs.length === 4 && s.logs.every((r) => r.end),
  );
  assert.deepEqual(
    state.items.map((x) => x.type).sort(),
    ["重新激活", "新增审核", "新提交"].sort(),
  );
  assert.equal(state.logs.filter((r) => r.delivery === "静音").length, 2);
  const git = state.tasks.find((t) => !t.s);
  await page.getByTitle("工作台", { exact: true }).click();
  await page.locator(".change").first().waitFor();
  await page.locator(".toast").waitFor({ state: "hidden" });
  await page.screenshot({
    animations: "disabled",
    scale: "css",
    path: "test-results/changes.png",
  });
  await page.locator(".change").first().click();
  await click("本次执行记录");
  await page.getByRole("dialog", { name: "执行详情" }).waitFor();
  await click("关闭", page.getByRole("dialog"));
  await until((s) => s.items.filter((x) => !x.read).length === 2);
  await page.getByTitle("设置", { exact: true }).click();
  await click("深色");
  await page.locator("html[data-theme=dark]").waitFor();
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+k" : "Control+k",
  );
  await page.getByRole("dialog", { name: "搜索" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByTitle("工作台", { exact: true }).click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1024, 720),
  );
  await page.waitForFunction(() => window.innerWidth === 1024);
  assert.ok(
    await page.locator("main").evaluate((e) => e.scrollWidth <= e.clientWidth),
  );
  await page.locator(".toast").waitFor({ state: "hidden" });
  await page.screenshot({
    animations: "disabled",
    scale: "css",
    path: "test-results/dark.png",
  });
  const before = await call("list", { id: git.id });
  partial = true;
  const failed = await call("run", { id: git.id });
  const failure = await until((s) =>
    s.logs.some((r) => r.id === failed && r.end),
  );
  const last = failure.logs.find((r) => r.id === failed);
  assert.equal(last.result, "失败");
  assert.equal(last.pages, 1);
  assert.equal(last.tries, 0);
  assert.deepEqual(await call("list", { id: git.id }), before);
  assert.equal(failure.items.length, 3);
  partial = false;
  const retry = await call("run", { id: git.id, retry: failed });
  await until((s) =>
    s.logs.some(
      (r) => r.id === retry && r.retry === failed && r.result === "成功",
    ),
  );
  const backup = await call("export");
  assert.ok(!JSON.stringify([backup, state]).includes(token));
  assert.ok(
    !JSON.stringify(backup).match(
      /cipher|updated_at|\.sqlite|令牌|sha"|执行中/,
    ),
  );
  assert.equal((await call("import", { data: backup, commit: false })).skip, 2);
  await page.getByTitle("设置", { exact: true }).click();
  const config = join(dir, "settings.json");
  await app.evaluate(({ session }, path) => {
    session.defaultSession.once("will-download", (_, item) =>
      item.setSavePath(path),
    );
  }, config);
  await click("导出");
  await click("导出 JSON");
  for (let i = 0; i < 80 && !existsSync(config); i++) await sleep(50);
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), backup);
  await page.locator("input[type=file]").setInputFiles(config);
  await page.getByText(/跳过 2 个重名任务/).waitFor();
  await click("取消", page.getByRole("dialog"));
  await click("跟随系统");
  await page.locator("html[data-theme=auto]").waitFor();
  await click("浅色");
  await page.locator("html[data-theme=light]").waitFor();
  await click("深色");
  await page.locator("html[data-theme=dark]").waitFor();
  await page.getByTitle("任务管理").click();
  await page.getByRole("switch", { name: "启用 我的审核" }).click();
  await until((s) => !s.tasks.find((t) => t.id === git.id).on);
  await click("暂停调度");
  await until((s) => s.prefs.pause);
  await click("恢复调度");
  const restored = await until((s) => !s.prefs.pause);
  assert.equal(restored.tasks.filter((t) => t.on).length, 1);
  await page.getByTitle("工作台", { exact: true }).click();
  console.log("检查变化、只读历史、主题、部分分页失败、关联重试和脱敏备份通过");
  const proc = app.process();
  const windowsClosed = page.waitForEvent("close");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].close(),
  );
  await windowsClosed;
  assert.equal(
    await app.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
    ),
    0,
  );
  assert.equal(proc.exitCode, null);
  const count = requests.length;
  await app.evaluate(() => globalThis.testMenu.items[1].click());
  for (let i = 0; i < 80 && requests.length < count + 3; i++) await sleep(50);
  assert.ok(requests.length >= count + 3, "关窗后托盘检查仍应执行");
  const reopened = app.waitForEvent("window");
  await app.evaluate(() => globalThis.testMenu.items[0].click());
  await ready(await reopened);
  assert.equal((await call("state")).items.length, 3);
  assert.equal((await call("state")).logs.length, 7);
  console.log("导入导出、暂停、关窗后托盘执行与重开通过");
  await secondLaunch();
  await app.close();
  app = null;
  assert.ok(!readFileSync(join(profile, "hub.sqlite")).includes(token));
  await launch(true);
  assert.equal((await call("state")).prefs.mode, 2);
  assert.equal(await call("test", { id: git.conn }), "demo");
  // 通知测试只使用替身，避免改变操作系统授权或发送真正的系统提示。
  if (perm.permission !== "已拒绝" && perm.system) {
    await app.evaluate(({ Notification }) => {
      /** 捕获已组装的系统通知并模拟系统回执。 */
      Notification.prototype.show = function () {
        globalThis.testNotice = this;
        this.emit("show");
      };
    });
    await call("pref", { data: { alerts: true } });
    partial = true;
    const failId = await call("run", { id: git.id });
    await until((s) =>
      s.logs.some((r) => r.id === failId && r.delivery === "已提交"),
    );
    await app.evaluate(() => globalThis.testNotice.emit("click"));
    await page.getByRole("dialog", { name: "执行详情" }).waitFor();
    await page.getByText("个人 MR · 查询权限不足", { exact: true }).waitFor();
    console.log("模拟系统通知回执和点击跳转通过");
  }
  assert.equal((await call("list", { id: git.id })).length, 2);
  await recovery(git);
  assert.ok(
    requests.length > 0 && requests.every(([method]) => method === "GET"),
  );
  assert.deepEqual(errors, []);
  console.log(
    "重开、单实例、退出重启、SQLite 持久化和密钥解密通过，共",
    requests.length,
    "次本机 GET",
  );
} catch (e) {
  if (page && !page.isClosed()) {
    console.error(
      "界面状态",
      (
        await page
          .locator("body")
          .innerText({ timeout: 1200 })
          .catch(() => "")
      )
        .slice(-480)
        .replaceAll(token, "***"),
      errors,
    );
  }
  console.error("请求数量", requests.length);
  throw e;
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
