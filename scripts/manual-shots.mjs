import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

// 手册仅显式采集隔离脚本中的合成数据，普通冒烟不写图片。
const enabled = process.argv.includes("--manual");
const folder = join(process.cwd(), "test-results", "manual");

/** 固定隐藏窗口的内容区域，不修改真实用户的窗口或显示器设置。 */
export async function prepareShots(app, p) {
  if (!enabled) return;
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win.isVisible() || win.isFocused())
      throw Error("仅允许从隐藏窗口采集手册");
    win.setContentSize(1440, 940, false);
  });
  await p.evaluate(() => document.fonts.ready.then(() => true));
}

/** 只写明确选定的演示步骤。跳过包含已填密码或原始私有标识的画面。 */
export async function shot(p, name, focus) {
  if (!enabled) return;
  assert.match(name, /^[a-z0-9-]+$/);
  if (focus) await focus.scrollIntoViewIfNeeded();
  await p.mouse.move(2, 2);
  await p.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
      ),
  );
  const safe = await p.evaluate(
    () =>
      ![...document.querySelectorAll('input[type="password"]')].some(
        (input) => input.value && input.getBoundingClientRect().width,
      ) &&
      !/示例秘密|原始审批文本|原始错误标记|仅附件|临时口令|\/Users\/|\/private\/|temporary-local/.test(
        document.body.innerText,
      ),
  );
  assert(safe, "跳过含私有标记的手册图片 " + name);
  mkdirSync(folder, { recursive: true });
  await p.screenshot({
    path: join(folder, name + ".png"),
    animations: "disabled",
    scale: "css",
  });
  console.log("手册配图", name);
  const choices = await p
    .locator('input[type="checkbox"]:visible')
    .evaluateAll((els) => els.map((el) => [el.offsetWidth, el.offsetHeight]));
  // 和画布既有检查统一，确保整个选项区域可读，不能只验证 click 成功。
  assert(
    choices.every(([w, h]) => w >= 12 && w <= 20 && h >= 12 && h <= 20),
    name + " 的复选框尺寸异常 " + JSON.stringify(choices.slice(0, 3)),
  );
  if (name.startsWith("rule-editor")) {
    const row = await p
      .locator('input[aria-label="模拟日期"]')
      .evaluate((input) => {
        const label = input.previousElementSibling;
        const title = label.querySelector("b");
        return {
          width: label.offsetWidth,
          lines: title.getClientRects().length,
        };
      });
    assert(row.width > 0 && row.lines === 1, "模拟运行说明不能被日期挤成竖排");
  }
}

/** 展示未连接服务时可用的入口与本机示例，不保存计划，也不运行。 */
export async function guideStart({ menu, p, call }) {
  await p.getByText("连接你的开发工具", { exact: true }).waitFor();
  await shot(p, "first-open");
  await menu("智能体编排", "任务编排");
  await p.getByText("打开示例画布", { exact: true }).waitFor();
  await shot(p, "flow-home");
  await p.getByText("打开示例画布", { exact: true }).click();
  await p.getByRole("button", { name: "依赖与交接", exact: true }).click();
  await p
    .locator(".flow-neighbours")
    .getByText(/交接 事实摘要/)
    .first()
    .waitFor();
  await shot(p, "canvas");
  assert.equal((await call({ op: "flowIndex" })).count, 0);
}

/** 使用本机测试账号在查询范围、计划和预览页间切换，绝不试查或保存到实际服务。 */
export async function guideTask({ p, call }) {
  await p.getByTitle("任务管理", { exact: true }).click();
  await p.getByRole("button", { name: "新建任务", exact: true }).click();
  const d = p.locator("dialog[open]").last();
  await d.getByLabel("任务名称").fill("退款项目 · 我的审核与指派");
  await d.getByText("下一步", { exact: true }).click();
  await d.getByRole("checkbox", { name: "指派给我" }).check();
  await shot(p, "monitor-scope");
  await d.getByText("下一步", { exact: true }).click();
  await d.getByLabel("间隔分钟").waitFor();
  await shot(p, "monitor-time");
  await d.getByText("下一步", { exact: true }).click();
  await d.getByText("试查", { exact: true }).waitFor();
  await shot(p, "monitor-confirm");
  assert.equal((await call({ op: "state" })).logs.length, 0);
}

/** 使用停用的任务和本机静态样例展示各处入口，不触发联网或开启规则。 */
export async function guideTour({ app, p, menu, call }) {
  const [x, y] = (await call({ op: "workIndex" })).actions;
  await call({ op: "follow", key: x.id, data: { status: "等待他人" } });
  await call({
    op: "follow",
    key: y.id,
    data: { status: "待跟进", until: Date.now() + 3600000 },
  });
  await p
    .getByLabel("今日行动", { exact: true })
    .getByText("稍后处理 1")
    .waitFor();
  await shot(p, "workbench");
  await menu("研发工作区", "个人待办");
  await p.getByLabel("责任筛选").waitFor();
  await shot(p, "daily");
  await menu("研发工作区", "多仓库");
  await p.getByText("web", { exact: true }).first().waitFor();
  await shot(p, "repos");
  await menu("构建管理", "构建历史");
  await p.getByText(/本机提交记录/).waitFor();
  await shot(p, "build-history");
  await p.getByTitle("自动化", { exact: true }).click();
  await p.getByText("从模板新建", { exact: true }).waitFor();
  await shot(p, "rules");
  await p.getByText("新增审核", { exact: true }).click();
  await p.getByLabel("规则名称").waitFor();
  await shot(p, "rule-editor");
  if (!enabled) return;
  // 按应用最小窗口核对深色主题，保留勾选、预览和读回路径。
  await call({ op: "pref", data: { mode: 2 } });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(920, 640, false),
  );
  await p.locator('html[data-theme="dark"] .sidebar.compact').waitFor();
  const preview = p.getByText("预览命中", { exact: true });
  await shot(p, "rule-editor-small", preview);
  await preview.click();
  await p
    .getByText(/模拟命中 \d+ 项/)
    .first()
    .waitFor();
  await p.keyboard.press("Escape");
  await p.locator("dialog[open]").waitFor({ state: "hidden" });
  await p.getByTitle("设置", { exact: true }).click();
  await p
    .getByRole("navigation", { name: "设置目录" })
    .getByText("数据与迁移")
    .click();
  await p.getByText("管理备份与恢复", { exact: true }).click();
  await p.getByText("新建加密备份", { exact: true }).click();
  const box = p.locator(".portable-grid input[type=checkbox]");
  await box.first().waitFor();
  assert.equal(await box.count(), 13);
  await box.last().check();
  await box.last().uncheck();
  const ok = await box.evaluateAll((rows) =>
    rows.every(
      (r) =>
        r.parentElement.scrollWidth <= r.parentElement.clientWidth &&
        r.parentElement.querySelector("span")?.offsetWidth > r.offsetWidth,
    ),
  );
  assert(ok, "备份说明不应折叠成竖排");
  await shot(p, "backup-small", box.first());
}

/** 使用空配置打开基础、集成、对话和添加服务面板，避免出现真实账号和密钥。 */
export async function guideSettings({ p }) {
  const nav = p.getByRole("navigation", { name: "设置目录" });
  await p.getByTitle("设置", { exact: true }).click();
  await nav.getByText("通用", { exact: true }).click();
  await shot(p, "preferences");
  await nav.getByText("模型与集成", { exact: true }).click();
  await p.getByText("新增供应商", { exact: true }).click();
  await p.getByLabel("供应商名称").waitFor();
  await shot(p, "provider");
  await p.keyboard.press("Escape");
  await p.locator("dialog[open]").waitFor({ state: "hidden" });
  await nav.getByText("服务管理", { exact: true }).click();
  await p
    .getByRole("article", { name: "服务管理", exact: true })
    .getByText("添加服务", { exact: true })
    .click();
  const d = p.getByRole("dialog", { name: "添加服务" });
  await d.getByLabel("服务名称").fill("代码托管");
  await d.getByLabel("内网服务根地址").fill("https://git.example.test");
  await shot(p, "connection");
}

/** 在带当前 MR 的临时历史样例中打开最近一次执行和未读列表。 */
export async function guideHistory({ p }) {
  await p.getByText("最新动态", { exact: true }).first().click();
  await p.getByText("GitLab 跟进项", { exact: true }).waitFor();
  await shot(p, "feed");
  await p.getByTitle("执行记录", { exact: true }).click();
  await p.locator("button.tr.record").first().click();
  await p.getByRole("dialog", { name: "执行详情" }).waitFor();
  await shot(p, "history");
}
