import { createServer } from "node:http";
import { once } from "node:events";
import { desktopTest } from "../../desktop-test.mjs";
import { rmSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";

// 仅截取隔离环境中脚本自己创建的样例。未显式要求时不写图。
const capture = process.argv.includes("--capture"),
  folder = resolve("test-results", "canvas");
/** 在隐藏窗口真实拖动端口和卡片，确认保存、回读、复核与组合验收处于同一份图。 */
async function verifyCanvas() {
  const test = desktopTest(),
    errors = [];
  let app, page, server;
  /** 保存当前操作状态并检查当前隐藏实例，截图不接触用户目录。 */
  async function snapshot(name) {
    if (!capture) return;
    mkdirSync(folder, { recursive: true });
    await page.screenshot({
      path: resolve(folder, name + ".png"),
      animations: "disabled",
      scale: "css",
    });
  }
  try {
    app = await test.launch();
    page = await app.firstWindow();
    page.setDefaultTimeout(6500);
    page.on("pageerror", (e) => errors.push(e.message));
    await app.evaluate(({ shell, Notification }) => {
      shell.openExternal = async () => {};
      Notification.prototype.show = function () {};
    });
    await page.locator("h1").waitFor();
    await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
    assert(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every(
          (w) => !w.isVisible() && !w.isFocused(),
        ),
      ),
    );
    /** 只在当前可见的操作层精确匹配动作。 */
    const btn = (name) => page.getByRole("button", { name, exact: true });
    /** 按无障碍名称核对表单字段。 */
    const label = (name) => page.getByLabel(name, { exact: true });
    /** 只在侧栏展开的菜单中切换模块。 */
    const menu = (name) =>
      page.getByText(name, { exact: true }).first().click();
    /** 读回引擎持久化的计划及运行结果，避免只看页面文字。 */
    const call = (data) => page.evaluate((data) => window.hub.call(data), data);
    /** 防止全宽输入框样式误伤勾选框或单选框。 */
    async function checkOptions(scope) {
      const inputs = page
        .locator(scope)
        .locator('input[type="checkbox"]:visible,input[type="radio"]:visible');
      assert((await inputs.count()) > 0);
      assert(
        await inputs.evaluateAll((rows) =>
          rows.every(
            (x) =>
              x.offsetWidth >= 12 &&
              x.offsetWidth <= 20 &&
              x.offsetHeight >= 12 &&
              x.offsetHeight <= 20,
          ),
        ),
        scope + " 的选择控件尺寸异常",
      );
    }
    /** 通过卡片名称选择任务，不依赖随机编号或元素位置。 */
    const tile = (name) =>
      page.locator(".canvas-tile").filter({ hasText: name });
    /** 获取屏幕中心，覆盖非 100% 缩放下的真实指针坐标。 */
    async function center(loc) {
      const rect = await loc.boundingBox();
      assert(rect);
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    /** 鼠标按住后分步移动，避免把按钮点击当成节点拖动通过。 */
    async function drag(loc, to) {
      const src = await center(loc);
      await page.mouse.move(src.x, src.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 12 });
      await page.mouse.up();
    }
    /** 连接两张卡片，以目标节点输入口为落点。 */
    async function connect(a, b) {
      await drag(
        tile(a).locator('[data-port="out"]'),
        await center(tile(b).locator('[data-port="in"]')),
      );
    }
    /** 曲线中点才是真实命中区域，包围盒中心可能落在其它线或空处。 */
    async function edge(a, b) {
      const handle = page
        .getByRole("button", { name: "连接 " + a + " → " + b, exact: true })
        .locator(".edge-hit");
      // 等待弹窗和卡片的位置稳定，再按换算后的真实屏幕坐标点击连线。
      await tile(b).locator(".flow-node").click({ trial: true });
      const point = await handle.evaluate((path) => {
        const p = path
          .getPointAtLength(path.getTotalLength() / 2)
          .matrixTransform(path.getScreenCTM());
        if (
          document.elementFromPoint(p.x, p.y)?.closest(".flow-edge") !==
          path.parentElement
        )
          throw new Error("连线真实命中区域被遮挡");
        return { x: p.x, y: p.y };
      });
      await page.mouse.click(point.x, point.y);
      await page.locator(".connection-info").waitFor();
    }
    await menu("智能体编排");
    await btn("打开示例画布").waitFor();
    await snapshot("start");
    await btn("打开示例画布").click();
    await tile("核对评审").filter({ hasText: "代码评审" }).waitFor();
    await tile("核对构建").filter({ hasText: "构建检查" }).waitFor();
    assert.equal(await label("节点名称").inputValue(), "汇总风险");
    await btn("依赖与交接").click();
    await page
      .locator(".flow-neighbours")
      .getByText(/交接 事实摘要/)
      .first()
      .waitFor();
    assert.equal(
      await page
        .locator(".canvas-inspector")
        .getByRole("checkbox", { name: "组合验收" })
        .count(),
      0,
    );
    await checkOptions(".canvas-inspector");
    await snapshot("sample");
    await edge("核对评审", "汇总风险");
    await checkOptions(".connection-info");
    await snapshot("mapping");
    assert.equal(
      await page
        .locator(".connection-info input[type=checkbox]:checked")
        .count(),
      2,
    );
    await btn("关闭连接详情").click();
    await btn("仅检查计划").click();
    await page.getByText("依赖与验收覆盖检查通过", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await btn("新建空白画布").waitFor();
    const empty = await call({ op: "flowIndex" });
    assert.equal(empty.plans.length + empty.runs.length, 0);
    await btn("管理智能体").click();
    await btn("新建智能体").click();
    await label("名称").fill("接口核验员");
    await label("职责").fill("核对请求参数、返回字段和示例证据");
    await label("交付格式").fill("接口差异清单");
    await label("默认验证方式").fill("与已确认的契约逐项对照");
    await btn("保存角色").click();
    await page.getByText("接口核验员", { exact: true }).first().waitFor();
    await btn("管理技能").click();
    await label("导入技能文件").setInputFiles({
      name: "SKILL.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(
        "---\nname: 契约核对\ndescription: 审核入参与响应字段的类型、必填规则和样例。\n---\n先对照接口清单和版本号，再记录有差异的字段。",
      ),
    });
    assert.equal(await label("技能名称").inputValue(), "契约核对");
    await label("前置技能 · 证据核对").check();
    await btn("保存技能 v1").click();
    await page
      .locator(".skill-library section h2")
      .filter({ hasText: "契约核对" })
      .waitFor();
    await btn("挂载到智能体 →").click();
    await page
      .locator(".skill-attach button")
      .filter({ hasText: "接口核验员" })
      .click();
    assert(await label("挂载技能 · 契约核对").isChecked());
    await btn("保存角色").click();
    await btn("接口核验员 · v1").waitFor();
    await snapshot("skills");
    const { agents } = await call({ op: "flowIndex" }),
      who = agents.find((a) => a.name === "接口核验员");
    assert.equal(who.skills.length, 1);
    await btn("编辑为新版").click();
    await label("执行说明").fill("新版要求额外确认示例是否覆盖空值。");
    await btn("保存技能 v2").click();
    await btn("v2 · 最新").waitFor();
    assert.equal(
      (await call({ op: "flowIndex" })).agents.find((a) => a.id === who.id)
        .skills[0].version,
      1,
    );
    await btn("停用").click();
    await btn("确认停用").click();
    await btn("启用").click();
    await btn("停用").waitFor();
    await menu("任务编排");
    await btn("新建空白画布").click();
    await label("画布名称").fill("变更影响核对");
    await label("画布目标").fill("并行核对接口和页面，汇总差异后验收");
    await btn("从智能体添加").click();
    await label("查找可用智能体").fill("契约核对");
    await btn("放入接口核验员 · 人工举证").dragTo(
      page.locator(".orbit-scene"),
      { targetPosition: { x: 352, y: 130 } },
    );
    await tile("接口核验员").waitFor();
    assert.equal(await label("契约核对 版本").inputValue(), "1");
    assert.equal(await label("本节点技能 · 契约核对").isChecked(), false);
    await btn("配置当前智能体与挂载技能 →").click();
    assert.equal(await label("名称").inputValue(), "接口核验员");
    await page.keyboard.press("Escape");
    assert.equal(await label("画布名称").inputValue(), "变更影响核对");
    await btn("撤销").click();
    await tile("接口核验员").waitFor({ state: "hidden" });
    await btn("批量拆解").click();
    await checkOptions("dialog .flow-fields:has(input[type=radio])");
    const a = "核对接口",
      b = "检查交互",
      c = "汇总差异";
    await label("拆解清单").fill([a, b, c].join("\n"));
    await btn("生成 3 个任务").click();
    await tile(c).waitFor();
    await btn("放大画布").click();
    await btn("适应画布").click();
    assert.equal(await page.locator(".canvas-tile").count(), 6);
    await tile(c).locator(".flow-node").click();
    await btn("依赖与交接").click();
    await page
      .locator(".canvas-inspector")
      .getByLabel("开始", { exact: true })
      .uncheck();
    await connect(a, c);
    await btn("断开连接").click();
    assert.equal(await btn("连接 " + a + " → " + c).count(), 0);
    await btn("撤销").click();
    await btn("连接 " + a + " → " + c).waitFor();
    await btn("重做").click();
    assert.equal(await btn("连接 " + a + " → " + c).count(), 0);
    await connect(a, c);
    await page
      .locator(".connection-info")
      .getByLabel("事实摘要 · 文字", { exact: true })
      .check();
    await btn("关闭连接详情").click();
    await connect(b, c);
    await page
      .locator(".connection-info")
      .getByLabel("判断 · 文字", { exact: true })
      .check();
    await btn("关闭连接详情").click();
    await connect(c, a);
    await page.locator(".canvas-message").filter({ hasText: "循环" }).waitFor();
    await btn("取消连线提示").click();
    await btn("自动布局").click();
    const pt = await center(tile(a));
    await drag(tile(a), { x: pt.x - 4, y: pt.y - 42 });
    assert(Math.abs((await center(tile(a))).y - pt.y + 42) < 2);
    await btn("智能体与技能").click();
    await label("本节点技能 · 契约核对").check();
    await label("契约核对 版本").selectOption({ label: "v1" });
    await page
      .locator("button.agent-choice")
      .filter({ hasText: "接口核验员 · 推荐" })
      .click();
    await tile(a).filter({ hasText: "接口核验员" }).waitFor();
    await page.locator(".canvas-inspector").evaluate((x) => x.scrollTo(0, 0));
    await page
      .locator(".canvas-inspector .skill-rows")
      .evaluate((x) => x.scrollTo(0, 0));
    await snapshot("canvas");
    await btn("仅检查计划").click();
    await page.getByText("依赖与验收覆盖检查通过", { exact: true }).waitFor();
    await btn("保存草稿").click();
    await btn("打开画布").waitFor();
    const id = (await call({ op: "flowIndex" })).plans[0].id;
    const frozen = await call({ op: "flowPlan", id });
    const first = frozen.nodes.find((x) => x.name === a),
      last = frozen.nodes.find((x) => x.name === c);
    assert.equal(first.agent, who.id);
    assert.deepEqual(
      frozen.skillBook.map((s) => s.name),
      ["证据核对", "契约核对"],
    );
    assert.equal(frozen.skillBook.at(-1).version, 1);
    assert.equal(last.transfers.length, 2);
    assert.equal(last.deps.length, 2);
    assert.equal(frozen.layout.length, 6);
    await btn("打开画布").click();
    await tile(a).filter({ hasText: "接口核验员" }).waitFor();
    await edge(a, c);
    assert(
      await page
        .locator(".connection-info")
        .getByLabel("事实摘要 · 文字", { exact: true })
        .isChecked(),
    );
    await btn("关闭连接详情").click();
    await btn("保存并预览授权").click();
    await page
      .locator(".flow-grant .saved-guides")
      .filter({ hasText: "契约核对 v1" })
      .waitFor();
    await checkOptions(".flow-confirm");
    await btn("确认授权并运行").click();
    await page.locator(".flow-split").waitFor();
    const runId = (await call({ op: "flowIndex" })).runs[0].id;
    /** 逐项提交人工证据。挂载技能的节点还须完成本人复核。 */
    async function prove(name, facts, review = false) {
      await tile(name).locator(".flow-node").click();
      await btn("补充证据").click();
      if (review)
        await page
          .locator("dialog .saved-guides")
          .filter({ hasText: "先对照接口清单" })
          .waitFor();
      await label("证据出处").fill("本机验证记录 " + name);
      await label("人工结论").selectOption({ label: "通过" });
      await label("实际情况与差异").fill(facts);
      await btn("提交本次证据").click();
      if (review) {
        await btn("复核证据").click();
        await label("处理人").fill("复核人");
        await label("复核结果").selectOption({ label: "通过" });
        await label("理由与补验要求").fill("版本和清单已核对");
        await btn("确认复核").click();
      }
      await tile(name).filter({ hasText: "已完成" }).waitFor();
    }
    await prove(a, "字段与契约一致", true);
    await tile(c).filter({ hasText: "等待依赖" }).waitFor();
    await prove(b, "交互验证通过");
    await tile(c).filter({ hasText: "待举证" }).waitFor();
    await tile(c).locator(".flow-node").click();
    const run = await call({ op: "flowRead", id: runId });
    assert.deepEqual(
      run.steps.find((s) => s.id === last.id).received.map((s) => s.value),
      ["字段与契约一致", "通过"],
    );
    await page.locator(".live-flow").evaluate((el) => {
      el.closest("main")?.scrollTo(0, 0);
      el.querySelector(".flow-split > section")?.scrollTo(0, 0);
    });
    await snapshot("live");
    await prove(c, "两项证据已交付");
    await btn("签收报告").waitFor();
    const done = await call({ op: "flowRead", id: runId });
    assert.equal(done.report.grade, "通过");
    assert.equal(done.steps.filter((s) => s.state === "已完成").length, 6);
    assert.equal(await label("执行进度").getAttribute("value"), "100");
    assert(
      (await call({ op: "flowFeedback" })).some(
        (x) => x.agent === who.id && x.grade === "通过",
      ),
    );
    await btn("签收报告").click();
    await label("处理人").fill("本人");
    await label("理由与补验要求").fill("逐项核对本次验收记录");
    await btn("确认签收").click();
    await btn("提取子流程").click();
    for (const name of [a, b, c]) await label(name + " · 人工举证").check();
    await btn("预览脱敏模板").click();
    await label("模板名称").fill("双项验证再汇总");
    await page.getByText("交接与条件 · 2 个字段", { exact: true }).waitFor();
    await btn("保存为 v1").click();
    await btn("保存为 v1").waitFor({ state: "hidden" });
    await tile(a).locator(".flow-node").click();
    await btn("重新规划并改派智能体 →").click();
    await label("节点名称").waitFor();
    assert.equal(await label("节点名称").inputValue(), a);
    await btn("智能体与技能").click();
    await page
      .locator("button.agent-choice")
      .filter({ hasText: "接口核验员" })
      .filter({ hasText: "近期执行 1 项 · 通过 1 项" })
      .waitFor();
    await label("插入通用子流程").selectOption({
      label: "双项验证再汇总 · v1",
    });
    assert.equal(await page.locator(".canvas-tile").count(), 9);
    await btn("解除本组绑定").click();
    await btn("解除本组绑定").waitFor({ state: "hidden" });
    await btn("撤销").click();
    await btn("解除本组绑定").waitFor();
    await btn("撤销").click();
    assert.equal(await page.locator(".canvas-tile").count(), 6);
    await btn("全屏画布").click();
    await btn("退出全屏画布").waitFor();
    assert(
      await page
        .locator(".orbit-scene.is-expanded")
        .evaluate(
          (el) =>
            Math.abs(el.clientWidth - window.innerWidth) <= 4 &&
            Math.abs(el.clientHeight - window.innerHeight) <= 4,
        ),
    );
    await page.keyboard.press("Escape");
    await btn("全屏画布").waitFor();
    await page.keyboard.press("Escape");
    await btn("新建空白画布").waitFor();
    // 只在回环地址模拟一次模型推理，服务端核对真实 HTTP 正文和次数，不写入日志。
    const requests = [];
    server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      requests.push(JSON.parse(raw));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: { content: "模拟建议，仍需本人比对目标。" },
                finish_reason: "stop",
              },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const host = "http://127.0.0.1:" + server.address().port + "/v1";
    await call({
      op: "chatSaveProvider",
      data: {
        name: "本机模拟",
        host,
        protocol: "chat",
        enabled: true,
        models: ["example"],
      },
    });
    await btn("管理智能体").click();
    await page
      .locator(".dev-card")
      .filter({ hasText: "分析助手" })
      .getByRole("button", { name: "配置与试运行" })
      .click();
    await label("接收模型").selectOption({ index: 1 });
    await btn("保存角色").click();
    await btn("保存角色").waitFor({ state: "hidden" });
    await menu("任务编排");
    await btn("新建空白画布").click();
    await label("画布名称").fill("本机模拟分析");
    await label("画布目标").fill("复核已选材料");
    await page.getByRole("button", { name: /1\s*目标与范围/ }).click();
    await label("输入资料").fill("其他私有资料");
    await btn("进入编排画布").click();
    await btn("添加人工任务").click();
    await label("节点名称").fill("整理分析材料");
    await btn("后续任务").click();
    await label("节点名称").fill("归纳摘要");
    await label("工具").selectOption({ label: "模型" });
    await btn("智能体与技能").click();
    await label("本节点技能 · 结论整理").check();
    await edge("整理分析材料", "归纳摘要");
    await page
      .locator(".connection-info")
      .getByLabel("事实摘要 · 文字", { exact: true })
      .check();
    await btn("关闭连接详情").click();
    await btn("保存并预览授权").click();
    const allowModel = page
      .locator(".flow-grant")
      .filter({ hasText: "归纳摘要" })
      .locator('input[type="checkbox"]')
      .first();
    assert.equal(await allowModel.isChecked(), false);
    await allowModel.check();
    await btn("确认授权并运行").click();
    await prove("整理分析材料", "允许传给模型的摘要");
    await tile("归纳摘要").locator(".flow-node").click();
    await btn("核对外发").click();
    const preview = await label("实际发送内容").inputValue();
    await checkOptions("dialog .flow-fields");
    assert.match(preview, /证据核对 v1/);
    assert.match(preview, /结论整理 v1/);
    assert.match(preview, /允许传给模型的摘要/);
    assert.doesNotMatch(
      preview,
      /契约核对|MR 评审|构建排障|本机验证记录|其他私有资料/,
    );
    assert.equal(requests.length, 0);
    await label("我已核对本次材料、接收方与费用").check();
    await btn("确认发送").click();
    await btn("复核证据").waitFor({ timeout: 13000 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].messages.at(-1).content, preview);
    assert(!requests[0].tools);
    assert.equal(await btn("签收报告").count(), 0);
    await btn("复核证据").click();
    await label("处理人").fill("模拟复核员");
    await label("复核结果").selectOption({ label: "通过" });
    await label("理由与补验要求").fill("已独立核对样例与证据");
    await btn("确认复核").click();
    await btn("签收报告").waitFor();
    const result = await call({
      op: "flowRead",
      id: (await call({ op: "flowIndex" })).runs[0].id,
    });
    assert.equal(result.report.grade, "通过");
    assert.equal(result.calls, 1);
    assert.equal(requests.length, 1);
    await menu("智能体管理");
    await btn("新建智能体").waitFor();
    await snapshot("directory");
    await label("搜索智能体").fill("接口核验员");
    await btn("查看执行反馈 →").click();
    await page
      .locator(".agent-feedback button")
      .filter({ hasText: "核对接口" })
      .filter({ hasText: "契约核对 v1" })
      .waitFor();
    await snapshot("agents");
    await page
      .locator(".agent-feedback button")
      .filter({ hasText: "变更影响核对" })
      .click();
    await page
      .locator(".flow-split > section h3")
      .filter({ hasText: "核对接口" })
      .waitFor();
    await page
      .locator(".flow-split > section summary")
      .filter({ hasText: "节点操作与反馈" })
      .click();
    await page
      .locator(".flow-split > section")
      .getByText(/版本和清单已核对/)
      .first()
      .waitFor();
    // 最小窗口与深色主题复核，只改变本次隐藏测试实例。
    await btn("切换主题").click();
    await page.locator('html[data-theme="dark"]').waitFor();
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(920, 730),
    );
    await page.locator(".sidebar.compact").waitFor();
    await snapshot("signed");
    await btn("智能体编排").hover();
    await page
      .getByRole("group", { name: "智能体编排子菜单" })
      .getByRole("button", { name: "任务编排" })
      .click();
    await page
      .locator(".dev-row")
      .filter({ hasText: "变更影响核对" })
      .getByRole("button", { name: "打开画布" })
      .click();
    await tile(a).locator(".flow-node").click();
    await btn("智能体与技能").click();
    await label("本节点技能 · 契约核对").waitFor();
    assert.equal(
      (await btn("撤销").boundingBox()).y,
      (await btn("重做").boundingBox()).y,
    );
    assert(
      await page
        .locator(".canvas-inspector")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 2),
    );
    await snapshot("small");
    const frame = page.locator(".orbit-scene");
    await frame.focus();
    const before = await center(tile(c));
    const width = (await tile(c).boundingBox()).width;
    await page.keyboard.press("=");
    await page.waitForFunction(
      (w) =>
        document.querySelector(".canvas-tile").getBoundingClientRect().width >
        w + 2,
      width,
    );
    await page.keyboard.press("0");
    await page.waitForFunction(
      (w) =>
        Math.abs(
          document.querySelector(".canvas-tile").getBoundingClientRect().width -
            w,
        ) < 1,
      width,
    );
    const after = await center(tile(c));
    assert(Math.abs(before.x - after.x) < 2);
    await btn("连接 " + a + " → " + c).focus();
    await page.keyboard.press("Enter");
    await page.locator(".connection-info").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".connection-info").waitFor({ state: "hidden" });
    await btn("适应画布").waitFor();
    assert.deepEqual(errors, []);
    console.log(
      "画布与技能 · 导入、挂载、版本、拖动、连线、撤销、字段交接、验收和反馈通过",
    );
  } catch (e) {
    if (page) {
      await snapshot("error").catch(() => {});
      console.error(
        errors,
        await page
          .locator("body")
          .innerText()
          .then((x) => x.slice(-800))
          .catch(() => ""),
      );
    }
    throw e;
  } finally {
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    if (app) await app.close().catch(() => app.process().kill());
    rmSync(test.profile, { recursive: true, force: true });
  }
}
await verifyCanvas();
