import assert from "node:assert/strict";
import { createServer } from "node:https";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
// 使用随机的本机回环证书，临时用户目录与用户家目录分离，不修改任何系统信任或浏览器设置。
const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-web-sync-")));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root });
let page, app, server, target;
const hits = [];
const command = (data) =>
  page.evaluate(
    (data) => window.hub.call({ op: "browserControl", data }),
    data,
  );
const prefs = (data) =>
  page.evaluate((data) => window.hub.call({ op: "pref", data }), data);
const guest = (code) =>
  app.evaluate(
    ({ webContents }, { code, target }) => {
      const view = webContents
        .getAllWebContents()
        .find((w) => w.getURL().startsWith(target));
      if (!view) throw Error("未找到本机测试页");
      return view.executeJavaScript(code);
    },
    { code, target },
  );
/** 创建仅供回环会话使用的临时证书，核对同步权限不放开后台 Worker。 */
async function start() {
  const cert = join(root, "test.crt"),
    key = join(root, "test.key"),
    cfg = join(root, "test.cnf");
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
  const pem = readFileSync(cert);
  server = createServer({ key: readFileSync(key), cert: pem }, (req, res) => {
    hits.push(req.url);
    if (req.url === "/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(
        "self.addEventListener('sync',e=>e.waitUntil(fetch('/synced')));",
      );
    }
    if (req.url === "/synced" || req.url === "/upload") {
      req.resume();
      res.writeHead(200);
      return res.end("ok");
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<title>test</title><input type="file" id="file">');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  target = "https://127.0.0.1:" + server.address().port;
  app = await sample.launch();
  page = await app.firstWindow();
  await app.evaluate(
    ({ session, dialog, shell, app }, fingerprint) => {
      globalThis.mailapp = "测试邮件应用";
      app.getApplicationNameForProtocol = (url) =>
        url === "mailto:" ? globalThis.mailapp : "";
      // 替换系统协议交付，绝不唤起外部邮件应用。
      globalThis.handoff = [];
      globalThis.acceptMail = false;
      globalThis.mockOpen = async (raw) => globalThis.handoff.push(raw);
      shell.openExternal = globalThis.mockOpen;
      if (shell.openExternal !== globalThis.mockOpen)
        throw Error("无法隔离外部协议");
      const create = session.fromPartition.bind(session);
      session.fromPartition = (...args) => {
        const part = create(...args);
        if (!args[0].startsWith("orbit-web-")) return part;
        part.setCertificateVerifyProc((d, reply) => {
          const anchor = d.certificate.data.replace(/\s+/g, "") === fingerprint;
          reply(d.hostname === "127.0.0.1" && anchor ? 0 : -3);
        });
        return part;
      };
      globalThis.upload = false;
      globalThis.displayed = false;
      dialog.showMessageBox = async (w, options) => {
        if (options.message.includes("交给系统邮件")) {
          globalThis.named = options.detail.startsWith("测试邮件应用\n");
          if (globalThis.altered) globalThis.mailapp = "另一应用";
        }
        const allow = options.message.includes("上传")
          ? globalThis.upload
          : options.message.includes("交给系统邮件")
            ? globalThis.acceptMail
            : true;
        if (options.message.includes("上传"))
          globalThis.displayed =
            options.detail.includes("mock-file.txt") &&
            options.detail.includes("https://127.0.0.1:");
        return { response: Number(allow) };
      };
    },
    pem.toString().replace(/\s+/g, ""),
  );
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
}
/** 只把本次创建的合成文本交给回环网页输入框，核对浏览许可不能代替上传许可。 */
async function upload() {
  const path = join(root, "mock-file.txt");
  writeFileSync(path, "temporary sample");
  await app.evaluate(
    async ({ webContents }, { path, target }) => {
      const view = webContents
        .getAllWebContents()
        .find((w) => w.getURL().startsWith(target));
      const api = view.debugger;
      api.attach("1.3");
      try {
        const { root } = await api.sendCommand("DOM.getDocument");
        const { nodeId } = await api.sendCommand("DOM.querySelector", {
          nodeId: root.nodeId,
          selector: "#file",
        });
        await api.sendCommand("DOM.setFileInputFiles", {
          nodeId,
          files: [path],
        });
      } finally {
        api.detach();
      }
    },
    { path, target },
  );
  return guest(
    "(()=>{const body=new FormData();body.append('sample',document.querySelector('input').files[0]);return fetch('/upload',{method:'POST',body}).then(r=>r.ok,()=>false)})()",
  );
}
/** 只投递虚构 USB 事件，测试许可、设备可见性与撤销，不枚举真实设备。 */
async function usb(operation = "select") {
  return app.evaluate(
    ({ webContents }, { operation, target }) => {
      const view = webContents
        .getAllWebContents()
        .find((w) => w.getURL().startsWith(target));
      const device = { deviceId: "synthetic-id", productName: "合成设备" };
      if (operation === "revoke") {
        view.session.emit("usb-device-revoked", {}, { origin: target, device });
        return;
      }
      return new Promise((resolve) =>
        view.session.emit(
          "select-usb-device",
          { preventDefault() {} },
          {
            frame: operation === "main" ? view.mainFrame : null,
            deviceList: [device],
          },
          (id) => resolve(id ?? ""),
        ),
      );
    },
    { operation, target },
  );
}
/** 在会话对象上模拟导航事件，验证只允许经确认的邮件链接抵达系统交付替身。 */
async function delivery(raw, accepted) {
  return app.evaluate(
    async ({ shell, webContents }, { target, raw, accepted }) => {
      if (shell.openExternal !== globalThis.mockOpen)
        throw Error("协议交付未隔离");
      globalThis.acceptMail = accepted;
      const view = webContents
        .getAllWebContents()
        .find((w) => w.getURL().startsWith(target));
      view.emit("will-frame-navigate", {
        url: raw,
        isMainFrame: true,
        preventDefault() {},
      });
      await new Promise((resolve) => setImmediate(resolve));
      return globalThis.handoff.length;
    },
    { target, raw, accepted },
  );
}
try {
  await start();
  await prefs({
    trustedSites: [target],
    preferenceDrafts: { browserPlugin: true, embedded: true },
  });
  assert((await command({ action: "connect" })).connected);
  await command({
    action: "site",
    category: "后台同步",
    value: { base: "阻止", rules: { [target]: "允许" }, labels: {} },
  });
  const open = (agent) =>
    command({ action: "open", url: target + "/demo", agent });
  const register =
    "navigator.serviceWorker.register('/sw.js').then(()=>true,()=>false)";
  await open(false);
  assert(hits.includes("/demo"), "未加载回环页");
  assert.equal(await guest(register), false);
  // 合成宿主错误，不改系统或组织策略。只有同源主框架的明确拒绝应显示受管提示。
  const deny = (description) =>
    app.evaluate(
      ({ webContents }, { target, description }) => {
        const view = webContents
          .getAllWebContents()
          .find((w) => w.getURL().startsWith(target));
        view.emit(
          "did-fail-load",
          {},
          -22,
          description,
          target + "/demo",
          true,
        );
      },
      { target, description },
    );
  await deny("ERR_BLOCKED_BY_CLIENT");
  assert.equal((await command({ action: "state" })).blockedOrigin, undefined);
  await deny("ERR_BLOCKED_BY_ADMINISTRATOR");
  assert.equal((await command({ action: "state" })).blockedOrigin, target);
  await open(false);
  assert.equal((await command({ action: "state" })).blockedOrigin, undefined);
  const query =
    "navigator.permissions.query({name:'background-sync'}).then(r=>r.state)";
  assert.equal(await guest(query), "granted");
  await command({
    action: "site",
    category: "后台同步",
    value: { base: "阻止", rules: {}, labels: {} },
  });
  await open(false);
  assert.equal(await guest(register), false);
  assert.equal(
    await guest(
      "navigator.serviceWorker.getRegistrations().then(list=>list.length)",
    ),
    0,
  );
  assert.notEqual(await guest(query), "granted");
  assert(!hits.includes("/sw.js"));
  console.log("✓ 18.10.11 可信来源核对与撤销不解除 Worker 阻止");
  const policy = (value) =>
    command({ action: "agents", value: { [target]: value } });
  assert.match(
    (await policy({ webTools: "阻止" })).decisions[target].webTools,
    /阻止 · 站点例外/,
  );
  assert.match(
    (await policy({})).decisions[target].webTools,
    /询问 · 继承全局默认/,
  );
  assert.deepEqual(
    (await command({ action: "agents", value: {} })).decisions,
    {},
  );
  console.log("✓ 18.03.03、07 授权依据、恢复继承、受管错误提示与换页释放");
  assert.equal(
    (await command({ action: "inspectMail" })).mailHandler,
    "测试邮件应用",
  );
  assert.equal(await delivery("mailto:demo@example.test", false), 0);
  assert(await app.evaluate(() => globalThis.named));
  await app.evaluate(() => {
    globalThis.altered = true;
  });
  assert.equal(await delivery("mailto:demo@example.test", true), 0);
  await app.evaluate(() => {
    globalThis.mailapp = "";
    globalThis.altered = false;
  });
  assert.equal(await delivery("mailto:demo@example.test", true), 0);
  await app.evaluate(() => {
    globalThis.mailapp = "测试邮件应用";
  });
  assert.equal(await delivery("mailto:demo@example.test", true), 1);
  assert.equal(await delivery("mailto:demo@example.test?subject=%0A", true), 1);
  await command({
    action: "site",
    category: "协议处理程序",
    value: { base: "询问", rules: { [target]: "阻止" }, labels: {} },
  });
  await open(false);
  assert.equal(await delivery("mailto:demo@example.test", true), 1);
  console.log("✓ 18.10.17 协议交付替身验证确认、拒绝、非法参数与站点覆盖");
  assert.equal(await usb("subframe"), "");
  assert.equal(await usb("main"), "synthetic-id");
  assert.deepEqual((await command({ action: "state" })).devices[target], [
    "合成设备",
  ]);
  await usb("revoke");
  assert.deepEqual(
    (await command({ action: "state" })).devices[target] ?? [],
    [],
  );
  assert.equal(await usb("main"), "synthetic-id");
  assert.equal(
    (await command({ action: "forgetUsb", origin: target })).devices[target],
    undefined,
  );
  await command({
    action: "site",
    category: "USB 设备",
    value: { base: "阻止", rules: {}, labels: {} },
  });
  await open(false);
  assert.equal(await usb("main"), "");
  await command({
    action: "site",
    category: "USB 设备",
    value: { base: "询问", rules: { [target]: "允许" }, labels: {} },
  });
  await open(true);
  assert.equal(await usb("main"), "");
  console.log(
    "✓ 18.10.15 合成设备逐站批准、可见与撤销，子框架、站点禁用和工具模式拒绝",
  );
  assert.equal(await guest(register), false);
  assert.equal(await upload(), false);
  assert.equal(await app.evaluate(() => globalThis.displayed), true);
  await app.evaluate(() => {
    globalThis.upload = true;
  });
  assert.equal(await upload(), true);
  await prefs({ preferenceDrafts: { upload: "阻止" } });
  assert.equal(await upload(), false);
  assert.equal(hits.filter((v) => v === "/upload").length, 1);
  console.log("✓ 18.03.06 合成文件显示文件名与站点、逐次批准和拒绝");
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  if (server) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(root, { recursive: true, force: true });
}
