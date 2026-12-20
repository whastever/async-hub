import { createServer } from "node:http";
import { once } from "node:events";
import { desktopTest } from "./desktop-test.mjs";
import { rmSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
const require = createRequire(import.meta.url);
const { Store } = require("../apps/engine/src/store.ts");
const { defaults } = require("../packages/protocol/src/index.ts");
const version = process.argv[2];
assert.match(version ?? "", /^0\.[2-7]$/, "请指定要复核的版本 0.2 至 0.7");
const mockCalls = [];
/** 回环地址的对话替身仅用于检查真实预览、确认、请求次数与回复回读。 */
async function modelServer() {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    mockCalls.push(JSON.parse(body));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({
          choices: [
            {
              delta: { content: "本地模拟分析，需补充验证。" },
              finish_reason: "stop",
            },
          ],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}
const info = {
  authId: randomUUID(),
  id: randomUUID(),
  user: "example",
  uid: "8",
  name: "测试账号",
  s: 0,
  active: true,
  host: "https://example.test",
  tested: 1,
};
const taskIds = Array.from({ length: 4 }, () => randomUUID());
/** 临时数据只模拟完整快照与历史，不访问外部服务。 */
function seed(profile, days) {
  const db = new Store(join(profile, "hub.sqlite")),
    now = Date.now() - 1000;
  try {
    db.setPrefs({ ...db.settings(), alerts: false, mode: 1 });
    db.putAuth({ ...info, id: info.authId, cipher: "test-placeholder" });
    db.putConn(info);
    if (version === "0.5") seedProject(profile, db);
    const tasks = taskIds.map((id, i) => ({
      ...defaults,
      id,
      conn: info.id,
      name: "演示检查" + i,
      version: 1,
      range: 1,
      arch: false,
      due: null,
      on: false,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      last: now,
    }));
    for (const t of tasks) db.putTask(t);
    db.replace(tasks[0].id, [
      {
        s: 0,
        key: "1:42",
        code: "!42",
        title: "供价反馈",
        who: "示例作者",
        url: info.host + "/demo/app/-/merge_requests/42",
        repo: "demo/app",
        updated: "",
        status: "开放",
        reviewRequested: true,
        from: "feature/5635",
        to: "main",
        sha: "a1",
        discovered: now,
      },
    ]);
    db.tx(() => {
      for (let i = 0; i < days * 45 * 4; i++) {
        const t = tasks[i % 4],
          slot = Math.floor(i / 4),
          id = randomUUID(),
          time =
            now - (Math.floor(slot / 45) * 86400000 + (slot % 45) * 600000);
        db.putRun({
          id,
          task: t.id,
          s: i % 2,
          name: t.name,
          version: 1,
          range: 1,
          scope: i % 2 ? "指派给我" : "指定我审核",
          way: "定时",
          time,
          plan: time,
          started: time + 15,
          end: time + 490,
          result: "成功",
          count: 8,
          n: i < 2 ? 1 : 0,
          pages: 2,
          tries: 0,
          note: "已读取全部分页，移出范围 0 条",
        });
        if (i < 2)
          db.add({
            id: randomUUID(),
            run: id,
            time,
            task: t.id,
            key: i ? "873" : "1:71",
            s: i % 2,
            who: "示例账号",
            repo: "演示项目",
            code: i ? "#873" : "!71",
            title: i ? "禅道跟进项" : "GitLab 跟进项",
            url: "https://example.test",
            status: i ? "激活" : "开放",
            updated: "",
            type: i ? "重新激活" : "新增审核",
            read: false,
          });
      }
    });
  } finally {
    db.close();
  }
}
/** 本地服务只读写本次隔离 profile 中的测试夹具。 */
function seedProject(profile, db) {
  const root = join(realpathSync(profile), "orbit-example");
  mkdirSync(root);
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "orbit-example",
      version: "1.0.0",
      scripts: { dev: "node dev.cjs" },
    }),
  );
  writeFileSync(
    join(root, "dev.cjs"),
    'console.log("Orbit-local-fixture");console.log("password=never-print");setInterval(()=>{},1000)',
  );
  const id = randomUUID();
  db.putRecord("repo", id, {
    id,
    name: "example",
    path: root,
    time: 1,
    branch: "demo",
    upstream: "",
    sha: "",
    files: [],
    submodules: [],
  });
}
/** 用隐藏窗口复核指定版本，临时 profile 总在关闭进程后释放。 */
async function run(days = 1) {
  const test = desktopTest(),
    errors = [];
  let app, page, server;
  try {
    seed(test.profile, days);
    app = await test.launch();
    page = await app.firstWindow();
    page.setDefaultTimeout(5000);
    page.on("pageerror", (e) => errors.push(e.message));
    await app.evaluate(({ shell, Notification }) => {
      shell.openExternal = async () => {};
      Notification.prototype.show = function () {};
    });
    await page.locator("h1").waitFor();
    await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
    await page
      .locator(".metric .number")
      .filter({ hasText: "动态 2" })
      .waitFor();
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const label = (name) => page.getByLabel(name, { exact: true });
    const text = (value) => page.getByText(value, { exact: true }).first();
    if (version === "0.2") {
      const metrics = await page.evaluate(async () => {
        const get = () => window.hub.call({ op: "state" });
        const { summary, logs } = await get();
        const times = [];
        for (let i = 0; i < 5; i++) {
          const start = performance.now();
          await get();
          times.push(performance.now() - start);
        }
        return {
          total: summary.logs,
          returned: logs.length,
          median: times.sort((a, b) => a - b)[2].toFixed(1),
        };
      });
      console.log(metrics);
      assert.equal(metrics.total, days * 180);
      assert.equal(metrics.returned, 100);
      if (days > 1) return;
      const pending = page.getByRole("region", { name: "待处理事项" });
      assert.equal(await pending.locator("button.pending-row").count(), 1);
      assert.equal(
        await pending
          .getByRole("button", { name: "跟进", exact: true })
          .count(),
        1,
      );
      await btn("搜索任务、动态").click();
      await page.getByPlaceholder("任务名称、动态标题、单号").fill("!42");
      await page
        .locator("dialog .pending-row")
        .filter({ hasText: "!42" })
        .waitFor();
      await page.keyboard.press("Escape");
      await btn("跟进").click();
      await btn("10 分钟后").click();
      await btn("保存跟进").click();
      await page
        .getByText(/暂缓至/)
        .first()
        .waitFor();
      await text("最新动态").click();
      await label("来源").selectOption({ label: "GitLab" });
      await page.locator(".change").first().waitFor();
      await page.getByRole("button", { name: /当前筛选已读/ }).click();
      await page
        .locator(".metric .number")
        .filter({ hasText: "动态 1" })
        .waitFor();
      assert.deepEqual(
        await page.evaluate(async () =>
          (await window.hub.call({ op: "state" })).items
            .map((x) => [x.s, x.read])
            .sort(),
        ),
        [
          [0, true],
          [1, false],
        ],
      );
      await text("执行记录").click();
      await btn("下一页").click();
      await page.getByText(/11–20/).first().waitFor();
      await page.locator("button.tr.record").first().click();
      await text("执行详情").waitFor();
    }
    if (version === "0.3") {
      await text("研发工作区").click();
      await btn("新建需求").click();
      await label("需求名称").fill("供价反馈跟踪");
      await label("需求编号").fill("5635");
      await label("产品 ID").fill("12");
      await label("资料名称").fill("接口说明");
      await label("资料地址").fill("https://docs.example.test/spec");
      await btn("添加资料").click();
      await label("搜索关联").fill(
        "https://example.test/demo/app/-/merge_requests/42#note_7",
      );
      await page
        .locator("dialog .dev-choices label")
        .filter({ hasText: "分支含需求号" })
        .locator("input")
        .check();
      await btn("保存需求").click();
      await page
        .locator(".dev-page h2")
        .filter({ hasText: "供价反馈跟踪" })
        .waitFor();
      await page
        .locator(".dev-page .work-row")
        .filter({ hasText: "!42" })
        .waitFor();
      await text("个人待办").click();
      await label("责任筛选").selectOption({ label: "待我审核" });
      await page
        .locator(".dev-page .work-row")
        .filter({ hasText: "!42" })
        .waitFor();
      await btn("搜索任务、动态").click();
      await page.getByPlaceholder("任务名称、动态标题、单号").fill("5635");
      await label("搜索分类").selectOption({ label: "需求" });
      await page
        .locator("dialog .dev-hit")
        .filter({ hasText: "供价反馈跟踪" })
        .click();
      await page
        .locator(".dev-page .dev-click")
        .filter({ hasText: "接口说明" })
        .waitFor();
      await btn("编辑与关联").click();
      await btn("解绑").click();
      await btn("保存需求").click();
      await page.locator("dialog").waitFor({ state: "detached" });
      const store = await page.evaluate(() =>
        window.hub.call({ op: "workIndex" }),
      );
      assert.equal(store.spaces[0].links.length, 0);
      assert.equal(store.spaces[0].members.length, 1);
      await assert.rejects(
        page.evaluate(() => window.hub.call({ op: "repoGrant", path: "/" })),
      );
      await btn("创建提测检查").click();
      await label("关联需求").waitFor();
      assert.equal(await label("产品编号").inputValue(), "12");
      assert.equal(await label("需求编号").inputValue(), "5635");
      assert.equal(await label("产品编号").isEditable(), false);
      assert.equal(await label("需求编号").isEditable(), false);
      assert.equal(await label("目标提交 1").inputValue(), "a1");
      await label("关联需求").selectOption({ value: "" });
      assert.equal(await label("产品编号").isEditable(), true);
      assert.equal(await label("需求编号").isEditable(), true);
    }
    if (version === "0.4") {
      server = await modelServer();
      await page.evaluate(
        (host) =>
          window.hub.call({
            op: "chatSaveProvider",
            data: {
              name: "本机模拟",
              host,
              protocol: "chat",
              enabled: true,
              models: ["demo", "demo-b"],
            },
          }),
        "http://127.0.0.1:" + server.address().port + "/v1",
      );
      await btn("起草日报").click();
      await btn("生成本地草稿").click();
      assert.match(await label("正文").inputValue(), /禅道跟进项/);
      await page
        .getByPlaceholder("仅填可核实的信息，会议与工时由本人确认")
        .fill("已核对本机记录\npassword=not-public");
      await btn("预览外发材料").click();
      const preview = await label("实际发送内容").inputValue();
      assert.doesNotMatch(preview, /not-public/);
      assert.match(preview, /已隐藏/);
      await page.keyboard.press("Escape");
      assert.equal(mockCalls.length, 0);
      await btn("预览外发材料").click();
      await label("我已核对本次材料、接收方与费用").check();
      await label("接收模型").selectOption({ index: 1 });
      if (!(await btn("确认发送").isDisabled()))
        await label("接收模型").selectOption({ index: 0 });
      assert.ok(await btn("确认发送").isDisabled());
      await label("我已核对本次材料、接收方与费用").check();
      await btn("确认发送").click();
      await btn("读取模型回复").waitFor();
      await page.waitForFunction(async () => {
        const list = await window.hub.call({ op: "chatList" });
        return list.threads.length === 1 && list.running.length === 0;
      });
      assert.equal(mockCalls.length, 1);
      assert.equal(mockCalls[0].messages.at(-1).content, preview);
      assert.ok(!mockCalls[0].tools);
      await btn("读取模型回复").click();
      await btn("采纳并追加").click();
      await btn("追加本地记录").click();
      await btn("保存草稿").click();
      await text("已保存到本机").waitFor();
      await page.keyboard.press("Escape");
      await text("研发助手").click();
      await btn("打开草稿").click();
      assert.match(await label("正文").inputValue(), /本地模拟分析/);
      await page.keyboard.press("Escape");
      await btn("研发统计").click();
      assert.equal(
        await page
          .locator(".brief-stats>div")
          .filter({ hasText: "重新激活" })
          .filter({ hasText: "独立动态" })
          .locator("strong")
          .innerText(),
        "1",
      );
      assert.equal(mockCalls.length, 1);
      await page.keyboard.press("Escape");
      const plan = await page.evaluate(async () => {
        const p = (await window.hub.call({ op: "chatProviders" }))[0];
        const choice = {
          providerId: p.id,
          host: p.host,
          model: p.models[0],
          mode: "plan",
          effort: "auto",
          protocol: "chat",
        };
        return window.hub.call({
          op: "chatSend",
          choice,
          input: { text: "核对提测计划", files: [] },
        });
      });
      await page.waitForFunction(
        async () => !(await window.hub.call({ op: "chatList" })).running.length,
      );
      await text("对话").click();
      await page.getByText("核对提测计划", { exact: true }).first().click();
      await btn("转为任务草稿").click();
      await label("目标").fill("核对需求 5635 的前端提测条件");
      await label("输入").fill("只核对本次选定的提交记录");
      await btn("保存任务草稿").click();
      const seeds = await page.evaluate(() =>
        window.hub.call({ op: "taskSeeds" }),
      );
      assert.equal(seeds[0].thread, plan);
      assert.equal(seeds[0].criteria, "");
      await text("研发助手").click();
      await btn("转为编排计划").click();
      await label("任务目标").waitFor();
      assert.equal(await label("任务目标").inputValue(), seeds[0].goal);
      assert.equal(await label("输入资料").inputValue(), seeds[0].inputs);
      assert.equal(await label("产品编号").inputValue(), "");
      assert.equal(await label("需求编号").inputValue(), "");
      await btn("仅检查计划").click();
      await page
        .getByText(/请填写产品和需求编号/)
        .first()
        .waitFor();
      const index = await page.evaluate(() =>
        window.hub.call({ op: "flowIndex" }),
      );
      assert.equal(index.plans.length, 0);
      assert.equal(index.runs.length, 0);
      assert.equal(mockCalls.length, 2);
    }
    if (version === "0.5") {
      await btn("搜索任务、动态").click();
      await page
        .getByPlaceholder("任务名称、动态标题、单号")
        .fill("打开我的审核");
      await page
        .locator(".dev-hit")
        .filter({ hasText: "打开我的审核" })
        .click();
      assert.equal(await label("责任筛选").inputValue(), "待我审核");
      await text("自动化").click();
      await page.locator(".dev-click").filter({ hasText: "日报草稿" }).click();
      await btn("预览命中").click();
      await page.getByText(/模拟命中/).waitFor();
      assert.equal(
        (await page.evaluate(() => window.hub.call({ op: "ruleIndex" }))).rules
          .length,
        0,
      );
      await label("已核对范围和动作，只处理启用后的新事件").check();
      await btn("确认启用").click();
      await btn("暂停").click();
      await btn("预览与启用").waitFor();
      assert.equal(
        (await page.evaluate(() => window.hub.call({ op: "ruleIndex" })))
          .rules[0].enabled,
        false,
      );
      await btn("本地服务").click();
      server = await modelServer();
      const port = server.address().port;
      const id = await page.evaluate(async (port) => {
        const repo = (await window.hub.call({ op: "workIndex" })).repos[0];
        const scripts = await window.hub.call({
          op: "serviceScripts",
          id: repo.id,
        });
        if (scripts[0].name !== "dev") throw new Error("测试项目脚本读取失败");
        const id = crypto.randomUUID();
        await window.hub.call({
          op: "serviceSave",
          data: { id, repo: repo.id, port, script: "dev", manager: "npm" },
        });
        return id;
      }, port);
      await assert.rejects(
        page.evaluate((id) => window.hub.call({ op: "serviceStart", id }), id),
        /端口/,
      );
      await new Promise((resolve) => server.close(resolve));
      server = undefined;
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 0 });
      });
      await btn("启动服务").click();
      assert.equal(
        (await page.evaluate(() => window.hub.call({ op: "serviceStatus" })))
          .length,
        0,
      );
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async (_window, options) => ({
          response:
            options.detail.includes("orbit-example") &&
            options.detail.includes("npm run dev")
              ? 1
              : 0,
        });
      });
      await btn("启动服务").click();
      await page.waitForFunction(async () => {
        const s = (await window.hub.call({ op: "serviceStatus" }))[0];
        return (
          s?.state === "启动失败" ||
          s?.lines.some((l) => l.includes("Orbit-local-fixture"))
        );
      });
      const status = await page.evaluate(() =>
        window.hub.call({ op: "serviceStatus" }),
      );
      assert.equal(status[0].state, "运行中", JSON.stringify(status));
      assert.doesNotMatch(JSON.stringify(status), /never-print/);
      await btn("停止实例").click();
      await page.waitForFunction(
        async () =>
          (await window.hub.call({ op: "serviceStatus" }))[0]?.state ===
          "已停止",
      );
    }
    if (version === "0.6") {
      await text("智能体编排").click();
      await text("智能体管理").click();
      await btn("配置与试运行").first().click();
      await btn("本机示例试运行").click();
      await page
        .getByText(/仅使用内置示例/)
        .first()
        .waitFor();
      await page.keyboard.press("Escape");
      await text("任务编排").click();
      await btn("新建提测检查").click();
      await label("产品编号").fill("1");
      await label("需求编号").fill("5635");
      await label("从清单填入 1").selectOption({ index: 1 });
      assert.equal(await label("目标提交 1").inputValue(), "a1");
      await label("Job 全路径 1").fill("app/test");
      await btn("按目标拆解并编辑任务").click();
      await page.locator(".flow-graph").waitFor();
      await btn("仅检查计划").click();
      await text("依赖与验收覆盖检查通过").waitFor();
      await btn("保存并预览授权").click();
      await page.locator(".flow-confirm").waitFor();
      assert.equal(await page.locator(".flow-grant").count(), 6);
      assert.equal(
        (await page.evaluate(() => window.hub.call({ op: "flowIndex" }))).runs
          .length,
        0,
      );
      await btn("确认授权并运行").click();
      const node = (name) =>
        page.locator(".flow-split .flow-node").filter({ hasText: name });
      const read = () =>
        page.evaluate(async () => {
          const x = await window.hub.call({ op: "flowIndex" });
          return window.hub.call({ op: "flowRead", id: x.runs[0].id });
        });
      await btn("暂停").click();
      await btn("继续").click();
      await node("审核").click();
      await btn("补充证据").click();
      await label("证据出处").fill("MR !42");
      await label("实际提交或版本").fill("a1");
      await label("实际目标分支").fill("main");
      await label("审核结论").selectOption({ label: "已批准" });
      await label("未解决讨论数").fill("0");
      await btn("提交本次证据").click();
      /** 版本号来自本次人工证明，验证提交差异必须阻塞整体。 */
      async function evidence(sha) {
        await node("构建").click();
        await btn("补充证据").click();
        await label("证据出处").fill("构建 #8");
        await label("实际提交或版本").fill(sha);
        await label("实际 Job").fill("app/test");
        await label("构建号").fill("8");
        await label("实际环境").fill("TEST");
        await label("构建结果").selectOption({ label: "成功" });
        await btn("提交本次证据").click();
      }
      await evidence("old");
      await node("缺陷").click();
      await btn("补充证据").click();
      await label("证据出处").fill("禅道 #5635");
      await label("实际产品编号").fill("1");
      await label("实际需求编号").fill("5635");
      await label("已核对产品、需求、全部分页及筛选范围").check();
      await label("已逐项核实阻塞情况，空列表表示确认无阻塞").check();
      await btn("提交本次证据").click();
      await btn("签收报告").waitFor();
      assert.equal((await read()).report.grade, "不通过");
      await page
        .locator(".flow-summary")
        .getByText(/构建版本.*不一致/)
        .first()
        .waitFor();
      await btn("核对 demo/app · 构建").click();
      await btn("局部重跑").click();
      await label("理由与补验要求").fill("对应构建已补齐");
      await btn("确认重跑").click();
      await evidence("a1");
      await btn("签收报告").click();
      await label("处理人").fill("本人");
      await label("理由与补验要求").fill("逐条确认");
      await btn("确认签收").click();
      await page
        .getByText(/签收人.*本人/)
        .first()
        .waitFor();
      const final = await read();
      assert.equal(final.report.grade, "通过");
      assert.equal(final.signed.by, "本人");
      assert.equal(final.history[0].grade, "不通过");
      assert.equal(
        final.steps.filter((x) => x.attempts.length === 2).length,
        3,
      );
      // 单独更新智能体时也要预览变更，旧运行仍指向原角色。
      await text("智能体管理").click();
      await btn("配置与试运行").first().click();
      await label("名称").fill("新版规划");
      await btn("保存角色").click();
      await btn("保存角色").waitFor({ state: "hidden" });
      await text("任务编排").click();
      await btn("编辑或运行").click();
      await label("仅更新角色配置并保存新版").check();
      await btn("保存草稿").click();
      await label("确认以上变化并保留原计划与报告").check();
      await btn("保存草稿").click();
      await btn("保存草稿").waitFor({ state: "hidden" });
      const current = await page.evaluate(
        (id) => window.hub.call({ op: "flowPlan", id }),
        final.plan.id,
      );
      assert.equal(current.version, 2);
      assert.ok(current.agents.some((x) => x.name === "新版规划"));
      assert.ok(!(await read()).plan.agents.some((x) => x.name === "新版规划"));
    }
    if (version === "0.7") {
      await btn("切换主题").click();
      await page.locator('html[data-theme="dark"]').waitFor();
      await text("智能体编排").click();
      await text("子流程库").click();
      const card = page
        .locator(".dev-pair>.dev-card")
        .filter({ hasText: "单端检查" });
      await card.getByRole("button", { name: "使用此版本" }).click();
      await label("共同业务条件").fill("P03 自采 · 退回重提");
      await label("必查字段").fill("举证，备注");
      await label("Web 目标版本").fill("web-A");
      await label("H5 目标版本").fill("h5-A");
      await btn("仅检查计划").click();
      await text("依赖与验收覆盖检查通过").waitFor();
      await btn("保存并预览授权").click();
      await btn("确认授权并运行").click();
      const read = () =>
        page.evaluate(async () => {
          const x = await window.hub.call({ op: "flowIndex" });
          return window.hub.call({ op: "flowRead", id: x.runs[0].id });
        });
      /** 独立核对各端的实际输入，未通过组合验证时不允许冒充签收。 */
      async function side(name, sha, required) {
        await page
          .locator(".flow-split .flow-node")
          .filter({ hasText: name + " · 单端检查" })
          .click();
        await btn("补充证据").click();
        await label("证据出处").fill(name + " 测试记录");
        await label("实际提交或版本").fill(sha);
        await label("实际端名称").fill(name);
        await label("实际环境").fill("TEST");
        assert.equal(
          await label("本次业务条件").inputValue(),
          "P03 自采 · 退回重提",
        );
        if (required) await label("必填 举证").check();
        await label("提交结果").fill("提交成功");
        await label("已逐项核实本端字段与实际提交结果").check();
        await label("人工结论").selectOption({ label: "通过" });
        await btn("提交本次证据").click();
      }
      await side("Web", "web-A", true);
      await side("H5", "h5-A", false);
      await btn("签收报告").waitFor();
      await page
        .getByText(/举证 · 必填不同/)
        .first()
        .waitFor();
      await page
        .locator(".flow-summary")
        .getByText(/阻塞原因.*举证 · 必填不同，Web 是，H5 否/)
        .waitFor();
      const before = await read();
      assert.equal(before.report.grade, "不通过");
      await btn("重新规划").click();
      await label("H5 目标版本").fill("h5-B");
      await btn("保存并预览授权").click();
      await label("确认以上变化并保留原计划与报告").check();
      await btn("保存并预览授权").click();
      await page
        .getByText(/可复用.*Web/)
        .first()
        .waitFor();
      await btn("确认授权并运行").click();
      await page
        .locator(".flow-node")
        .filter({ hasText: "已复用" })
        .first()
        .waitFor();
      await side("H5", "h5-B", true);
      await btn("签收报告").click();
      await label("处理人").fill("本人");
      await label("理由与补验要求").fill("确认两端实测");
      await btn("确认签收").click();
      await btn("提取子流程").waitFor();
      const after = await read();
      assert.equal(after.report.grade, "通过");
      assert.equal(after.steps.find((x) => x.id === "S.web").reused, before.id);
      assert.equal(
        after.steps.find((x) => x.id === "S.h5").current.proof.version,
        "h5-B",
      );
      await btn("回放与比较").click();
      await page.getByText(/原结论 通过.*回放 通过/).waitFor();
      await page
        .getByText(/相对 v1 的变化/)
        .first()
        .waitFor();
      await page.keyboard.press("Escape");
      await btn("提取子流程").click();
      await label("Web · 单端检查 · 人工举证").check();
      await btn("预览脱敏模板").click();
      await label("模板名称").fill("双端审核");
      await btn("保存为 v1").click();
      await btn("复制到新项目").click();
      await label("Web 目标版本").waitFor();
      assert.equal(await label("Web 目标版本").inputValue(), "");
      assert.equal(await label("共同业务条件").inputValue(), "");
      await label("共同业务条件").fill("新的项目与测试条件");
      await label("必查字段").fill("金额");
      for (const end of ["Web", "H5"]) {
        assert.equal(await label(end + " 环境").inputValue(), "");
        await label(end + " 环境").fill("DEMO");
        await label(end + " 目标版本").fill(end + "-v3");
      }
      await btn("仅检查计划").click();
      await text("依赖与验收覆盖检查通过").waitFor();
      await btn("保存并预览授权").click();
      await page.locator(".flow-confirm").waitFor();
      assert.equal(await page.locator(".flow-grant .risk").count(), 5);
      const index = await page.evaluate(() =>
        window.hub.call({ op: "flowIndex" }),
      );
      assert.equal(index.runs.length, 2);
      assert.equal(index.plans.length, 2);
      const recipes = await page.evaluate(() =>
        window.hub.call({ op: "recipeIndex" }),
      );
      assert.ok(recipes.some((x) => x.title === "双端审核"));
      assert.doesNotMatch(JSON.stringify(recipes), /P03|h5-B|web-A/);
    }
    assert.deepEqual(errors, []);
    console.log(version, "后台路径通过");
  } catch (e) {
    console.error(
      errors,
      await page
        ?.locator("body")
        .innerText()
        .then((t) => t.slice(0, 900))
        .catch(() => ""),
    );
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
if (version === "0.2") {
  for (const n of [1, 20, 220]) await run(n);
} else await run();
