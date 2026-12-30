import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { desktopTest } from "../../desktop-test.mjs";
import { corpus } from "./semantic-corpus.mjs";

const backend = Number(process.argv[2]);
assert.ok(
  Number.isInteger(backend) &&
    backend > 0 &&
    backend !== 11434 &&
    backend < 65536,
  "请指定隔离 Ollama 的回环端口",
);
const desktop = desktopTest();
const dir = join(desktop.profile, "临时手册");
mkdirSync(dir);
const pairs = corpus(dir),
  target = pairs[2];
const allowed = new Set([
  ...pairs.map((x, i) => "# " + (i + 1) + "\n" + x.body),
  target.query,
  target.anchor,
]);
const errors = [];
let app,
  page,
  embeds = 0,
  offline = false;
// 仅在默认端口空闲时接入隔离 Ollama，拒绝非测试语料。保留真实协议、模型摘要、向量和错误处理。
const relay = createServer(async (req, res) => {
  try {
    if (
      offline ||
      !["/api/show", "/api/tags", "/api/embed"].includes(req.url)
    ) {
      res.writeHead(503).end();
      return;
    }
    let raw = "";
    for await (const data of req) raw += data;
    if (raw) {
      const m = JSON.parse(raw);
      if (
        m.model !== "qwen3-embedding:0.6b" ||
        m.input?.some((x) => !allowed.has(x))
      ) {
        res.writeHead(400).end();
        return;
      }
      if (m.input) embeds++;
    }
    const r = await fetch("http://127.0.0.1:" + backend + req.url, {
      method: req.method,
      headers: { "content-type": "application/json" },
      body: raw || undefined,
      redirect: "error",
    });
    res
      .writeHead(r.status, { "content-type": "application/json" })
      .end(Buffer.from(await r.arrayBuffer()));
  } catch {
    res.writeHead(503).end();
  }
});
/** 在指定面板内区分检索和索引操作。 */
const button = (name, scope = page) =>
  scope.getByRole("button", { name, exact: true });
/** 重开管理页后重新定位语义检索对话框。 */
const panel = () =>
  page.getByRole("dialog", { name: "本机语义检索", exact: true });
/** 通过当前窗口的业务入口读取索引与授权。 */
const call = (m) => page.evaluate((message) => window.hub.call(message), m);
/** 原生选择和确认只使用本次测试目录，不打开可见窗口。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(9500);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ dialog, BrowserWindow }, path) => {
    BrowserWindow.getAllWindows()[0].setSize(1024, 720);
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [path],
    });
    let first = true;
    dialog.showMessageBox = async (_w, props) => {
      if (
        !props?.message?.includes("向量索引") ||
        !props.detail?.includes("qwen3-embedding") ||
        !props.detail?.includes("临时手册") ||
        props.defaultId !== 0
      )
        return { response: 0 };
      const response = first ? 0 : 1;
      first = false;
      return { response };
    };
  }, dir);
  await button("对话").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
}
/** 通过设置的真实资源入口查看授权。 */
async function resources() {
  await button("设置").click();
  await button("资源管理").click();
  await page.getByRole("tab", { name: "知识目录", exact: true }).click();
}
/** 核对实际布局并保留隔离截图。 */
async function capture(name) {
  assert.ok(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every(
        (w) => !w.isVisible() && !w.isFocused(),
      ),
    ),
  );
  assert.deepEqual(
    await panel()
      .locator(".kb-finder,.kb-summary,.kb-semantic,.kb-fields,.sheetbody")
      .evaluateAll((rows) =>
        rows
          .filter((r) => r.scrollWidth > r.clientWidth + 1)
          .map((r) => r.className),
      ),
    [],
  );
  await page.screenshot({
    path: "test-results/semantic-" + name + ".png",
    animations: "disabled",
    scale: "css",
  });
}
try {
  mkdirSync("test-results", { recursive: true });
  relay.listen(11434, "127.0.0.1");
  await once(relay, "listening");
  await launch();
  const provider = await call({
    op: "chatSaveProvider",
    data: {
      name: "对话草稿",
      enabled: true,
      protocol: "chat",
      models: ["demo"],
      host: "http://127.0.0.1:11434/v1",
    },
  });
  await call({ op: "chatDefault", id: provider, model: "demo" });
  const pid = await call({
    op: "chatProject",
    name: "检索手册",
    pinned: false,
  });
  const scope = (await call({ op: "chatProjectDetail", id: pid })).scope;
  await resources();
  await page.getByLabel("知识资料项目").selectOption(scope);
  await button("授权知识目录").click();
  await button("语义检索").click();
  /** 仅填写当前检索面板的查询词。 */
  const search = () => panel().getByLabel("知识全文");
  /** 用可访问状态核对命中来源和降级原因。 */
  const result = () => panel().locator(".kb-finder [role=status]");
  await search().fill(target.query);
  await button("检索资料", panel()).click();
  await result().filter({ hasText: "命中 0 个片段" }).waitFor();
  assert.equal(embeds, 0);
  await button("检查本机模型").click();
  await panel().getByLabel("本机嵌入模型").selectOption("qwen3-embedding:0.6b");
  await button("建立临时索引").click();
  await panel().getByText("已取消建立索引", { exact: false }).waitFor();
  assert.equal(embeds, 0);
  await button("建立临时索引").click();
  await panel()
    .getByText(/本次临时 · 18 个片段/)
    .waitFor();
  assert.equal(embeds, 3);
  await panel().getByLabel("检索方式").selectOption("混合");
  await search().fill(target.query);
  await button("检索资料", panel()).click();
  await result().filter({ hasText: "混合" }).waitFor();
  const expected = panel().locator("details").filter({ hasText: "L5–6" });
  await expected.locator("summary").click();
  assert.ok(
    (await expected.locator("pre").innerText()).includes(target.anchor),
  );
  await capture("light");
  await panel()
    .getByRole("checkbox", { name: /保存在本机数据库/ })
    .check();
  await button("重建本机索引").click();
  await panel()
    .getByText(/保存在本机 · 18 个片段/)
    .waitFor();
  await app.close();
  app = undefined;
  await launch();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await call({ op: "pref", data: { mode: 2 } });
  await resources();
  await button("本机索引").click();
  await panel()
    .getByText(/目录未授权/)
    .waitFor();
  assert.equal(await search().count(), 0);
  await page.keyboard.press("Escape");
  await button("修复目录").click();
  await page
    .locator(".management-row .badge")
    .filter({ hasText: /^已授权$/ })
    .waitFor();
  await button("本机索引").click();
  await panel().getByLabel("检索方式").selectOption("语义");
  await search().fill(target.query);
  await button("检索资料", panel()).click();
  await result().filter({ hasText: "覆盖 18 个片段" }).waitFor();
  await capture("dark");
  offline = true;
  await search().fill(target.anchor);
  await button("检索资料", panel()).click();
  await result().filter({ hasText: "全文" }).waitFor();
  await panel()
    .getByText(/Ollama 不可用/)
    .waitFor();
  await panel().locator("details").filter({ hasText: "L5–6" }).waitFor();
  offline = false;
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await button("对话").click();
  await button("检索手册", page.locator(".chat-history")).click();
  await button(
    "新建对话",
    page.getByRole("tabpanel", { name: "会话" }),
  ).click();
  await page.getByLabel("输入消息", { exact: true }).fill("核对@");
  await page.getByRole("option", { name: /^知识/ }).click();
  const input = page.getByRole("combobox", { name: "搜索知识" });
  await input.fill(target.query);
  await button("本机混合检索").click();
  await page.getByRole("option", { name: /L5–6/ }).click();
  assert.match(await page.getByLabel("引用正文").inputValue(), /合并补查一次/);
  await button("加入引用").click();
  assert.equal(await page.locator(".chat-composer .chat-files").count(), 1);
  await button("分配评审").click();
  await button("知识与记忆").click();
  await page.getByLabel("资料项目", { exact: true }).selectOption(scope);
  await page.getByLabel("知识全文").fill(target.query);
  await page.getByLabel("检索方式").selectOption("混合");
  await button("检索资料").click();
  const detail = page.locator(".kb-finder details").filter({ hasText: "L5–6" });
  await detail.locator("summary").click();
  assert.match(await detail.locator("pre").innerText(), /合并补查一次/);
  await button("作为项目记忆依据", detail).click();
  await page.getByLabel("记忆主题").waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 真实 Ollama 对照、取消与重建、双主题、重启后重新授权、回退全文、项目 @ 知识引用，仅保留草稿",
  );
} catch (e) {
  if (page && !page.isClosed())
    console.error(
      (await page.locator("body").innerText()).slice(-650),
      errors,
      embeds,
    );
  throw e;
} finally {
  await app?.close();
  relay.closeAllConnections();
  relay.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
