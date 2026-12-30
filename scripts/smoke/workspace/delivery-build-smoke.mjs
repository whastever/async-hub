import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { Store } from "../../../apps/engine/src/store.ts";
import fixtures from "../../../tests/workspace/delivery-fixture.ts";

const isolated = desktopTest(),
  sample = fixtures.sampleCheckouts(),
  errors = [],
  posts = [],
  requests = [];
let app, page;
const finished = {
  number: 42,
  queueId: 5,
  building: false,
  result: "SUCCESS",
  timestamp: Date.now(),
  duration: 45,
  actions: [{ lastBuiltRevision: { SHA1: sample.a.head } }],
};
const server = createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const path = u.pathname;
  requests.push(req.method + " " + path);
  if (req.method === "POST") {
    let form = "";
    for await (const chunk of req) form += chunk;
    posts.push([path, form]);
    if (path === "/job/TEST-H5/buildWithParameters") {
      req.socket.destroy();
      return;
    }
    res.writeHead(201, { location: "/queue/item/5/" });
    res.end();
    return;
  }
  const job = path.split("/")[2];
  const value = path.endsWith("/whoAmI/api/json")
    ? { authenticated: true, anonymous: false, name: "demo" }
    : path === "/queue/item/5/api/json"
      ? { id: 5, executable: { number: 42 } }
      : path === "/job/TEST-A/42/api/json"
        ? finished
        : u.searchParams.get("tree")?.startsWith("builds[")
          ? { builds: [{ ...finished, number: 43 }] }
          : path.startsWith("/job/")
            ? {
                name: job,
                _class: "hudson.model.FreeStyleProject",
                buildable: true,
                inQueue: false,
                property: [
                  {
                    parameterDefinitions: [
                      {
                        _class: "hudson.model.StringParameterDefinition",
                        name: "BRANCH",
                      },
                    ],
                  },
                ],
              }
            : undefined;
  res.writeHead(value ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify(value ?? {}));
});
/** 精确定位构建核对、提交和预检入口。 */
const button = (name) => page.getByRole("button", { name, exact: true });
/** 从隐藏窗口经同一业务桥读写本次隔离样例。 */
const call = (m) => page.evaluate((msg) => window.hub.call(msg), m);
/** 逐仓核对版本，不把相邻工作树的回执当成本仓结果。 */
const row = (name) => page.getByRole("article", { name: name + " 预检" });
/** 隐藏实例启动后只为本次进程注入系统确认替身。仅允许指向临时端口的测试 Job。 */
async function open(host) {
  app = await isolated.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow, dialog }, origin) => {
    BrowserWindow.getAllWindows()[0].setSize(920, 640);
    globalThis.checked = [];
    dialog.showMessageBox = async (_window, opts) => {
      if (
        !opts.message.includes("Jenkins") ||
        !opts.detail.includes(origin) ||
        !opts.detail.includes("清单 v1")
      )
        return { response: 0 };
      globalThis.checked.push(opts.detail);
      // 暂停两次本机确认，验证此时换环境或换认证绝不能沿用原授权。
      if ([2, 3].includes(globalThis.checked.length))
        await new Promise((resolve) => {
          globalThis.resumeBuild = resolve;
        });
      return { response: globalThis.checked.length > 1 ? 1 : 0 };
    };
  }, host);
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  await button("研发工作区").press("ArrowRight");
  await button("需求工作区").click();
  await button("查看清单 v1").click();
  await button("只读预检").click();
  await row("A").waitFor();
}
/** 核对当前仓库和预设后进入与构建管理共用的编辑表单。 */
async function manual(name, preset, head) {
  const card = row(name);
  await card.getByRole("button", { name: "选择构建预设" }).click();
  await card.getByLabel("构建预设").selectOption(preset.id);
  await card.getByRole("button", { name: "打开手动构建" }).click();
  const form = page.getByRole("dialog", { name: "手动构建" });
  await form.getByText(/本次修改只用于/).waitFor();
  await form.getByRole("textbox").fill("feature");
  await button("核对构建").click();
  const review = page.getByRole("dialog", { name: "核对构建" });
  assert((await review.innerText()).includes(head));
  assert((await review.innerText()).includes("feature"));
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = "http://127.0.0.1:" + server.address().port;
  const auth = { host, s: 3, user: "demo", name: "隔离构建", id: randomUUID() };
  const db = new Store(join(isolated.profile, "hub.sqlite"));
  const { space, id, choices, repos } = await fixtures.deliverySetup(
    db,
    sample,
  );
  const { web } = fixtures.deliveryProofs(db, sample);
  const helper = fixtures.deliveryEngine(db);
  db.putAuth({ ...auth, uid: "demo", tested: 1, cipher: "test" });
  const presets = ["TEST-A", "TEST-H5"].map((name) => ({
    id: randomUUID(),
    authId: auth.id,
    user: auth.user,
    job: [name],
    values: { BRANCH: "main" },
    name,
    group: "测试",
  }));
  for (const p of presets) db.putPreset(p);
  await helper.call({
    op: "workSave",
    data: { ...space, presets: presets.map((p) => p.id), runs: [web.id] },
  });
  choices.find((c) => c.repo === repos.find((r) => r.name === "web").id).build =
    web.id;
  const draft = await helper.call({ op: "deliveryPreview", id, choices });
  await helper.call({ op: "deliveryFreeze", id, choices, key: draft.key });
  helper.engine.close();
  mkdirSync("test-results", { recursive: true });
  await open(host);
  assert.deepEqual(requests, []);
  await call({
    op: "authenticate",
    save: true,
    data: { ...auth, token: "temporary-local" },
  });
  await manual("A", presets[0], sample.a.head);
  assert.deepEqual(posts, []);
  await button("提交构建").click();
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("button")).some(
      (b) => b.textContent === "提交构建" && !b.disabled,
    ),
  );
  assert.deepEqual(posts, []);
  assert.equal(await app.evaluate(() => globalThis.checked.length), 1);
  const mapping = {
    op: "ciMapping",
    data: {
      authId: auth.id,
      user: auth.user,
      job: presets[0].job,
      defaultEnv: "UAT",
      params: [],
    },
  };
  for (const drift of ["environment", "account"]) {
    await button("提交构建").click();
    const deadline = Date.now() + 5000;
    while (!(await app.evaluate(() => !!globalThis.resumeBuild))) {
      if (Date.now() > deadline) throw new Error("未收到待确认的构建");
      await wait(25);
    }
    if (drift === "environment") await call({ ...mapping, remove: false });
    else
      await call({
        op: "authenticate",
        save: true,
        data: { ...auth, token: "renewed-local" },
      });
    await app.evaluate(() => {
      globalThis.resumeBuild();
      delete globalThis.resumeBuild;
    });
    await page
      .getByRole("dialog", { name: "手动构建" })
      .getByText(/构建确认期间/)
      .waitFor();
    assert.deepEqual(posts, [], "原确认已过期，不应向 Jenkins 提交");
    if (drift === "environment") await call({ ...mapping, remove: true });
    await button("核对构建").click();
  }
  await button("提交构建").click();
  await row("A")
    .getByText(/队列 5/)
    .waitFor();
  assert.match(await row("A").innerText(), /等待原任务跟踪完成/);
  assert.deepEqual(posts, [
    ["/job/TEST-A/buildWithParameters", "BRANCH=feature"],
  ]);
  // 显式等待引擎的两次轮询完成，不能把页面返回的异步对象当成成功状态。
  const end = Date.now() + 24000;
  while (
    !(await call({ op: "state" })).builds.some(
      (b) => b.job[0] === "TEST-A" && b.status === "成功",
    )
  ) {
    if (Date.now() > end) throw new Error("未收到隔离 Jenkins 成功回执");
    await wait(250);
  }
  await button("重新预检").click();
  await row("A")
    .getByText(/队列 5/)
    .waitFor();
  assert.match(await row("A").innerText(), /构建 · 一致/);
  await row("A").getByText("构建 · 一致").waitFor();
  await row("A").getByRole("button", { name: "查询原构建" }).click();
  await row("A").getByText("构建 · 一致").waitFor();
  await row("web").getByText("子模块 A · 已变化").waitFor();
  await row("B").getByText("未提交 · 已变化").waitFor();
  await page.getByText(/提测摘要 v1/).click();
  const summary = page.locator(".edition-release");
  assert.match(await summary.innerText(), /队列 5 · #42 · 成功/);
  assert.match(await summary.innerText(), /本版未签收/);
  assert.equal(
    await summary.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );
  await summary.locator("summary").scrollIntoViewIfNeeded();
  await page.screenshot({
    path: "test-results/delivery-summary.png",
    scale: "css",
  });
  await manual("h5", presets[1], sample.h5.head);
  await button("提交构建").click();
  await row("h5")
    .getByText(/提交回执不明/)
    .waitFor();
  await row("h5").getByRole("button", { name: "查询任务历史" }).click();
  await page
    .getByRole("dialog", { name: "最近 30 次构建" })
    .getByText("#43", { exact: true })
    .waitFor();
  assert.equal(posts.length, 2);
  await app.close();
  const prior = requests.length;
  await open(host);
  await row("h5")
    .getByText(/提交回执不明/)
    .waitFor();
  assert.equal(
    await row("h5").getByRole("button", { name: "选择构建预设" }).count(),
    0,
  );
  assert.equal(requests.length, prior);
  assert.equal(posts.length, 2);
  assert.equal((await call({ op: "deliveryRead", id })).key, draft.key);
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every(
        (w) => !w.isVisible() && !w.isFocused(),
      ),
    ),
    true,
  );
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 隐藏窗口手动选预设与改参、取消、审批中换环境与换凭据均拒绝、回环受理、逐仓证明、断连查历史、重启零重发",
  );
} catch (e) {
  if (page && !page.isClosed())
    console.error(
      (await page.locator("dialog[open]").allInnerTexts()).map((t) =>
        t.slice(0, 1600),
      ),
      errors,
      requests.slice(-10),
    );
  throw e;
} finally {
  await app?.close();
  server.closeAllConnections();
  server.close();
  sample.close();
  rmSync(isolated.profile, { recursive: true, force: true });
}
