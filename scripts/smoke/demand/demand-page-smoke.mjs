import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app;
try {
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const region = page.getByRole("region", { name: "需求画布", exact: true });
  /** 使用实际窗口尺寸检查正文，不用浏览器缩放替代布局。 */
  async function resize(width, height) {
    await app.evaluate(
      ({ BrowserWindow }, [w, h]) =>
        BrowserWindow.getAllWindows()[0].setSize(w, h),
      [width, height],
    );
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => resolve(true)),
          ),
        ),
    );
  }
  /** 保留当前合成资料的界面供可选的视觉复核，默认不写图。 */
  async function inspect(name) {
    assert(
      await region.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      name,
    );
    // 等待子页选中态结束过渡，截图和页面标题保持一致。
    await region.evaluate((el) => Promise.all(
      el.getAnimations({ subtree: true })
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished.catch(() => {})),
    ));
    if (process.env.CANVAS_SHOTS)
      await page.screenshot({ path: name + ".png", scale:"css" });
  }
  /** 只执行画布区域内明确命名的动作。 */
  async function click(name) {
    await region.getByRole("button", { name, exact: true }).click();
  }
  /** 按目录右缘和正文边界校验输入框本身的中心，允许亚像素取整。 */
  async function checkPromptCenter() {
    const area = await region.boundingBox();
    const side = await region.locator(".dm-directory").boundingBox();
    const prompt = await region.locator(".dm-prompt").boundingBox();
    const dx = prompt.x + prompt.width / 2 - (side.x + side.width + area.x + area.width) / 2;
    const dy = prompt.y + prompt.height / 2 - (side.y + area.y + area.height) / 2;
    assert(Math.abs(dx) <= 1 && Math.abs(dy) <= 1, JSON.stringify({ dx, dy }));
  }
  await resize(1440, 920);
  const nav = page.getByRole("navigation", { name: "主导航" });
  const section = nav.getByRole("group", { name: "研发与交付" });
  const entry = section.getByRole("button", { name: "打开需求画布", exact: true });
  // 研发工作区收起时，画布仍可直接进入，且只有自己的入口高亮。
  await entry.waitFor();
  assert.deepEqual(await section.locator(".nav-link").allTextContents(), [
    "研发工作区", "需求画布", "智能体编排", "构建管理",
  ]);
  await entry.click();
  await region.getByLabel("需求目标").waitFor();
  const settings = region.locator(".dm-top").getByRole("button", { name: "设置", exact: true });
  assert(await settings.isVisible());
  assert.equal(await entry.getAttribute("aria-current"), "page");
  assert.deepEqual(await section.locator(".selected").allTextContents(), ["需求画布"]);
  if (process.env.CANVAS_SHOTS)
    await section.screenshot({ path: "canvas-navigation.png", scale: "css" });
  await section.getByRole("button", { name: "研发工作区", exact: true }).click();
  await region.waitFor({ state: "hidden" });
  const submenu = section.getByRole("group", { name: "研发工作区子菜单" });
  assert.deepEqual(await submenu.getByRole("button").allTextContents(), [
    "需求工作区", "个人待办", "多仓库",
  ]);
  assert.equal(await submenu.locator('[aria-current="page"]').innerText(), "需求工作区");
  await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
  await entry.click();
  await region.getByLabel("需求目标").waitFor();
  assert.equal(await entry.getAttribute("aria-current"), "page");
  await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await inspect("home");
  await checkPromptCenter();
  await click("运行统计");
  await region.getByText("暂无此类样本").waitFor();
  await inspect("statistics");
  await click("画布设置");
  const stop = region.getByLabel("确认停止画布派发");
  await stop.check();
  await click("需求探索");
  await click("画布设置");
  assert.equal(await stop.isChecked(), false);
  await inspect("settings");
  await stop.check();
  await click("停用画布");
  await region.getByText(/画布已停用 · 仅可查阅/).waitFor();
  await click("需求管理");
  await region.getByText("暂无需求").waitFor();
  await click("画布设置");
  await click("重新开启画布");
  await stop.waitFor();
  await click("需求探索");
  await click("预览消息中心示例");
  await click("采纳");
  await region.locator(".dm-tile").first().waitFor();
  await inspect("split");
  const total = await region.locator(".dm-tile").count();
  assert.equal(total, 13);
  await region.locator(".dm-rail-title").getByText("前端交互", {exact:true}).waitFor();
  const input = region.getByLabel("讨论输入");
  await input.fill("拆成空状态和筛选");
  await input.press("Enter");
  await region.locator(".dm-map [aria-label='空状态']").waitFor();
  assert.equal(await region.locator(".dm-tile").count(), total + 2);
  await click("撤销");
  await region.locator(".dm-map [aria-label='空状态']").waitFor({state:"detached"});
  assert.equal(await region.locator(".dm-tile").count(), total);
  await region.locator(".dm-map [aria-label='技术选型']").click();
  await region.locator(".dm-log").getByText(/采用 SSE 推送新消息/).first().waitFor();
  await input.fill("改成 WebSocket");
  await input.press("Enter");
  await region.getByRole("button", {name:/比较替代 .*SSE/}).click();
  await region.locator(".dm-card").getByText(/替代原决定/).waitFor();
  await click("拒绝");
  await region.locator(".dm-card").waitFor({state:"hidden"});
  await region.locator(".dm-map [aria-label='前端交互']").click();
  await region.locator(".dm-rail-title").getByText("前端交互", {exact:true}).waitFor();
  await input.fill("保留原讨论");
  await click("清单");
  const rows = region.locator(".dm-list-item");
  assert.equal(await rows.count(), total);
  const front = rows.filter({has:page.getByText("前端交互",{exact:true})});
  await rows.nth(1).click();
  await region.locator(".dm-rail-title").getByText("需求范围",{exact:true}).waitFor();
  assert.equal(await input.inputValue(), "");
  await input.fill("子任务草稿");
  await front.click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="讨论输入"]').value==="保留原讨论");
  await rows.nth(1).click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="讨论输入"]').value==="子任务草稿");
  await front.click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="讨论输入"]').value==="保留原讨论");
  await inspect("list");
  await click("全部需求");
  const directory = region.getByRole("complementary", { name: "画布目录" });
  await directory.locator(".dm-rows .dm-result").waitFor();
  const bounds = await directory.boundingBox();
  const goal = await region.getByLabel("需求目标").boundingBox();
  assert(bounds.x + bounds.width <= goal.x);
  await region.getByLabel("需求目标").fill("保留探索内容");
  await click("需求管理");
  await region.getByRole("heading", { name: "需求管理" }).waitFor();
  assert.equal(await region.getByLabel("需求目标").count(), 0);
  await inspect("management");
  await click("查看删除影响");
  await click("取消删除");
  await click("返回需求探索");
  assert.equal(await region.getByLabel("需求目标").inputValue(), "保留探索内容");
  await inspect("directory");
  await checkPromptCenter();
  await click("缩略图视图");
  await region.locator(".dm-sketch").waitFor();
  // 目录缩略图最多取前 12 项，完整清单与画布已在上面逐一核对数量。
  assert.equal(await region.locator(".dm-sketch rect").count(), Math.min(12, total));
  await inspect("gallery");
  await click("清单视图");
  await region.getByLabel("搜索需求").fill("不存在的目标");
  await region.getByText("没有匹配的需求").waitFor();
  await region.getByLabel("搜索需求").fill("消息中心");
  await region.locator(".dm-rows .dm-result").click();
  assert.equal(await input.inputValue(), "保留原讨论");
  await resize(980, 720);
  assert.equal(await entry.getAttribute("aria-current"), "page");
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  // 等待主题颜色过渡完成后核对稳定态。
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished.catch(() => {})),
    ),
  );
  await inspect("narrow");
  await click("全部需求");
  await inspect("dark");
  await checkPromptCenter();
  // 原生窗口有最小宽度，单独约束画布正文以覆盖容器查询的窄栏分支。
  await region.evaluate((el) => { el.style.maxWidth = "700px"; });
  await click("运行统计");
  await region.getByLabel("样本类别").waitFor();
  const tabs = await directory.getByRole("navigation", { name: "画布子页面" }).boundingBox();
  const stats = await region.getByRole("heading", { name: "运行统计" }).boundingBox();
  assert(tabs.y + tabs.height <= stats.y);
  await inspect("dark-statistics");
  await click("画布设置");
  await inspect("dark-settings");
  await click("需求探索");
  await region.getByLabel("需求目标").fill("无模型也能建立需求");
  await click("建立画布");
  // 窄窗首先进入根讨论，返回画布后再核对可见的根节点。
  await region.locator(".dm-rail-title").getByText("无模型也能建立需求", {exact:true}).waitFor();
  assert.equal(await region.locator(".dm-card").count(), 0);
  await region.getByText(/暂无可用模型，未发送/).waitFor();
  assert.equal(await region.locator(".dm-log .dm-quote").count(), 0);
  await click("返回画布");
  await region.locator(".dm-tile").getByText("无模型也能建立需求", {exact:true}).waitFor();
  assert(await settings.isVisible());
  await click("关闭");
  assert.equal(await region.count(), 0);
  await entry.click();
  await settings.click();
  await page.getByRole("article", { name: "通用", exact: true }).waitFor();
  assert.equal(await region.count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "PASS 画布一级导航、侧栏折叠、独立页面、示例、真实缩略图、清单、检索、讨论草稿和窄窗深色",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
