import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 在测试实例捕获环境前隔离 DWS HOME。仅记录有无误用临时代理，不读取或回传其他代理值。
const home = mkdtempSync(join(tmpdir(), "orbit-proxy-dws-"));
const previous = process.env.HOME;
process.env.HOME = home;
const desktop = desktopTest();
if (previous === undefined) delete process.env.HOME;
else process.env.HOME = previous;
const token = randomUUID();
const errors = [],
  servers = [],
  routes = [];
let app,
  page,
  ciReads = 0,
  hold = false,
  dws;
/** 允许将同名操作限定在当前检测面板内。 */
const button = (name, root = page) =>
  root.getByRole("button", { name, exact: true });
/** 固定使用渲染层公开桥。 */
function call(cmd) {
  return page.evaluate((c) => window.hub.call(c), cmd);
}
/** 所有接口自行应答，不向目标转发。 */
async function listen(name) {
  const srv = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    if (name === "目标") {
      if (
        req.method === "GET" &&
        req.url.startsWith("/whoAmI/api/json?") &&
        req.headers.authorization ===
          "Basic " + Buffer.from("dev:" + token).toString("base64")
      ) {
        ciReads++;
        return res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              name: "dev",
              authenticated: true,
              anonymous: false,
            }),
          );
      }
      errors.push("意外直连");
      return res.writeHead(403).end();
    }
    if (!req.url.endsWith("/v1/catalog")) errors.push("目标不符");
    routes.push(name + req.method);
    if (req.method === "HEAD") {
      if (
        req.headers.authorization ||
        req.headers.cookie ||
        req.headers["x-api-key"]
      )
        errors.push("检测带凭据");
      if (!hold) res.writeHead(name === "A" ? 401 : 200).end();
    } else
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: [{ id: "chosen" }] }));
  });
  servers.push(srv);
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  return "http://127.0.0.1:" + srv.address().port;
}
/** 只在独立桌面实例替换原生确认选择，保留主进程出示范围和实际 IPC。 */
async function start() {
  app = await desktop.launch();
  assert.equal(
    await app.evaluate(({ BrowserWindow, dialog }) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.setSize(920, 640);
      globalThis.proxyDialogs = [];
      globalThis.allowProbe = false;
      dialog.showMessageBox = async (_win, opt) => {
        globalThis.proxyDialogs.push({
          message: opt.message,
          detail: opt.detail,
          defaultId: opt.defaultId,
        });
        return { response: globalThis.allowProbe ? 1 : 0 };
      };
      return !w.isVisible() && !w.isFocused();
    }),
    true,
  );
  page = await app.firstWindow();
  page.setDefaultTimeout(9000);
  page.on("pageerror", (e) => errors.push(e.message));
  await button("设置").waitFor();
  await call({ op: "state" });
}
/** 两次实际检查都必须继续直达临时 Jenkins 和隔离 DWS 进程。 */
async function unrelated(host) {
  const auth = await call({
    op: "authenticate",
    save: false,
    data: { host, s: 3, token, name: "临时 CI", user: "dev" },
  });
  assert.equal(auth.user, "dev");
  const before = dws ? readFileSync(join(home, "checked"), "utf8").length : 0;
  dws = await call(
    dws
      ? { op: "testDws", id: dws.id }
      : { op: "bindDws", profile: "org:me", name: "临时 DWS" },
  );
  assert(dws.authenticated);
  const after = readFileSync(join(home, "checked"), "utf8");
  assert(after.length > before && !after.includes("X"));
}
/** 验证最小窗口主操作可见且不会被长地址或结果横向撑开。 */
async function capture(dialog, name) {
  await dialog.locator(".proxy-health-result").last().scrollIntoViewIfNeeded();
  assert.equal(
    await dialog.evaluate(
      (d) =>
        [
          d,
          d.querySelector(".sheetbody"),
          d.querySelector(".proxy-health"),
        ].every((x) => x.scrollWidth <= x.clientWidth + 1) &&
        d.querySelector(".sheetfoot").getBoundingClientRect().bottom <=
          innerHeight,
    ),
    true,
  );
  await page.screenshot({ path: "test-results/proxy-" + name + ".png" });
}
try {
  mkdirSync("test-results", { recursive: true });
  const a = await listen("A"),
    b = await listen("B"),
    host = await listen("目标");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(
    join(home, ".local/bin/dws"),
    "#!" +
      process.execPath +
      "\n" +
      "const args=process.argv.slice(2);const ports=" +
      JSON.stringify([a, b]) +
      ";\n" +
      "const used=Object.keys(process.env).some(k=>/_proxy$/i.test(k)&&ports.includes(process.env[k]));\n" +
      'require("node:fs").appendFileSync(process.env.HOME+"/checked",used?"X":"O");\n' +
      'if(args.includes("auth"))console.log(JSON.stringify({success:true,authenticated:true,refresh_token_valid:false,corp_id:"org",user_id:"me",corp_name:"演练组织",user_name:"模型测试",expires_at:new Date(Date.now()+3600000).toISOString()}));else process.exit(2);',
    { mode: 0o700 },
  );
  await start();
  const data = {
    name: "网关",
    host: host + "/v1",
    catalogPath: "/catalog",
    enabled: true,
    protocol: "chat",
    models: ["chosen", "direct"],
    modelOptions: [{ id: "direct", useProxy: false }],
    token,
  };
  const id = await call({ op: "chatSaveProvider", data });
  await call({ op: "chatProxy", address: a });
  await unrelated(host);
  await button("设置").click();
  const nav = page.getByRole("navigation", { name: "设置目录" });
  await button("模型与集成", nav).click();
  await button("配置代理").click();
  const dialog = page.getByRole("dialog", { name: "模型代理", exact: true });
  const draft = dialog.getByLabel("HTTP 代理地址"),
    pick = dialog.getByLabel("检测目标模型");
  await pick.selectOption({ label: "网关 · chosen" });
  assert.equal(await pick.locator("option").count(), 2);
  assert.equal(await draft.inputValue(), a);
  await draft.fill(b);
  await button("比较两个出口", dialog).click();
  await dialog.getByText("已取消检测", { exact: true }).waitFor();
  const prompts = await app.evaluate(() => {
    globalThis.allowProbe = true;
    return globalThis.proxyDialogs;
  });
  assert.equal(prompts.length, 1);
  assert(
    prompts[0].detail.includes(a) &&
      prompts[0].detail.includes(b) &&
      prompts[0].detail.includes(host + "/v1/catalog") &&
      !prompts[0].detail.includes(token) &&
      prompts[0].defaultId === 0,
  );
  assert.deepEqual(routes, []);
  await button("比较两个出口", dialog).click();
  await dialog.getByText(/当前 · 目标需要认证 · HTTP 401/).waitFor();
  await dialog.getByText(/候选 · 收到响应 · HTTP 200/).waitFor();
  assert.deepEqual([...routes].sort(), ["AHEAD", "BHEAD"]);
  assert.equal(await call({ op: "chatProxy" }), a);
  await capture(dialog, "compare");
  hold = true;
  const arrived = once(servers[1], "request");
  await button("检测候选", dialog).click();
  await arrived;
  assert(await button("保存", dialog).isDisabled());
  await button("取消检测", dialog).click();
  await dialog.getByText(/已取消本次检测/).waitFor();
  hold = false;
  await button("保存", dialog).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await call({ op: "chatProxy" }), b);
  await assert.rejects(
    call({ op: "chatProxy", address: a, expected: a }),
    /代理已更改/,
  );
  await unrelated(host);
  assert.equal(ciReads, 2);
  await call({
    op: "chatModels",
    data: {
      id,
      protocol: data.protocol,
      host: data.host,
      catalogPath: data.catalogPath,
    },
  });
  assert.deepEqual(routes.slice(2), ["BHEAD", "BGET"]);
  await button("外观", nav).click();
  await button("深色").click();
  await page.locator('html[data-theme="dark"]').waitFor();
  await button("模型与集成", nav).click();
  await button("配置代理").click();
  await pick.selectOption({ label: "网关 · chosen" });
  await draft.fill(a);
  await Promise.all(
    servers.slice(0, 2).map((s) => {
      s.closeAllConnections();
      return new Promise((resolve) => s.close(resolve));
    }),
  );
  await button("比较两个出口", dialog).click();
  await dialog.getByText(/当前 · 连接失败/).waitFor();
  await dialog.getByText(/候选 · 连接失败/).waitFor();
  await capture(dialog, "offline");
  assert.equal(await call({ op: "chatProxy" }), b);
  await unrelated(host);
  assert.equal(ciReads, 3);
  await app.close();
  app = undefined;
  await start();
  assert.equal(await call({ op: "chatProxy" }), b);
  assert.equal(routes.length, 4);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 920×640 匿名手动比较、原生拒绝零请求、取消、保存、防旧值、双故障、重启，DWS 与 Jenkins 三次独立核对",
  );
} finally {
  try {
    await app?.close();
  } finally {
    for (const srv of servers) {
      srv.closeAllConnections();
      srv.close();
    }
    rmSync(desktop.profile, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}
