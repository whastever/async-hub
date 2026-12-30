import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "electron-vite";
import { desktopTest } from "../../desktop-test.mjs";
import { isolatedBuild } from "../../dev-isolated.mjs";

// 每个模型使用不同的临时认证，服务只统计匹配结果。页面、日志与证据均不输出凭据。
const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-01a-desktop-")));
process.env.HOME = root;
process.env.HUB_TEST_SHORTCUTS = "isolated";
const keys = new Map([
  ["日用", randomUUID()],
  ["开发", randomUUID()],
]);
const received = [];
const server = createServer(async (req, res) => {
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html" }).end("<title>Orbit fixture</title>");
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const label = [...keys].find(([, key]) => req.headers.authorization === "Bearer " + key)?.[0];
  if (!label || !body.includes("问题-" + label)) {
    console.error("回环模型拒收", label ? "提问环境不符" : "认证环境不符");
    res.writeHead(403).end();
    return;
  }
  received.push(label);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const text = "回复-" + label;
  for (const event of [
    { type: "response.output_text.delta", delta: text },
    { type: "response.completed", response: { output_text: text } },
  ])
    res.write("data: " + JSON.stringify(event) + "\n\n");
  res.end();
});
const active = new Set();
const errors = [];

/** 只用临时实例的预加载业务桥访问实际引擎。 */
async function call(page, command) {
  return page.evaluate((c) => window.hub.call(c), command);
}

/** 真实窗口处于隐藏状态，等待启动完成并记录进程使用的存储路径。 */
async function launch(test, expected) {
  const app = await test.launch();
  active.add(app);
  const page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (err) => errors.push(err.name));
  await page.locator(".brand").waitFor();
  const paths = await app.evaluate(({ app, BrowserWindow }) => ({
    name: app.getName(),
    locked: app.hasSingleInstanceLock(),
    visible: BrowserWindow.getAllWindows().some((w) => w.isVisible()),
    ...Object.fromEntries(
      ["userData", "appData", "sessionData", "logs", "crashDumps", "temp", "downloads"].map((k) => [
        k,
        app.getPath(k),
      ]),
    ),
    home: process.env.HOME,
    codex: process.env.CODEX_HOME,
  }));
  assert.equal(paths.name, expected);
  assert.ok(paths.locked && !paths.visible);
  assert.equal(paths.userData, test.profile);
  const isDev = expected === "Orbit Dev";
  assert.equal(await page.locator(".development-badge").count(), Number(isDev));
  const { prefs } = await call(page, { op: "state" });
  assert.equal(prefs.pause, isDev);
  assert.equal(prefs.alerts, !isDev);
  if (isDev) {
    const dir = dirname(test.profile);
    for (const [key, folder] of Object.entries({
      sessionData: "chromium",
      logs: "logs",
      crashDumps: "crashes",
      temp: "temp",
      downloads: join("files", "Downloads"),
      home: "home",
      codex: join("home", ".codex"),
    }))
      assert.equal(paths[key], join(dir, folder));
    assert.match(await page.title(), /Orbit/);
    assert.ok(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].getTitle().includes("Orbit Dev"),
      ),
    );
    for (let i = 0; i < 2; i++) {
      const inside = await page.locator(".development-badge").evaluate((el) => {
        const b = el.getBoundingClientRect(),
          p = el.closest(".window").getBoundingClientRect();
        return (
          b.width > 0 &&
          b.height > 0 &&
          b.left >= p.left &&
          b.top >= p.top &&
          b.right <= p.right &&
          b.bottom <= p.bottom
        );
      });
      assert.ok(inside, "展开和收起都要显示 DEV 标识");
      await page.locator(".nav-toggle").click();
    }
  }
  return { app, page, paths };
}

/** 应用退出后再复用原路径，避免旧进程持锁时读取数据库。 */
async function close(app) {
  await app.close();
  active.delete(app);
}

/** 同源、同名持久 Cookie 和本地存储只应在各自的 Chromium 资料中可见。 */
async function site({ app, page }, label, write = false) {
  const value = await app.evaluate(
    async ({ session }, data) => {
      const cookies = session.defaultSession.cookies;
      const url = "https://orbit.example.invalid",
        name = "test";
      if (data.write) {
        await cookies.set({
          url,
          name,
          value: data.label,
          expirationDate: Date.now() / 1000 + 600,
        });
        await cookies.flushStore();
      }
      return (await cookies.get({ url, name }))[0]?.value;
    },
    { label, write },
  );
  assert.equal(value, label);
  const saved = await page.evaluate(
    (data) => {
      if (data.write) localStorage.setItem("orbit-01a", data.label);
      return localStorage.getItem("orbit-01a");
    },
    { label, write },
  );
  assert.equal(saved, label);
}

/** 在同一回环站点核对实际浏览分区。配置可恢复，网页 Cookie 必须随内存分区释放。 */
async function guest({ app, page }, label) {
  const url = "http://127.0.0.1:" + server.address().port + "/browser";
  await call(page, { op: "browserControl", data: { action: "open", url, agent: false } });
  const state = await app.evaluate(
    async ({ webContents, session }, { url, label }) => {
      const part = webContents.getAllWebContents().find((w) => w.getURL() === url)?.session;
      if (!part || part === session.defaultSession || part.isPersistent())
        throw Error("网页分区不正确");
      const name = "login";
      const before = (await part.cookies.get({ url, name })).length;
      await part.cookies.set({ url, name, value: label });
      return { before, after: (await part.cookies.get({ url, name }))[0]?.value };
    },
    { url, label },
  );
  assert.deepEqual(state, { before: 0, after: label });
}

/** 按工作台的 JSON 导出方式触发下载，确保 Chromium 不能选择文件区外的路径。 */
async function exportSample({ app, page, paths }) {
  const downloaded = app.evaluate(
    ({ session }) =>
      new Promise((resolve) => {
        session.defaultSession.once("will-download", (_event, item) => {
          item.once("done", (_event, state) => resolve({ state, path: item.getSavePath() }));
        });
        setTimeout(() => resolve({ state: "timeout" }), 10000);
      }),
  );
  await page.evaluate(async () => {
    const data = await window.hub.call({ op: "export" });
    const a = document.createElement("a");
    a.download = "orbit-" + Date.now() + ".json";
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
    a.click();
  });
  const result = await downloaded;
  assert.equal(result.state, "completed");
  assert.equal(dirname(result.path), paths.downloads);
  assert.equal(JSON.parse(readFileSync(result.path, "utf8")).alerts, false);
}

/** 真实写入供应商和带附件的会话，重启后再解密发一轮，接收端只监听回环。 */
async function chat({ page }, label, id) {
  const host = "http://127.0.0.1:" + server.address().port + "/v1";
  const protocol = "responses",
    model = "test";
  if (!id) {
    assert.deepEqual(await call(page, { op: "chatProviders" }), []);
    assert.deepEqual((await call(page, { op: "chatList" })).threads, []);
    await call(page, {
      op: "chatSaveProvider",
      data: {
        host,
        protocol,
        models: [model],
        name: label,
        enabled: true,
        token: keys.get(label),
      },
    });
  }
  const providers = await call(page, { op: "chatProviders" });
  assert.deepEqual(
    providers.map((p) => p.name),
    [label],
  );
  if (id) {
    const threads = (await call(page, { op: "chatList" })).threads;
    assert.deepEqual(
      threads.map((t) => t.id),
      [id],
    );
    assert.equal((await call(page, { op: "chatRead", id })).turns[0].reply, "回复-" + label);
  }
  const sent = await call(page, {
    op: "chatSend",
    ...(id && { id }),
    choice: { providerId: providers[0].id, model, protocol, host, mode: "chat", effort: "auto" },
    input: {
      text: "问题-" + label,
      files: [{ name: "样例.txt", type: "text", data: "附件-" + label }],
    },
  });
  // 直接等待异步桥的结果，不把返回的 Promise 或上轮已完成状态视为本轮终态。
  const until = Date.now() + 12000;
  let turns;
  do {
    ({ turns } = await call(page, { op: "chatRead", id: sent }));
    if (turns.length === (id ? 2 : 1) && turns.at(-1).status !== "生成中") break;
    await delay(30);
  } while (Date.now() < until);
  assert.equal(turns.length, id ? 2 : 1);
  assert.equal(turns.at(-1).status, "已完成", label + " · " + (turns.at(-1).error ?? "生成未完成"));
  assert.equal(turns.at(-1).reply, "回复-" + label);
  return sent;
}

/** 仅替换当前隐藏进程的原生目录选择器，校验真实业务桥、目录授权和下载配置。 */
async function choose({ app }, path) {
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  }, path);
}

/** 逐个检查镜像索引、日期目录和实际文件内容，禁止混入另一实例的会话。 */
function checkFiles(path, id, label) {
  const logs = readdirSync(path, { recursive: true }).filter((n) =>
    n.endsWith("conversation.jsonl"),
  );
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes(id));
  const log = join(path, logs[0]);
  const lines = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const row of lines.filter((r) => r.role === "user")) {
    assert.equal(row.content, "问题-" + label);
    assert.equal(
      readFileSync(join(dirname(log), row.attachments[0].path), "utf8"),
      "附件-" + label,
    );
  }
  assert.equal(lines.filter((r) => r.role === "user").length, 2);
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { stage, config } = isolatedBuild();
  await build({ ...config, logLevel: "error" });
  const test = desktopTest({ parent: root, isolatedEntry: stage });
  const daily = await launch(test.daily, "Orbit");
  const dev = await launch(test, "Orbit Dev");
  assert.equal(dev.paths.appData, daily.paths.appData);
  assert.notEqual(dev.paths.sessionData, daily.paths.sessionData);
  await test.daily.secondLaunch(daily.app);
  await test.secondLaunch(dev.app);
  console.log("通过 · 同一临时 appData 下双开、重复唤起、双锁、独立路径和侧栏标记");
  await site(daily, "daily", true);
  await site(dev, "dev", true);
  await site(daily, "daily");
  await exportSample(dev);
  const files = join(dirname(test.profile), "files");
  await choose(daily, files);
  await assert.rejects(call(daily.page, { op: "chatStorage", action: "pick" }), /Orbit Dev/);
  await choose(daily, root);
  const custom = await call(daily.page, { op: "chatStorage", action: "pick" });
  assert.equal(custom.path, join(root, "Orbit Sessions"));
  const before = readdirSync(custom.path);
  const alias = join(files, "alias");
  symlinkSync(root, alias, "junction");
  for (const target of [root, alias, daily.paths.userData]) {
    await choose(dev, target);
    await assert.rejects(call(dev.page, { op: "chatStorage", action: "pick" }), /隔离开发版/);
    await assert.rejects(call(dev.page, { op: "previewFolder", purpose: "chat" }), /隔离开发版/);
  }
  assert.deepEqual(readdirSync(custom.path), before);
  await choose(dev, files);
  const mirror = await call(dev.page, { op: "chatStorage", action: "pick" });
  assert.equal(mirror.path, join(files, "Orbit Sessions"));
  await call(dev.page, { op: "pref", data: { preferenceDrafts: { embedded: true } } });
  /** 在开发窗口检查连接和系统返回的下载位置。 */
  const browser = (action) => call(dev.page, { op: "browserControl", data: { action } });
  assert.ok((await browser("connect")).connected);
  await choose(dev, root);
  await assert.rejects(browser("pickFolder"), /隔离开发版/);
  await choose(dev, files);
  assert.equal((await browser("pickFolder")).folder, files);
  await call(daily.page, { op: "pref", data: { preferenceDrafts: { embedded: true } } });
  await call(daily.page, { op: "browserControl", data: { action: "connect" } });
  await guest(daily, "daily");
  await guest(dev, "dev");
  await assert.rejects(call(dev.page, { op: "dwsAccounts" }), /隔离开发版/);
  await assert.rejects(call(dev.page, { op: "pref", data: { pause: false } }), /隔离开发版/);
  await assert.rejects(call(dev.page, { op: "noticeTest" }), /启用系统通知/);
  console.log("通过 · 镜像冲突、跨根与链接、浏览器下载、DWS、恢复调度和通知拦截");
  const regular = await chat(daily, "日用");
  const isolated = await chat(dev, "开发");
  await close(dev.app);
  const again = await launch(test, "Orbit Dev");
  await site(again, "dev");
  await choose(again, files);
  const browsing = await call(again.page, { op: "browserControl", data: { action: "connect" } });
  assert.equal(browsing.folder, files);
  await guest(again, "fresh");
  await chat(again, "开发", isolated);
  await close(daily.app);
  const original = await launch(test.daily, "Orbit");
  await site(original, "daily");
  await chat(original, "日用", regular);
  await close(again.app);
  await close(original.app);
  checkFiles(custom.path, regular, "日用");
  checkFiles(mirror.path, isolated, "开发");
  assert.deepEqual(received, ["日用", "开发", "开发", "日用"]);
  assert.deepEqual(errors, []);
  console.log("通过 · 双向重启、凭据替身、模型请求、历史、附件、加密浏览配置、Cookie 和本地存储");
} finally {
  for (const app of active) await app.close().catch(() => app.process().kill());
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
