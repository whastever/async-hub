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
      {
        kind: "调整要求",
        title: "控制资源消耗",
        nodes: [canvas],
        required: true,
        reason: "原始要求",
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
  await sheet.locator(".dm-result").filter({ hasText: "核对消息交付" }).click();
  await sheet
    .locator("nav strong")
    .filter({ hasText: "核对消息交付" })
    .waitFor();
}

/** 点击当前弹窗里的按钮。 */
async function click(name) {
  if(name==="路径模板"&&!(await sheet.locator(".dm-tools").isVisible()))
    await sheet.getByRole("button",{name:"画布工具"}).click();
  if (["本机记录", "识别操作"].includes(name) && !(await sheet.locator(".dm-extra").isVisible()))
    await sheet.getByRole("button", { name: "更多操作", exact: true }).click();
  await sheet.getByRole("button", { name, exact: true }).first().click();
}
/** 等待正式修订成功再进入下一步。 */
async function confirm(label, revision) {
  await click(label);
  await sheet
    .locator(".dm-card")
    .getByRole("button", { name: "采纳", exact: true })
    .click();
  await sheet
    .locator("nav strong")
    .filter({ hasText: "r" + revision })
    .waitFor();
}
try {
  await launch(true);
  await click("任务推进");
  // 没有已关联的工作树时只提示登记，退出后仍在原来源。
  await sheet.getByRole("button",{name:"关联交付清单"}).click();
  const edition=page.getByRole("dialog",{name:"固定交付版本"});
  await edition.getByText(/工作树须在「多仓库」登记/).waitFor();
  await edition.getByRole("button",{name:"关闭",exact:true}).click();
  await confirm("开始任务", 4);
  await sheet.getByLabel("成果正文").fill("已核对采集频率");
  await confirm("保存成果草稿", 5);
  await confirm("采纳版本 v1", 6);
  await sheet.getByLabel("讨论输入").fill("人工复核通过");
  await confirm("本机记录", 7);
  await sheet.getByLabel("验收证据").selectOption({ index: 1 });
  await sheet.getByLabel("验收理由").fill("满足要求");
  await confirm("通过", 8);
  await sheet.getByText("需求与交付", { exact: false }).first().click();
  await confirm("准备交付", 9);
  await confirm("交付", 10);
  await click("路径模板");
  const paths=sheet.getByLabel("正式路径",{exact:true});
  await paths.getByRole("checkbox").check();
  await click("预览提取路径");
  await sheet.locator(".dm-card").getByText(/不保留原任务名/).waitFor();
  await sheet.locator(".dm-card").getByRole("button",{name:"采纳",exact:true}).click();
  await paths.getByLabel("模板版本").selectOption({index:1});
  assert.equal(await paths.getByLabel("步骤1目标").inputValue(),"");
  await click("路径模板");
  await sheet.getByText("需求与交付", { exact: false }).first().click();
  await confirm("重新打开", 11);
  await confirm("确认后继范围", 12);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(980, 720),
  );
  assert(await sheet.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
  await app.close();
  await launch(false);
  await click("任务推进");
  await sheet.getByText("需求与交付", { exact: false }).first().click();
  await sheet.getByText(/V1 · 冻结于 r10/).waitFor();
  await click("查看冻结版");
  await sheet.getByText(/V1 · 核对消息交付 · 冻结记录/).waitFor();
  const v = await page.evaluate(
    (canvas) => window.hub.call({ op: "demandRead", canvas }),
    canvas,
  );
  assert.equal(v.work.version, 2);
  assert.equal(v.work.attempts.length, 1);
  assert.equal(v.work.releases.length, 1);
  assert.deepEqual(errors, []);
  console.log("PASS 后台桌面验收成果版本、证据、交付、V1.1、窄窗与重启");
} catch (e) {
  console.log(errors, await sheet?.innerText({ timeout: 500 }).catch(() => ""));
  throw e;
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
