import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { desktopTest } from "./desktop-test.mjs";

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
    if (process.env.CANVAS_SHOTS)
      await page.screenshot({ path: name + ".png" });
  }
  /** 只执行画布区域内明确命名的动作。 */
  async function click(name) {
    await region.getByRole("button", { name, exact: true }).click();
  }
  await resize(1440, 920);
  const entry = page.getByRole("button", { name: "打开需求画布", exact: true });
  if (!(await entry.isVisible()))
    await page
      .getByRole("button", { name: "研发工作区", exact: true })
      .first()
      .click();
  await entry.click();
  await region.getByLabel("需求目标").waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await inspect("home");
  await click("预览消息中心示例");
  await click("采纳");
  await region.locator(".dm-tile").first().waitFor();
  await inspect("split");
  const total = await region.locator(".dm-tile").count();
  assert(total > 1);
  const input = region.getByLabel("讨论输入");
  await input.fill("保留原讨论");
  await click("清单");
  const rows = region.locator(".dm-list-item");
  assert.equal(await rows.count(), total);
  await rows.nth(1).click();
  assert.equal(await input.inputValue(), "保留原讨论");
  await inspect("list");
  await click("全部需求");
  await region.locator(".dm-sketch").waitFor();
  assert.equal(await region.locator(".dm-sketch rect").count(), total);
  await inspect("gallery");
  await click("清单视图");
  await region.getByLabel("搜索需求").fill("不存在的目标");
  await region.getByText("没有匹配的需求").waitFor();
  await region.getByLabel("搜索需求").fill("消息中心");
  await region.locator(".dm-rows .dm-result").click();
  assert.equal(await input.inputValue(), "保留原讨论");
  await resize(980, 720);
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
  await click("关闭");
  assert.equal(await region.count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "PASS 独立页面、示例、真实缩略图、清单、检索、讨论草稿和窄窗深色",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
