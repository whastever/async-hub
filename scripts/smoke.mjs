import { desktopTest } from "./desktop-test.mjs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

// 每次测试独立的本地证书、数据库和随机令牌，绝不修改系统信任和用户实际配置。
const dir = mkdtempSync(join(tmpdir(), "hub-e2e-"));
const key = join(dir, "key.pem"),
  cert = join(dir, "ca.pem"),
  cfg = join(dir, "test.cnf");
const token = randomUUID();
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
const requests = [],
  errors = [];
// 仅挂起隔离服务的特定一页，确保中断发生在引擎尚未提交快照时。
let holdSecondPage = false,
  blocked = false;
let second = false,
  partial = false;
/** 测试服务只接受指定的 GET 路径和随机令牌，按阶段模拟新增、更新与第二页故障。 */
function handler(req, res) {
  const u = new URL(req.url, gitHost);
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
    if (
      (u.searchParams.get("assignee_id") ??
        u.searchParams.get("reviewer_id")) !== "8"
    ) {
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
        web_url:
          "https://gitlab.corp.example/demo/docs/-/merge_requests/" + page,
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
const gitServer = createHttpServer(handler);
const zenServer = createHttpsServer(
  { key: readFileSync(key), cert: readFileSync(cert) },
  handler,
);
gitServer.listen(0, "127.0.0.1");
zenServer.listen(0, "127.0.0.1");
await Promise.all([once(gitServer, "listening"), once(zenServer, "listening")]);
const gitHost = "http://127.0.0.1:" + gitServer.address().port;
const zenHost = "https://127.0.0.1:" + zenServer.address().port;
const desktop = desktopTest({
  parent: dir,
  executablePath,
  cert,
  systemVault: process.env.HUB_TEST_VAULT === "system",
});
const { profile } = desktop;
let app, page;
/** 启动真实 Electron，并在任何写操作前核验数据目录。 */
async function launch(login = false) {
  app = await desktop.launch(login);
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
    await desktop.secondLaunch(app);
  }
  await ready(await app.firstWindow({ timeout: 18000 }));
  assert.equal(await app.evaluate(({ app }) => app.getName()), "Orbit");
  assert.equal((await engines()).length, 1);
  console.log("已启动", executablePath ? "安装包" : "开发构建");
}
/** 只定位当前隔离应用的任务子进程，排除其他应用及网络服务。 */
async function engines() {
  return app.evaluate(({ app }) =>
    app
      .getAppMetrics()
      .filter((m) => m.type === "Utility" && m.name === "Orbit Engine")
      .map((m) => m.pid),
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
/** 从工作台或认证管理一次保存认证和同名连接，失败不能遗留半条服务。 */
async function connect(zen) {
  const name = zen ? "项目管理" : "代码托管";
  if (zen) await openServices();
  await click("添加服务");
  const dlg = page.getByRole("dialog", { name: "添加服务" });
  const type = dlg.getByRole("combobox", { name: "服务类型" });
  // 服务列表和选项的标识均来自本地资源，切换类型后不能沿用旧密钥。
  const serviceName = dlg.getByLabel("服务名称");
  assert.ok(await serviceName.evaluate((el) => document.activeElement === el));
  assert.deepEqual(await type.locator("option").allTextContents(), [
    "GitLab", "禅道", "本机 DWS", "Jenkins", "Telegram Bot", "Codex · ChatGPT",
  ]);
  assert.equal(await type.locator("option :is(svg,img)").count(), 6);
  await type.locator("img").evaluateAll((images) => Promise.all(images.map((img) => img.decode())));
  await dlg.getByLabel("访问令牌").fill("temporary-local");
  if (zen) await type.selectOption({ label: "禅道" });
  else {
    await type.selectOption({ label: "Jenkins" });
    await dlg.getByLabel("Jenkins 用户名").waitFor();
    assert.equal(await dlg.getByLabel("API Token").inputValue(), "");
    await type.selectOption({ label: "Telegram Bot" });
    await dlg.getByLabel("Bot Token").waitFor();
    await type.selectOption({ label: "GitLab" });
    assert.ok(await serviceName.evaluate((el) => document.activeElement === el));
  }
  assert.equal(await dlg.getByLabel("访问令牌").inputValue(), "");
  await serviceName.fill(name);
  const address = dlg.getByLabel("内网服务根地址");
  assert.equal(
    await address.getAttribute("placeholder"),
    zen ? "https://zentao.corp.example" : "http://192.168.1.10:8080",
  );
  await address.fill(zen ? zenHost : gitHost);
  if (!zen) {
    // 点击真实遮罩，避免误关添加服务弹窗或丢失尚未提交的草稿。
    await page.mouse.click(24, 220);
    assert.ok(await dlg.isVisible());
    assert.equal(await dlg.getByLabel("服务名称").inputValue(), name);
    assert.equal(await address.inputValue(), gitHost);
    await dlg.getByLabel("访问令牌").fill("invalid");
    await click("测试认证", dlg);
    await dlg
      .getByRole("alert")
      .getByText(/认证失败/)
      .waitFor();
    assert.ok(await dlg.getByRole("button", { name: "保存服务" }).isDisabled());
    assert.equal((await call("state")).auths.length, 0);
  }
  await dlg.getByLabel("访问令牌").fill(token);
  await click("测试认证", dlg);
  await dlg.getByText(/已验证读取权限/).waitFor();
  await click("保存服务", dlg);
  await dlg.waitFor({ state: "hidden" });
  const state = await call("state");
  const auth = state.auths.find((a) => a.name === name);
  assert.ok(auth);
  assert.ok(!JSON.stringify(state).includes("cipher"));
  const linked = state.conns.find((c) => c.name === name);
  assert.ok(linked?.active);
  assert.equal(linked.authId, auth.id);
  console.log("完成服务验证、加密保存和自动关联", zen ? "ZenTao" : "GitLab");
}
/** 在两种主题下核对共享关系、删除保护和更新表单的脱敏。 */
async function inspectAuth(mode, refs) {
  await call("pref", { data: { mode } });
  const theme = mode === 1 ? "light" : "dark";
  await page.locator("html[data-theme=" + theme + "]").waitFor();
  await openServices();
  const card = page.locator("article.service").filter({ hasText: "代码托管" });
  const summary = card.locator("summary");
  if (!(await card.locator("details").evaluate((e) => e.open)))
    await summary.press("Enter");
  await card.getByText(refs + " 个连接 · 1 个未归档任务").waitFor();
  assert.ok(await card.getByRole("button", { name: "删除认证" }).isDisabled());
  await card.getByRole("heading", { name: "管理连接与任务" }).waitFor();
  await card.getByText("我的审核", { exact: true }).waitFor();
  await page.locator(".toast").waitFor({ state: "hidden" });
  assert.ok(
    await page.locator("main").evaluate((e) => e.scrollWidth <= e.clientWidth),
  );
  await page.screenshot({
    animations: "disabled",
    scale: "css",
    path: "test-results/auth-" + theme + ".png",
  });
  await click("更新认证", card);
  const dlg = page.getByRole("dialog", { name: "更新认证" });
  assert.equal(await dlg.getByLabel("访问令牌").inputValue(), "");
  assert.equal(await dlg.getByLabel("内网服务根地址").inputValue(), gitHost);
  if (refs === 1) {
    await click("取消", dlg);
    return;
  }
  const before = await call("state");
  const git = before.tasks.find((t) => t.name === "我的审核");
  const baseline = await call("list", { id: git.id });
  await dlg.getByLabel("访问令牌").fill(token);
  await click("测试认证", dlg);
  await dlg.getByText(/已验证读取权限/).waitFor();
  await click("保存认证", dlg);
  await dlg.waitFor({ state: "hidden" });
  const after = await call("state");
  const auth = after.auths.find((a) => a.s === 0);
  const linked = after.conns.filter((c) => c.authId === auth.id);
  assert.equal(linked.length, refs);
  assert.ok(linked.every((c) => c.tested === auth.tested && c.active));
  assert.deepEqual(await call("list", { id: git.id }), baseline);
  console.log("共享认证更新、引用统计和基准保留通过");
}
/** 使用四步向导试查并保存，再发起首次正式执行。 */
async function wizard(zen) {
  await page.getByTitle("任务管理").click();
  await click("新建任务");
  const dlg = page.getByRole("dialog").last();
  if (zen) await dlg.getByRole("button", { name: /禅道 Bug/ }).click();
  await dlg.getByLabel("任务名称").fill(zen ? "我的缺陷" : "我的审核");
  await click("下一步", dlg);
  if (!zen) {
    const review = dlg.getByRole("checkbox", { name: "指定我审核" });
    await review.uncheck();
    await click("下一步", dlg);
    await dlg.getByText("请至少选择一个关注范围").waitFor();
    await review.check();
    await dlg.getByRole("checkbox", { name: "指派给我" }).check();
    assert.ok(await review.isChecked());
  }
  await click("下一步", dlg);
  await click("仅手动", dlg);
  await click("下一步", dlg);
  if (!zen) await dlg.getByText("指定我审核、指派给我").waitFor();
  await click("试查", dlg);
  await dlg.getByText(/匹配 1 条/).waitFor();
  assert.equal((await call("state")).logs.length, zen ? 1 : 0);
  await click("保存任务", dlg);
  await click("立即执行", page.getByRole("dialog", { name: "任务详情" }));
  const s = await until(
    (s) => s.logs.length === (zen ? 2 : 1) && s.logs.every((r) => r.end),
  );
  assert.ok(s.logs.every((r) => r.result === "成功"));
  if (!zen) {
    assert.equal(s.logs[0].pages, 2);
    assert.equal(s.logs[0].count, 1);
  }
  assert.equal(s.items.length, 0);
  console.log("完成首次检查，基准静默", zen ? "ZenTao" : "GitLab");
}

/** 拦截当前测试实例的系统打开请求，核对动态对应的原单，避免启动真实浏览器。 */
async function checkLinks() {
  await page.keyboard.press("Escape");
  await page.getByTitle("工作台", { exact: true }).click();
  await click("最新动态");
  await app.evaluate(({ shell }) => {
    globalThis.openedLinks = [];
    shell.openExternal = async (url) => {
      globalThis.openedLinks.push(url);
    };
  });
  const routes = [
    ["更新文档目录", gitHost + "/demo/docs/-/merge_requests/1"],
    ["新增列表筛选", gitHost + "/demo/docs/-/merge_requests/2"],
    ["窗口缩小时标签换行", zenHost + "/bug-view-7.html"],
  ];
  for (const [title] of routes) {
    await page.locator(".change").filter({ hasText: title }).click();
    const dlg = page.getByRole("dialog", { name: "动态详情" });
    await click("打开原单", dlg);
    await click("关闭", dlg);
  }
  assert.deepEqual(
    await app.evaluate(() => globalThis.openedLinks),
    routes.map(([, url]) => url),
  );
  console.log("两条 MR 和一条 Bug 的原单地址核对通过");
}

/** 通过设置目录切页，检查选中状态与唯一挂载的模块相符。 */
async function openSettingsSection(name) {
  const nav = page.getByRole("navigation", { name: "设置目录" });
  await click(name, nav);
  await page.getByRole("article", { name, exact: true }).waitFor();
  assert.deepEqual(await page.locator(".settings h2").allTextContents(), [
    name,
  ]);
  assert.equal(await nav.locator('[aria-current="page"]').textContent(), name);
}

/** 服务入口只在设置目录中提供，列表和添加操作都属于同一张设置卡片。 */
async function openServices() {
  const sidebar = page.locator(".sidebar");
  assert.equal(
    await sidebar
      .getByRole("button", { name: "认证管理", exact: true })
      .count(),
    0,
  );
  const entry = { name: "设置", exact: true };
  assert.equal(await sidebar.getByRole("button", entry).count(), 0);
  const settings = page.locator("main > header .tools").getByRole("button", entry);
  assert.equal(await settings.textContent(), "");
  assert.equal(await settings.getAttribute("title"), "设置");
  await settings.click();
  await openSettingsSection("认证管理");
  assert.equal(await settings.getAttribute("aria-current"), "page");
  assert.equal(await page.locator("main > header h1").textContent(), "设置");
  await page
    .getByRole("article", { name: "认证管理", exact: true })
    .getByRole("button", { name: "添加服务", exact: true })
    .waitFor();
}

/** 从设置页提交配置，验证空闲连接和重名冲突均不向服务发送认证信息。 */
async function migrate(backup) {
  const initial = await call("state"),
    count = requests.length;
  const connection = {
    ...backup.connections.find((c) => c.s === 0),
    id: randomUUID(),
    name: "待验证的连接",
  };
  const config = join(dir, "migration.json");
  const dialog = page.getByRole("dialog", { name: "导入预览" });
  /** 用文件选择器走完解析、预览和确认流程。 */
  async function submit(connections, tasks, preview) {
    writeFileSync(config, JSON.stringify({ ...backup, connections, tasks }));
    await page.getByTitle("设置", { exact: true }).click();
    await openSettingsSection("数据与迁移");
    await page.locator('.settings input[accept=".json"]').setInputFiles(config);
    await dialog.getByText(preview).waitFor();
    await click("确认导入", dialog);
    await dialog.waitFor({ state: "hidden" });
  }
  await submit([connection], [], /将导入 0 个任务和 1 个连接/);
  const card = page
    .getByRole("article", { name: "认证管理", exact: true })
    .locator("article.service")
    .filter({ hasText: connection.name });
  await card.getByText("待绑定", { exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name: "测试连接" }).count(), 0);
  const after = await call("state");
  const restored = after.conns.find((c) => c.name === connection.name);
  assert.equal(restored.active, false);
  assert.notEqual(restored.id, connection.id);
  assert.equal(restored.tested, 0);
  assert.deepEqual(after.tasks, initial.tasks);
  assert.deepEqual(after.prefs, initial.prefs);
  const task = { ...backup.tasks.find((t) => !t.s), name: "需手动选择连接" };
  await submit(backup.connections, [task], /需重新选择连接的任务/);
  const result = await call("state");
  const imported = result.tasks.find((t) => t.name === task.name);
  assert.equal(imported.conn, "");
  assert.equal(imported.on, false);
  assert.equal(imported.due, null);
  assert.deepEqual(result.conns, after.conns);
  assert.equal(requests.length, count);
  assert.equal(result.logs.length, initial.logs.length);
  await openServices();
  await card.locator("summary").click();
  await click("绑定认证", card);
  const edit = page.getByRole("dialog", { name: "配置连接" });
  assert.equal(await edit.getByLabel("访问令牌").count(), 0);
  assert.equal(await edit.getByLabel("引用认证").inputValue(), "");
  const auth = result.auths.find((a) => a.s === 0);
  await edit.getByLabel("引用认证").selectOption(auth.id);
  await click("保存连接", edit);
  await card.getByText("已验证", { exact: true }).waitFor();
  const bound = await call("state");
  assert.ok(bound.conns.find((c) => c.id === restored.id).active);
  assert.deepEqual(bound.tasks, result.tasks);
  assert.deepEqual(bound.auths, result.auths);
  assert.equal(requests.length, count);
  await inspectAuth(2, 2);
  console.log("配置文件导入、跳过冲突、停用任务及手动重绑凭据通过");
}

/** 用同一个模板新建三种计划，核对向导预览、入库时间与任务详情。 */
async function schedules() {
  const before = await call("state");
  for (const [freq, title] of ["固定间隔", "每日定时", "每周定时"].entries()) {
    await page.getByTitle("任务管理").click();
    await click("新建任务");
    const dlg = page.getByRole("dialog").last();
    const name = "核对计划 · " + title;
    await dlg.getByLabel("任务名称").fill(name);
    await click("下一步", dlg);
    if (freq === 1) {
      await dlg.getByRole("checkbox", { name: "指定我审核" }).uncheck();
      await dlg.getByRole("checkbox", { name: "指派给我" }).check();
    }
    await click("下一步", dlg);
    await click(title, dlg);
    if (freq !== 1) {
      // 固定在明天，避免测试恰逢调度边界而意外触发。
      const tomorrow = new Date().getDay();
      for (let i = 0; i < 7; i++) {
        const day = dlg.locator(".days button").nth(i);
        if (
          ((await day.getAttribute("aria-pressed")) === "true") !==
          (i === tomorrow)
        )
          await day.click();
      }
    }
    if (freq === 0) await dlg.getByLabel("间隔分钟").fill("25");
    else {
      const later = new Date(Date.now() + 7200000);
      await dlg.getByLabel("执行时间").fill(later.toTimeString().slice(0, 5));
    }
    if (freq === 1) await dlg.getByRole("switch", { name: "系统通知" }).click();
    const note = await dlg
      .locator(".note")
      .filter({ hasText: "下次执行" })
      .innerText();
    const preview = note.split("·")[0].replace("下次执行", "").trim();
    assert.match(preview, /\d\d:\d\d$/);
    await click("下一步", dlg);
    await dlg.getByText(preview, { exact: true }).first().waitFor();
    await click("保存任务", dlg);
    const detail = page.getByRole("dialog", { name: "任务详情" });
    await detail.getByText(preview, { exact: true }).first().waitFor();
    const saved = (await call("state")).tasks.find((t) => t.name === name);
    assert.equal(saved.freq, freq);
    assert.equal(saved.notify, freq !== 1);
    assert.equal(saved.scope, freq === 1 ? 1 : 0);
    assert.ok(saved.due > Date.now());
    const date = new Date(saved.due);
    const prefix =
      date.toDateString() === new Date().toDateString()
        ? ""
        : date.getMonth() + 1 + "/" + date.getDate() + " ";
    assert.equal(preview, prefix + date.toTimeString().slice(0, 5));
    await click("归档", detail);
    await until((s) => s.tasks.find((t) => t.id === saved.id)?.arch);
  }
  const after = await call("state");
  for (const t of before.tasks)
    assert.deepEqual(
      after.tasks.find((x) => x.id === t.id),
      t,
    );
  assert.deepEqual(after.logs, before.logs);
  console.log("间隔、每日、每周预览与保存计划一致，原有任务及记录保持独立");
}

try {
  await launch();
  await page.getByRole("button", { name: "Orbit", exact: true }).waitFor();
  await page.getByRole("button", { name: "关于 Orbit" }).click();
  const about = page.getByRole("dialog", { name: "关于 Orbit" });
  await about.getByRole("heading", { name: "Orbit by Async" }).waitFor();
  await page.keyboard.press("Escape");
  await about.waitFor({ state: "hidden" });
  await page.getByTitle("设置", { exact: true }).click();
  await openSettingsSection("关于");
  const details = page.getByRole("article", { name: "关于", exact: true });
  const version = await app.evaluate(({ app }) => app.getVersion());
  await details.getByText("v" + version, { exact: true }).waitFor();
  await click("版本更新与校验", details);
  const updates = page.getByRole("dialog", { name: "版本更新与校验" });
  await updates.getByText("本机 v" + version + " · 手动更新").waitFor();
  await page.keyboard.press("Escape");
  await updates.waitFor({ state: "hidden" });
  await page.getByTitle("工作台", { exact: true }).click();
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
  await openServices();
  await page
    .getByText("添加 GitLab、禅道、本机 DWS、Jenkins、Telegram Bot 或 Codex 服务")
    .waitFor();
  await page.getByTitle("工作台", { exact: true }).click();
  await connect(false);
  await connect(true);
  // 最近执行直接进入所属设置模块，并按连接对应的认证展开服务行。
  await page.getByTitle("工作台", { exact: true }).click();
  await page
    .locator("button.recent")
    .filter({ hasText: "项目管理" })
    .filter({ hasText: "添加服务" })
    .click();
  await page
    .getByRole("article", { name: "认证管理", exact: true })
    .locator("details[open] .service-name")
    .getByText("项目管理", { exact: true })
    .waitFor();
  await wizard(false);
  await wizard(true);
  await page.keyboard.press("Escape");
  await inspectAuth(1, 1);
  await page.getByTitle("工作台", { exact: true }).click();
  const pending = page.getByRole("region", { name: "待处理事项" });
  await pending.getByRole("button", { name: /更新文档目录.*!1/ }).waitFor();
  // 按事项单独核对原单入口与跟进按钮，筛选及编排入口不参与清单计数。
  const pendingOpen = pending.locator("button.pending-row");
  const pendingFollow = pending.getByRole("button", {
    name: "跟进",
    exact: true,
  });
  assert.equal(await pendingOpen.count(), 1);
  assert.equal(await pendingFollow.count(), 1);
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url) => {
      globalThis.openedPending = url;
    };
  });
  await pending.getByRole("button", { name: /更新文档目录.*!1/ }).click();
  const opened = await app.evaluate(async () => {
    for (let i = 0; i < 40 && !globalThis.openedPending; i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    return globalThis.openedPending;
  });
  assert.equal(opened, gitHost + "/demo/docs/-/merge_requests/1");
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
  await pending
    .getByRole("button", { name: /窗口缩小时标签换行.*#7/ })
    .waitFor();
  assert.equal(await pendingOpen.count(), 3);
  assert.equal(await pendingFollow.count(), 3);
  await click("最新动态");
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
  const globalSearch = page.getByRole("search");
  const keyword = globalSearch.getByLabel("搜索任务、动态");
  await globalSearch.locator(".search-dropdown").waitFor();
  assert.ok(await keyword.evaluate((el) => el === document.activeElement));
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await globalSearch.getByLabel("搜索分类").selectOption("动作");
  await keyword.fill("新建");
  await globalSearch.locator("mark").first().waitFor();
  assert.ok((await globalSearch.locator(".dev-hit").count()) <= 10);
  await keyword.fill("不存在的动作.*[");
  await globalSearch.locator(".search-empty").waitFor();
  assert.equal(await globalSearch.locator(".page-slot > *").count(), 0);
  await page.keyboard.press("Escape");
  await globalSearch.locator(".search-dropdown").waitFor({ state: "hidden" });
  assert.equal(await keyword.inputValue(), "");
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
      /authId|auths|cipher|updated_at|\.sqlite|令牌|sha"|执行中/,
    ),
  );
  assert.equal((await call("import", { data: backup, commit: false })).skip, 2);
  await page.getByTitle("设置", { exact: true }).click();
  await openSettingsSection("数据与迁移");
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
  await page.locator('.settings input[accept=".json"]').setInputFiles(config);
  await page.getByText(/跳过 2 个重名任务/).waitFor();
  await click("取消", page.getByRole("dialog"));
  await openSettingsSection("通用");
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
  const beforeClose = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getSize(),
  );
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
  assert.ok(
    await app.evaluate(() =>
      globalThis.testMenu.items.some((item) => item.label === "退出 Orbit"),
    ),
  );
  await app.evaluate(() => globalThis.testMenu.items[1].click());
  for (let i = 0; i < 80 && requests.length < count + 3; i++) await sleep(50);
  assert.ok(requests.length >= count + 3, "关窗后托盘检查仍应执行");
  const reopened = app.waitForEvent("window");
  await app.evaluate(() => globalThis.testMenu.items[0].click());
  await ready(await reopened);
  assert.deepEqual(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getSize(),
    ),
    beforeClose,
    "托盘重开应恢复关窗时的尺寸",
  );
  assert.equal((await call("state")).items.length, 3);
  assert.equal((await call("state")).logs.length, 7);
  console.log("导入导出、暂停、关窗后托盘执行与重开通过");
  await desktop.secondLaunch(app);
  // 使用与关窗前不同的尺寸，确保退出时更新了上次记录。
  const beforeQuit = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.setSize(980, 660);
    return w.getSize();
  });
  await app.close();
  app = null;
  assert.ok(!readFileSync(join(profile, "hub.sqlite")).includes(token));
  await launch(true);
  assert.deepEqual(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getSize(),
    ),
    beforeQuit,
    "退出再启动应恢复退出时的尺寸",
  );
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
    assert.equal(
      await app.evaluate(() => globalThis.testNotice.title),
      "Orbit",
    );
    await app.evaluate(() => globalThis.testNotice.emit("click"));
    await page.getByRole("dialog", { name: "执行详情" }).waitFor();
    await page
      .getByText("指定我审核 · 查询权限不足", { exact: true })
      .waitFor();
    console.log("模拟系统通知回执和点击跳转通过");
  }
  assert.equal((await call("list", { id: git.id })).length, 2);
  await recovery(git);
  await checkLinks();
  await migrate(backup);
  await schedules();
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
  for (const server of [gitServer, zenServer]) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(dir, { recursive: true, force: true });
}
