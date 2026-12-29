import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app;
try {
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.locator(".workbench h1").waitFor();
  const fixture = await page.evaluate(async () => ({
    state: await window.hub.call({ op: "state" }),
    workIndex: await window.hub.call({ op: "workIndex" }),
    chatList: await window.hub.call({ op: "chatList" }),
    assetList: await window.hub.call({ op: "assetList" }),
  }));
  // 只在临时实例内挂起指定读取。构建目录、插件和组织列表均不访问真实服务。
  await app.evaluate(({ BrowserWindow, ipcMain }, data) => {
    BrowserWindow.getAllWindows()[0].setSize(920, 640);
    const { state } = data;
    state.prefs.mode = 2;
    state.auths.push({
      id: "test-ci",
      s: 3,
      name: "测试构建",
      user: "test",
      uid: "test",
      host: "https://ci.invalid",
      tested: 1,
    });
    const pending = new Set([
      "flowIndex",
      "ciCatalog",
      "chatCodexDirectory",
      "dwsAccounts",
      "assetList",
      "localFonts",
    ]);
    globalThis.reads = new Map();
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", (_, { op }) => {
      if (pending.has(op))
        return new Promise((resolve) => globalThis.reads.set(op, resolve));
      if (Object.hasOwn(data, op)) return { data: data[op] };
      if (op === "permission") return { data: { permission: "已授权" } };
      if (["flowSkills", "recipeIndex", "chatFolders"].includes(op))
        return { data: [] };
      return { error: "本次复核不执行其他操作" };
    });
  }, fixture);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  const nav = page.locator(".sidebar");
  const settings = page.locator(".settings-nav");
  /** 在指定目录切页，避免同名按钮选到正文。 */
  function open(name, area = nav) {
    return area.getByRole("button", { name, exact: true }).click();
  }
  /** 只让本次挂起的调用返回，便于核对慢读之后的成功或失败分支。 */
  function finish(op, reply) {
    return app.evaluate(
      (_, [key, result]) => {
        globalThis.reads.get(key)(result);
        globalThis.reads.delete(key);
      },
      [op, reply],
    );
  }
  /** 读屏保留状态名，正文只展示一个图标，按实际容器边界验算位置。 */
  async function check(selector, label, vertical = false) {
    const area = page.locator(selector);
    const status = area.getByRole("status", { name: label, exact: true });
    const mark = status.locator(".orbit-loading");
    await mark.waitFor();
    assert.equal(await status.innerText(), "");
    assert.equal(await area.locator(".orbit-loading").count(), 1);
    assert.doesNotMatch(
      await area.innerText(),
      /正在读取|读取本机计划|加载中|统计本机资产/,
    );
    assert.equal(
      await status.evaluate((el) => getComputedStyle(el).animationName),
      "none",
    );
    const box = await area.boundingBox();
    const icon = await mark.boundingBox();
    assert(Math.abs(icon.x + icon.width / 2 - box.x - box.width / 2) < 1);
    if (vertical)
      assert(Math.abs(icon.y + icon.height / 2 - box.y - box.height / 2) < 1);
    assert(await area.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  }

  await open("智能体编排");
  await check("main > .content", "正在读取任务编排", true);
  await open("构建管理");
  await finish("flowIndex", { error: "上一页的延迟错误" });
  await check(".ci", "正在读取 Jenkins 任务");
  assert.equal(await page.getByText("0 个分组 · 0 个任务").count(), 0);
  assert.equal(await page.getByText("上一页的延迟错误").count(), 0);
  await finish("ciCatalog", { data: [] });
  await page.getByText("当前目录没有匹配的任务").waitFor();

  await open("设置", page.locator("main > header .tools"));
  // 即时返回的空目录应直接显示空状态，观察整个切换过程以捕获一闪而过的图标。
  await page.locator(".settings-panel").evaluate((el) => {
    window.flashes = 0;
    window.watch = new MutationObserver(() => {
      if (el.querySelector(".orbit-loading")) window.flashes++;
    });
    window.watch.observe(el, { childList: true, subtree: true });
  });
  await open("资源管理", settings);
  await page.getByText(/还没有项目。新建项目后/).waitFor();
  assert.equal(
    await page.evaluate(() => {
      window.watch.disconnect();
      return window.flashes;
    }),
    0,
  );

  await open("外观", settings);
  const font = page.getByRole("combobox", { name: "对话字体" });
  const reading = page.getByRole("status", { name: "正在读取本机字体" });
  await reading.waitFor();
  await font.fill("没有匹配的测试字体");
  await page.locator(".select-empty .orbit-loading").waitFor();
  assert.equal(await reading.count(), 1);
  await finish("localFonts", { data: [{ family: "Demo", label: "测试" }] });
  await page.getByText("没有匹配的字体").waitFor();
  await font.press("Escape");

  await open("插件", settings);
  await check(".plugins", "正在读取本机 Codex 目录");
  await finish("chatCodexDirectory", { error: "测试目录不可用" });
  await page.getByRole("alert").getByText("重试").click();
  await check(".plugins", "正在读取本机 Codex 目录");
  await finish("chatCodexDirectory", { data: { entries: [], warnings: [] } });
  await page.getByText("当前分类为空").waitFor();

  await open("认证管理", settings);
  await open("添加服务", page.locator(".settings-heading"));
  await page.getByLabel("服务类型", { exact: true }).selectOption("2");
  const account = page.getByLabel("组织与账号", { exact: true });
  await page.getByRole("status", { name: "正在读取组织与账号" }).waitFor();
  assert(await account.isDisabled());
  assert.equal(
    await account.locator("option:checked").innerText(),
    "选择组织与账号",
  );
  await finish("dwsAccounts", { data: [] });
  await account
    .locator("option")
    .filter({ hasText: "暂无可选账号" })
    .waitFor({ state: "attached" });
  await page.keyboard.press("Escape");

  await open("数据与迁移", settings);
  // 概览与抽屉各自读取资产，先完成概览的失败和重试，避免同名请求互相覆盖。
  await check(".data-summary", "正在统计本机数据占用", true);
  const summary = page.getByLabel("本机数据占用概览");
  assert.equal(await summary.locator("strong").count(), 0);
  await finish("assetList", { error: "测试概览不可用" });
  await page.getByText("测试概览不可用").waitFor();
  assert.equal(await summary.getByText("统计失败", { exact: true }).count(), 3);
  await open("重试统计", page);
  await check(".data-summary", "正在统计本机数据占用", true);
  await finish("assetList", { data: fixture.assetList });
  await summary.getByText("0 个", { exact: true }).waitFor();
  assert.equal(await page.getByText("测试概览不可用").count(), 0);
  await open("查看资产清单", page);
  await check(".sheetbody", "正在统计本机资产", true);
  await finish("assetList", { error: "测试资产不可用" });
  await page.getByText("测试资产不可用").waitFor();
  assert.equal(await page.locator(".sheetbody .orbit-loading").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 窄窗深色、减少动态效果、编排和构建、设置列表、字段、抽屉、失败重试",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
