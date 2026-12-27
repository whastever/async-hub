import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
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
  await nav.getByText("认证管理", { exact: true }).click();
  await p
    .getByRole("article", { name: "认证管理", exact: true })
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

/** 逐步操作手册首个无账号示例，校验两路事实、本人复核和具名签收。 */
export async function guideExample({ p, menu, call }) {
  const button = (name) => p.getByRole("button", { name, exact: true });
  const tile = (name) => p.locator(".canvas-tile").filter({ hasText: name });
  const field = (name) => p.getByLabel(name, { exact: true });
  await menu("智能体编排", "任务编排");
  await button("打开示例画布").click();
  await button("仅检查计划").click();
  await p.getByText("依赖与验收覆盖检查通过", { exact: true }).waitFor();
  await button("收起检查").click();
  await button("保存并预览授权").click();
  await button("确认授权并运行").waitFor();
  await shot(p, "example-grants");
  await button("确认授权并运行").click();
  await p.locator(".live-flow").waitFor();
  for (const [name, source, actual] of [
    ["核对评审", "演练 MR !21", "demo-v1 已评审，无未解决讨论"],
    ["核对构建", "演练构建 #8", "demo-v1 在 TEST 构建成功"],
    ["汇总风险", "演练核对单 01", "两路记录均指向 demo-v1，未发现阻塞"],
  ]) {
    await tile(name).filter({ hasText: "待举证" }).waitFor();
    await tile(name).locator(".flow-node").click();
    await button("补充证据").click();
    await field("证据出处").fill(source);
    await field("实际提交或版本").fill("demo-v1");
    await field("人工结论").selectOption({ label: "通过" });
    await field("实际情况与差异").fill(actual);
    if (name === "汇总风险") await shot(p, "handoff");
    await button("提交本次证据").click();
    await button("复核证据").click();
    await field("处理人").fill("演练复核人");
    await field("复核结果").selectOption({ label: "通过" });
    await field("理由与补验要求").fill("版本和出处已核对");
    if (name === "核对评审") await shot(p, "review");
    await button("确认复核").click();
    await tile(name).filter({ hasText: "已完成" }).waitFor();
    if (name === "核对评审")
      await tile("汇总风险").filter({ hasText: "等待依赖" }).waitFor();
  }
  await button("签收报告").waitFor();
  assert.equal(await field("执行进度").getAttribute("value"), "100");
  const { runs } = await call({ op: "flowIndex" });
  const run = await call({ op: "flowRead", id: runs[0].id });
  assert.equal(run.report.grade, "通过");
  const summary = run.plan.nodes.find((n) => n.name === "汇总风险");
  assert.equal(run.steps.find((s) => s.id === summary.id).received.length, 4);
  await button("签收报告").click();
  await field("处理人").fill("演练负责人");
  await field("理由与补验要求").fill("仅演练，核对通过");
  await button("确认签收").click();
  await button("提取子流程").waitFor();
  assert.equal(
    (await call({ op: "flowRead", id: run.id })).signed.by,
    "演练负责人",
  );
}

/** 用已停用来源的退款示例核实手工关联与统计入口，所有服务表单只看字段。 */
export async function guideWork({ p, menu }) {
  await menu("研发工作区", "需求工作区");
  await p.getByText("编辑与关联", { exact: true }).click();
  const edit = p.getByRole("dialog", { name: "编辑需求与关联" });
  await edit.getByLabel("搜索关联").waitFor();
  await shot(p, "workspace-form");
  await shot(p, "workspace-links", edit.getByLabel("搜索关联"));
  await p.keyboard.press("Escape");
  await edit.waitFor({ state: "hidden" });
  await p.getByText("研发助手", { exact: true }).first().click();
  await p.getByText("新建任务草稿", { exact: true }).waitFor();
  await shot(p, "assistant");
  await p.getByText("研发统计", { exact: true }).click();
  await p.getByLabel("统计需求").waitFor();
  await p.getByText(/本机材料 · 已选 \d+ \/ [1-9]/).waitFor();
  await shot(p, "statistics");
  await p.keyboard.press("Escape");
  await p.locator("dialog[open]").waitFor({ state: "hidden" });
  await p.getByTitle("设置", { exact: true }).click();
  await p
    .getByRole("navigation", { name: "设置目录" })
    .getByText("认证管理", { exact: true })
    .click();
  await p
    .getByRole("article", { name: "认证管理", exact: true })
    .getByText("添加服务", { exact: true })
    .click();
  const dialog = p.getByRole("dialog", { name: "添加服务" });
  const service = dialog.getByRole("combobox", { name: "服务类型" });
  await service.selectOption({ label: "Jenkins" });
  await dialog.getByLabel("Jenkins 用户名").waitFor();
  await shot(p, "jenkins");
  await service.selectOption({ label: "Telegram Bot" });
  await dialog.getByLabel("Bot Token").waitFor();
  await shot(p, "telegram");
}

/** 通过回环目录和参数定义实测预设的保存、回填与生产提示，严禁提交构建。 */
export async function guideBuild({ p, menu, call }) {
  const job = {
    name: "refund-web",
    _class: "hudson.model.FreeStyleProject",
    buildable: true,
  };
  const calls = [];
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    calls.push([req.method, path]);
    const value =
      path === "/whoAmI/api/json"
        ? { authenticated: true, anonymous: false, name: "demo" }
        : path === "/api/json"
          ? {
              jobs: [job, { ...job, name: "refund-h5" }],
              views: [{ name: "退款联调", jobs: [job, { name: "refund-h5" }] }],
            }
          : path === "/job/refund-web/api/json"
            ? {
                ...job,
                property: [
                  {
                    parameterDefinitions: [
                      {
                        _class: "hudson.model.StringParameterDefinition",
                        name: "branch",
                      },
                      {
                        _class: "hudson.model.ChoiceParameterDefinition",
                        name: "stage",
                        choices: ["test", "prod"],
                      },
                      {
                        _class: "hudson.model.BooleanParameterDefinition",
                        name: "clean",
                      },
                    ],
                  },
                ],
              }
            : undefined;
    res.writeHead(req.method === "GET" && value ? 200 : 404, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify(value ?? {}));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await call({
      op: "authenticate",
      save: true,
      data: {
        s: 3,
        user: "demo",
        name: "本机测试构建",
        host: "http://127.0.0.1:" + server.address().port,
        token: "temporary-local",
      },
    });
    await menu("构建管理", "构建任务");
    const button = (name) => p.getByRole("button", { name, exact: true });
    const field = (name) => p.getByLabel(name, { exact: true });
    await button("构建").first().waitFor();
    await shot(p, "build-list");
    await button("构建").first().click();
    await field("branch").fill("feature/5635");
    await field("stage").selectOption("test");
    await field("clean").selectOption("true");
    await button("环境映射").click();
    await button("添加参数条件").click();
    await field("参数名").fill("stage");
    await field("参数值").fill("test");
    await field("目标环境").selectOption("TEST");
    await shot(p, "environment");
    await button("保存映射").click();
    await button("保存为预设").click();
    await field("需求 / 场景分组").fill("5635 双端退款");
    await field("预设名称").fill("Web 测试环境");
    await shot(p, "build-preset");
    await button("保存预设").click();
    await p.getByText("Web 测试环境", { exact: true }).waitFor();
    await button("构建").first().click();
    assert.equal(await field("branch").inputValue(), "feature/5635");
    assert.equal(await field("stage").inputValue(), "test");
    await field("stage").selectOption("prod");
    await button("核对构建").click();
    await p.getByText("可能影响生产环境", { exact: true }).waitFor();
    assert(await button("提交构建").isDisabled());
    await shot(p, "build-review");
    await button("返回").click();
    assert.equal(await field("stage").inputValue(), "prod");
    assert(calls.length > 1 && calls.every(([method]) => method === "GET"));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** 从新建的本机示例查看通知偏好与已添加但未接收消息的 DWS 账号。 */
export async function guideReceivers({ p, call }) {
  const text = (name) => p.getByText(name, { exact: true });
  await text("服务健康与通知").click();
  await text("任务通知偏好与工作时段").click();
  await p.getByLabel("新提交通知").selectOption("定时汇总");
  await shot(p, "schedule", text("保存提醒设置"));
  await p.keyboard.press("Escape");
  await p.locator("dialog[open]").waitFor({ state: "hidden" });
  await text("钉钉消息").first().click();
  await text("接收设置").waitFor();
  await shot(p, "inbox");
  await text("接收设置").click();
  await text("示例钉钉").first().click();
  await text("检查登录状态").waitFor();
  await shot(p, "dws");
  assert.deepEqual((await call({ op: "state" })).dwsStatus, {});
}

/** 仅在回环地址提供模型目录和一轮计划答复，核验转入草稿的原文与两项验收。 */
export async function guideChat({ p, call }) {
  const calls = [];
  const answer = [
    "## 目标",
    "核对双端退款举证",
    "## 范围",
    "Web 与 H5",
    "## 约束与限制",
    "只读检查，不提交构建",
    "## 输入",
    "两端同一版本的退款表单记录",
    "## 交付物",
    "字段对照表和差异说明",
    "## 验收条件",
    "两端举证规则一致",
    "Web 备注默认值为空",
  ].join("\n");
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: [{ id: "demo-plan" }, { id: "demo-lite" }] }),
      );
      return;
    }
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    calls.push(request);
    // 计划完成后还会单独请求追问建议，不能将整份计划作为建议返回。
    const content = request.messages[0].content.includes("代用户")
      ? "请列出两个端的验证步骤。"
      : answer;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({ choices: [{ delta: { content } }] }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  const button = (name) => p.getByRole("button", { name, exact: true });
  const field = (name) => p.getByLabel(name, { exact: true });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await button("对话").click();
    await button("配置模型").click();
    await button("新增供应商").click();
    await field("供应商名称").fill("本机演示");
    await field("服务地址").fill(
      "http://127.0.0.1:" + server.address().port + "/v1",
    );
    await button("获取模型").click();
    await button("demo-plan").click();
    await button("展开 demo-plan").click();
    await field("显示名称 demo-plan").fill("示例计划助手");
    await shot(p, "model-details", field("显示名称 demo-plan"));
    await button("保存供应商").click();
    await button("检查连接 本机演示").click();
    await p.getByText(/目录可访问 · 2 个模型/).waitFor();
    assert.equal(calls.length, 0);
    await shot(p, "models");
    await button("对话").click();
    await button("新建项目").click();
    await p.getByRole("textbox", { name: "项目名称" }).fill("5635 双端退款");
    await button("创建项目").click();
    await p.getByText("在 5635 双端退款 中开始对话").waitFor();
    await field("输入消息").fill("/plan");
    await field("输入消息").press("Enter");
    await field("输入消息").fill(
      "请制定双端退款表单的只读核对计划，保留独立的举证规则和备注默认值检查。",
    );
    await shot(p, "chat-new");
    await button("发送消息").click();
    await button("转为任务草稿").waitFor();
    await button("填入下一步建议").waitFor();
    await shot(p, "chat-plan", button("转为任务草稿"));
    await button("转为任务草稿").click();
    assert.equal(
      await field("验收条件").inputValue(),
      "两端举证规则一致\nWeb 备注默认值为空",
    );
    await shot(p, "chat-seed", p.getByText(/验收对照 · 2 条/));
    await button("保存任务草稿").click();
    await button("保存任务草稿").waitFor({ state: "hidden" });
    const [saved] = await call({ op: "taskSeeds" });
    assert.equal(saved.original, answer);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].model, "demo-plan");
    assert.match(calls[1].messages[0].content, /代用户.*追问/);
    assert.equal(JSON.parse(calls[1].messages[1].content).answer, answer);
    assert.equal(calls[0].model, "demo-plan");
    assert.match(calls[0].messages[0].content, /计划模式/);
    assert.equal((await call({ op: "flowIndex" })).count, 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** 复现手册里的技能导入、三级依赖、角色挂载和画布选择，验证挂载不等于调用。 */
export async function guideRoles({ p, menu, call }) {
  const button = (name) => p.getByRole("button", { name, exact: true });
  const field = (name) => p.getByLabel(name, { exact: true });
  await menu("智能体编排", "智能体管理");
  await button("新建智能体").waitFor();
  await shot(p, "agents");
  await button("新建智能体").click();
  await field("名称").fill("退款复核人");
  await field("职责").fill("核对同一退款场景的字段行为，指出证据缺口");
  await field("交付格式").fill("版本、角色、差异、证据出处和下一步");
  await field("默认验证方式").fill(
    "逐项对照原始截图和提交记录，缺证时保留待验证",
  );
  await button("保存角色").click();
  await p.getByText("退款复核人", { exact: true }).first().waitFor();
  await button("管理技能").click();
  const src = [
    "---",
    "name: 退款举证复核",
    "description: 核对同一场景下 Web 与 H5 的退款举证。",
    "---",
    "1. 对照两端的环境、角色和版本。",
    "2. 记录举证字段的顺序、显隐、必填和默认值。",
    "3. 附提交结果及证据出处，缺少材料时写待验证。",
  ].join("\n");
  await field("导入技能文件").setInputFiles({
    name: "SKILL.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(src),
  });
  assert.equal(await field("技能名称").inputValue(), "退款举证复核");
  await field("前置技能 · 跨端对照").check();
  await shot(p, "skill-import", field("前置技能 · 跨端对照"));
  await button("保存技能 v1").click();
  await p
    .getByText("退款举证复核 v1 → 跨端对照 v1 → 证据核对 v1", { exact: true })
    .waitFor();
  await button("挂载到智能体 →").click();
  await p
    .locator(".skill-attach button")
    .filter({ hasText: "退款复核人" })
    .click();
  assert(await field("挂载技能 · 退款举证复核").isChecked());
  await shot(p, "agent-config", field("挂载技能 · 退款举证复核"));
  await button("保存角色").click();
  await button("退款复核人 · v1").waitFor();
  await menu("智能体编排", "任务编排");
  await button("新建空白画布").click();
  await field("画布名称").fill("双端退款复核");
  await field("画布目标").fill("核对字段差异与实际提交结果");
  await button("从智能体添加").click();
  await field("查找可用智能体").fill("退款举证复核");
  await button("放入退款复核人 · 人工举证").dragTo(p.locator(".orbit-scene"), {
    targetPosition: { x: 352, y: 130 },
  });
  const skill = field("本节点技能 · 退款举证复核");
  assert.equal(await skill.isChecked(), false);
  await skill.check();
  assert.equal(await skill.isChecked(), true);
  await p
    .locator(".canvas-inspector")
    .getByText("查看实际使用顺序与说明")
    .first()
    .click();
  await shot(
    p,
    "agent-skill",
    p.locator(".canvas-inspector").getByText("查看实际使用顺序与说明").first(),
  );
  const a = (await call({ op: "flowIndex" })).agents.find(
    (x) => x.name === "退款复核人",
  );
  assert.equal(a.skills.length, 1);
  assert.equal((await call({ op: "flowIndex" })).runs.length, 0);
}

/** 从空白画布拆出并行任务，逐条配置交接并检查存档后的依赖和防环判断。 */
export async function guideCanvas({ p, menu, call }) {
  const button = (name) => p.getByRole("button", { name, exact: true });
  const field = (name) => p.getByLabel(name, { exact: true });
  const tile = (name) =>
    p.locator(".canvas-tile").filter({ hasText: name }).locator(".flow-node");
  const tasks = ["核对接口", "检查交互", "汇总差异"];
  const [a, b, c] = tasks;
  await menu("智能体编排", "任务编排");
  await button("新建空白画布").click();
  await field("画布名称").fill("退款交付核对");
  await field("画布目标").fill("分别核对退款接口和页面，再汇总差异");
  await button("批量拆解").click();
  await field("拆解清单").fill(tasks.join("\n"));
  await shot(p, "split");
  await button("生成 3 个任务").click();
  await tile(c).click();
  await button("依赖与交接").click();
  await p
    .locator(".canvas-inspector")
    .getByLabel("开始", { exact: true })
    .uncheck();
  await button("适应画布").click();
  for (const [from, label] of [
    [a, "事实摘要 · 文字"],
    [b, "判断 · 文字"],
  ]) {
    await button("输出 " + from).click();
    await tile(c).click();
    await p
      .locator(".connection-info")
      .getByLabel(label, { exact: true })
      .check();
    if (from === a) await shot(p, "canvas-wire");
    await button("关闭连接详情").click();
  }
  await button("输出 " + c).click();
  await tile(a).click();
  await p.locator(".canvas-message").filter({ hasText: "循环" }).waitFor();
  await shot(p, "canvas-cycle");
  await button("取消连线提示").click();
  await button("自动布局").click();
  await button("适应画布").click();
  await tile(c).click();
  await button("依赖与交接").click();
  await button("任务树").click();
  await shot(p, "canvas-tree");
  await button("任务树").click();
  await p.getByRole("button", { name: /验收与预算/ }).click();
  await shot(p, "canvas-budget");
  await shot(
    p,
    "canvas-limits",
    p.getByText("费用上限（美元）", { exact: true }),
  );
  await button("仅检查计划").click();
  await p.getByText("依赖与验收覆盖检查通过", { exact: true }).waitFor();
  await button("保存草稿").click();
  await button("打开画布").waitFor();
  const index = await call({ op: "flowIndex" });
  const saved = await call({ op: "flowPlan", id: index.plans[0].id });
  const end = saved.nodes.find((n) => n.name === c);
  assert.deepEqual(
    end.deps.map((id) => saved.nodes.find((n) => n.id === id).name).sort(),
    [a, b].sort(),
  );
  assert.equal(end.transfers.length, 2);
  assert.equal(index.runs.length, 0);
}

/** 通过三个真实举证表单提交一份错版构建，定向补验后回放两份结论，核对证据隔离。 */
export async function guideEvidence({ p, menu, call }, plan) {
  plan.name = "退款提测 · 版本复核";
  const saved = await call({ op: "flowSave", plan });
  const preview = await call({
    op: "flowPreview",
    id: saved.id,
    version: saved.version,
  });
  assert.deepEqual(preview.issues, []);
  assert.ok(
    preview.permissions.every((x) => ["本机规则", "人工举证"].includes(x.tool)),
  );
  const run = await call({
    op: "flowStart",
    token: preview.token,
    grants: preview.permissions.map((x) => ({ id: x.node, logs: false })),
  });
  const read = () => call({ op: "flowRead", id: run.id });
  const button = (name) => p.getByRole("button", { name, exact: true });
  const field = (name) => p.getByLabel(name, { exact: true });
  const tile = (name) => p.locator(".canvas-tile").filter({ hasText: name });
  await menu("智能体编排", "运行与验收");
  await p.locator(".dev-click").filter({ hasText: plan.name }).first().click();
  await button("暂停").click();
  await button("继续").waitFor();
  assert.equal((await read()).phase, "已暂停");
  await button("继续").click();
  await button("暂停").waitFor();
  /** 每次都打开空白材料表单，避免用旧版本号误覆盖本次输入。 */
  async function begin(name, citation, facts) {
    await tile(name)
      .filter({ hasText: "待举证" })
      .locator(".flow-node")
      .click();
    await button("补充证据").click();
    assert.equal(await field("证据出处").inputValue(), "");
    await field("证据出处").fill(citation);
    await field("实际情况与差异").fill(facts);
  }
  /** 构建状态均为成功，只改变构建号和实际提交。 */
  async function build(number, version) {
    await begin(
      "web · 构建",
      "web/test #" + number,
      "TEST 构建成功，产物提交为 " + version,
    );
    await field("实际提交或版本").fill(version);
    await field("实际 Job").fill("web/test");
    await field("构建号").fill(number);
    await field("实际环境").fill("TEST");
    await field("构建结果").selectOption("成功");
    if (number === "8") await shot(p, "proof-build");
    await button("提交本次证据").click();
  }
  await begin(
    "web · 审核",
    "web !21 · 演练评审记录",
    "同一提交已批准，讨论清零",
  );
  await field("实际提交或版本").fill("web-v1");
  await field("实际目标分支").fill("main");
  await field("审核结论").selectOption("已批准");
  await field("未解决讨论数").fill("0");
  await shot(p, "proof-mr");
  await button("提交本次证据").click();
  await build("8", "web-v0");
  await begin(
    "需求缺陷",
    "产品 1 · 需求 5635 缺陷清单",
    "核对全部分页，#43 需复测，本轮无阻塞",
  );
  await field("实际产品编号").fill("1");
  await field("实际需求编号").fill("5635");
  await field("待验证编号").fill("#43");
  await field("已核对产品、需求、全部分页及筛选范围").check();
  await field("已逐项核实阻塞情况，空列表表示确认无阻塞").check();
  await shot(p, "proof-bug");
  await button("提交本次证据").click();
  await button("签收报告").waitFor();
  const old = await read();
  assert.equal(old.report.grade, "不通过");
  assert.match(old.report.why.join(" "), /web-v0.*web-v1/);
  assert.equal(old.steps.find((x) => x.id === "C.web").current.grade, "通过");
  await shot(p, "version-block", p.locator(".flow-summary").first());
  await tile("web · 构建").locator(".flow-node").click();
  await button("局部重跑").click();
  await field("理由与补验要求").fill("测试环境已改用构建 #9，重新核对实际版本");
  await shot(p, "rerun");
  await button("确认重跑").click();
  await build("9", "web-v1");
  await button("签收报告").waitFor();
  const current = await read();
  assert.equal(current.report.grade, "通过");
  assert.equal(current.history.at(-1).grade, "不通过");
  assert.match(current.report.warnings.join(" "), /仍需验证 #43/);
  assert.equal(current.steps.find((x) => x.id === "C.web").attempts.length, 2);
  for (const node of ["B.web", "D"])
    assert.deepEqual(
      current.steps.find((x) => x.id === node),
      old.steps.find((x) => x.id === node),
    );
  await button("回放与比较").click();
  await p.getByText(/原结论 通过.*回放 通过/).waitFor();
  await field("回放报告").selectOption({ index: 1 });
  await p.getByText(/原结论 不通过.*回放 不通过/).waitFor();
  await shot(p, "replay");
  assert.deepEqual((await read()).report, current.report);
}

/** 从已签收的三步图提取模板，再新建两步通用验证，核实多个实例之间不串线。 */
export async function guideTemplates(ctx) {
  const { p, menu, call } = ctx;
  const button = (name) => p.getByRole("button", { name, exact: true });
  const field = (name) => p.getByLabel(name, { exact: true });
  await guideExample(ctx);
  await button("提取子流程").click();
  for (const task of ["核对评审", "核对构建", "汇总风险"])
    await field(task + " · 人工举证").check();
  await shot(p, "extract");
  await button("预览脱敏模板").click();
  await field("模板名称").fill("双项验证再汇总");
  await p.getByText("交接与条件 · 4 个字段", { exact: true }).waitFor();
  await shot(p, "extracted", field("模板名称"));
  await button("保存为 v1").click();
  await button("保存为 v1").waitFor({ state: "hidden" });
  const extracted = (await call({ op: "recipeIndex" })).find(
    (x) => x.title === "双项验证再汇总",
  );
  assert.equal(extracted.steps.length, 3);
  assert.ok(
    !/demo-v1|风险后验收|演练复核人|核对评审/.test(JSON.stringify(extracted)),
  );
  await menu("智能体编排", "子流程库");
  await button("新建通用子流程").click();
  const title = "材料核对与复核";
  await field("模板名称").fill(title);
  await field("验证标准 1").fill("核对来源、实际版本和记录时间");
  await button("补充验证").click();
  await field("验证标准 2").fill("依据第一步的事实与判断核对是否有遗漏");
  await field("1 补充验证").check();
  await p.getByText("交接与条件 · 0 个字段", { exact: true }).click();
  await field("事实摘要").check();
  await field("判断").check();
  await p.getByLabel("本人复核", { exact: true }).last().check();
  await shot(p, "template-fields", field("事实摘要"));
  await button("保存为 v1").click();
  await button("保存为 v1").waitFor({ state: "hidden" });
  const card = p.locator(".dev-pair>.dev-card").filter({ hasText: title });
  await card.getByRole("button", { name: "编辑新版本" }).click();
  await field("验证标准 2").fill("逐项核对出处和判断，缺少材料时列出待补项");
  await button("保存为 v2").click();
  await button("保存为 v2").waitFor({ state: "hidden" });
  const version = field(title + "版本");
  await version.locator("option").nth(1).waitFor({ state: "attached" });
  assert.equal(await version.locator("option").count(), 2);
  await version.selectOption({ label: "v1" });
  await card.getByText("工具与验收要求", { exact: true }).click();
  await shot(p, "template-old", card.getByText("使用此版本"));
  await card.getByRole("button", { name: "使用此版本" }).click();
  await field("画布名称").fill("两组材料独立复核");
  await field("画布目标").fill(
    "分别检查甲乙两组材料，核实两次流程展开后的来源",
  );
  await field("插入通用子流程").selectOption({ label: title + " · v1" });
  assert.equal(await p.locator(".canvas-tile").count(), 7);
  await button("智能体与技能").click();
  await shot(p, "template-groups", button("解除本组绑定"));
  await button("解除本组绑定").click();
  await button("解除本组绑定").waitFor({ state: "hidden" });
  await button("撤销").click();
  await button("解除本组绑定").waitFor();
  await button("保存草稿").click();
  await button("保存草稿").waitFor({ state: "hidden" });
  const index = await call({ op: "flowIndex" });
  const saved = await call({
    op: "flowPlan",
    id: index.plans.find((x) => x.name === "两组材料独立复核").id,
  });
  assert.equal(index.runs.length, 1);
  assert.equal(saved.fragments.length, 2);
  assert.equal(new Set(saved.fragments.flatMap((x) => x.nodes)).size, 4);
  for (const part of saved.fragments) {
    assert.equal(part.source.version, 1);
    const [from, to] = part.nodes;
    const end = saved.nodes.find((x) => x.id === to);
    assert.deepEqual(end.deps, [from]);
    assert.deepEqual(
      end.transfers.map((x) => x.from),
      [from, from],
    );
    assert.match(end.check, /是否有遗漏/);
  }
}

/** 从同一份退款草稿建立明确的字段与前置映射，再从首次差异演练只补验 H5 与 R1。 */
export async function guideRefund({ p, call }, seed) {
  const button = (name) => p.getByRole("button", { name, exact: true });
  const field = (name) => p.getByLabel(name, { exact: true });
  const tile = (name) => p.locator(".canvas-tile").filter({ hasText: name });
  const d = p.locator("dialog[open]").last();
  const tab = (name) =>
    d.getByRole("button", { name: new RegExp(name) }).click();
  const read = async () =>
    call({ op: "flowRead", id: (await call({ op: "flowIndex" })).runs[0].id });
  await call({ op: "taskSeed", data: seed });
  await p.getByText("研发助手", { exact: true }).first().click();
  await button("审阅拆解建议").click();
  await button("双端一致性").click();
  await button("带入画布").click();
  await shot(p, "parity-editor");
  await tab("目标与范围");
  await field("共同业务条件").fill("P03 自采退回重提");
  await field("必查字段").fill("举证，备注");
  await field("Web 目标版本").fill("merged-web");
  await field("H5 目标版本").fill("sha-23");
  await shot(p, "refund-targets", field("H5 目标版本"));
  await tab("验收与预算");
  await field("R1 关联字段 举证").check();
  await field("R2 关联字段 备注").check();
  await field("适用目标 R2").selectOption("web");
  await shot(p, "criteria", field("R1 关联字段 举证"));
  await tab("编排画布");
  for (const key of ["R1", "R2"]) {
    await tile("原始验收 " + key)
      .locator(".flow-node")
      .click();
    await button("依赖与交接").click();
    const dep = (name) =>
      p.locator(".canvas-inspector").getByLabel(name, { exact: true });
    await dep("确认同一业务条件").uncheck();
    await dep("Web · 单端检查").check();
    if (key === "R1") await dep("H5 · 单端检查").check();
  }
  await button("自动布局").click();
  await button("适应画布").click();
  await shot(p, "refund-lines");
  await button("仅检查计划").click();
  await p.getByText("依赖与验收覆盖检查通过", { exact: true }).waitFor();
  await button("保存并预览授权").click();
  await button("确认授权并运行").click();
  /** 两端都完整填写，首版故意让 H5 必填开关与 Web 不同。 */
  async function side(name, version, required) {
    await tile(name + " · 单端检查")
      .filter({ hasText: "待举证" })
      .locator(".flow-node")
      .click();
    await button("补充证据").click();
    await field("证据出处").fill(name + " 界面实测 " + version);
    await field("实际提交或版本").fill(version);
    await field("实际端名称").fill(name);
    await field("实际环境").fill("TEST");
    assert.equal(await field("本次业务条件").inputValue(), "P03 自采退回重提");
    if (required) await field("必填 举证").check();
    await field("提交结果").fill("保存成功");
    await field("已逐项核实本端字段与实际提交结果").check();
    await field("人工结论").selectOption({ label: "通过" });
    await field("实际情况与差异").fill("退回并重提，已核对字段与提交结果");
    if (name === "Web") {
      await shot(p, "refund-entry", field("证据出处"));
      await shot(p, "refund-field", field("提交结果"));
    }
    await button("提交本次证据").click();
    await tile(name + " · 单端检查")
      .filter({ hasText: "已完成" })
      .waitFor();
  }
  /** 每条原始要求独立提交判断，不能仅用两端都通过推断整体一致。 */
  async function proof(key, pass, facts, version) {
    await tile("原始验收 " + key)
      .filter({ hasText: "待举证" })
      .locator(".flow-node")
      .click();
    await button("补充证据").click();
    await field("证据出处").fill("逐项检查表 " + key);
    if (version) await field("实际提交或版本").fill(version);
    await field("人工结论").selectOption({ label: pass ? "通过" : "不通过" });
    await field("实际情况与差异").fill(facts);
    if (version) await shot(p, "refund-version");
    await button("提交本次证据").click();
  }
  await side("Web", "merged-web", true);
  await tile("原始验收 R1").filter({ hasText: "等待依赖" }).waitFor();
  // 绑定到 Web 的条目须有自己的实际版本，漏填时只列缺口，不能靠人工选通过复用。
  await proof("R2", true, "Web 备注无默认文字");
  await tile("原始验收 R2").filter({ hasText: "待验证" }).waitFor();
  assert.equal(
    (await read()).steps.find((x) => x.id === "proof.R2").current.grade,
    "待验证",
  );
  await button("局部重跑").click();
  await field("理由与补验要求").fill("补充 Web 这次实际核对的版本");
  await button("确认重跑").click();
  await proof("R2", true, "Web 备注无默认文字", "merged-web");
  await side("H5", "sha-23", false);
  await proof("R1", false, "Web 必填，H5 选填");
  await button("签收报告").waitFor();
  const first = await read();
  assert.match(first.report.body, /必填不同，Web 是，H5 否 · 关联要求 R1/);
  assert.equal(first.report.grade, "不通过");
  assert.equal(
    first.steps.find((x) => x.id === "proof.R2").current.grade,
    "通过",
  );
  await shot(p, "differences", p.getByRole("button", { name: /关联要求 R1/ }));
  await button("重新规划").click();
  await shot(p, "refund-rule", field("差异约定 0"));
  await field("H5 目标版本").fill("sha-23-v2");
  await button("保存并预览授权").click();
  await field("确认以上变化并保留原计划与报告").check();
  await button("保存并预览授权").click();
  await d
    .getByText(/可复用.*Web/)
    .first()
    .waitFor();
  await d
    .getByText(/可复用.*Web.*原始验收 R2/)
    .first()
    .waitFor();
  await shot(p, "refund-reuse", d.getByText(/可复用.*Web/).first());
  await button("确认授权并运行").click();
  await side("H5", "sha-23-v2", true);
  await proof("R1", true, "两端均必填");
  await button("签收报告").click();
  await field("处理人").fill("演练验收人");
  await field("理由与补验要求").fill("两端举证均为必填，Web 备注默认为空");
  await button("确认签收").click();
  await button("提取子流程").waitFor();
  // 新版签收会同时更新前序归档时间，按前序标识读取本轮，避免依赖列表排序。
  const current = (await call({ op: "flowIndex" })).runs.find(
    (x) => x.parent === first.id,
  );
  assert.equal(current.version, 2);
  const final = await call({ op: "flowRead", id: current.id });
  assert.equal(final.report.grade, "通过");
  assert.equal(final.signed.by, "演练验收人");
  assert.deepEqual(
    final.steps
      .filter((x) => x.reused === first.id)
      .map((x) => x.id)
      .sort(),
    ["S.web", "proof.R2"],
  );
  assert.equal(
    (await call({ op: "flowRead", id: first.id })).archived.replacement,
    final.id,
  );
  await shot(p, "refund-pass", p.getByText("← 所有运行", { exact: true }));
}
