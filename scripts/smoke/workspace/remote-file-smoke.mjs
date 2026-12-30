import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";
import fixtures from "../../../tests/workspace/delivery-fixture.ts";

const isolated = desktopTest(),
  id = randomUUID(),
  errors = [],
  requests = [];
let app,
  page,
  sheet,
  origin,
  version = "v1",
  deny = false;
const password = "TEMP_APP_PASSWORD",
  note = "<b>仅此处显示</b> · 只读核对";
const server = createServer((req, res) => {
  const url = new URL(req.url, origin);
  assert.equal(req.method, "GET");
  assert.equal(url.pathname, "/team/delivery.txt");
  if (url.search) {
    assert.equal(
      url.searchParams.get("x-oss-security-token"),
      "TEST_EPHEMERAL",
    );
    assert.ok(!req.headers.authorization);
  } else
    assert.equal(
      req.headers.authorization,
      "Basic " + Buffer.from("reader:" + password).toString("base64"),
    );
  requests.push([url.search ? "OSS" : "WebDAV", req.headers["if-match"]]);
  const text = deny ? "untrusted" : note;
  res.writeHead(deny ? 403 : 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ETag: '"sample"',
    ...(url.search ? { "x-oss-version-id": version } : {}),
  });
  res.end(text);
});
/** 本机服务仅校验请求路径和临时参数，不接触真实云账号。 */
function signed() {
  const date = new Date(Date.now() - 2000)
    .toISOString()
    .replace(/[-:]|\.\d{3}/g, "");
  const params = new URLSearchParams({
    "x-oss-signature-version": "OSS4-HMAC-SHA256",
    "x-oss-signature": "a".repeat(64),
    "x-oss-credential":
      "EXAMPLE/" + date.slice(0, 8) + "/local/oss/aliyun_v4_request",
    "x-oss-security-token": "TEST_EPHEMERAL",
    "x-oss-expires": "900",
    "x-oss-date": date,
  });
  return origin + "/team/delivery.txt?" + params;
}
/** 只匹配一次确切的业务操作。 */
function button(name, root = page) {
  return root.getByRole("button", { name, exact: true });
}
/** 只在隐藏实例内替身原生确认，首个授权取消，后续仅接受本次回环文件。 */
async function open(first = false) {
  app = await isolated.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(7500);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(
    ({ BrowserWindow, dialog }, { origin, first }) => {
      BrowserWindow.getAllWindows()[0].setSize(
        first ? 1110 : 920,
        first ? 730 : 640,
      );
      globalThis.approvals = 0;
      dialog.showMessageBox = async (_w, opts) => {
        if (
          !opts.detail?.includes(origin + "/team/delivery.txt") ||
          !opts.detail.includes("需求 #9501") ||
          /TEMP_APP|x-oss-|TEST_EPHEMERAL|Basic |EXAMPLE/.test(opts.detail)
        )
          return { response: 0 };
        globalThis.approvals++;
        return { response: first && globalThis.approvals === 1 ? 0 : 1 };
      };
    },
    { origin, first },
  );
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  if (!first) {
    await button("切换主题").click();
    await page.locator('html[data-theme="dark"]').waitFor();
  }
  await button("研发工作区").press("ArrowRight");
  await button("需求工作区").click();
  await button("远端交付文件").click();
  sheet = page.locator("dialog[open] .remote-files");
  await button("引用文件", sheet).waitFor();
  assert.ok(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every(
        (w) => !w.isVisible() && !w.isFocused(),
      ),
    ),
  );
}
/** 在窄窗核实版本地址和长摘要可读、没有横向裁切。 */
async function fit() {
  const issues = await sheet
    .locator("article,section,pre,.remote-row")
    .evaluateAll((rows) =>
      rows
        .filter((e) => e.scrollWidth > e.clientWidth + 1)
        .map((e) => e.tagName),
    );
  assert.deepEqual(issues, []);
  assert.ok(
    await sheet.evaluate((root) =>
      [root, root.closest(".sheetbody")].every(
        (el) => el.scrollWidth <= el.clientWidth + 1,
      ),
    ),
  );
}
/** 每次明确输入，不从页面缓存读取密码。 */
async function basic() {
  await sheet.getByLabel("WebDAV 账号").fill("reader");
  await sheet.getByLabel("应用密码").fill(password);
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + server.address().port;
  const db = new Store(join(isolated.profile, "hub.sqlite"));
  const seed = fixtures.deliveryEngine(db);
  await seed.call({
    op: "workSave",
    data: {
      id,
      name: "交付说明",
      number: "9501",
      product: "1",
      status: "待核对",
      due: "",
      owner: "",
      members: [],
      links: [],
      runs: [],
      presets: [],
      taskIds: [],
      threads: [],
      roots: [],
    },
  });
  seed.engine.close();
  await open(true);
  await sheet.getByText(/尚未引用文件/).waitFor();
  await button("引用文件", sheet).click();
  await sheet.getByLabel(/OSS 临时 GET/).fill(signed());
  await button("读取并固定版本", sheet).click();
  await sheet.getByRole("alert").filter({ hasText: "已取消" }).waitFor();
  assert.equal(requests.length, 0);
  await button("引用文件", sheet).click();
  await sheet.getByLabel(/OSS 临时 GET/).fill(signed());
  await button("读取并固定版本", sheet).click();
  /** 按来源区分同名对象，只在 OSS 引用内操作。 */
  const oss = () => sheet.locator("article").filter({ hasText: "OSS" });
  await oss()
    .getByText(/OSS 版本 v1/)
    .waitFor();
  assert.doesNotMatch(
    await sheet.innerText(),
    /TEST_EPHEMERAL|仅此处显示|x-oss-/,
  );
  await button("引用文件", sheet).click();
  await button("WebDAV", sheet).click();
  await sheet.getByLabel("WebDAV 文件地址").fill(origin + "/team/delivery.txt");
  await basic();
  await button("读取并固定版本", sheet).click();
  /** 切换来源后只检查 WebDAV 文件的版本和权限。 */
  const dav = () => sheet.locator("article").filter({ hasText: "WebDAV" });
  await dav().waitFor();
  assert.equal(requests.length, 2);
  await app.close();
  await open();
  await dav().waitFor();
  await oss().waitFor();
  await fit();
  assert.equal(requests.length, 2);
  await button("重新授权预览", dav()).click();
  assert.equal(await sheet.getByLabel("应用密码").inputValue(), "");
  await basic();
  await button("核对并预览", sheet).click();
  await sheet.locator("pre").waitFor();
  assert.equal(await sheet.locator("pre").textContent(), note);
  assert.equal(await sheet.locator("pre b").count(), 0);
  await fit();
  if (process.argv.includes("--capture")) {
    mkdirSync("test-results", { recursive: true });
    await page.screenshot({
      path: "test-results/remote-file.png",
      scale: "css",
      animations: "disabled",
    });
  }
  await button("收起并清空", sheet).click();
  assert.equal(await sheet.locator("pre").count(), 0);
  deny = true;
  await button("重新授权预览", dav()).click();
  await basic();
  await button("核对并预览", sheet).click();
  await dav()
    .getByText(/权限不足/)
    .waitFor();
  assert.equal(await sheet.locator("pre").count(), 0);
  deny = false;
  version = "v2";
  await button("重新授权预览", oss()).click();
  await sheet.getByLabel(/OSS 临时 GET/).fill(signed());
  await button("核对并预览", sheet).click();
  await oss()
    .getByText(/文件版本或内容已变化/)
    .waitFor();
  assert.doesNotMatch(
    await sheet.innerText(),
    /仅此处显示|TEST_EPHEMERAL|x-oss-/,
  );
  await fit();
  await button("解除引用", oss()).click();
  await oss().waitFor({ state: "hidden" });
  assert.deepEqual(requests, [
    ["OSS", undefined],
    ["WebDAV", undefined],
    ["WebDAV", '"sample"'],
    ["WebDAV", '"sample"'],
    ["OSS", '"sample"'],
  ]);
  assert.deepEqual(errors, []);
  await app.close();
  app = undefined;
  const check = new Store(join(isolated.profile, "hub.sqlite"));
  try {
    const data = JSON.stringify(check.records("remoteFile"));
    assert.doesNotMatch(
      data,
      /x-oss-|TEMP_APP_PASSWORD|TEST_EPHEMERAL|仅此处显示|EXAMPLE|untrusted/,
    );
    assert.match(data, /权限不足/);
    assert.equal(check.chatThreads().length, 0);
  } finally {
    check.close();
  }
  console.log(
    "✓ 09e 原生确认取消零访问、重新授权、暗色窄窗、重启不回读、同名版本替换与 403、解除只改本机，5 次 GET",
  );
} finally {
  if (app) await app.close().catch(() => {});
  server.closeAllConnections();
  server.close();
  rmSync(isolated.profile, { recursive: true, force: true });
}
