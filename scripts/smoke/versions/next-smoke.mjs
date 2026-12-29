import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { setTimeout as sampleAfter } from "node:timers/promises";
import { once } from "node:events";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { seedHistory } from "../../history-fixture.mjs";
import { rmSync, readFileSync, writeFileSync, statSync } from "node:fs";
import migration from "../../../tests/data/portable-fixture.ts";
import portableHistory from "../../../apps/engine/src/data/portable-history.ts";
import portableFile from "../../../apps/engine/src/data/portable-file.ts";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import { checkReader } from "../../manual/verify.mjs";
import {
  prepareShots,
  shot,
  guideStart,
  guideExample,
  guideTask,
  guideTour,
  guideWork,
  guideBuild,
  guideChat,
  guideRoles,
  guideCanvas,
  guideEvidence,
  guideTemplates,
  guideRefund,
  guideReceivers,
  guideSettings,
  guideHistory,
} from "../../manual-shots.mjs";
import flowHelpers from "../../../tests/flow/flow-fixture.ts";
import fixtures from "../../../tests/engine/iteration-fixture.ts";
import storeModule from "../../../apps/engine/src/store.ts";
const { Store } = storeModule;
import protocol from "../../../packages/protocol/src/index.ts";
const { eventStamp } = protocol;

delete process.env.HUB_TEST_WINDOW;

/** 数据只进入本轮创建的临时目录，构造同号不同 Job 的历史窗口边界。 */
function seedReminder(db) {
  const a = {
    id: randomUUID(),
    authId: randomUUID(),
    job: ["web", "refund"],
    time: Date.now(),
    number: 12,
    user: "demo",
    status: "失败",
  };
  const key = "ci:" + a.id;
  db.putBuild(a);
  db.putRecord("follow", key, {
    key,
    status: "待跟进",
    stamp: eventStamp({ ...a, s: 3, who: a.user }),
    note: "确认退款路径",
    until: Date.now() - 1000,
    reminded: true,
  });
  const id = randomUUID();
  db.putRecord("workspace", id, {
    id,
    name: "退款",
    product: "示例",
    status: "开发中",
    number: "5635",
    taskIds: [],
    owner: "",
    due: "",
    members: [],
    presets: [],
    runs: [a.id],
    threads: [],
    roots: [],
    links: [],
  });
  for (let i = 0; i < 100; i++)
    db.putBuild({
      ...a,
      id: randomUUID(),
      job: ["other"],
      status: "成功",
      number: 12,
      time: a.time + 1 + i,
    });
  return { id, key };
}

/** 从需求筛选进入跟进和详情，核对本地回读以及无权限时的提示。 */
async function checkReminder({ p, menu, call }, { id, key }) {
  await menu("研发工作区", "个人待办");
  await p.getByText("提醒记录 · 待核对 1").click();
  const audit = p.locator("dialog[open]");
  await audit.getByText("结果未知", { exact: true }).waitFor();
  await shot(p, "receipts");
  await audit.getByText("标记已核对").click();
  await audit.getByText("已人工核对").waitFor();
  await p.keyboard.press("Escape");
  await audit.waitFor({ state: "hidden" });
  await p.getByLabel("需求筛选").selectOption(id);
  const row = p.locator(".dev-row").filter({ hasText: "web/refund" });
  await row.getByText("跟进", { exact: true }).click();
  const note = p.locator("dialog[open] textarea");
  assert.equal(await note.inputValue(), "确认退款路径");
  await shot(p, "follow");
  await note.fill("已定位");
  await p.getByText("保存跟进", { exact: true }).click();
  await note.waitFor({ state: "hidden" });
  assert.equal(
    (await call({ op: "workIndex" })).todos.find((x) => x.identity === key)
      .follow.note,
    "已定位",
  );
  await row.getByText("构建详情").click();
  const detail = p.locator("dialog[open]");
  await detail.getByText("已超出历史窗口", { exact: false }).waitFor();
  assert((await detail.innerText()).includes("web / refund #12"));
  assert(await detail.getByText("按原账号查询参数").isDisabled());
}

/** 模拟计划对话转草稿，核对原文、超长提示、保存与再次编辑。 */
async function checkDraft({ p, call }) {
  const s = {
    id: randomUUID(),
    time: 1,
    ...protocol.parseSeed(
      "验证",
      "目标：验证退款\n范围：Web、H5\n约束：只读\n验收：Web 必填\n验收：H5 必填",
    ),
  };
  await call({ op: "taskSeed", data: s });
  await p.getByText("研发助手", { exact: true }).first().click();
  await p.getByText("编辑", { exact: true }).first().click();
  const form = p.locator("dialog[open]");
  assert.equal(
    await form.getByLabel("范围", { exact: true }).inputValue(),
    "Web、H5",
  );
  assert.equal(await form.getByLabel("约束与限制").inputValue(), "只读");
  await form.getByText("对照原文", { exact: false }).click();
  assert((await form.locator("pre").innerText()).includes("5　验收：H5 必填"));
  await shot(p, "draft");
  await form.getByLabel("验收条件").fill("甲".repeat(4000) + "仍在末尾");
  await form.getByText("第 4001 字符起", { exact: false }).waitFor();
  await form.getByText("保存任务草稿").click();
  await form.waitFor({ state: "hidden" });
  assert((await call({ op: "taskSeeds" }))[0].criteria.endsWith("仍在末尾"));
  await p.getByText("转为编排计划").click();
  await form.getByText("保存任务草稿").waitFor();
  assert((await form.getByLabel("验收条件").inputValue()).endsWith("仍在末尾"));
  await p.keyboard.press("Escape");
  await form.waitFor({ state: "hidden" });
  // 在引擎回执返回的同一轮事件内点击，避免依赖列表刷新速度。
  for (const [action, tail] of [
    ["编辑", "再改一遍"],
    ["审阅拆解建议", "审阅当前版"],
  ]) {
    await p.evaluate(
      async ({ id, action, tail }) => {
        const [seed] = await window.hub.call({ op: "taskSeeds", id });
        const btn = [...document.querySelectorAll("button")].find(
          (x) => x.innerText === action,
        );
        await window.hub.call({
          op: "taskSeed",
          data: { ...seed, criteria: "乙".repeat(4000) + tail },
        });
        btn.click();
      },
      { id: s.id, action, tail },
    );
    await form.getByText("保存任务草稿").waitFor();
    assert((await form.getByLabel("验收条件").inputValue()).endsWith(tail));
    await p.keyboard.press("Escape");
    await form.waitFor({ state: "hidden" });
  }
  assert.equal((await call({ op: "flowIndex" })).plans.length, 0);
}
/** 对照两个独立条件，排除需填写依据。保存草稿不触发运行。 */
async function checkPlan({ p, call }) {
  const s = {
    id: randomUUID(),
    time: 1,
    ...protocol.parseSeed(
      "验证",
      "目标：退款覆盖核对\n范围：Web、H5\n约束：只读\n验收：Web 必填\n验收：H5 必填",
    ),
  };
  await call({ op: "taskSeed", data: s });
  await p.getByText("研发助手", { exact: true }).first().click();
  await p.getByText("转为编排计划").click();
  const dialog = p.locator("dialog[open]").last();
  await dialog.getByText("原始约束", { exact: false }).waitFor();
  await dialog.getByRole("button", { name: /验收与预算/ }).click();
  await dialog.getByText("Web 必填", { exact: true }).waitFor();
  await dialog.getByText("H5 必填", { exact: true }).waitFor();
  await dialog.getByText("本版排除 R1").click();
  await dialog.getByText("仅检查计划").click();
  await dialog.getByText(/请说明排除依据/).waitFor();
  await dialog.getByText("收起检查").click();
  await dialog.getByText("恢复必需验证 R1").click();
  await dialog.getByText("保存草稿", { exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  const after = await call({ op: "flowIndex" });
  assert.equal(after.runs.length, 0);
  const draft = await call({ op: "flowPlan", id: after.plans[0].id });
  assert.deepEqual(
    draft.seedTrace.items.map((x) => x.origin),
    [4, 5],
  );
  assert.equal(draft.nodes.filter((n) => n.kind === "补充验证").length, 2);
}
/** 没有任何隐式执行。分别核对选中项、拆分草稿的身份和范围。 */
async function checkMR({ p, call, menu }) {
  await menu("研发工作区", "需求工作区");
  await p.getByText("创建提测检查", { exact: true }).click();
  const d = p.locator("dialog[open]").last();
  await d.getByText(/2 项待确认/).waitFor();
  await d.getByLabel(/范围决定 !22/).selectOption("本次目标");
  assert.equal(await d.getByLabel("目标提交 1").inputValue(), "sha-22");
  await d.getByText("为 !21 新建独立计划").click();
  await d.getByText(/已拆出草稿/).waitFor();
  assert.equal(await d.getByLabel(/范围决定 !21/).inputValue(), "另行计划");
  await d.getByText("保存草稿", { exact: true }).click();
  await d.waitFor({ state: "hidden" });
  const after = await call({ op: "flowIndex" });
  assert.equal(after.runs.length, 0);
  assert.equal(after.plans.length, 2);
  const plans = await Promise.all(
    after.plans.map((x) => call({ op: "flowPlan", id: x.id })),
  );
  assert.deepEqual(plans.map((x) => x.subjects[0].sha).sort(), [
    "sha-21",
    "sha-22",
  ]);
}
/** 空白账号下把示例送入人工举证，只通过已有运行跳转，不开启外部工具。 */
async function checkHome({ p, call }) {
  const draft = await call({
    op: "flowSave",
    plan: protocol.exampleWorkflow(),
  });
  const preview = await call({
    op: "flowPreview",
    id: draft.id,
    version: draft.version,
  });
  const run = await call({
    op: "flowStart",
    token: preview.token,
    grants: preview.permissions.map((x) => ({ id: x.node, logs: false })),
  });
  await p.getByText("编排待处理 1 次 · 待处理节点 2 项").waitFor();
  await p.getByText("MR 与 Bug 0 条").waitFor();
  assert(!(await p.getByText("连接你的开发工具").isVisible()));
  assert(!(await p.getByText("暂无任务", { exact: true }).isVisible()));
  await p
    .locator(".flow-links .dev-click")
    .filter({ hasText: "核对评审" })
    .click();
  await p.getByText("补充证据", { exact: true }).waitFor();
  await shot(p, "running");
  const result = await call({ op: "flowRead", id: run.id });
  assert.equal(result.phase, "运行中");
  assert.equal(result.steps.filter((x) => x.state === "待举证").length, 2);
}
/** 用受控时钟产生已达签收条件的报告，交给桌面引擎在启动时核对时效。 */
async function seedExpire(db) {
  let close;
  const f = flowHelpers.flowFixture({
    after: (fn) => {
      close = fn;
    },
  });
  try {
    f.advance(-120000);
    const draft = flowHelpers.examplePlan(["web"]);
    draft.limits.minutes = 1;
    const run = await flowHelpers.supply(
      await f.start(await f.preview(draft)),
      f.post,
    );
    assert.equal(run.phase, "待确认");
    for (const kind of ["flow", "flowSummary", "planSummary", "plan"]) {
      for (const x of f.db.records(kind))
        db.putRecord(kind, kind === "plan" ? x.id + ":" + x.version : x.id, x);
    }
    return { id: run.id, body: run.report.body };
  } finally {
    await close();
  }
}
/** 超期项在工作台可追溯，撤销归档不能恢复签收资格。 */
async function checkExpire({ p, call }, data) {
  await p
    .locator(".flow-links .dev-click")
    .filter({ hasText: "已超期" })
    .click();
  await p.getByText("归档超期运行", { exact: true }).click();
  await p.getByText("取消归档", { exact: true }).waitFor();
  const archived = await call({ op: "flowRead", id: data.id });
  assert(archived.archived);
  assert.equal(archived.report.body, data.body);
  await p.getByText("← 所有运行", { exact: true }).click();
  await p.locator(".dev-click").filter({ hasText: "已归档" }).first().click();
  await p.getByText("取消归档", { exact: true }).click();
  await p.getByText("归档超期运行", { exact: true }).waitFor();
  const restored = await call({ op: "flowRead", id: data.id });
  assert(!restored.archived);
  assert.equal(restored.phase, "已超期");
  assert.equal(restored.report.body, data.body);
}
/** 同一需求的 21 条同名运行落在三页，最后一条需要跨页搜索。 */
async function seedPages(db) {
  await fixtures.seedMRs(db);
  const space = db.records("workspace")[0].id;
  const plan = randomUUID();
  for (let i = 1; i <= 21; i++) {
    const id = randomUUID(),
      updated = Date.now() - i * 1000;
    db.putRecord("flowSummary", id, {
      space,
      id,
      plan,
      name: "退款历史 " + i,
      updated,
      started: updated - 1000,
      deadline: updated + 10000,
      version: i,
      phase: "已取消",
      calls: 0,
      pending: 0,
      blocked: 0,
    });
  }
}
/** 在需求与所有运行分别翻页，搜索应覆盖未曾加载的历史。 */
async function checkPages({ menu, p }) {
  await menu("研发工作区", "需求工作区");
  const card = p.locator(".flow-links");
  await card.getByText(/任务编排与历史报告 · 21 次/).waitFor();
  assert.equal(await card.locator(".dev-click").count(), 10);
  await card.getByText("下一页", { exact: true }).click();
  await card.getByText("退款历史 11", { exact: true }).waitFor();
  await card.getByText("所有运行", { exact: true }).click();
  await p.getByText("运行与验收 · 21").waitFor();
  await p.getByLabel("每页摘要").selectOption("20");
  await p.getByText("退款历史 20", { exact: true }).waitFor();
  await p.getByText("下一页", { exact: true }).click();
  await p.getByText("退款历史 21", { exact: true }).waitFor();
  await p.getByLabel("搜索运行").fill("退款历史 11");
  await p.getByText("运行与验收 · 1", { exact: true }).waitFor();
  await p.getByText("退款历史 11", { exact: true }).waitFor();
  assert.equal(await p.getByLabel("摘要分页").count(), 0);
}
/** 宽栏支持同时展开多个分组，导航和手动收起均不影响其他分组。 */
async function checkSidebarGroups({ p }) {
  const nav = p.getByRole("navigation", { name: "主导航" });
  const button = name => nav.getByRole("button", { name, exact: true });
  const groups = nav.locator(".nav-children");
  await button("展开研发工作区子菜单").click();
  await button("智能体编排").click();
  await button("构建管理").press("ArrowRight");
  assert.equal(await groups.count(), 3);
  await button("个人待办").click();
  await button("工作台").click();
  assert.equal(await groups.count(), 3);
  await button("收起智能体编排子菜单").click();
  assert.equal(await groups.count(), 2);
  assert(await button("构建任务").isVisible());
  assert(await button("个人待办").isVisible());
}

/** 从工作台分组进入个人待办，再和同一时刻的今日重点对读。 */
async function checkDaily({ p, call }) {
  const home = p.getByLabel("今日行动", { exact: true });
  await home.getByText("轮到我 2").waitFor();
  // 比较元素实际边界，不依赖侧栏宽度、字体或固定窗口尺寸。
  const layout = await home.evaluate((panel) => {
    const stats = document.querySelector(".desk-counts");
    const activity = document.querySelector(".activity-panel");
    const filter = panel.querySelector(".desk-actions").getBoundingClientRect();
    return {
      offset: stats.getBoundingClientRect().right -
        document.querySelector(".feed").getBoundingClientRect().right,
      top: activity.getBoundingClientRect().top -
        document.querySelector("main > header").getBoundingClientRect().bottom,
      edge: activity.getBoundingClientRect().right -
        document.querySelector("main").getBoundingClientRect().right,
      titles: Array.from(panel.querySelectorAll(".daily-open b"), (title) =>
        title.getBoundingClientRect().left - filter.left),
    };
  });
  assert(Math.abs(layout.offset) < 1, "统计行应与主列表对齐");
  assert(Math.abs(layout.top) < 1 && Math.abs(layout.edge) < 1, "侧栏应紧靠工作台右上角");
  const rail = p.locator(".activity-panel");
  const handle = rail.getByRole("separator");
  const before = await handle.boundingBox();
  const initial = await rail.boundingBox();
  const startX = before.x + before.width / 2, startY = before.y + before.height / 4;
  await p.mouse.move(startX, startY);
  assert.equal(await handle.evaluate(el => getComputedStyle(el).cursor), "col-resize");
  assert.equal(await handle.evaluate(el => getComputedStyle(el, "::after").content), "none");
  await p.mouse.down();
  await p.mouse.move(startX - 36, startY, { steps: 4 });
  await p.mouse.up();
  const resized = await rail.boundingBox();
  assert(resized.width > initial.width, "向左拖动应加宽");
  await rail.getByRole("button", { name: "收起最近执行" }).click();
  // 等待开合过渡完成，减少动态效果模式下可直接检查布局。
  const settleRail = () => rail.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
  });
  await settleRail();
  assert.equal(await rail.evaluate(el => el.getBoundingClientRect().width), 0, "收起后右栏不占宽度");
  await p.reload();
  const expandRecent = rail.getByRole("button", { name: "展开最近执行" });
  assert.equal(
    await expandRecent.evaluate(el => el.getBoundingClientRect().right),
    await p.locator("main.workbench").evaluate(el => el.getBoundingClientRect().right),
    "展开按钮应贴合工作台右边缘",
  );
  await expandRecent.click();
  await settleRail();
  assert.equal((await rail.boundingBox()).width, resized.width);
  await handle.press("ArrowRight");
  assert((await rail.boundingBox()).width < resized.width);
  await handle.dblclick({ position: { x: before.width / 2, y: before.height / 4 } });
  assert.equal((await rail.boundingBox()).width, initial.width);
  await home.getByText("轮到我 2").waitFor();
  assert.equal(layout.titles.length, 2);
  assert(layout.titles.every((gap) => Math.abs(gap) < 1), "今日行动应左对齐");
  // 悬停在两个独立入口时，底色都应覆盖整行，且操作列与筛选栏对齐。
  const row = p.locator(".feed .work-row").first();
  for (const button of [".pending-row", ".link"]) {
    await row.locator(button).hover();
    const result = await row.evaluate((element) => {
      const bar = element.parentElement.querySelector(".bar");
      const tile = element.querySelector(".tile");
      const follow = element.querySelector(".link");
      return {
        background: getComputedStyle(element).backgroundColor,
        left: tile.getBoundingClientRect().left - bar.firstElementChild.getBoundingClientRect().left,
        right: follow.getBoundingClientRect().right - bar.lastElementChild.getBoundingClientRect().right,
      };
    });
    assert.notEqual(result.background, "rgba(0, 0, 0, 0)");
    assert(Math.abs(result.left) < 1 && Math.abs(result.right) < 1);
  }
  const [x, y] = (await call({ op: "workIndex" })).actions;
  await call({ op: "follow", key: x.id, data: { status: "等待他人" } });
  await call({
    op: "follow",
    key: y.id,
    data: { until: Date.now() + 3600000, status: "待跟进" },
  });
  await home.getByText("稍后处理 1").waitFor();
  await home.getByText("等别人 1").click();
  await home.getByText(/等待反馈 · demo\/web/).waitFor();
  await home.getByText("查看本组 →").click();
  await p.getByText("等别人 · 1", { exact: true }).waitFor();
  const query = {
    kind: "今日重点",
    from: Date.now() - 60000,
    to: Date.now() + 60000,
  };
  const facts = await call({ op: "briefFacts", query });
  assert.deepEqual(
    facts.items.map((x) => x.group),
    ["等别人", "稍后处理"],
  );
  for (const item of facts.items) {
    await p.getByLabel("责任筛选").selectOption(item.group);
    await p.locator(".daily-open").filter({ hasText: item.label }).waitFor();
    assert(
      (await p.locator(".daily-open").innerText()).includes(
        item.text.split(" · ")[0],
      ),
    );
  }
}
/** 在真实提测编辑器选择两个同仓目标，明确共用哪个合并提交。 */
async function checkMerge({ menu, p, call }) {
  await menu("研发工作区", "需求工作区");
  await p.getByText("创建提测检查", { exact: true }).click();
  const d = p.locator("dialog[open]").last();
  await shot(p, "mr-pending", d.getByLabel(/范围决定 !22/));
  await d.getByLabel(/范围决定 !21/).selectOption("本次目标");
  await d.getByLabel(/范围决定 !22/).selectOption("合并覆盖");
  await d.getByLabel("决定依据 !22").fill("合并记录 56 含 !22");
  await d.getByLabel("Job 全路径 1").fill("web/test");
  await d
    .getByText(/合并后构建的关联依据/)
    .first()
    .click();
  await d.getByLabel("合并提交 1").fill("merged-web");
  await d.getByLabel("关联依据 1").fill("合并记录 56 含 !21");
  await shot(p, "mr-owner", d.getByLabel("关联依据 1"));
  await d.getByLabel("构建证据 !22").selectOption({ index: 1 });
  await d.getByText("按当前依据重新确认共享").waitFor();
  assert.equal(await d.getByLabel("合并提交 2").inputValue(), "merged-web");
  await shot(p, "merge", d.getByLabel("构建证据 !22"));
  await d.getByText("保存草稿", { exact: true }).click();
  await d.waitFor({ state: "hidden" });
  const { plans, runs } = await call({ op: "flowIndex" });
  assert.equal(runs.length, 0);
  const plan = await call({ op: "flowPlan", id: plans[0].id });
  assert.equal(plan.nodes.filter((x) => x.kind === "审核").length, 2);
  assert.equal(plan.nodes.filter((x) => x.kind === "构建").length, 1);
  assert.deepEqual(protocol.mrGaps(plan), []);
}
/** 利用真机 IPC 提交本机样例的人工证据，不调用企业服务。 */
async function signDemo(call, plan) {
  const data = await call({ op: "flowSave", plan }),
    preview = await call({
      op: "flowPreview",
      id: data.id,
      version: data.version,
    });
  assert.deepEqual(preview.issues, []);
  const run = await call({
    op: "flowStart",
    token: preview.token,
    grants: preview.permissions.map((x) => ({ id: x.node, logs: false })),
  });
  const ready = await flowHelpers.supply(run, async (id, node, proof) =>
    call({
      op: "flowProof",
      id,
      node,
      epoch: protocol.stepOf(await call({ op: "flowRead", id }), node).epoch,
      proof: node === "D" ? { ...proof, pending: ["#43"] } : proof,
    }),
  );
  return call({
    op: "flowSign",
    id: ready.id,
    at: ready.report.time,
    by: "示例负责人",
    reason: "核对范围与证据",
    exceptions: [],
  });
}
/** 检查实际覆盖数、待验证缺陷、解除关联和回看原运行。 */
async function checkDelivery({ menu, p, call }, { space, plan }) {
  const signed = await signDemo(call, plan);
  await menu("研发工作区", "需求工作区");
  const card = p.getByLabel("交付清单", { exact: true });
  await card.getByText(/3 条 MR · 2 次构建 · 1 个待验证缺陷/).waitFor();
  await card.getByText(/本机范围与记录一致/).waitFor();
  await shot(p, "delivery", card.getByText(/本机范围与记录一致/));
  assert.equal(await card.getByText("审核节点").count(), 3);
  await card.getByText(/共用 !21/).waitFor();
  await call({ op: "workSave", data: { ...space, runs: space.runs.slice(1) } });
  await card.getByText(/已解除关联/).waitFor();
  await card.getByText(/当前交付需核对/).waitFor();
  await card.getByText("查看运行").click();
  await p.getByText("← 所有运行").waitFor();
  assert.deepEqual(
    (await call({ op: "flowRead", id: signed.id })).report,
    signed.report,
  );
}
/** 同时命中检查任务与动态，验证标题平齐、类型靠右和独立的清单跟进入口。 */
async function checkFlatSearch({ p }) {
  const search = p.getByRole("search");
  const input = search.getByLabel("搜索任务、动态");
  await input.click();
  await input.fill("演示");
  const rows = search.locator(".search-results > .dev-hit");
  await rows.locator(":scope > b").filter({ hasText: /^动态$/ }).first().waitFor();
  const columns = await rows.evaluateAll((items) =>
    items.map((item) => ({
      title: item.querySelector("strong").getBoundingClientRect().left,
      tag: item.querySelector("b").getBoundingClientRect().right,
      kind: item.querySelector("b").textContent,
    })),
  );
  assert.ok(columns.some((row) => row.kind === "检查任务"));
  assert.equal(new Set(columns.map((row) => row.title)).size, 1);
  assert.equal(new Set(columns.map((row) => row.tag)).size, 1);
  await input.fill("!42");
  const pending = rows.filter({ hasText: "!42" });
  await pending.getByText("清单", { exact: true }).waitFor();
  await pending.getByRole("button", { name: "跟进", exact: true }).click();
  await p.getByRole("dialog", { name: "跟进事项" }).waitFor();
  await p.keyboard.press("Escape");
  await input.fill("!71");
  await search.getByRole("button", { name: /动态 · GitLab 跟进项 !71/ }).click();
  await p.locator("dialog[open]").getByText("GitLab 跟进项", { exact: true }).first().waitFor();
}
/** 只点搜索和近期记录，核对定位版本、角色和实际运行，事件总量不应增加。 */
async function checkSearch({ p, call }, { plan }) {
  const signed = await signDemo(call, plan);
  await call({ op: "flowSave", plan: protocol.editable(signed.plan) });
  const count = (await call({ op: "state" })).recent.length;
  await p.getByText("查看全部", { exact: true }).first().click();
  const modal = p.locator("dialog[open]").last();
  await modal.getByText("编排", { exact: true }).click();
  await modal.getByText("签收编排", { exact: true }).waitFor();
  await p.keyboard.press("Escape");
  const search = p.getByRole("search");
  const input = search.getByLabel("搜索任务、动态");
  const initialWidth = await input.evaluate((el) => el.clientWidth);
  await input.click();
  await p.keyboard.insertText("退款");
  assert.equal(await input.inputValue(), "退款");
  await p.waitForFunction(
    (width) => document.querySelector(".global-search input").clientWidth > width,
    initialWidth,
  );
  assert.equal(await modal.count(), 0);
  await p.locator("main > header h1").click();
  await search.locator(".search-dropdown").waitFor({ state: "hidden" });
  await p.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  await search.locator(".search-dropdown").waitFor();
  assert.ok(await input.evaluate((el) => el === document.activeElement));
  assert.equal(await input.inputValue(), "");
  await p.keyboard.press("Escape");
  await search.locator(".search-dropdown").waitFor({ state: "hidden" });
  /** 输入版本与分类定位指定本机对象。 */
  async function locate(kind, text) {
    await input.click();
    assert.equal(await modal.count(), 0);
    await search.getByLabel("搜索分类").selectOption(kind);
    await input.fill(text);
    if (kind === "编排计划")
      await shot(
        p,
        "search",
        search.locator(".dev-hit").filter({ hasText: kind }).first(),
      );
    await search.locator(".dev-hit").filter({ hasText: kind }).first().click();
  }
  await locate("编排计划", "5635 v1");
  await modal.getByText(/定位 · 双端退款提测 v1/).waitFor();
  await p.keyboard.press("Escape");
  await locate("智能体", "代码评审 v1");
  await modal.getByText(/定位 · 代码评审 v1/).waitFor();
  await p.keyboard.press("Escape");
  await locate("子流程", "单端检查 v1");
  await p.getByLabel("单端检查版本").waitFor();
  await shot(p, "templates");
  await locate("技能", protocol.builtinSkills[0].name);
  await p
    .locator(".flow-page")
    .getByText(protocol.builtinSkills[0].name, { exact: true })
    .first()
    .waitFor();
  await locate("编排运行", "双端退款");
  await p.getByText("← 所有运行").waitFor();
  assert.equal((await call({ op: "state" })).recent.length, count);
  assert.equal((await call({ op: "flowIndex" })).runs.length, 1);
}
/** 事项跟进草稿与子抽屉互不覆盖。时间线的打开和刷新均不改变投递信息。 */
async function checkNotice({ p, call, menu }, { id, key }) {
  await menu("研发工作区", "个人待办");
  await p.getByLabel("需求筛选").selectOption(id);
  await p
    .locator(".dev-row")
    .filter({ hasText: "web/refund" })
    .getByText("跟进", { exact: true })
    .click();
  const note = p.locator("dialog[open] textarea");
  await note.fill("尚未保存的跟进");
  const query = { op: "noticeTrail", by: "key", id: key };
  const before = await call(query);
  assert.ok(before.some((x) => x.phase === "结果未知"));
  await p.getByText("提醒时间线", { exact: true }).click();
  const trail = p
    .locator("dialog[open]")
    .filter({ hasText: "为什么没提醒" })
    .last();
  await trail.getByText("到期提醒 · 结果未知").waitFor();
  await shot(p, "trail");
  await trail.getByText("刷新记录").click();
  assert.deepEqual(await call(query), before);
  await p.keyboard.press("Escape");
  await p.getByText("为什么没提醒").waitFor({ state: "hidden" });
  assert.equal(await note.inputValue(), "尚未保存的跟进");
}
/** 用真实本机签收记录核对日报的勾选、去重、保存与来源返回。 */
async function checkReport({ p, call }, { plan }) {
  await signDemo(call, plan);
  await p.getByText("研发助手", { exact: true }).first().click();
  await p.getByRole("button", { name: "日报", exact: true }).first().click();
  const d = p.locator("dialog[open]").last(),
    area = d.getByLabel("正文", { exact: true });
  const signed = d
    .locator(".brief-sources .dev-row")
    .filter({ hasText: "本人 · 签收" });
  await signed.waitFor();
  assert.equal(await signed.locator("input").isChecked(), false);
  await d.getByText("清空", { exact: true }).click();
  await signed.locator("input").check();
  await d.getByText("生成本地草稿").click();
  const mine = "已确认示例会议\n" + (await area.inputValue());
  assert.match(mine, /本人 · 签收/);
  assert.doesNotMatch(mine, /系统 ·/);
  await area.fill(mine);
  await d.getByText("追加本地记录").click();
  await d.getByText(/所选记录已收录/).waitFor();
  await shot(p, "report");
  assert.equal(await area.inputValue(), mine);
  await d.getByText("保存草稿", { exact: true }).click();
  await d.getByText("已保存到本机", { exact: true }).waitFor();
  await p.keyboard.press("Escape");
  await p.getByText("打开草稿", { exact: true }).first().click();
  assert.equal(await area.inputValue(), mine);
  await signed.getByText("来源", { exact: true }).click();
  await p.getByText("← 所有运行").waitFor();
}
/** 资产列表只显示数量、体积和引用，不要求用户手动打开数据库。 */
async function checkAssets({ p, call }, { plan }) {
  await signDemo(call, plan);
  await p.getByTitle("设置", { exact: true }).click();
  await p
    .getByRole("navigation", { name: "设置目录" })
    .getByText("数据与迁移")
    .click();
  await p.getByRole("button", { name: "查看资产清单" }).click();
  const d = p.locator("dialog[open]").last();
  await d.getByText("计划版本 · 1", { exact: true }).waitFor();
  await d.getByText("编排运行与证据 · 1", { exact: true }).waitFor();
  await shot(p, "assets");
  await d.getByLabel("搜索资产引用").fill("双端退款提测");
  await d
    .getByText(/依赖智能体/)
    .first()
    .waitFor();
  await d.getByText("刷新清单").click();
  const list = await call({ op: "assetList" });
  assert.equal(list.portable, undefined);
  assert.doesNotMatch(await d.innerText(), /cipher|原始审批文本/);
}
/** 同一个草稿切换三种模板，核对原文溯源，转入真实画布后按新版本保存。 */
async function checkStarter({ p, call, menu }) {
  const seed = {
    id: randomUUID(),
    time: 1,
    ...protocol.parseSeed(
      "退款",
      "目标：核对退款证据\n验收：Web 必填\n验收：H5 必填",
    ),
  };
  await call({ op: "taskSeed", data: seed });
  await menu("研发工作区", "需求工作区");
  await p.getByText("审阅拆解建议", { exact: true }).click();
  const d = p.locator("dialog[open]").last();
  await d.getByText("放弃建议").click();
  assert.equal((await call({ op: "flowIndex" })).plans.length, 0);
  await p.getByText("研发助手", { exact: true }).first().click();
  await p.getByText("审阅拆解建议", { exact: true }).click();
  await d.getByText("跨仓提测", { exact: true }).click();
  await d.getByText("双端一致性", { exact: true }).click();
  const graph = d.getByLabel("拆解预览图");
  await graph.getByText("H5 · 单端检查", { exact: true }).waitFor();
  await shot(p, "decompose");
  await d.getByText("自由编排", { exact: true }).click();
  await graph.getByText("原始验收 R2").click();
  await d.getByText(/依据.*原文第 3 行/).waitFor();
  await d.getByText("带入画布").click();
  await d.getByRole("button", { name: "保存草稿", exact: true }).click();
  await d.waitFor({ state: "hidden" });
  const result = await call({ op: "flowIndex" });
  assert.equal(result.runs.length, 0);
  assert.equal(result.plans.length, 1);
  assert.ok((await call({ op: "flowPlan", id: result.plans[0].id })).free);
}
/** 只用临时回环服务验证模型预览与实际发出的消息一致，响应由本地样例生成。 */
async function checkSuggestions({ p, call, menu }) {
  const received = [];
  const reply = JSON.stringify([
    { ...protocol.localSuggestion(protocol.freePlan()), name: "人工复查订单" },
  ]);
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    received.push(JSON.parse(text));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({ choices: [{ delta: { content: reply } }] }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await call({
      op: "chatSaveProvider",
      data: {
        name: "本机示例",
        host: "http://127.0.0.1:" + server.address().port + "/v1",
        models: ["test"],
        protocol: "chat",
        enabled: true,
      },
    });
    await menu("智能体编排", "任务编排");
    await p.getByText("打开示例画布", { exact: true }).click();
    await p.getByText("审阅节点变更", { exact: true }).click();
    const d = p.getByRole("dialog", { name: "审阅节点变更" });
    await d.getByText("预览模型请求").click();
    const modal = p.getByRole("dialog", { name: "核对模型与外发材料" });
    const exact = await modal.getByLabel("实际发送内容").inputValue();
    await shot(p, "consent");
    assert.equal(received.length, 0);
    assert.equal(
      await modal.getByText("确认发送", { exact: true }).isEnabled(),
      false,
    );
    await modal.getByLabel(/我已核对本次材料/).check();
    await modal.getByText("确认发送", { exact: true }).click();
    await modal.waitFor({ state: "hidden" });
    await p.waitForFunction(async () => {
      const list = await window.hub.call({ op: "chatList" });
      return list.threads.length === 1 && !list.running.length;
    });
    assert.equal(received.length, 1);
    assert.equal(received[0].messages.at(-1).content, exact);
    assert.equal(received[0].tools, undefined);
    await d.getByRole("button", { name: "读取首轮建议", exact: true }).click();
    await d.getByText(/已读取首轮建议/).waitFor();
    assert.equal(await d.getByLabel("建议 JSON 数组").inputValue(), reply);
    await d.getByRole("button", { name: "解析建议", exact: true }).click();
    await d.getByRole("button", { name: "选入此项", exact: true }).click();
    await d.getByRole("button", { name: "退回此项", exact: true }).click();
    assert.equal(
      await d.getByRole("button", { name: /采纳所选/ }).isEnabled(),
      false,
    );
    await d.getByRole("button", { name: "选入此项", exact: true }).click();
    await shot(p, "accept", d.getByRole("button", { name: /采纳所选/ }));
    await d.getByRole("button", { name: /采纳所选/ }).click();
    await d.waitFor({ state: "hidden" });
    await p.getByRole("button", { name: "撤销", exact: true }).click();
    await p.getByRole("button", { name: "重做", exact: true }).click();
    await p.getByRole("button", { name: "保存草稿", exact: true }).click();
    await p.locator("dialog[open]").waitFor({ state: "hidden" });
    const info = await call({ op: "flowIndex" });
    assert.equal(info.runs.length, 0);
    const plan = await call({ op: "flowPlan", id: info.plans[0].id });
    assert.ok(plan.nodes.some((n) => n.name === "人工复查订单"));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
/** 同是人工举证，从界面分别回读四种职责的默认样例与切换后的结论。 */
async function checkRoles({ menu, p, call }) {
  await menu("智能体编排", "智能体管理");
  for (const [role, kind] of [
    ["代码评审", "审核"],
    ["构建检查", "构建"],
    ["缺陷检查", "缺陷"],
    ["本人", "补充验证"],
  ]) {
    const card = p
      .locator("section.dev-card")
      .filter({ has: p.getByText(role, { exact: true }) });
    await card.getByText("配置与试运行", { exact: true }).first().click();
    const d = p.getByRole("dialog", { name: "配置智能体" });
    assert.equal(await d.getByLabel("试运行任务").inputValue(), kind);
    await d.getByText("本机示例试运行").click();
    await d.getByText(/与预期一致/).waitFor();
    await d.getByLabel("试运行样例").selectOption("符合");
    await d.getByText(/与预期一致/).waitFor({ state: "hidden" });
    await d.getByText("本机示例试运行").click();
    await d.getByText(/预期结论.*通过/).waitFor();
    if (role === "代码评审")
      await shot(p, "trial", d.getByText(/预期结论.*通过/));
    await p.keyboard.press("Escape");
    await d.waitFor({ state: "hidden" });
  }
  assert.deepEqual(await call({ op: "flowFeedback" }), []);
}
/** 发现真实业务异议的角色仍可获得采纳。通过反馈入口核对版本和原始证据。 */
async function checkFeedback({ menu, p, call }) {
  const plan = flowHelpers.examplePlan(["web"]);
  plan.nodes[1].verify = "本人";
  plan.nodes[1].skills = [{ id: "review", version: 1 }];
  const saved = await call({ op: "flowSave", plan }),
    pre = await call({
      op: "flowPreview",
      id: saved.id,
      version: saved.version,
    });
  const r = await call({
    op: "flowStart",
    token: pre.token,
    grants: pre.permissions.map((x) => ({ id: x.node, logs: false })),
  });
  const key = {
    id: r.id,
    node: "B.web",
    epoch: protocol.stepOf(r, "B.web").epoch,
  };
  await call({
    op: "flowProof",
    ...key,
    proof: {
      facts: "未解决一条讨论",
      citation: "!7",
      approved: true,
      version: "web-v1",
      branch: "main",
      open: 1,
    },
  });
  await call({
    op: "flowReview",
    ...key,
    reviewer: "本人",
    decision: "不通过",
    adoption: "采纳",
    reason: "确认讨论未解决",
  });
  await menu("智能体编排", "智能体管理");
  const card = p
    .locator("section.dev-card")
    .filter({ has: p.getByText("代码评审", { exact: true }) });
  await card
    .getByText(/查看执行反馈/)
    .first()
    .click();
  const d = p.locator(".agent-feedback");
  await d.getByText(/采纳 1\/1.*业务阻塞 1/).waitFor();
  await d.getByText(/实际 .*evidence/).waitFor();
  await shot(p, "feedback");
  await d
    .getByRole("button")
    .filter({ hasText: /业务阻塞.*采纳/ })
    .first()
    .click();
  await p
    .getByRole("button", { name: "驳回", exact: true })
    .first()
    .waitFor({ state: "attached", timeout: 2200 })
    .catch(
      async () =>
        await p
          .getByText(/确认讨论未解决/)
          .first()
          .waitFor(),
    );
}
/** 修改技能草稿后对比相同案例，清单可以变化，业务硬规则不随说明改写。 */
async function checkCompare({ menu, p, call }) {
  await menu("智能体编排", "技能管理");
  await p.locator(".skill-nav").filter({ hasText: "MR 评审" }).click();
  await p.getByText("MR 评审 v1 → 证据核对 v1", { exact: true }).waitFor();
  await shot(p, "skills");
  await p.getByText("编辑为新版").click();
  const d = p.getByRole("dialog", { name: /编辑技能/ });
  await d.getByLabel("执行说明", { exact: true }).fill("目标分支、讨论数量");
  await d.getByText("对照旧版").click();
  await d.getByText(/本机结果.*不通过.*与预期一致/).waitFor();
  await d.getByLabel("禁止遗漏项", { exact: true }).fill("讨论数量");
  await d.getByText("讨论数量 · MR 评审 v2", { exact: true }).waitFor();
  await d.getByText("讨论数量 · 未见原词，请核对", { exact: true }).waitFor();
  await shot(
    p,
    "compare",
    d.getByText("讨论数量 · 未见原词，请核对", { exact: true }),
  );
  await d.getByLabel("预期结论", { exact: true }).selectOption("通过");
  await d.getByText(/本机结果.*不通过.*与预期不符/).waitFor();
  assert.equal(
    (await call({ op: "flowSkills" })).filter((x) => x.id === "review").length,
    1,
  );
}
/** 经由桌面保存新技能版本、预览旧引用并依次确认计划和配套角色，检查旧快照。 */
async function checkUpgrade({ menu, p, call }) {
  const plan = flowHelpers.examplePlan(["web"]);
  plan.name = "升级测试计划";
  plan.nodes[1].skills = [{ id: "review", version: 1 }];
  plan.nodes[1].verify = "本人";
  await call({ op: "flowSave", plan });
  await menu("智能体编排", "技能管理");
  await p.locator(".skill-nav").filter({ hasText: "MR 评审" }).click();
  await p.getByText("编辑为新版").click();
  const d = p.getByRole("dialog", { name: /编辑技能/ });
  await d.getByLabel("执行说明", { exact: true }).fill("核对目标和讨论条目");
  await d.getByText("查看现有引用").click();
  const rev = p.getByRole("dialog", { name: /引用与升级/ });
  await rev.getByText("升级测试计划 v1", { exact: true }).waitFor();
  await rev.getByRole("button", { name: "关闭", exact: true }).click();
  await d.getByText("保存技能 v2").click();
  await d.waitFor({ state: "hidden" });
  await p
    .locator(".skill-nav")
    .filter({ hasText: "MR 评审" })
    .filter({ hasText: "v2" })
    .click();
  await p.getByText("引用与升级", { exact: true }).click();
  await rev.getByLabel("查看引用的版本").selectOption("1");
  const apply = rev.getByText("确认升级并另存新版");
  await rev.getByRole("checkbox", { name: "升级测试计划 v1" }).check();
  assert.ok(await apply.isDisabled());
  await rev.getByRole("checkbox", { name: "代码评审 v1" }).check();
  await shot(p, "skill-update");
  await apply.click();
  await rev.getByText(/已另存 1 个角色和 1 份计划/).waitFor();
  assert.equal((await call({ op: "flowPlan", id: plan.id })).version, 2);
  assert.equal(
    (await call({ op: "flowPlan", id: plan.id, version: 1 })).nodes[1].skills[0]
      .version,
    1,
  );
}
/** 在真实确认页显式挑一个节点重新取证，其余材料保留原到期时间。 */
async function checkReuse({ menu, p, call }) {
  const plan = flowHelpers.examplePlan(["web", "h5"]);
  plan.name = "复用与补验";
  const signed = await signDemo(call, plan);
  await menu("智能体编排", "运行与验收");
  await p.locator(".dev-click").filter({ hasText: plan.name }).first().click();
  await p.getByRole("button", { name: "重新规划", exact: true }).click();
  await p.getByText("保存并预览授权", { exact: true }).click();
  const d = p.getByRole("dialog", { name: "核对本次运行" });
  await d
    .getByText(/本次复用.*范围、依赖与身份一致/)
    .first()
    .waitFor();
  await d.getByRole("checkbox", { name: /重新取证 h5.*构建/i }).check();
  await d.getByText(/需重新取证.*本人选择/).waitFor();
  await shot(p, "reuse", d.getByText(/需重新取证.*本人选择/));
  await d.getByRole("button", { name: "确认授权并运行", exact: true }).click();
  await d.waitFor({ state: "hidden" });
  const row = (await call({ op: "flowIndex" })).runs.find(
    (x) => x.parent === signed.id,
  );
  const r = await call({ op: "flowRead", id: row.id });
  assert.equal(protocol.stepOf(r, "C.h5").state, "待举证");
  assert.equal(protocol.stepOf(r, "C.web").reused, signed.id);
  assert.equal(protocol.stepOf(r, "C.web").reuseUntil, signed.deadline);
}
/** 生成本机演练案例，Web 与 H5 各自通过，在汇合处才发现必填差异。 */
async function parityDemo(call) {
  const plan = await call({
    op: "recipePlan",
    ref: { id: "component", version: 1 },
  });
  plan.name = "双端退款 · 表单一致性";
  plan.parity.condition = "审批 P03，自采，退回后重提";
  plan.parity.fields = ["举证", "备注"];
  plan.subjects.forEach((s) => (s.sha = s.id + "-v1"));
  return parityResult(call, await call({ op: "flowSave", plan }));
}
/** 提交仅来自本机的版本材料和逐条人工验收，允许带入编辑器保存的含草稿版本。 */
async function parityResult(call, plan) {
  const view = await call({
    op: "flowPreview",
    id: plan.id,
    version: plan.version,
  });
  assert.deepEqual(view.issues, []);
  let run = await call({
    op: "flowStart",
    token: view.token,
    grants: view.permissions.map((x) => ({ id: x.node, logs: false })),
  });
  for (const s of plan.subjects) {
    const node = "S." + s.id;
    run = await call({
      op: "flowProof",
      id: run.id,
      node,
      epoch: protocol.stepOf(run, node).epoch,
      proof: {
        citation: s.name + " 测试报告",
        component: s.name,
        version: s.sha,
        environment: s.environment,
        submission: "保存并提交成功",
        condition: plan.parity.condition,
        fields: [
          {
            name: "举证",
            visible: true,
            initial: "",
            required: s.id === "web",
          },
          { name: "备注", visible: true, initial: "", required: false },
        ],
        facts: "退回后重提，按相同条件实测",
        complete: true,
        manual: "通过",
      },
    });
  }
  run = await flowHelpers.supply(run, async (id, node, proof) =>
    call({
      op: "flowProof",
      id,
      node,
      epoch: protocol.stepOf(run, node).epoch,
      proof,
    }),
  );
  assert.equal(run.report.grade, "不通过");
  return run;
}
/** 直接从汇合差异跳转到 H5 原始证据，然后返回画布和报告上游。 */
async function checkTrace({ menu, p, call }) {
  const r = await parityDemo(call);
  await menu("智能体编排", "运行与验收");
  await p
    .locator(".dev-click")
    .filter({ hasText: r.plan.name })
    .first()
    .click();
  await p.getByText("追溯 H5 · 举证", { exact: true }).click();
  const d = p.getByRole("dialog", { name: /结果追踪/ });
  await d
    .getByText(/显示 · 选填/)
    .first()
    .waitFor();
  await d.getByText(/本次不受影响的已有证据.*Web/).waitFor();
  await shot(p, "trace");
  await shot(p, "impact", d.getByText(/本次不受影响的已有证据.*Web/));
  await d.getByText("在画布定位").click();
  await d.waitFor({ state: "hidden" });
  await p.getByText("从报告追溯依据").click();
  await d.getByText("更早的来源").waitFor();
  await d
    .getByRole("button", { name: /Web.*通过/ })
    .first()
    .click();
  await d
    .getByText(/显示 · 必填/)
    .first()
    .waitFor();
  assert.equal((await call({ op: "flowIndex" })).count, 1);
}
/** 回环服务只响应示例身份与固定构建。测试结束释放临时端口。 */
async function seedRecheck(db) {
  const sample = { paths: [], result: "SUCCESS" };
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    sample.paths.push(req.method + " " + path);
    const value = path.endsWith("/whoAmI/api/json")
      ? { authenticated: true, anonymous: false, name: "demo" }
      : path.endsWith("/42/api/json")
        ? {
            number: 42,
            queueId: 5,
            building: false,
            result: sample.result,
            actions: [{ lastBuiltRevision: { SHA1: "web-v1" } }],
          }
        : undefined;
    res.writeHead(value ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(value ?? {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const auth = {
    id: randomUUID(),
    user: "demo",
    host: "http://127.0.0.1:" + server.address().port,
    s: 3,
    name: "本机测试构建",
  };
  db.putAuth({ ...auth, cipher: "test", uid: "demo", tested: 1 });
  const build = {
    id: randomUUID(),
    authId: auth.id,
    user: "demo",
    job: ["web", "test"],
    environment: "TEST",
    number: 42,
    queue: 5,
    time: 1,
    status: "成功",
  };
  db.putBuild(build);
  return { auth, build, sample, testDispose: () => server.close() };
}
/** 核对桌面签收预览无联网。仅显式复查后更新界面，保留原报告、签收输入与各次核实。 */
async function checkRecheck({ menu, p, call }, { auth, build, sample }) {
  await call({
    op: "authenticate",
    save: true,
    data: { ...auth, token: "temporary-local" },
  });
  const plan = flowHelpers.examplePlan(["web"]);
  plan.name = "签收复查测试";
  Object.assign(plan.nodes[2], { tool: "Jenkins", build: build.id });
  const saved = await call({ op: "flowSave", plan }),
    view = await call({ op: "flowPreview", id: saved.id, version: 1 });
  const run = await call({
    op: "flowStart",
    token: view.token,
    grants: view.permissions.map((x) => ({ id: x.node, logs: false })),
  });
  await flowHelpers.supply(run, async (id, node, proof) =>
    call({
      op: "flowProof",
      id,
      node,
      epoch: protocol.stepOf(run, node).epoch,
      proof,
    }),
  );
  await menu("智能体编排", "运行与验收");
  await p.locator(".dev-click").filter({ hasText: plan.name }).first().click();
  const sign = p.getByRole("button", { name: "签收报告", exact: true });
  await sign.waitFor();
  const first = await call({ op: "flowRead", id: run.id });
  assert.equal(first.report?.grade, "通过");
  sample.paths.length = 0;
  await sign.click();
  const d = p.getByRole("dialog", { name: /签收 ·/ }),
    button = d.getByText("确认签收", { exact: true });
  await d.getByText(/尚未复查/).waitFor();
  await d.getByLabel("处理人").fill("本人");
  await d.getByLabel("理由与补验要求").fill("核对构建");
  assert.deepEqual(sample.paths, []);
  const check = d.getByRole("checkbox", { name: /复查 web.*构建/ });
  sample.result = "FAILURE";
  await check.check();
  await d.getByText(/只读复查所选项/).click();
  await d.getByText(/成功 → 失败/).waitFor();
  await shot(p, "recheck");
  assert.equal(await button.isEnabled(), false);
  assert.deepEqual(
    (await call({ op: "flowRead", id: run.id })).report,
    first.report,
  );
  sample.result = "SUCCESS";
  await check.check();
  await d.getByText(/只读复查所选项/).click();
  await d
    .getByText(/构建.*一致/)
    .first()
    .waitFor();
  await shot(p, "recheck-ok");
  await button.click();
  await d.waitFor({ state: "hidden" });
  assert.equal(
    (await call({ op: "flowRead", id: run.id })).signed.reason,
    "核对构建",
  );
  assert.equal(sample.paths.length, 4);
  assert.ok(
    sample.paths.every(
      (x) => x.startsWith("GET ") && !x.includes("consoleText"),
    ),
  );
}
/** 逐项接受仅本报告的例外，保留未通过的业务判断和具名说明。 */
async function checkException({ call, menu, p }) {
  const r = await parityDemo(call);
  await menu("智能体编排", "运行与验收");
  await p
    .locator(".dev-click")
    .filter({ hasText: r.plan.name })
    .first()
    .click();
  await p.getByRole("button", { name: "签收报告", exact: true }).click();
  const d = p.getByRole("dialog", { name: /签收 ·/ }),
    btn = d.getByText("确认签收", { exact: true });
  await d.getByLabel("处理人").fill("验收人");
  await d.getByLabel("理由与补验要求").fill("仅供试点");
  assert.ok(await btn.isDisabled());
  await d
    .getByRole("checkbox", { name: /接受例外.*举证.*必填.*h5-v1/ })
    .check();
  await d.getByLabel("例外意见 1").fill("H5 下版再验");
  await shot(p, "sign");
  await btn.click();
  await d.waitFor({ state: "hidden" });
  await p
    .getByText(/仅本版接受例外.*H5 下版再验/)
    .first()
    .waitFor();
  const result = await call({ op: "flowRead", id: r.id });
  assert.equal(result.report.grade, "不通过");
  assert.equal(result.report.accepted[0].reason, "H5 下版再验");
}
/** 两个独立构建检查指向同一账号和环境。预览整组勾选后排除一项，日志必须仍然关闭。 */
async function checkGroups({ menu, p, call }, { auth, build, sample }) {
  await call({
    op: "authenticate",
    save: true,
    data: { ...auth, token: "temporary-local" },
  });
  const plan = flowHelpers.examplePlan(["web", "h5"]);
  plan.name = "分组授权测试";
  for (const s of plan.subjects) s.job = "web/test";
  for (const n of plan.nodes.filter((x) => x.kind === "构建"))
    Object.assign(n, { tool: "Jenkins", build: build.id, logs: true });
  const saved = await call({ op: "flowSave", plan }),
    pre = await call({ op: "flowPreview", id: saved.id, version: 1 });
  const first = await call({
    op: "flowStart",
    token: pre.token,
    grants: pre.permissions
      .filter((x) => x.tool === "本机规则")
      .map((x) => ({ id: x.node, logs: false })),
  });
  await menu("智能体编排", "运行与验收");
  await p.locator(".dev-click").filter({ hasText: plan.name }).first().click();
  await p.getByRole("button", { name: "重新规划", exact: true }).click();
  await p.getByText("保存并预览授权", { exact: true }).click();
  const d = p.getByRole("dialog", { name: "核对本次运行" });
  const group = d.getByRole("checkbox", { name: /只读组 1 Jenkins/ });
  const h5 = d.getByRole("checkbox", { name: "h5 · 构建", exact: true });
  sample.paths.length = 0;
  await group.check();
  assert.ok(await h5.isChecked());
  await group.uncheck();
  assert.ok(!(await h5.isChecked()));
  await group.check();
  await h5.uncheck();
  assert.equal(await group.evaluate((x) => x.indeterminate), true);
  await shot(p, "groups", group);
  assert.equal(
    await d
      .getByRole("checkbox", { name: /另行同意/ })
      .first()
      .isChecked(),
    false,
  );
  assert.deepEqual(sample.paths, []);
  await d.getByText("确认授权并运行").click();
  await d.waitFor({ state: "hidden" });
  const entry = (await call({ op: "flowIndex" })).runs.find(
    (x) => x.parent === first.id,
  );
  const run = await call({ op: "flowRead", id: entry.id });
  assert.equal(protocol.stepOf(run, "C.h5").state, "待授权");
  assert.equal(protocol.stepOf(run, "C.web").grant.logs, false);
  assert.equal(protocol.stepOf(run, "B.h5").state, "待举证");
}
/** 新电脑只有另一套测试 Jenkins。源环境由独立内存库生成。 */
function seedTransfer(db) {
  const source = new Store(":memory:");
  try {
    const { ci } = migration.migrationFixture(source);
    db.putAuth({ ...ci, id: randomUUID(), name: "新环境 Jenkins" });
    return portableHistory.capturePortable(
      source,
      [...protocol.categories],
      "1.0.0",
      Date.now(),
    );
  } finally {
    source.close();
  }
}
/** 模拟系统选取器返回本次实例目录。无原生对话框，也不会接触用户的运行配置。 */
async function selectFile(app, path) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({
      filePaths: path ? [path] : [],
      canceled: !path,
    });
  }, path);
}
/** 统一到设置中的数据迁移入口。 */
async function openData(p) {
  await p.getByTitle("设置", { exact: true }).click();
  await p
    .getByRole("navigation", { name: "设置目录" })
    .getByText("数据与迁移")
    .click();
}
/** 用临时环境自身导出的配置验证重名连接不能静默复用登录身份，取消时保持原库。 */
async function guideConfig({ p, call }) {
  await openData(p);
  const btn = (name) => p.getByRole("button", { name, exact: true });
  await btn("导出").click();
  await btn("导出 JSON").waitFor();
  await shot(p, "json-export");
  await btn("取消").click();
  const data = await call({ op: "export" });
  const before = await call({ op: "state" });
  assert.ok(data.tasks.length >= 2 && data.connections.length);
  assert.ok(data.connections.every((x) => !("authId" in x)));
  const name = "退款验收 · 异机导入";
  data.tasks[0].name = name;
  /** 用选择器注入本机演示包，避免下载到系统目录。 */
  const open = async () =>
    p
      .locator('input[type="file"][accept=".json"]')
      .setInputFiles({
        name: "orbit-demo.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(data)),
      });
  await open();
  const d = p.getByRole("dialog", { name: "导入预览" });
  await d.getByText(/需重新选择连接的任务.*异机导入/).waitFor();
  await shot(p, "json-import");
  await btn("取消").click();
  assert.deepEqual((await call({ op: "state" })).tasks, before.tasks);
  await open();
  await btn("确认导入").click();
  await d.waitFor({ state: "hidden" });
  const after = await call({ op: "state" });
  assert.equal(after.tasks.length, before.tasks.length + 1);
  const imported = after.tasks.find((t) => t.name === name);
  assert.equal(imported.conn, "");
  assert.equal(imported.on, false);
  assert.equal(imported.due, null);
}
/** 验证口令、选择器取消、周期、只读资料、恢复与 Jenkins 待绑定流程。 */
async function checkTransfer({ app, p, test, call }, pack) {
  const password = "演练口令-2026-10";
  const saved = await portableFile.writePortable(test.profile, password, pack);
  await openData(p);
  await p.getByText("管理备份与恢复", { exact: true }).click();
  const d = p.locator("dialog[open]").last();
  const press = (name) => d.getByRole("button", { name, exact: true }).click();
  await press("新建加密备份");
  assert(!(await d.getByLabel("对话附件").isChecked()));
  await press("每天");
  await shot(p, "backup");
  await d.getByLabel("备份口令", { exact: true }).fill(password);
  await d.getByLabel("确认口令").fill(password + "X");
  assert(await d.getByText("选择目录并备份").isDisabled());
  await d.getByLabel("确认口令").fill(password);
  await selectFile(app, "");
  await press("选择目录并备份");
  await d.getByText("选择目录并备份").waitFor();
  assert.equal((await call({ op: "portableStatus" })).receipts.length, 0);
  await selectFile(app, test.profile);
  await press("选择目录并备份");
  await d.getByText(/周期计划已生效/).waitFor();
  await press("停止周期备份");
  await press("确认停止");
  await d.getByText("已停止，旧文件保留").waitFor();
  await selectFile(app, join(test.profile, saved.name));
  await press("恢复演练");
  await d.getByLabel("恢复口令").fill(password + "!");
  await press("选择文件并演练");
  await d.getByText(/口令错误或备份/).waitFor();
  for (const apply of [false, true]) {
    if (apply) await press("恢复演练");
    await d.getByLabel("恢复口令").fill(password);
    await press("选择文件并演练");
    await d.getByText(/临时库演练通过/).waitFor();
    assert(await d.getByText("保护本机并应用").isDisabled());
    if (!apply) {
      await shot(p, "restore");
      await shot(p, "restore-confirm", d.getByLabel(/已核对范围/));
      await press("取消恢复");
      assert.equal((await call({ op: "state" })).tasks.length, 0);
    } else {
      await d.getByLabel(/已核对范围/).check();
      await press("保护本机并应用");
      await d.getByText(/本机保护副本时间/).waitFor();
    }
  }
  await d.getByRole("button", { name: /只读资料 [1-9]/ }).click();
  await d.getByLabel("资料类别").selectOption("files");
  await d.getByText(/附件 · 说明/).waitFor();
  await shot(p, "archive-list");
  await d.getByText(/附件 · 说明/).click();
  await d.getByText("仅附件", { exact: true }).waitFor();
  await press("关闭");
  await press("关闭");
  await press("待绑定 1");
  await d.getByLabel("目标 Jenkins").selectOption({ index: 1 });
  await shot(p, "restore-job");
  await press("确认绑定");
  await d.getByText(/未提交构建/).waitFor();
  const state = await call({ op: "state" });
  assert(state.tasks.length === 2 && state.tasks.every((x) => !x.on));
  assert.equal(state.buildPresets[0].needsSetup, true);
  assert.equal(state.builds.length, 0);
  assert.equal((await call({ op: "portableStatus" })).pending, 0);
  const savedRule = (await call({ op: "ruleIndex" })).rules.find(
    (x) => x.kind === "验收提醒",
  );
  assert.equal(savedRule.enabled, false);
  await assert.rejects(
    call({ op: "ruleSave", data: protocol.asInput(savedRule), enabled: true }),
    /绑定监控任务/,
  );
  assert.equal(
    (await call({ op: "ruleIndex" })).rules.find((x) => x.id === savedRule.id)
      .enabled,
    false,
  );
}
/** 用一份可移除和两份工作区保留构建验证预览范围。 */
function seedClean(db) {
  const data = fixtures.seedDelivery(db);
  db.putBuild({
    ...db.builds()[0],
    id: randomUUID(),
    time: Date.now() - 100 * 86400000,
  });
  return data;
}
/** 清理操作只发生在当前临时目录，预览取消及变更保留期均不得提交。 */
async function checkCleanup({ p, call }) {
  await openData(p);
  const d = p.locator("dialog[open]").last();
  const button = (name) => d.getByRole("button", { name, exact: true });
  for (const apply of [false, true]) {
    await p.getByText("预览清理", { exact: true }).click();
    await d.getByLabel("资料类别").selectOption("ci");
    await button("预览影响").click();
    await d.getByText(/可清理 1 条/).waitFor();
    await d.getByText("工作区关联").waitFor();
    if (!apply) await shot(p, "cleanup");
    assert(await button("确认清理").isDisabled());
    await d.getByLabel(/我已核对范围/).check();
    if (!apply) {
      await d.getByLabel("保留最近多少天").fill("101");
      assert(await button("确认清理").isDisabled());
      await button("取消").click();
      assert.equal((await call({ op: "state" })).builds.length, 3);
    } else {
      await button("确认清理").click();
      await d.getByText(/已清理 1 条/).waitFor();
      assert.equal((await call({ op: "state" })).builds.length, 2);
      assert.equal((await call({ op: "assetList" })).migration.count, 1);
    }
  }
}
/** 私有标记仅在当前临时数据库，绝不能进入预览或文件。 */
function seedDiagnostic(db) {
  const { task } = migration.migrationFixture(db);
  db.putTask({ ...task, on: false, error: "网络不可达 · 原始错误标记" });
}
/** 隐藏窗口只截获原生弹出动作，仍由真实菜单项回调向隔离引擎提交操作。 */
async function pickSchedule(app, status, toggle, index) {
  await app.evaluate(({ Menu }) => {
    const popup = Menu.prototype.popup;
    globalThis.schedulePopup = new Promise((resolve) => {
      Menu.prototype.popup = function () {
        Menu.prototype.popup = popup;
        resolve(this.items);
      };
    });
  });
  await status.click({ button: "right" });
  const labels = await app.evaluate(async (_, index) => {
    const items = await Promise.race([
      globalThis.schedulePopup,
      new Promise((resolve) => setTimeout(() => resolve([]), 4500)),
    ]);
    delete globalThis.schedulePopup;
    const item = items[index];
    if (item?.enabled) item.click();
    return items.map((entry) => entry.enabled && entry.label);
  }, index);
  assert.deepEqual(labels, ["立即检查全部启用任务", toggle]);
}
/** 复核顶栏的合并入口，再比较诊断预览与实际导出文件。 */
async function checkDiagnostic({ app, p, test }) {
  const status = p.getByRole("button", { name: /^查看任务概览/ });
  const overview = p.getByRole("dialog", { name: "任务概览" });
  assert.equal(await p.locator(".tools .schedule").count(), 0);
  const paused = status.locator(".lucide-alarm-clock-off");
  await pickSchedule(app, status, "暂停全局调度", 1);
  await paused.waitFor();
  assert.equal(await overview.isVisible(), false);
  await pickSchedule(app, status, "恢复全局调度", 0);
  await pickSchedule(app, status, "恢复全局调度", 1);
  await paused.waitFor({ state: "hidden" });
  await pickSchedule(app, status, "暂停全局调度", 1);
  await paused.waitFor();
  // 迁移样例含一项合并请求监控和一项 Bug 监控。
  assert.equal(await status.innerText(), "2");
  assert.equal(await status.locator("svg").count(), 1);
  // 停留超过旧版延时，确保经过顶栏不会展开抽屉。
  await status.hover();
  await sampleAfter(500);
  assert.equal(await overview.isVisible(), false);
  await status.click();
  await overview.waitFor();
  await overview.getByRole("button", { name: "恢复调度" }).click();
  await status.locator(".lucide-alarm-clock-off").waitFor({ state: "hidden" });
  await p.keyboard.press("Escape");
  await overview.waitFor({ state: "hidden" });
  await status.focus();
  await p.keyboard.press("Enter");
  await overview.waitFor();
  await p.getByText("本机诊断与导出", { exact: true }).click();
  const d = p.locator("dialog[open]").last(),
    save = d.getByText("导出脱敏诊断", { exact: true });
  await d.getByText("退款需求", { exact: true }).waitFor();
  const report = await d.locator("pre").innerText();
  assert.match(report, /快速检查通过/);
  assert.match(report, /网络或证书　1/);
  assert.doesNotMatch(
    report,
    /退款|原始错误标记|example.test|fixture|示例秘密|独立消息|仅附件/,
  );
  await shot(p, "diagnostic", save);
  const path = join(test.profile, "diagnostic.txt");
  await app.evaluate(({ dialog }, path) => {
    let canceled = true;
    dialog.showSaveDialog = async () => {
      const value = { canceled, filePath: path };
      canceled = false;
      return value;
    };
  }, path);
  await save.click();
  await save.click();
  await d.getByText("已导出", { exact: true }).waitFor();
  assert.equal(readFileSync(path, "utf8"), report);
  assert(await save.isDisabled());
}
/** 只为临时主进程注入固定发布元数据，外部打开记录留在测试进程，不实际下载。 */
async function checkUpdate({ app, p, test }) {
  const v = "1.12.0",
    file =
      process.platform === "win32"
        ? "Orbit.Setup." + v + ".exe"
        : "Orbit-" + v + (process.arch === "arm64" ? "-arm64" : "") + ".dmg";
  const path = join(test.profile, file),
    payload = "本机校验样例";
  const base = protocol.releasePage;
  const url = base + "/download/v" + v + "/" + file;
  const data = {
    tag_name: "v" + v,
    prerelease: false,
    draft: false,
    html_url: base + "/tag/v" + v,
    body: "测试版说明 <a>纯文本</a>",
    assets: [
      {
        name: file,
        state: "uploaded",
        size: Buffer.byteLength(payload),
        browser_download_url: url,
        digest: "sha256:" + createHash("sha256").update(payload).digest("hex"),
      },
    ],
  };
  await app.evaluate(({ shell }, data) => {
    globalThis.demoReads = 0;
    globalThis.fetch = async () => {
      globalThis.demoReads++;
      return Response.json(data);
    };
    shell.openExternal = async (url) => {
      globalThis.testLink = url;
    };
  }, data);
  const d = p.locator("dialog[open]").last();
  await p.getByTitle("关于 Orbit").click();
  await d.getByText("版本更新与校验").click();
  await d.getByText(/数据库 v3/).waitFor();
  await shot(p, "update");
  assert.equal(await app.evaluate(() => globalThis.demoReads), 0);
  await d.getByText("检查正式版").click();
  await d.getByText("可更新至 v1.12.0").waitFor();
  await d.getByText("测试版说明 <a>纯文本</a>").waitFor();
  await d.getByText("浏览器下载").click();
  await d.getByText("检查正式版").waitFor();
  assert.equal(await app.evaluate(() => globalThis.testLink), url);
  await selectFile(app, path);
  writeFileSync(path, "坏包");
  await d.getByText("校验已下载的文件").click();
  await d.getByText(/文件不匹配/).waitFor();
  writeFileSync(path, payload);
  await d.getByText("校验已下载的文件").click();
  await d.getByText(/文件大小和 SHA-256 一致/).waitFor({ timeout: 35000 });
  await d.getByText(/请勿安装/).waitFor();
}
/** 在新的工具进程打开故障库，核对退出信号，不让测试触发原生错误框或影响正常实例。 */
async function checkUpgradeExit({ app, test }) {
  const file = join(test.profile, "trial.sqlite");
  const db = new Store(file);
  fixtures.seedDelivery(db);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec(
    "DROP INDEX orbit_flow_space; CREATE TABLE orbit_flow_space(id TEXT)",
  );
  raw.close();
  /** 仅向专用测试库发送初始化消息，意外启动成功时主动要求测试引擎退出。 */
  async function open() {
    return app.evaluate(
      ({ app, utilityProcess }, file) =>
        new Promise((resolve, reject) => {
          const proc = utilityProcess.fork(
            app.getAppPath() + "/out/main/engine.cjs",
            [],
            { serviceName: "Orbit upgrade test" },
          );
          const timeout = setTimeout(() => {
            proc.kill();
            reject(new Error("等待超时"));
          }, 8000);
          proc.on("exit", (code) => {
            clearTimeout(timeout);
            resolve(code);
          });
          proc.on("message", (m) => {
            if (m.kind === "ready") proc.postMessage({ kind: "stop" });
          });
          proc.postMessage({ kind: "init", file, version: app.getVersion() });
        }),
      file,
    );
  }
  assert.equal(await open(), protocol.migrationFailedExit);
  const before = new DatabaseSync(file);
  try {
    assert.equal(before.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 2);
    before.exec("PRAGMA user_version=99");
  } finally {
    before.close();
  }
  assert.equal(await open(), protocol.newerDatabaseExit);
}
/** 从原文创建双端计划，用真实编辑器绑定要求与必查字段，再从差异打开原始验收。 */
async function checkFields({ p, menu, call }) {
  const seed = {
    id: randomUUID(),
    time: Date.now(),
    ...protocol.parseSeed(
      "退款",
      "目标：双端退款校验\n范围：Web、H5\n约束：数据留在本机\n验收：举证规则一致\n验收：备注默认值为空",
    ),
  };
  await call({ op: "taskSeed", data: seed });
  await p.getByText("研发助手", { exact: true }).first().click();
  await p.getByText("审阅拆解建议", { exact: true }).click();
  const d = p.locator("dialog[open]").last();
  await d.getByText("双端一致性", { exact: true }).click();
  await d.getByText("带入画布").click();
  await shot(p, "fields-editor");
  await d.getByRole("button", { name: /目标与范围/ }).click();
  await d.getByLabel("共同业务条件").fill("审批 P03，自采，退回后重提");
  await d.getByLabel("必查字段", { exact: true }).fill("举证，备注");
  await d.getByLabel("Web 目标版本").fill("merged-web");
  await d.getByLabel("H5 目标版本").fill("sha-23");
  await d.getByRole("button", { name: /验收与预算/ }).click();
  await d.getByLabel("R1 关联字段 举证").check();
  await d.getByLabel("R2 关联字段 备注").check();
  await d.getByLabel("适用目标 R2").selectOption("web");
  await shot(p, "fields-criteria", d.getByLabel("R1 关联字段 举证"));
  await d.getByText("保存草稿", { exact: true }).click();
  await d.waitFor({ state: "hidden" });
  const a = (await call({ op: "flowIndex" })).plans[0];
  const item = await call({ op: "flowPlan", id: a.id });
  assert.deepEqual(item.criteria.find((x) => x.id === "R1").fields, ["举证"]);
  const r = await parityResult(call, item);
  await menu("智能体编排", "运行与验收");
  await p
    .locator(".dev-click")
    .filter({ hasText: r.plan.name })
    .first()
    .click();
  await shot(
    p,
    "fields-differences",
    p.getByRole("button", { name: /关联要求 R1 · 举证规则一致/ }),
  );
  await p.getByRole("button", { name: /关联要求 R1 · 举证规则一致/ }).click();
  await d.getByText("原始验收 R1", { exact: false }).first().waitFor();
  await d.getByText("测试证据 proof.R1", { exact: false }).first().waitFor();
}
/** 记录工作集和实际库文件体积，仅比较本次隔离进程，工作集可能包含进程间共享页。 */
async function footprint(app, test) {
  const usage = await app.evaluate(({ app }) =>
    app.getAppMetrics().map((x) => [x.type, x.memory.workingSetSize]),
  );
  return {
    db: statSync(join(test.profile, "hub.sqlite")).size,
    processes: usage.length,
    workingMiB: Math.round(usage.reduce((sum, row) => sum + row[1], 0) / 1024),
  };
}
/** 从菜单触发 React 点击到十行数据进入布局。隐藏窗口不以真实屏幕绘制为测量口径。 */
async function showHistory(p) {
  const button = p.getByText("执行记录", { exact: true }).first();
  await button.waitFor();
  return button.evaluate(
    (el) =>
      new Promise((resolve, reject) => {
        const start = performance.now();
        const limit = setTimeout(() => {
          watch.disconnect();
          reject(Error("没有读到十条首屏历史"));
        }, 5000);
        const watch = new MutationObserver(() => {
          const rows = document.querySelectorAll("button.tr.record");
          if (rows.length !== 10 || rows[9].getBoundingClientRect().height <= 0)
            return;
          clearTimeout(limit);
          watch.disconnect();
          resolve(performance.now() - start);
        });
        watch.observe(document.body, { childList: true, subtree: true });
        el.click();
      }),
  );
}
/** 预热一次，分别取五次状态和首屏读取的中位数；翻页后再复核可定位的详情。 */
async function checkVolume({ p, app, call, test }, count) {
  const metrics = await p.evaluate(async () => {
    const get = () => window.hub.call({ op: "state" });
    const state = await get();
    const times = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      await get();
      times.push(performance.now() - start);
    }
    return {
      total: state.summary.logs,
      returned: state.logs.length,
      unread: state.items.filter((x) => !x.read).length,
      bytes: new TextEncoder().encode(JSON.stringify(state)).length,
      median: +times.sort((a, b) => a - b)[2].toFixed(2),
    };
  });
  assert.equal(metrics.total, count);
  assert.equal(metrics.returned, 100);
  assert.equal(metrics.unread, 2);
  const layout = [];
  for (let i = 0; i < 6; i++) {
    const duration = await showHistory(p);
    if (i) layout.push(duration);
    if (i !== 5) {
      await p.getByText("任务管理", { exact: true }).first().click();
      await p
        .locator("button.tr.record")
        .first()
        .waitFor({ state: "detached" });
    }
  }
  await p.getByRole("button", { name: "下一页", exact: true }).click();
  await p.getByText(/11–20/).first().waitFor();
  await p.locator("button.tr.record").first().click();
  await p.getByText("执行详情", { exact: true }).first().waitFor();
  assert.equal((await call({ op: "state" })).summary.logs, count);
  console.log(
    "历史采样",
    JSON.stringify({
      ...metrics,
      layoutMedian: +layout.sort((a, b) => a - b)[2].toFixed(2),
      ...(await footprint(app, test)),
    }),
  );
}

/** 在真实引擎的 5 秒调度间隔上采样十分钟。只模拟恢复事件，监控全部关闭。 */
async function checkStability({ app, p, test, call }, count) {
  const start = performance.now(),
    times = [];
  const snap = async () => {
    const tick = performance.now(),
      data = await call({ op: "state" });
    times.push(performance.now() - tick);
    assert.equal(data.logs.length, 100);
    assert.equal(data.summary.logs, count);
    assert.equal(data.items.filter((x) => !x.read).length, 2);
    assert(data.tasks.every((x) => !x.on));
    assert.equal(data.builds.length, 0);
  };
  for (let step = 0; step <= 120; step++) {
    if (step) await sampleAfter(5000);
    await snap();
    if (step % 12 === 0) {
      await app.evaluate(({ powerMonitor }) => {
        powerMonitor.emit("resume");
        powerMonitor.emit("resume");
      });
      const layout = await showHistory(p);
      await p.getByText("任务管理", { exact: true }).first().click();
      await p
        .locator("button.tr.record")
        .first()
        .waitFor({ state: "detached" });
      const ordered = [...times].sort((a, b) => a - b);
      console.log(
        "连续观察",
        JSON.stringify({
          step,
          seconds: Math.round((performance.now() - start) / 1000),
          ...(await footprint(app, test)),
          layout: +layout.toFixed(2),
          median: +ordered[Math.floor(times.length / 2)].toFixed(2),
          p95: +ordered[Math.ceil(times.length * 0.95) - 1].toFixed(2),
        }),
      );
    }
  }
  await snap();
}
/** 为手册把静态样例中的时间换成本轮演示时间，保留原有版本和身份关系。 */
function seedGuide(db) {
  const now = Date.now() - 60000;
  const sample = fixtures.seedDelivery(db);
  const state = db.snapshot();
  for (const t of state.tasks) db.putTask({ ...t, last: now });
  for (const b of state.builds) db.putBuild({ ...b, time: now });
  for (const r of db.records("repo"))
    db.putRecord("repo", r.id, { ...r, time: now });
  for (const s of db.records("workspace"))
    db.putRecord("workspace", s.id, { ...s, updated: now });
  return sample;
}
const cases = {
  "guide-html": [() => {}, checkReader],
  "guide-start": [() => {}, guideStart],
  "guide-config": [seedGuide, guideConfig],
  "guide-example": [() => {}, guideExample],
  "guide-tour": [seedGuide, guideTour],
  "guide-work": [seedGuide, guideWork],
  "guide-build": [() => {}, guideBuild],
  "guide-chat": [() => {}, guideChat],
  "guide-roles": [() => {}, guideRoles],
  "guide-canvas": [() => {}, guideCanvas],
  "guide-templates": [() => {}, guideTemplates],
  "guide-refund": [
    () => ({
      id: randomUUID(),
      time: Date.now(),
      ...protocol.parseSeed(
        "退款",
        "目标：双端退款\n范围：Web 与 H5\n约束：仅使用本机材料\n验收：两端举证均为必填\n验收：Web 备注默认为空",
      ),
    }),
    guideRefund,
  ],
  "guide-evidence": [() => flowHelpers.examplePlan(["web"]), guideEvidence],
  "guide-receivers": [
    (db) => {
      // 只展示合成的登录状态。未配置 inbox，不会启动 DWS 客户端或消息订阅。
      const tested = Date.now();
      db.putDwsAuth({
        id: randomUUID(),
        profile: "manual-demo",
        org: "示例研发组",
        user: "demo",
        name: "示例钉钉",
        authenticated: true,
        refreshable: true,
        tested,
        expires: tested + 3600000,
        refreshUntil: tested + 86400000,
      });
    },
    guideReceivers,
  ],
  "guide-task": [seedGuide, guideTask],
  "guide-settings": [() => {}, guideSettings],
  "guide-history": [(db) => seedHistory(db, 1), guideHistory],
  "10-stability": [(db) => seedHistory(db, 220), checkStability],
  "10-volume-20": [(db) => seedHistory(db, 20), checkVolume],
  "10-volume-220": [(db) => seedHistory(db, 220), checkVolume],
  "10-volume-1": [(db) => seedHistory(db, 1), checkVolume],
  "10-fields": [() => {}, checkFields],
  "10-upgrade": [() => {}, checkUpgradeExit],
  "10-update": [fixtures.seedDelivery, checkUpdate],
  "10-diagnostic": [seedDiagnostic, checkDiagnostic],
  "10-clean": [seedClean, checkCleanup],
  "10-transfer": [seedTransfer, checkTransfer],
  "09-groups": [seedRecheck, checkGroups],
  "09-exception": [() => {}, checkException],
  "09-recheck": [seedRecheck, checkRecheck],
  "09-trace": [() => {}, checkTrace],
  "09-reuse": [() => {}, checkReuse],
  "09-upgrade": [() => {}, checkUpgrade],
  "09-compare": [() => {}, checkCompare],
  "09-feedback": [() => {}, checkFeedback],
  "09-trials": [() => {}, checkRoles],
  "09-suggest": [() => {}, checkSuggestions],
  "09-source": [fixtures.seedDelivery, checkStarter],
  "08-assets": [fixtures.seedDelivery, checkAssets],
  "08-report": [fixtures.seedDelivery, checkReport],
  "08-notice": [seedReminder, checkNotice],
  "08-flat-search": [(db) => seedHistory(db, 1), checkFlatSearch],
  "08-search": [fixtures.seedDelivery, checkSearch],
  "08-delivery": [fixtures.seedDelivery, checkDelivery],
  "08-merge": [fixtures.seedMRs, checkMerge],
  "sidebar-groups": [() => {}, checkSidebarGroups],
  "08-daily": [fixtures.seedMRs, checkDaily],
  "08-history": [seedPages, checkPages],
  "074-expire": [seedExpire, checkExpire],
  "074-home": [() => {}, checkHome],
  "073-range": [fixtures.seedMRs, checkMR],
  "072-plan": [() => {}, checkPlan],
  "072-draft": [() => {}, checkDraft],
  "071-history": [seedReminder, checkReminder],
};
/** 每个场景单独创建配置、核对工作窗口隐藏、捕获渲染异常，最后关闭本轮实例。 */
async function run(name) {
  const [seed, check] = cases[name],
    test = desktopTest(),
    errors = [];
  let app, p, data;
  try {
    const db = new Store(join(test.profile, "hub.sqlite"));
    try {
      data = await seed(db);
    } finally {
      db.close();
    }
    app = await test.launch();
    await app.evaluate(({ shell, Notification }) => {
      shell.openExternal = async () => {};
      Notification.prototype.show = function () {
        this.emit("show");
      };
    });
    p = await app.firstWindow();
    p.setDefaultTimeout(4500);
    p.on("pageerror", (e) => errors.push(e.message));
    await p.locator("h1").waitFor();
    await p.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
    await prepareShots(app, p);
    const call = (m) => p.evaluate((m) => window.hub.call(m), m);
    /** 只操作当前隔离页面的菜单，适配分组当前开合状态。 */
    async function menu(group, label) {
      const target = p.getByText(label, { exact: true }).first();
      if (!(await target.isVisible()))
        await p.getByText(group, { exact: true }).first().click();
      await target.click();
    }
    await check({ app, p, call, menu, test }, data);
    assert(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every(
          (w) => !w.isVisible() && !w.isFocused(),
        ),
      ),
    );
    assert.deepEqual(errors, []);
    console.log("PASS", name, "隐藏窗口 · 无渲染异常");
  } catch (e) {
    if (p)
      console.log(
        (
          await p
            .locator("body")
            .innerText()
            .catch(() => "")
        ).slice(-680),
        errors,
      );
    throw e;
  } finally {
    data?.testDispose?.();
    if (app) await app.close().catch(() => app.process().kill());
    rmSync(test.profile, { recursive: true, force: true });
  }
}

/** 只对隔离目录里当前平台的解包产物验证登录参数、托盘、单实例、通知跳转和退出重开。 */
async function packaged() {
  const executablePath =
    process.platform === "darwin"
      ? join(
          process.cwd(),
          "release",
          "mac-" + process.arch,
          "Orbit.app",
          "Contents",
          "MacOS",
          "Orbit",
        )
      : process.platform === "win32"
        ? join(process.cwd(), "release", "win-unpacked", "Orbit.exe")
        : undefined;
  assert(executablePath);
  const test = desktopTest({ executablePath });
  let app, p;
  const errors = [];
  /** 首次打开与重建后均确认未显示、未聚焦且引擎在线。 */
  async function ready() {
    p = await app.firstWindow({ timeout: 18000 });
    p.setDefaultTimeout(6000);
    p.on("pageerror", (e) => errors.push(e.message));
    await p.locator("h1").waitFor();
    await p.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
    const state = await call({ op: "state" });
    assert.equal(state.summary.logs, 180);
    assert.equal(state.items.filter((x) => !x.read).length, 2);
    assert(
      await app.evaluate(
        ({ app, BrowserWindow }) =>
          app.isPackaged &&
          app.getVersion() === "1.0.0" &&
          BrowserWindow.getAllWindows().every(
            (w) => !w.isVisible() && !w.isFocused(),
          ),
      ),
    );
  }
  /** 只向本次测试进程的预加载接口发送命令。 */
  async function call(message) {
    return p.evaluate((m) => window.hub.call(m), message);
  }
  /** 等待托盘刷新或收到通知，不靠猜测单个界面更新时长。 */
  async function observe(get) {
    for (let i = 0; i < 100; i++) {
      if (await get()) return;
      await sampleAfter(50);
    }
    throw Error("未观察到预期的进程状态");
  }
  /** 捕获菜单，替换本次进程的系统通知和自启服务，不修改用户系统设置。 */
  async function intercept() {
    await app.evaluate(({ Tray, app, Notification, dialog, shell }) => {
      const original = Tray.prototype.setContextMenu;
      Tray.prototype.setContextMenu = function (menu) {
        globalThis.trayMock = menu;
        return original.call(this, menu);
      };
      Notification.prototype.show = function () {
        globalThis.toastMock = this;
        this.emit("show");
      };
      dialog.showMessageBoxSync = (_win, options) =>
        options.buttons?.[0] === "关闭到托盘" ? 0 : options.cancelId;
      shell.openExternal = async () => {};
      let item = { openAtLogin: false };
      Object.defineProperties(app, {
        setLoginItemSettings: {
          value: (settings) => {
            item = settings;
          },
        },
        getLoginItemSettings: { value: () => item },
      });
    });
  }
  try {
    const db = new Store(join(test.profile, "hub.sqlite"));
    seedHistory(db, 1);
    const row = db.snapshot(true).logs[0];
    db.putRun({ ...row, delivery: "投递失败", summary: "本机提醒演练" });
    db.close();
    app = await test.launch(true);
    await intercept();
    await observe(() =>
      app.evaluate(({ app }) =>
        app.getAppMetrics().some((x) => x.name === "Orbit Engine"),
      ),
    );
    assert.equal(
      await app.evaluate(
        ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
      ),
      0,
    );
    await test.secondLaunch(app);
    await ready();
    const snapshot = await call({ op: "upgradeStatus" });
    assert(snapshot.quick && snapshot.database === 3);
    const report = await call({ op: "diagnosticPreview" });
    assert.match(JSON.stringify(report), /1.0.0 · 安装包/);
    await call({ op: "pref", data: { alerts: true, pause: true, auto: true } });
    assert((await call({ op: "permission" })).boot);
    await call({ op: "pref", data: { auto: false } });
    assert(!(await call({ op: "permission" })).boot);
    await observe(() =>
      app.evaluate(() =>
        globalThis.trayMock?.items.some((i) => i.label === "恢复全局调度"),
      ),
    );
    const closed = p.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].close(),
    );
    await closed;
    assert.equal(app.process().exitCode, null);
    assert.equal(
      await app.evaluate(
        ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
      ),
      0,
    );
    await app.evaluate(() => globalThis.trayMock.items[2].click());
    await observe(() =>
      app.evaluate(() => globalThis.trayMock.items[2].label === "暂停全局调度"),
    );
    await app.evaluate(() => globalThis.trayMock.items[0].click());
    await ready();
    assert.equal((await call({ op: "state" })).prefs.pause, false);
    await test.secondLaunch(app);
    const perm = await call({ op: "permission" });
    if (perm.system && perm.permission !== "已拒绝") {
      await call({ op: "retryNotice", id: row.id });
      await observe(() =>
        app.evaluate(() => globalThis.toastMock?.title === "Orbit"),
      );
      await app.evaluate(() => globalThis.toastMock.emit("click"));
      await p.getByRole("dialog", { name: "执行详情" }).waitFor();
      assert.equal(
        (await call({ op: "state" })).logs.find((x) => x.id === row.id)
          .delivery,
        "已提交",
      );
      console.log("PASS 替身通知回执与原记录跳转");
    } else console.log("未执行通知跳转", perm.permission);
    await call({ op: "pref", data: { mode: 2 } });
    const exit = app.waitForEvent("close", { timeout: 9000 });
    await app.evaluate(() => {
      setTimeout(
        () =>
          globalThis.trayMock.items
            .find((x) => x.label === "退出 Orbit")
            .click(),
        50,
      );
    });
    await exit;
    app = await test.launch();
    await intercept();
    await ready();
    assert.equal((await call({ op: "state" })).prefs.mode, 2);
    assert.deepEqual(errors, []);
    console.log(
      "PASS 10-package ·",
      process.platform,
      process.arch,
      "静默登录、托盘、暂停恢复、单实例、自启替身、显式退出和重启",
    );
  } finally {
    if (app)
      await app.close().catch(() => {
        if (app.process().exitCode === null) app.process().kill();
      });
    rmSync(test.profile, { recursive: true, force: true });
  }
}
for (const name of process.argv.slice(2)) {
  if (name === "--manual") continue;
  if (name === "10-package") await packaged();
  else await run(name);
}
