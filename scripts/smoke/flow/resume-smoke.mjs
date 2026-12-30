import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { rmSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { examplePlan } from "../../../tests/flow/flow-fixture.ts";
import protocol from "../../../packages/protocol/src/index.ts";
const { extraStep, builtinAgents, editable } = protocol;
const sample = desktopTest(),
  errors = [];
let app,
  page,
  calls = 0;
const server = createServer(async (req, res) => {
  for await (const _ of req) {
  }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  calls++;
  // 写入首段后保持未结束，只让测试实例自身退出触发中断。
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write('data: {"choices":[{"delta":{"content":"材料仍在处理"}}]}\n\n');
});
/** 通过受限业务通道设置本次独立工作流。 */
function call(cmd) {
  return page.evaluate((c) => window.hub.call(c), cmd);
}
/** 每次重启都检查测试窗口没有对用户可见。 */
async function launch(width) {
  app = await sample.launch();
  page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(8000);
  assert.ok(
    await app.evaluate(({ BrowserWindow }, width) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setSize(width, width === 920 ? 640 : 850);
      return !win.isVisible() && !win.isFocused();
    }, width),
  );
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
}
/** 从实际运行列表定位，不深链未选择的执行。 */
async function openRun() {
  const target = page.getByText("运行与验收", { exact: true }).first();
  if (!(await target.isVisible())) {
    if (await page.locator(".sidebar.compact").isVisible())
      await btn("智能体编排").hover();
    else await btn("智能体编排").click();
  }
  await target.click();
  await page
    .locator(".dev-click")
    .filter({ hasText: "并行核对样例" })
    .first()
    .click();
  await page.locator(".flow-split").waitFor();
}
/** 只点击可见实例中名称准确的控件。 */
function btn(name, inView = page) {
  return inView.getByRole("button", { name, exact: true });
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await launch(1240);
  const host = "http://127.0.0.1:" + server.address().port + "/v1";
  const providerId = await call({
    op: "chatSaveProvider",
    data: {
      name: "临时回环",
      host,
      protocol: "chat",
      enabled: true,
      models: ["demo"],
    },
  });
  const choice = {
    providerId,
    host,
    protocol: "chat",
    model: "demo",
    mode: "chat",
    effort: "auto",
  };
  await call({
    op: "flowAgent",
    agent: { ...builtinAgents.find((a) => a.id === "analyst"), choice },
  });
  const plan = extraStep(examplePlan(["web"]), "分析");
  plan.name = "并行核对样例";
  const model = plan.nodes.find((n) => n.kind === "分析");
  model.name = "回环建议";
  const saved = await call({ op: "flowSave", plan });
  const preview = await call({
    op: "flowPreview",
    id: plan.id,
    version: saved.version,
  });
  assert.deepEqual(preview.issues, []);
  const run = await call({
    op: "flowStart",
    token: preview.token,
    grants: preview.permissions.map((x) => ({ id: x.node, logs: false })),
  });
  const id = run.id,
    node = "B.web";
  const result = await call({
    op: "flowProof",
    id,
    node,
    epoch: run.steps.find((s) => s.id === node).epoch,
    proof: {
      citation: "本机证据",
      facts: "审核无阻塞",
      branch: "main",
      approved: true,
      open: 0,
      version: "web-v1",
    },
  });
  assert.equal(result.steps.find((s) => s.id === node).state, "已完成");
  await openRun();
  await page
    .locator(".flow-node")
    .filter({ hasText: model.name })
    .first()
    .click();
  await btn("核对外发").click();
  assert.equal(calls, 0);
  await page.getByLabel("我已核对本次材料、接收方与费用").check();
  const sent = once(server, "request", { signal: AbortSignal.timeout(9000) });
  await btn("确认发送").click();
  await sent;
  await page.waitForFunction(
    async (id) =>
      (await window.hub.call({ op: "flowRead", id })).steps.some(
        (x) => x.thread && x.state === "执行中",
      ),
    id,
  );
  assert.equal(calls, 1);
  await app.close();
  await launch(920);
  await openRun();
  const panel = page.getByRole("region", { name: "继续前核对" });
  await btn("核对回执 1", panel).waitFor();
  assert.ok(await btn("继续", panel).isDisabled());
  assert.equal(await panel.locator('[data-state="核对回执"]').count(), 1);
  await panel
    .locator('[data-state="可沿用"]')
    .filter({ hasText: plan.nodes.find((n) => n.id === node).name })
    .first()
    .waitFor();
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  if (process.argv.includes("--capture")) {
    mkdirSync("test-results", { recursive: true });
    await panel.screenshot({
      path: resolve("test-results", "resume.png"),
      animations: "disabled",
      scale: "css",
    });
  }
  await btn("核对回执 1", panel).click();
  assert.equal(await panel.locator(".resume-item").count(), 1);
  await btn("定位 回环建议", panel).click();
  await btn("人工接管").click();
  await page
    .getByLabel("理由与补验要求")
    .fill("已核对原回环，接下来改为本人举证");
  assert.ok(await btn("确认人工接管").isDisabled());
  await page.getByLabel(/我已核实上次请求/).check();
  await btn("确认人工接管").click();
  await panel.locator('[data-state="核对回执"]').waitFor({ state: "hidden" });
  await page.waitForFunction(
    () => !!document.querySelector(".resume-footer .primary:enabled"),
  );
  assert.equal(calls, 1);
  const old = await call({ op: "flowRead", id });
  assert.equal(old.phase, "已暂停");
  await call({
    op: "flowSave",
    plan: { ...editable(old.plan), goal: "更换共享输入" },
  });
  await btn("重新核对", panel).click();
  await btn("按 v1 继续", panel).waitFor();
  assert.ok((await panel.getByText(/目标、范围、输入或约束变化/).count()) >= 2);
  await btn("按 v1 继续", panel).click();
  await panel.waitFor({ state: "hidden" });
  await btn("补充证据").waitFor();
  const current = await call({ op: "flowRead", id });
  assert.equal(current.plan.version, 1);
  assert.equal(current.calls, 1);
  assert.deepEqual(
    current.steps.find((s) => s.id === node).current,
    result.steps.find((s) => s.id === node).current,
  );
  assert.equal(
    current.steps.find((s) => s.id === model.id).grant.tool,
    "人工举证",
  );
  assert.equal(calls, 1);
  assert.deepEqual(errors, []);
  console.log(
    "✓ 09d 实际模型回环请求中退出，重启仅核对未知分支，人工接管、共享输入变化与按原版本继续，累计一次请求",
  );
} finally {
  await app?.close().catch(() => app.process().kill());
  server.closeAllConnections();
  server.close();
  rmSync(sample.profile, { recursive: true, force: true });
}
