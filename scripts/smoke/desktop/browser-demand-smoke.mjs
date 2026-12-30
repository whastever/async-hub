import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 回环站点与独立端口的框架均为测试内容，不接触用户浏览器或其页面。
const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-web-mark-")));
const project = mkdtempSync(join(root, "demo-"));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root });
const child = createServer((_, res) =>
  res.end("<button>UNAVAILABLE_FRAME</button>"),
);
const site = createServer((_, res) => {
  res.setHeader("Content-Type", "text/html;charset=utf-8");
  res.end(
    "<style>body{margin:0}button,input,iframe{display:block;position:fixed;left:15%;width:25%;height:12%;font:20px system-ui}button{top:12%}input{top:36%}iframe{top:60%}</style>" +
      '<button data-source-file="App.tsx" data-source-line="2">提交订单</button><input type="password" value="PRIVATE_INPUT"><iframe src="http://127.0.0.1:' +
      child.address().port +
      '/"></iframe>',
  );
});
let app, page, bar;
const errors = [];
/** 业务调用经原 IPC 和引擎，主窗口不得代发网页工具栏命令。 */
const call = (cmd) => page.evaluate((m) => window.hub.call(m), cmd);
/** 只给当前临时实例提供原生弹窗与目录选择替身。 */
async function launch() {
  app = await sample.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ dialog }, folder) => {
    dialog.showMessageBox = async () => ({ response: 1 });
    dialog.showMessageBoxSync = () => 1;
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [folder],
    });
  }, project);
  await call({ op: "state" });
}
/** 拖动真实预览图选中网页的固定相对区域。 */
async function capture(y, expected) {
  await bar.click("#capture");
  const image = bar.locator("img");
  await image.waitFor();
  await bar.waitForFunction(
    () => document.querySelector("img").naturalWidth > 0,
  );
  const rect = await image.boundingBox();
  await bar.mouse.move(
    rect.x + rect.width * 0.16,
    rect.y + rect.height * (y - 0.05),
  );
  await bar.mouse.down();
  await bar.mouse.move(
    rect.x + rect.width * 0.39,
    rect.y + rect.height * (y + 0.05),
  );
  await bar.mouse.up();
  await bar.fill("textarea", "发现按钮错位");
  await bar.click("#locate");
  await bar
    .locator("#status")
    .filter({ hasText: expected })
    .waitFor()
    .catch(async (e) => {
      console.error(await bar.innerText("#status"));
      throw e;
    });
  assert.doesNotMatch(
    await bar.innerText("#status"),
    /UNAVAILABLE_FRAME|PRIVATE_INPUT/,
  );
}
/** 不调用真实网站，仅在自建测试页模拟同站导航或页面版本变化。 */
async function update(script) {
  await app.evaluate(
    ({ webContents }, script) =>
      webContents
        .getAllWebContents()
        .find(
          (w) =>
            w.getURL().startsWith("http://127.0.0.1:") &&
            w.getURL().includes("/order"),
        )
        .executeJavaScript(script),
    script,
  );
}
try {
  child.listen(0, "127.0.0.1");
  await once(child, "listening");
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const base = "http://127.0.0.1:" + site.address().port;
  await launch();
  const canvas = randomUUID();
  const first = {
    canvas,
    action: { kind: "新建", goal: "订单按钮对齐", scope: "订单页" },
    revision: 0,
    requestId: randomUUID(),
  };
  const { ticket } = await call({ op: "demandPreview", ...first });
  await call({ op: "demandDecide", ...first, ticket, accept: true });
  const draft = randomUUID();
  writeFileSync(
    join(project, "App.tsx"),
    "export function Buy(){\nreturn <button>提交订单</button>\n}",
  );
  const [folder] = await call({ op: "chatFolderPick", draft, single: true });
  await call({
    op: "chatProject",
    name: "订单",
    pinned: false,
    folders: { draft, previous: [], selected: [folder.id] },
  });
  await call({
    op: "pref",
    data: {
      preferenceDrafts: {
        embedded: true,
        browserPlugin: true,
        fullUrl: false,
        attachment: "始终包含",
      },
    },
  });
  await call({ op: "browserControl", data: { action: "connect" } });
  await call({
    op: "browserControl",
    data: {
      action: "open",
      url: base + "/order?fake=private#fragment",
      agent: false,
    },
  });
  bar = app.windows().find((w) => w.url().startsWith("data:text/html"));
  bar.setDefaultTimeout(5500);
  bar.on("pageerror", (e) => errors.push(e.message));
  await capture(0.42, "无法安全定位");
  await bar.click("#cancel");
  await capture(0.66, "无法安全定位");
  await bar.click("#cancel");
  await capture(0.18, "提交订单");
  await update('location.hash="another"');
  await bar.click("#locate");
  await bar.locator("#status").filter({ hasText: "已变化" }).waitFor();
  await bar.click("#cancel");
  console.log("✓ 隐藏内置浏览器，输入框、独立端口框架和导航后旧选区安全降级");
  for (const pass of [0, 1]) {
    if (pass)
      await update(
        'document.querySelector("button").removeAttribute("data-source-file");document.querySelector("button").style.background="skyblue"',
      );
    await capture(0.18, pass ? "无源码映射" : "提交订单");
    await bar.click("#demand");
    const modal = page.getByRole("dialog", { name: "关联网页标注" });
    await modal.waitFor().catch(async (e) => {
      console.error(await bar.innerText("#status"));
      throw e;
    });
    await modal.getByLabel("已有需求").selectOption(canvas);
    await modal.getByLabel("需求节点").selectOption(canvas);
    await modal.getByLabel("期望").fill(pass ? "颜色已确认" : "右侧对齐");
    await modal.getByLabel("复现位置", { exact: false }).fill("订单页底部");
    await modal.getByText("预览批注").click();
    await modal.getByText("确认保存批注").waitFor();
    assert.equal(
      (await call({ op: "demandDocument", canvas })).revision,
      1 + pass,
    );
    if (!pass) {
      await modal.getByText("返回编辑").click();
      assert.equal(await modal.getByLabel("期望").inputValue(), "右侧对齐");
      await modal.getByText("预览批注").click();
    }
    assert(
      await modal
        .locator("img")
        .evaluate((e) => e.naturalWidth > 0 && e.naturalWidth < innerWidth),
    );
    assert(
      await modal
        .locator(".dm-web-body")
        .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
    );
    await page.screenshot({
      path: "test-results/browser-preview-" + pass + ".png",
      scale: "css",
    });
    await modal.getByText("确认保存批注").click();
    await modal.waitFor({ state: "hidden" });
    const doc = await call({ op: "demandDocument", canvas });
    assert.equal(doc.revision, pass + 2);
    assert.equal(doc.annotations[pass].web.origin, base);
    assert.equal(doc.annotations[pass].web.target.text, "提交订单");
    assert.equal(!!doc.annotations[pass].web.target.source, !pass);
    assert.doesNotMatch(
      JSON.stringify(doc),
      /fake=private|fragment|PRIVATE_INPUT|iVBOR/,
    );
    assert.equal((await call({ op: "chatList" })).threads.length, 0);
  }
  console.log(
    "✓ 明确选区、核对现象与期望后保存两次，浏览器不自动发信，文稿不带图片或查询参数",
  );

  await app.close();
  app = undefined;
  await launch();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.getByRole("button", { name: "打开需求画布", exact: true }).click();
  await page.locator(".dm-result").filter({ hasText: "订单按钮对齐" }).click();
  await page.getByRole("button", { name: "需求文稿", exact: true }).click();
  const evidence = page
    .locator(".dm-web-evidence")
    .filter({ hasText: "App.tsx" })
    .first();
  await evidence.getByText("查看网页选区").click();
  await evidence.getByLabel("对照截图").selectOption({ index: 1 });
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".dm-web-evidence img").length === 2 &&
      [...document.querySelectorAll(".dm-web-evidence img")].every(
        (e) => e.naturalWidth > 0,
      ),
  );
  await page.screenshot({path:"test-results/browser-compare.png",scale:"css"});
  await evidence.getByText("核对源码标记").click();
  await evidence.getByLabel("绑定目录").selectOption(folder.id);
  await evidence.getByText("核对对应行").click();
  await evidence.getByRole("button", { name: /查看 App.tsx 第 2 行/ }).click();
  await page
    .getByText("return <button>提交订单</button>", { exact: false })
    .first()
    .waitFor();
  await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.playState==="running"&&a.effect?.getComputedTiming().iterations===1).map(a=>a.finished.catch(()=>{}))));
  assert.equal(await page.locator(".source-code [data-selected=true]").getAttribute("data-number"),"2");
  await page.screenshot({
    path: "test-results/browser-source.png",
    scale: "css",
  });
  assert.deepEqual(errors, []);
  console.log(
    "✓ 重启后在同一节点对照两次选区，手选绑定、匹配代码与行号后只读打开",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  for (const s of [site, child]) {
    s.closeAllConnections();
    s.close();
  }
  rmSync(root, { recursive: true, force: true });
}
