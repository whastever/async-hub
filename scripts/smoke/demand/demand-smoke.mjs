import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";
const desktop = desktopTest(),
  errors = [],
  inputs = [];
// 第一轮留在流中，页面看到中间帧后才允许完成。
let finishStream;
const streamReady = new Promise((resolve) => { finishStream = resolve; });
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  const request = JSON.parse(data);
  inputs.push(request.messages[1].content);
  if (inputs.length === 4) {
    res.writeHead(400, {"Content-Type":"application/json"});
    res.end(JSON.stringify({error:{message:"模拟首轮失败"}}));
    return;
  }
  if (inputs.length === 1) {
    res.setHeader("Content-Type", "text/event-stream");
    /** 用独立的 SSE 事件验证末帧之前已有可见内容。 */
    function chunk(content, finish_reason = null) {
      res.write("data: " + JSON.stringify({ model: "gpt-4o", choices: [{ delta: { content }, finish_reason }] }) + "\n\n");
    }
    chunk("**流式回复**\n\n");
    await streamReady;
    chunk("```bash\nnode -v\n```", "stop");
    res.end("data: [DONE]\n\n");
    return;
  }
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      model: "gpt-4o",
      choices: [{ message: { content: "已记录问题" }, finish_reason: "stop" }],
    }),
  );
});
let app, page, sheet;
/** 从普通会话页打开需求入口。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await page.getByRole("button", { name: "需求画布", exact:true }).click();
  await page.getByRole("button", {name:"从对话整理",exact:true}).click();
  await page.locator(".dm-turns").getByText("推送讨论", {exact:true}).click();
  sheet = page.getByRole("region", { name: "需求画布", exact:true });
  await sheet.waitFor();
}
/** 操作后台测试实例的当前弹窗。 */
async function click(name) {
  if (["本机记录", "识别操作"].includes(name) && !(await sheet.locator(".dm-extra").isVisible()))
    await sheet.getByRole("button", { name: "更多操作", exact: true }).click();
  await sheet.getByRole("button", { name, exact: true }).first().click();
}
/** 等待提交并回读修订，避免靠固定延时判断结果。 */
async function apply(rev) {
  await click("采纳");
  await sheet
    .locator("nav strong")
    .filter({ hasText: "r" + rev })
    .waitFor();
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const db = new Store(join(desktop.profile, "hub.sqlite")),
    thread = randomUUID(),
    choice = {
      protocol: "chat",
      model: "gpt-4o",
      effort: "auto",
      host: "http://127.0.0.1",
      mode: "chat",
      providerId: randomUUID(),
    };
  choice.host = "http://127.0.0.1:" + server.address().port;
  db.putChatProvider({
    id: choice.providerId,
    protocol: "chat",
    host: choice.host,
    name: "合成讨论",
    enabled: true,
    models: ["gpt-4o"],
  });
  db.putChatThread({
    id: thread,
    choice,
    title: "推送讨论",
    pinned: false,
    archived: false,
    updated: Date.now(),
  });
  for (const [text, reply] of [
    ["闲聊", "私有"],
    ["怎么推送", "A SSE / B WS"],
    ["选 A", "好"],
  ])
    db.putChatTurn(thread, {
      id: randomUUID(),
      time: Date.now(),
      choice,
      input: { text, files: [] },
      reply,
      status: "已完成",
      providerName: "合成",
    });
  db.close();
  await launch();
  await sheet.getByLabel(/第 2 轮/).check();
  await sheet.getByLabel(/第 3 轮/).check();
  await sheet.getByLabel("需求目标").fill("消息中心");
  if (process.env.CANVAS_SHOTS) await page.screenshot({path:"source.png"});
  await click("预览建立");
  await click("拒绝");
  await click("预览建立");
  await apply(1);
  await click("节点操作");
  await sheet.getByText("拆解与编辑任务",{exact:true}).click();
  await sheet.getByLabel("子任务名称").fill("推送方案\n远期");
  await click("预览拆解");
  await apply(2);
  await click("关闭节点操作");
  await click("推送方案");
  await sheet.locator(".dm-rail-title").getByText("推送方案",{exact:true}).waitFor();
  await click("节点操作");
  await sheet.getByLabel("子任务名称").fill("断线恢复");
  await click("预览拆解");
  await apply(3);
  await click("关闭节点操作");
  const graph = sheet.locator(".dm-map");
  const filter = sheet.getByLabel("筛选节点");
  await graph.getByRole("button", { name: "断线恢复", exact: true }).click();
  await sheet.locator(".dm-rail-title").getByText("断线恢复",{exact:true}).waitFor();
  await filter.selectOption("当前路径");
  assert.equal(await graph.locator(".dm-tile").count(), 3);
  // 父节点的阻塞原因仍可包含未显示的兄弟项，只核对实际绘制的节点。
  assert.equal(await graph.getByRole("button",{name:"远期",exact:true}).count(),0);
  await filter.selectOption("待处理");
  assert.equal(await graph.locator(".dm-tile").count(), 4);
  await filter.selectOption("");
  await graph.getByRole("button", { name: "收起 消息中心" }).click();
  assert.equal(await graph.locator(".dm-tile").count(), 1);
  await graph.getByRole("button", { name: "展开" }).click();
  assert.equal(await graph.locator(".dm-tile").count(), 4);
  await sheet.getByLabel("讨论输入").fill("任务私有草稿");
  await click("查找节点或原话");
  await sheet.getByLabel("讨论位置").selectOption({ index: 0 });
  await click("提问 · 选 A");
  await click("记为决定");
  await sheet.getByLabel("关联问题").waitFor();
  await click("提问 · 怎么推送");
  await sheet.locator(".dm-card").waitFor({ state: "hidden" });
  await click("提问 · 选 A");
  await click("记为决定");
  await apply(4);
  await sheet.getByLabel("讨论输入").fill("聊偏了");
  await click("本机记录");
  await apply(5);
  await click("提问 · 选 A");
  await click("从这里探索");
  await apply(6);
  await sheet.locator(".dm-log mark").filter({ hasText: "选 A" }).waitFor();
  assert(!/闲聊|聊偏了/.test(await sheet.locator(".dm-log").innerText()));
  await click("专注画布");
  await click("恢复分屏");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(980, 720),
  );
  assert(await sheet.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
  await sheet.getByLabel("讨论位置").selectOption({ index: 3 });
  await sheet.getByLabel("讨论输入").filter({ visible: true }).waitFor();
  await page.waitForFunction(
    () =>
      document.querySelector('[aria-label="讨论输入"]')?.value ===
      "任务私有草稿",
  );
  await sheet.getByLabel("讨论位置").selectOption({ index: 4 });
  await click("提问 · 选 A");
  await page.waitForFunction(async () => {
    const [x] = await window.hub.call({ op: "demandIndex" });
    const b = await window.hub.call({ op: "demandRead", canvas: x.id });
    return b.position.room === b.rooms[4].id && !!b.position.turn;
  });
  await app.close();
  app = undefined;
  await launch();
  await sheet.locator(".dm-result").first().click();
  await sheet.locator(".dm-log mark").filter({ hasText: "选 A" }).waitFor();
  assert.equal(await sheet.getByLabel("讨论输入").inputValue(), "");
  await sheet.getByLabel("讨论输入").fill("旁支私有");
  await click("更多操作");
  await sheet.getByLabel("人工答复").fill("采用断线补偿");
  await click("本机记录");
  await apply(7);
  await sheet.locator(".dm-quote .chat-answer").getByText("采用断线补偿", { exact: true }).click();
  await click("比较并采纳");
  await apply(8);
  await click("查找节点或原话");
  await sheet.getByLabel("查找位置").fill("怎么推送");
  await sheet
    .locator("nav button")
    .filter({ hasText: /消息中心.*怎么推送/ })
    .first()
    .click();
  await sheet.locator(".dm-log mark").filter({ hasText: "怎么推送" }).waitFor();
  await click("提问 · 选 A");
  await click("恢复主线");
  await apply(9);
  const input = sheet.getByLabel("讨论输入");
  for (const i of [1, 2]) {
    await input.fill("继续" + i);
    if (i === 1) {
      await input.press("Shift+Enter");
      assert.equal(await input.inputValue(), "继续1\n");
      await input.press("Enter");
      try {
        await sheet.locator(".dm-stream .chat-answer strong").filter({ hasText: "流式回复" }).waitFor();
        assert.equal(await sheet.locator(".dm-card").count(), 0);
        assert.equal(inputs.length, 1);
        assert.equal(await sheet.locator(".dm-stream .dm-quote").count(), 0);
        assert.equal(await sheet.getByRole("button", { name: "停止生成", exact: true }).count(), 1);
        await sheet.getByLabel("讨论位置").selectOption({index:1});
        await sheet.locator(".dm-rail-title").getByText("推送方案",{exact:true}).waitFor();
        assert.equal(await sheet.locator(".dm-stream").count(),0);
        await sheet.getByLabel("讨论输入").fill("其他任务仍可讨论");
        assert(await sheet.getByRole("button",{name:"发送消息",exact:true}).isEnabled());
        await sheet.getByLabel("讨论位置").selectOption({index:0});
        await sheet.locator(".dm-stream").waitFor();
      } finally {
        finishStream();
      }
    } else {
      await sheet.locator(".dm-quote .chat-code .chat-token-keyword").first().waitFor();
      await click("发送消息");
    }
    await sheet
      .locator("nav strong")
      .filter({ hasText: "r" + (9 + i) })
      .waitFor();
  }
  assert.equal(inputs.length, 2);
  assert.equal(await sheet.locator(".dm-card").count(), 0);
  await input.fill("仅查看本轮范围");
  await click("预览本轮依据");
  await sheet.getByText("查看发送原文和技术信息").waitFor();
  assert.equal(await sheet.locator(".dm-card details[open]").count(), 0);
  const materials=sheet.locator(".dm-card summary").filter({hasText:"本轮发送材料"});
  await materials.click();
  const rows=sheet.locator(".dm-card .material-rows");
  await rows.getByText("提问",{exact:true}).waitFor();
  assert.match(await rows.innerText(),/新增发送/);
  assert.doesNotMatch(await rows.innerText(),/旁支私有/);
  await materials.click();
  assert.equal(inputs.length,2);
  await click("返回编辑");
  await click("更多操作");
  await sheet.getByLabel("本任务文本附件").setInputFiles({
    name: "说明.txt", mimeType: "text/plain", buffer: Buffer.from("仅供预览"),
  });
  await sheet.locator(".dm-extra").getByText(/说明\.txt/).waitFor();
  await click("更多操作");
  await input.press("Enter");
  await sheet.locator(".dm-card").getByText("附件 · 说明.txt", {exact:true}).waitFor();
  await sheet.getByText("确认本轮发送").waitFor();
  await click("返回编辑");
  assert.equal(await input.inputValue(), "仅查看本轮范围");
  assert.equal(inputs.length, 2);
  assert(
    inputs.every(
      (x) => x.includes("采用断线补偿") && !/旁支私有|聊偏了|闲聊/.test(x),
    ),
  );
  assert(inputs[1].includes("继续1"));
  await click("提问 · 继续1");
  await click("记为决定");
  const question = sheet.getByLabel("关联问题");
  assert.match(await question.locator("option:checked").innerText(), /选 A/);
  assert.doesNotMatch(await question.innerText(), /聊偏了|继续2/);
  await click("拒绝");
  await click("节点操作");
  await click("从采纳时点探索");
  await sheet
    .getByText(/当时 r4/)
    .first()
    .waitFor();
  await click("拒绝");
  await click("关闭节点操作");
  await click("第 1 轮详情与更多操作");
  await click("解除关联");
  await sheet
    .getByText(/保留原聊天/)
    .first()
    .waitFor();
  await apply(12);
  await click("关闭");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1440, 920),
  );
  const expand = page.getByRole("button", { name: "展开侧栏" });
  if (await expand.isVisible()) await expand.click();
  /** 按实际分组进入工作区和编排入口，保留原有草稿。 */
  async function menu(group, name) {
    const item = page.getByText(name, { exact: true }).first();
    if (!(await item.isVisible()))
      await page
        .getByRole("button", { name: group, exact: true })
        .first()
        .click();
    await item.click();
  }
  await menu("研发工作区", "需求工作区");
  await page.getByRole("button", { name: "需求画布", exact: true }).click();
  const goal = sheet.getByLabel("需求目标");
  await goal.fill("我要搭个中转站");
  await goal.press("Shift+Enter");
  assert.equal(await goal.inputValue(), "我要搭个中转站\n");
  if (process.env.CANVAS_SHOTS) await page.screenshot({path:"start.png",scale:"css"});
  // 双击回车只创建一个根、一轮咨询。输入法候选确认不提交。
  await goal.dispatchEvent("keydown", {key:"Enter", isComposing:true});
  await goal.evaluate(el => {
    for (let i=0; i<2; i++) el.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}));
  });
  await sheet.locator(".dm-log").getByRole("button", { name: "提问 · 我要搭个中转站", exact: true }).waitFor();
  await sheet.locator(".dm-log").getByText("已记录问题", {exact:true}).waitFor();
  assert.equal(await sheet.locator(".dm-card").count(), 0);
  assert.equal(inputs.length, 3);
  assert.match(inputs[2], /提问 "我要搭个中转站"/);
  assert.equal(await page.evaluate(async () => (await window.hub.call({op:"demandIndex"})).length), 2);
  await sheet.getByLabel("讨论输入").fill("最初提的都解决了吗？");
  await click("识别操作");
  await sheet.getByLabel("要求内容").fill("远期离线补偿");
  await sheet.getByLabel("调整依据").fill("首次确认");
  await click("预览覆盖变化");
  await sheet.locator(".dm-card").filter({ hasText: "新增范围" }).waitFor();
  await apply(3);
  await sheet.locator(".dm-coverage td").filter({ hasText: "未覆盖" }).waitFor();
  await click("画布工具");
  await click("要求覆盖");
  await click("查找节点或原话");
  await sheet.getByLabel("查找位置").fill("远期离线");
  await sheet.locator("nav button").filter({ hasText: "远期离线补偿" }).click();
  assert.equal(await sheet.getByLabel("要求内容").inputValue(), "远期离线补偿");
  await click("调整计划");
  await click("建议下一步");
  const plan = sheet.getByLabel("计划调整");
  assert.equal(await plan.getByLabel("候选名称 1").inputValue(), "远期离线补偿");
  await plan.getByLabel("计划任务名").fill("暂缓的改动");
  await plan.getByLabel("调整计划原因").fill("对比用");
  await click("加入候选");
  await plan.getByLabel("候选名称 1").fill("首次补偿");
  await plan.getByRole("checkbox").first().check();
  await click("预览已选改动");
  await sheet.locator(".dm-card").filter({ hasText: "首次补偿" }).waitFor();
  assert.doesNotMatch(await sheet.locator(".dm-card").innerText(), /暂缓的改动/);
  await apply(4);
  const acceptedPlan = await sheet.getByLabel("讨论位置").innerText();
  assert.match(acceptedPlan, /首次补偿/);
  assert.doesNotMatch(acceptedPlan, /暂缓的改动/);
  await click("全部需求");
  assert.equal(await goal.inputValue(), "");
  await goal.fill("首问失败后重试");
  await click("发送");
  await sheet.getByRole("alert").waitFor();
  assert.equal(await sheet.getByLabel("讨论输入").inputValue(), "首问失败后重试");
  assert.equal(await sheet.locator(".dm-card").count(), 0);
  await sheet.getByLabel("讨论输入").press("Enter");
  await sheet.locator(".dm-log").getByText("已记录问题", {exact:true}).waitFor();
  assert.equal(inputs.length, 5);
  assert.equal(await page.evaluate(async () => (await window.hub.call({op:"demandIndex"})).length), 3);
  await click("关闭");
  await menu("智能体编排", "任务编排");
  await page.getByRole("button", { name: "打开示例画布", exact: true }).click();
  await page
    .getByRole("button", { name: "另存为需求画布", exact: true })
    .click();
  await click("预览建立");
  await apply(1);
  assert.equal(
    await page.evaluate(
      async () => (await window.hub.call({ op: "demandIndex" })).length,
    ),
    4,
  );
  const counts = await page.evaluate(async () => {
    const x = await window.hub.call({ op: "flowIndex" });
    return x.plans.length + x.runs.length;
  });
  assert.equal(counts, 0);
  assert.deepEqual(errors, []);
  console.log(
    "PASS 后台桌面：选轮、拒绝、新建、两级拆分、决定、分叉、窄窗、草稿隔离、重启定位、未标原话检索、采纳、恢复与连续两轮回环咨询、解除、工作区与示例另存",
  );
} catch (e) {
  console.log(
    errors,
    await sheet?.innerText({ timeout: 500 }).catch(() => ""),
    await page
      ?.locator("body")
      .innerText({ timeout: 500 })
      .then((x) => x.slice(-350))
      .catch(() => ""),
  );
  throw e;
} finally {
  server.closeAllConnections();
  server.close();
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
