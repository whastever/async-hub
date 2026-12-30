import {
  realpathSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import { desktopTest } from "../../desktop-test.mjs";

// 临时网页、目录、虚构数据与凭据替身。不访问系统浏览器、真实剪贴板或外部站点。
const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-browser-")));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root });
const requests = [];
const web = createServer((req, res) => {
  requests.push({ path: req.url, gpc: req.headers["sec-gpc"] });
  if (req.url === "/file") {
    res.writeHead(200, {
      "Content-Disposition": "attachment; filename=proof.txt",
      "Content-Type": "application/octet-stream",
    });
    return res.end("fixture");
  }
  if (req.url === "/image") {
    res.writeHead(204);
    return res.end();
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(
    '<title>隔离文档</title><h1>Orbit 文档</h1><img src="/image"><input autocomplete="name"><textarea autocomplete="street-address"></textarea><a href="/file" download>下载</a><script>document.body.dataset.ran="yes"</script>',
  );
});
let app, page;
const output = "test-results/task0022/browser-effects";
mkdirSync(output, { recursive: true });
/** 重启复用临时配置，替身只在这一实例有效。 */
async function launch() {
  app = await sample.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => console.error("page", e.message.slice(0, 90)));
  await app.evaluate(({ dialog, clipboard, session }, root) => {
    // 只检查真实内置分区注册的回调决定。绝不调用麦克风、摄像头或操作系统通知。
    const original = session.fromPartition.bind(session);
    session.fromPartition = (...args) => {
      const value = original(...args);
      if (!args[0].startsWith("orbit-web-")) return value;
      const register = value.setPermissionRequestHandler.bind(value);
      value.setPermissionRequestHandler = (fn) => {
        globalThis.permission = fn;
        return register(fn);
      };
      return value;
    };
    globalThis.permit = false;
    globalThis.folder = root;
    globalThis.copies = [];
    dialog.showMessageBox = async () => ({
      response: globalThis.permit ? 1 : 0,
    });
    dialog.showMessageBoxSync = () => (globalThis.permit ? 1 : 0);
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [globalThis.folder],
    });
    clipboard.write = async (items) =>
      globalThis.copies.push(items.map((i) => i.types));
    clipboard.writeText = async () => globalThis.copies.push(["text"]);
  }, root);
  await page.waitForFunction(() => !!window.hub);
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
}
const req = (cmd) => page.evaluate((c) => window.hub.call(c), cmd);
const run = (action, data = {}) =>
  req({ op: "browserControl", data: { action, ...data } });
const prefs = (data) => req({ op: "pref", data: { preferenceDrafts: data } });
const approve = () =>
  app.evaluate(() => {
    globalThis.permit = true;
  });
const guest = (code) =>
  app.evaluate(({ webContents }, text) => {
    const page = webContents
      .getAllWebContents()
      .find((w) => w.getURL().startsWith("http://127.0.0.1:"));
    if (!page) throw Error("页面不存在");
    return page.executeJavaScript(text);
  }, code);
/** 通过主窗口之外唯一的本机地址栏确认窗口归属。 */
async function toolbar() {
  const view = app.windows().find((w) => w.url().startsWith("data:text/html"));
  if (!view) throw Error("工具栏未载入");
  view.setDefaultTimeout(5000);
  await view.locator("#url").waitFor();
  return view;
}
/** 最多等待六秒异步下载与加密写入，超时报错显示所缺行为。 */
async function check(read, text) {
  const until = Date.now() + 6000;
  do {
    if (await read()) return;
    await page.waitForTimeout(80);
  } while (Date.now() < until);
  assert.fail(text);
}
try {
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  const base = "http://127.0.0.1:" + web.address().port,
    url = base + "/sample";
  await launch();
  await assert.rejects(run("connect"));
  await prefs({
    embedded: true,
    browserPlugin: true,
    fullUrl: false,
    globalPrivacy: true,
    contacts: true,
  });
  assert(!(await run("connect")).connected);
  await approve();
  assert((await run("connect")).connected);
  await assert.rejects(
    req({ op: "browserToolbar", data: { action: "state" } }),
  );
  await run("open", { url, agent: false });
  assert.equal(requests[0]?.gpc, "1");
  assert(requests.some((r) => r.path === "/image"));
  assert.equal(
    await guest("typeof window.hub + ':' + typeof require"),
    "undefined:undefined",
  );
  assert.equal(await guest("document.body.dataset.ran"), "yes");
  // 网页内的事件停留在其独立视图，不能把命令传入工作台。
  await guest("window.dispatchEvent(new CustomEvent('orbit:open-terminal',{detail:{command:'echo web-draft'}}))");
  assert.equal(await page.getByLabel("终端命令").count(), 0);
  let bar = await toolbar();
  await assert.rejects(bar.evaluate(() => window.hub.call({ op: "state" })));
  await check(
    async () => (await bar.locator("#url").inputValue()) === base,
    "来源地址栏",
  );
  await prefs({ fullUrl: true });
  await check(
    async () => (await bar.locator("#url").inputValue()) === url,
    "完整地址栏",
  );
  await bar.click("#bookmark");
  await check(async () => !!(await run("state")).records.书签.length, "收藏");
  assert.equal((await run("state")).records.历史记录[0].agent, false);
  await run("fill", { target: base, name: "张三", address: "示例地址" });
  assert.equal(await guest("document.querySelector('input').value"), "张三");
  await bar.click("#capture");
  await bar.locator("img").waitFor();
  await bar.fill("textarea", "示例标注");
  const bounds = await bar.locator("img").boundingBox();
  await bar.mouse.move(bounds.x + 10, bounds.y + 10);
  await bar.mouse.down();
  await bar.mouse.move(bounds.x + 80, bounds.y + 60);
  await bar.mouse.up();
  await bar.click("#copy");
  await check(
    async () =>
      await app.evaluate(() =>
        globalThis.copies[0]?.flat().includes("image/png"),
      ),
    "复制当前可见区域标注",
  );
  console.log(
    "✓ 18.01、18.04、18.05 隔离网页、地址栏、隐私请求头、标注、收藏及用户确认填充",
  );
  await prefs({ attachment: "始终包含" });
  await guest("document.body.style.height='2800px'");
  await bar.click("#longPage");
  await check(
    async () =>
      await bar
        .locator("img")
        .evaluate((e) => e.naturalHeight > e.naturalWidth),
    "长页图像含可见区外内容",
  );
  await bar.fill("textarea", "长页标注草稿");
  await bar.click("#draft");
  await bar
    .locator("section")
    .waitFor({ state: "hidden", timeout: 9400 })
    .catch(async (error) => {
      console.error("标注回执", await bar.locator("#status").innerText());
      throw error;
    });
  const composer = page.getByLabel("输入消息", { exact: true });
  await check(
    async () => (await composer.inputValue()) === "长页标注草稿",
    "草稿正文",
  );
  await check(
    async () =>
      (await page.getByLabel("移除 Orbit 网页标注.png").count()) === 1,
    "长页截图",
  );
  await composer.fill("保留前文");
  await bar.click("#capture");
  await bar.locator("img").waitFor();
  const area = await bar.locator("img").boundingBox();
  await bar.mouse.move(area.x + 10, area.y + 10);
  await bar.mouse.down();
  await bar.mouse.move(area.x + 75, area.y + 62);
  await bar.mouse.up();
  await bar.fill("textarea", "标注追加");
  await bar.click("#draft");
  await check(
    async () => (await composer.inputValue()) === "保留前文\n\n标注追加",
    "保留原草稿",
  );
  await check(
    async () =>
      (await page.getByLabel("移除 Orbit 网页标注.png").count()) === 2,
    "选区追加",
  );
  assert.equal((await req({ op: "chatList" })).threads.length, 0);
  await assert.rejects(
    run("takeNote", { key: "00000000-0000-4000-8000-000000000000" }),
  );
  console.log(
    "✓ 18.01.03 长页与选区标注进入独立草稿，不覆盖、不发送，伪造领取失败",
  );
  await run("pickFolder");
  await guest("document.querySelector('a').click()");
  await check(
    () => readdirSync(root).some((name) => name.endsWith("proof.txt")),
    "指定目录下载",
  );
  await check(
    async () => !!(await run("state")).records.下载记录.length,
    "下载记录",
  );
  assert.equal((await run("clearDownloads")).records.下载记录.length, 0);
  assert(readdirSync(root).some((name) => name.endsWith("proof.txt")));
  await run("resetFolder");
  console.log("✓ 18.08 目录与下载记录清空保留文件");
  for (const [category, base] of [
    ["声音", "静音"],
    ["JavaScript", "阻止"],
    ["图像", "阻止"],
  ])
    await run("site", { category, value: { base, rules: {}, labels: {} } });
  requests.length = 0;
  await run("open", { url, agent: false });
  assert(!requests.some((r) => r.path === "/image"));
  assert(
    await app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .some(
          (w) =>
            w.getURL().startsWith("http://127") &&
            w.getLastWebPreferences()?.javascript === false,
        ),
    ),
  );
  await assert.rejects(guest("document.body.dataset.ran"));
  assert(
    await app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .some((w) => w.getURL().startsWith("http://127") && w.isAudioMuted()),
    ),
  );
  console.log("✓ 18.10 网站图像、静音与脚本策略实测");
  await run("site", {
    category: "JavaScript",
    value: { base: "允许", rules: {}, labels: {} },
  });
  const permission = (request, main = true, mediaTypes) =>
    app.evaluate(
      ({ webContents }, args) => {
        const page = webContents
          .getAllWebContents()
          .find((w) => w.getURL().startsWith("http://127.0.0.1:"));
        return new Promise((resolve) =>
          globalThis.permission(page, args.request, resolve, {
            isMainFrame: args.main,
            requestingUrl: page.getURL(),
            mediaTypes: args.mediaTypes,
          }),
        );
      },
      { request, main, mediaTypes },
    );
  for (const [category, key] of [
    ["摄像头", "media"],
    ["麦克风", "media"],
    ["剪贴板", "clipboard-read"],
    ["位置", "geolocation"],
    ["通知", "notifications"],
  ]) {
    await run("site", {
      category,
      value: { base: "阻止", rules: {}, labels: {} },
    });
    await run("open", { url, agent: false });
    assert.equal(
      await permission(
        key,
        true,
        key === "media"
          ? [category === "摄像头" ? "video" : "audio"]
          : undefined,
      ),
      false,
    );
  }
  await run("site", {
    category: "通知",
    value: { base: "允许", rules: {}, labels: {} },
  });
  await run("open", { url, agent: false });
  assert.equal(await permission("notifications"), true);
  assert.equal(await permission("notifications", false), false);
  assert.equal(await permission("display-capture"), false);
  console.log("✓ 18.10.01–05 隔离会话授权回调、撤销、子框架和未知权限拒绝");
  await run("pickFolder");
  await prefs({
    browse: "阻止",
    download: "阻止",
    upload: "阻止",
    webTools: "允许",
    allowHistory: false,
  });
  await assert.rejects(run("open", { url, agent: true }));
  await prefs({ browse: "询问" });
  await run("open", { url, agent: true });
  bar = await toolbar();
  await check(
    async () => (await run("state")).records.历史记录.some((r) => r.agent),
    "工具访问历史标志",
  );
  assert.equal(await permission("notifications"), false);
  const names = readdirSync(root).filter((name) => name.endsWith("proof.txt"));
  await guest("document.querySelector('a').click()");
  await check(
    async () => /下载已被/.test((await run("state")).message ?? ""),
    "阻止工具下载",
  );
  assert.deepEqual(
    readdirSync(root).filter((name) => name.endsWith("proof.txt")),
    names,
  );
  assert.equal(
    await guest(
      "fetch('/upload',{method:'POST',body:'fixture'}).then(()=>true,()=>false)",
    ),
    false,
  );
  assert(!requests.some((r) => r.path === "/upload"));
  await bar.click("#history");
  await bar.getByText("此项操作未获允许").waitFor();
  await bar.click("#read");
  await bar.locator("pre").filter({ hasText: "Orbit 文档" }).waitFor();
  await bar.click("#dismiss");
  await bar.locator("dialog").waitFor({ state: "hidden" });
  console.log("✓ 18.03、18.09 阻止访问、区分历史来源、读取网页与历史授权隔离");
  const site = "https://example.test";
  const row = {
    title: "样例",
    origin: site,
    agent: false,
    permissions: ["阅读页面"],
  };
  const records = {
    书签: [row],
    历史记录: [row],
    下载记录: [],
    扩展程序: [row],
  };
  assert.match(
    (await run("import", { records, source: "其他", profile: "样本" })).message,
    /已导入 3/,
  );
  assert.match(
    (await run("import", { records, source: "其他", profile: "样本" })).message,
    /重复 3/,
  );
  await run("extension", {
    origin: site,
    value: { mode: "放大文字", enabled: true },
  });
  await run("disconnect");
  assert.equal((await run("state")).records.书签.length, 0);
  assert(
    !readFileSync(join(sample.profile, "orbit-browser.bin")).includes(
      Buffer.from(site),
    ),
  );
  await app.close();
  await launch();
  await approve();
  assert(!(await run("state")).connected);
  const state = await run("connect");
  assert.equal(state.records.书签.length, 2);
  assert.equal(state.extensions[site].mode, "放大文字");
  assert.equal(state.locations.图像.base, "阻止");
  assert.equal(state.records.书签.at(-1).importedFrom, "其他 · 样本");
  assert.equal(
    (await run("clearHistory", { period: 0 })).records.历史记录.length,
    1,
  );
  const erased = await run("clearHistory", { period: 4 });
  assert.equal(erased.records.历史记录.length, 0);
  assert.equal(erased.records.书签.length, 2);
  await assert.rejects(run("importCookies"));
  await run("clearCookies");
  await run("disconnect");
  console.log(
    "✓ 18.07、18.11 加密重启回读、重复项、来源标识、按时段清除历史、拒绝 Cookie 迁移、清除临时站点数据",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  web.closeAllConnections();
  web.close();
  rmSync(root, { recursive: true, force: true });
}
