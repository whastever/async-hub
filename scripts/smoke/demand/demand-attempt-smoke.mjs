import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
const canvas = randomUUID();
const errors = [];
let app, page, sheet;

/** 仅通过业务接口建立本次测试的人工草稿，不预先授予开始资格。 */
async function seed() {
  await page.evaluate(async (canvas) => {
    const actions = [
      { kind: "新建", goal: "核对消息交付", scope: "仅本机" },
      {
        kind: "编辑",
        node: canvas,
        details: {
          name: "核对消息交付",
          goal: "核对消息交付",
          scope: "仅本机",
          delivery: "交付记录",
          check: "本人核对",
          required: true,
          kind: "人工",
          deps: [],
          inputs: [],
        },
      },
    ];
    for (const [revision, action] of actions.entries()) {
      const change = {
        requestId: crypto.randomUUID(),
        canvas,
        revision,
        action,
      };
      const { ticket } = await window.hub.call({
        op: "demandPreview",
        ...change,
      });
      await window.hub.call({
        op: "demandDecide",
        ...change,
        ticket,
        accept: true,
      });
    }
  }, canvas);
}

/** 通过常规对话入口继续讨论，不替换已运行的个人实例。 */
async function launch(first) {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("button", { name: "对话", exact: true }).click();
  if (first) await seed();
  await page.getByRole("button", { name: "需求画布", exact: true }).click();
  sheet = page.getByRole("region", { name: "需求画布", exact:true });
  if(!first){
    await sheet.getByRole("button",{name:"画布设置",exact:true}).click();
    await sheet.getByLabel("确认停止画布派发").check();
    await sheet.getByRole("button",{name:"停用画布",exact:true}).click();
    await sheet.getByText(/画布已停用 · 仅可查阅/).waitFor();
    await sheet.getByRole("button",{name:"重新开启画布",exact:true}).click();
    await sheet.getByText("画布能力 · 已开启",{exact:true}).waitFor();
    console.log("PASS 停用确认及手动重新开启");
    await sheet.getByRole("button",{name:"运行统计",exact:true}).click();
    await sheet.locator("summary").filter({hasText:"画布 · 人工"}).first().click();
    await sheet.getByRole("button",{name:/定位样本/}).first().click();
    console.log("PASS 从正式统计定位人工样本");
  }else await sheet.locator(".dm-result").filter({ hasText: "核对消息交付" }).click();
  await sheet
    .locator("nav strong")
    .filter({ hasText: "核对消息交付" })
    .waitFor();
}

/** 只核对当前需求的正式尝试。 */
async function attempts() {
  return page.evaluate(async (canvas) => {
    const b = await window.hub.call({ op: "demandRead", canvas });
    return b.work?.attempts ?? [];
  }, canvas);
}

/** 按可见的操作名称点击，避免误操作其他聊天。 */
async function click(name) {
  if(["刷新","画布试跑","路径模板"].includes(name)&&!(await sheet.locator(".dm-tools").isVisible()))
    await sheet.getByRole("button",{name:"画布工具"}).click();
  if (["本机记录", "识别操作"].includes(name) && !(await sheet.locator(".dm-extra").isVisible()))
    await sheet.getByRole("button", { name: "更多操作", exact: true }).click();
  await sheet.getByRole("button", { name, exact: true }).first().click();
}
/** 每次决定都等可见修订更新，避免后一次点击复用旧卡。 */
async function decide(name, revision) {
  await click(name);
  await click("采纳");
  await sheet
    .locator("nav strong")
    .filter({ hasText: "r" + revision })
    .waitFor();
}
try {
  await launch(true);
  assert.equal((await attempts()).length, 0);
  await sheet.getByLabel("讨论输入").fill("开始当前任务");
  await click("识别操作");
  await sheet.locator(".dm-card").waitFor();
  assert.equal((await attempts()).length, 0);
  await click("拒绝");
  await sheet.locator(".dm-card").waitFor({ state: "hidden" });
  assert.equal((await attempts()).length, 0);
  await sheet.getByLabel("讨论输入").fill("开始当前任务");
  await click("识别操作");
  await click("采纳");
  await sheet.locator("nav strong").filter({ hasText: "r3" }).waitFor();
  const before = await attempts();
  assert.equal(before.length, 1);
  assert.equal(before[0].mode, "人工");
  await app.close();
  await launch(false);
  assert.deepEqual(await attempts(), before);
  await sheet.locator(".dm-panes[data-view=分屏]").waitFor();
  assert.match(await sheet.locator(".dm-tile").first().innerText(), /第 1 代/);
  await click("任务推进");
  await click("暂停任务");
  await click("采纳");
  await sheet.locator("nav strong").filter({ hasText: "r4" }).waitFor();
  assert.equal((await attempts())[0].state, "暂停");
  const resume=sheet.getByRole("region",{name:"继续前核对"});
  await resume.getByText(/原尝试仍在 · 暂停/).first().waitFor();
  await click("恢复任务");
  await sheet.locator(".dm-card").getByText(/继续前核对/).first().waitFor();
  await click("采纳");
  await sheet.locator("nav strong").filter({ hasText: "r5" }).waitFor();
  assert.deepEqual(await attempts(), before);
  const team=sheet.getByLabel("协作树").first();
  await team.locator("summary").first().click();
  await team.locator("input[type=checkbox]").first().check();
  await decide("授权委派",6);
  await click("添加子项");
  await team.getByLabel("子项目标").fill("核验分页条数");
  await decide("确认委派清单",7);
  await team.getByLabel("协作核对说明").fill("未授权外发，本人核实");
  await decide("本人接管子项",8);
  await sheet.getByLabel("成果正文").fill("三页均已读完");
  await decide("保存成果草稿", 9);
  await decide("采纳版本 v1", 10);
  await sheet.getByLabel("讨论输入").fill("逐项人工验收");
  await decide("本机记录",11);
  await team.getByLabel("子项证据").selectOption({label:"逐项人工验收"});
  await team.getByLabel("协作核对说明").fill("分页证据已确认");
  await decide("子项通过",12);
  await click("预览摘要至主对话");
  assert.match(await sheet.locator(".dm-card").innerText(),/分页证据已确认/);
  await click("拒绝");
  await sheet.locator(".dm-card").waitFor({state:"hidden"});
  console.log("PASS 协作树授权、人工接管、子项复核、摘要预览拒绝");
  await sheet.getByLabel("讨论输入").fill("核对分页");
  await click("更多操作");
  await sheet.getByLabel("人工答复").fill("三页条数一致");
  await decide("本机记录", 13);
  await sheet
    .getByLabel("验收证据")
    .selectOption({ label: "回复 · 三页条数一致" });
  await sheet.getByLabel("验收理由").fill("复查完毕");
  await decide("通过", 14);
  await click("查看证据 · 三页条数一致");
  await page.waitForFunction(async (canvas) => {
    const v = await window.hub.call({ op: "demandRead", canvas });
    return (
      v.progress.states[0].passed &&
      v.position.part === "回复" &&
      v.position.turn === v.work.checks[0].proof.turn
    );
  }, canvas);
  console.log("PASS 采纳成果、本人复核和回查答复");
  // 在原目标下增加两个连续步骤，先准备甲的产出，保留待验状态。
  const [a, b] = await page.evaluate(async (canvas) => {
    /** 按当前修订提交独立操作。 */
    async function accept(action) {
      const { revision } = await window.hub.call({ op: "demandRead", canvas });
      const change = {
        canvas,
        revision,
        requestId: crypto.randomUUID(),
        action,
      };
      const { ticket } = await window.hub.call({
        op: "demandPreview",
        ...change,
      });
      return window.hub.call({
        op: "demandDecide",
        ...change,
        ticket,
        accept: true,
      });
    }
    await accept({
      kind: "拆解",
      parent: canvas,
      names: ["甲步骤", "乙步骤"],
      chain: true,
    });
    const [, a, b] = (await window.hub.call({ op: "demandRead", canvas }))
      .nodes;
    for (const n of [a, b])
      await accept({
        kind: "编辑",
        node: n.id,
        parent: canvas,
        details: {
          name: n.name,
          goal: n.name,
          scope: "",
          kind: "人工",
          required: true,
          check: "实测",
          delivery: n.name+"清单",
          deps: n.deps,
          inputs: [],
        },
      });
    for (const move of [
      { op: "开始" },
      { op: "保存成果", name: "初稿", body: "甲成果", fields: [] },
      { op: "采纳版本", version: 1 },
    ])
      await accept({ kind: "推进任务", node: a.id, move });
    await accept({ kind: "记录", room: a.id, question: "甲记录", answer: "" });
    return [a.id, b.id];
  }, canvas);
  await click("刷新");
  await click("查找节点或原话");
  await sheet.getByLabel("讨论位置").selectOption(a);
  await sheet.getByLabel("验收证据").selectOption({ index: 1 });
  await sheet.getByLabel("讨论输入").fill("甲的未发送草稿");
  await sheet.getByLabel("验收理由").fill("甲满足");
  await decide("通过", 22);
  await sheet.locator(".orbit-next").filter({hasText:"乙步骤"}).waitFor();
  await click("查看任务进度");
  assert.match(await sheet.getByLabel("推进建议").innerText(), /甲步骤 v1/);
  await decide("暂缓建议", 23);
  await click("已暂缓 · 乙步骤");
  await decide("改选本项", 24);
  await click("查看任务进度");
  await click("定位 · 乙步骤");
  assert.equal(await sheet.getByLabel("讨论位置").inputValue(), a);
  assert.equal(await sheet.getByLabel("定位正式任务").inputValue(), b);
  assert.equal(
    await sheet.getByLabel("讨论输入").inputValue(),
    "甲的未发送草稿",
  );
  await click("正在查看 乙步骤 · 切换到所选任务");
  await page.waitForFunction(
    (b) => document.querySelector('[aria-label="讨论位置"]').value === b,
    b,
  );
  assert.equal(await sheet.getByLabel("讨论输入").inputValue(), "");
  assert.equal((await attempts()).length, 2);
  console.log("PASS 推荐、暂缓和改选保留原讨论草稿，乙未启动");
  await click("画布试跑");
  await click("建立试跑副本");
  const sim = sheet.getByLabel("画布调试");
  await sim.getByLabel("模拟节点").selectOption(b);
  await sim.getByLabel("执行前断点").click();
  await sim.locator("input[type=checkbox]:checked").first().waitFor();
  await page.waitForFunction(() =>
    document
      .querySelector('[aria-label="模拟节点"]')
      .selectedOptions[0].textContent.includes("断点"),
  );
  await sim.getByRole("button", { name: "运行到断点" }).click();
  await sim.getByText(/断点 · 乙步骤/).waitFor();
  await sim.getByRole("button", { name: "单步", exact: true }).click();
  await sim.getByText(/交接 · 甲步骤/).waitFor();
  await click("关闭试跑");
  assert.equal(await sheet.getByLabel("讨论位置").inputValue(), b);
  assert.equal((await attempts()).length, 2);
  console.log("PASS 模拟单步、断点、交接不改变正式尝试和讨论");
  await click("路径模板");
  await click("预览转工作流");
  await sheet.getByText(/第 1 段 · 5 节点/).waitFor();
  await click("另存独立工作流草稿");
  await sheet.getByText(/已另存至工作流/).waitFor();
  assert.equal((await attempts()).length,2);
  console.log("PASS 独立工作流草稿已保存，原画布未启动");
  await click("路径模板");
  // 乙通过刚另存的固定计划创建独立运行。既不拨给模型也不替用户授权。
  const runId=await page.evaluate(async ({canvas,b})=>{
    /** 在原画布由用户明确操作当前版本。 */
    async function submit(action){
      const {revision}=await window.hub.call({op:"demandRead",canvas});
      const change={canvas,revision,requestId:crypto.randomUUID(),action};
      const {ticket}=await window.hub.call({op:"demandPreview",...change});
      await window.hub.call({op:"demandDecide",...change,ticket,accept:true});
    }
    const read=()=>window.hub.call({op:"demandRead",canvas});
    const before=await read(),old=before.nodes.find(n=>n.id===b);
    const {id,version}=before.progress.targets.find(x=>x.mode==="固定工作流");
    const {name,goal,scope,delivery,check,required,deps,inputs}=old;
    await submit({kind:"编辑",node:b,parent:canvas,details:{name,goal,scope,delivery,check,required,deps,inputs,kind:"规则"}});
    for(const move of [{op:"开始",target:{id,version}},{op:"派发"}])await submit({kind:"推进任务",node:b,move});
    return (await read()).work.attempts.at(-1).run;
  },{canvas,b});
  await click("刷新");
  await click("收起工具");
  await click("任务推进");
  await click("原运行 · "+runId.slice(0,8));
  const back=page.getByRole("button",{name:/回到需求 · 乙步骤/});
  await back.click();
  await sheet.getByText(/此尝试未关联问答/).first().waitFor();
  assert.equal(await sheet.getByLabel("定位正式任务").inputValue(),b);
  assert.equal((await attempts()).length,3);
  console.log("PASS 原运行回到乙步骤，不借用甲的证据");
  assert.deepEqual(errors, []);
  console.log("PASS 人工任务预览、拒绝、开始、重启和画布代次一致");
} catch (e) {
  console.log(errors, await sheet?.innerText({ timeout: 500 }).catch(() => ""));
  throw e;
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
