import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { seedMRs } from "../../../tests/engine/iteration-fixture.ts";
import assert from "node:assert/strict";
import { realpathSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { desktopTest } from "../../desktop-test.mjs";
// 隔离实例仅使用内置固定样本，不读真实 MR、对话或账户。
const desktop = desktopTest();
let app;
try {
  const store = new Store(join(desktop.profile, "hub.sqlite"));
  try {
    seedMRs(store);
    store.putChatProject({
      id: crypto.randomUUID(),
      name: "合成资料项目",
      pinned: false,
    });
  } finally {
    store.close();
  }
  app = await desktop.launch();
  const page = await app.firstWindow({ timeout: 18000 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(6500);
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  await page.evaluate(async () => {
    await window.hub.call({ op: "pref", data: { alerts: false } });
    await window.hub.call({
      op: "chatSaveProvider",
      data: {
        name: "合成回环",
        protocol: "chat",
        enabled: true,
        host: "http://127.0.0.1:22222/v1",
        models: ["gpt-4o"],
      },
    });
  });
  const pending = page.getByRole("region", { name: "待处理事项" });
  await pending
    .getByRole("button", { name: "跟进", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "分配评审", exact: true }).click();
  const opened = page.getByRole("dialog", { name: "智能体任务 · 只读评审" });
  await opened.getByText(/main · sha-2/).waitFor();
  await opened.getByRole("button", { name: "保存任务草稿" }).click();
  await opened.getByText(/草稿 · 检查/).waitFor();
  await opened.getByRole("button", { name: "关闭", exact: true }).click();
  await page.keyboard.press("Escape");
  const agents = page.getByText("智能体管理", { exact: true }).first();
  if (!(await agents.isVisible()))
    await page.getByText("智能体编排", { exact: true }).first().click();
  await agents.click();
  await page.getByRole("button", { name: "只读评审", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "智能体任务 · 只读评审" });
  /** 仅点击当前弹窗的明确操作。 */
  function click(name) {
    return sheet.getByRole("button", { name, exact: true }).click();
  }
  await click("能力中心");
  // 只替换隔离实例的文件选择器，走主进程、worker、引擎和页面的完整导入流程。
  const pack = join(realpathSync(desktop.profile), "synthetic");
  mkdirSync(join(pack, "references"), { recursive: true });
  writeFileSync(
    join(pack, "SKILL.md"),
    "---\nname: 目录样本\ndescription: 合成目录\n---\n[规则](references/test.md)",
  );
  writeFileSync(join(pack, "references/test.md"), "样例资源正文");
  await app.evaluate(({ dialog }, path) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [path] };
    };
  }, pack);
  await click("预览技能目录");
  await sheet.getByText(/需要 S2.*synthetic/).waitFor();
  await sheet.getByText("随说明加载 · references/test.md").click();
  await sheet.getByText("样例资源正文").waitFor();
  await click("保存只读快照");
  await sheet.getByRole("button", { name: /目录样本 · 外部导入/ }).waitFor();
  // 同一来源更新资源，验证旧版卡片上的来源、摘要和前置约束对照。
  writeFileSync(join(pack, "references/test.md"), "样例资源正文 · 更新版");
  await app.evaluate(({ dialog }, path) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [path] };
    };
  }, pack);
  await click("预览技能目录");
  await click("保存只读快照");
  await sheet.getByRole("button", { name: /目录样本 · 外部导入 v2/ }).waitFor();
  await sheet.getByRole("button", { name: /目录样本 · 外部导入 v1/ }).click();
  await sheet.getByText(/来源 · .*synthetic.*内容 ·/).waitFor();
  await sheet.getByText(/新增所需材料/).waitFor();
  assert.ok(
    await sheet.getByRole("button", { name: "升级勾选引用" }).isDisabled(),
  );
  console.log("✓ 09c 能力中心同源技能两版升级预览，未勾选角色不执行");
  await sheet.getByLabel("搜索技能").fill("证据核对");
  await sheet.getByRole("button", { name: /证据核对 · 内置/ }).click();
  await sheet.getByLabel("副本名称").fill("合成技能");
  await sheet.getByLabel("副本说明").fill("合成说明");
  await click("另存自建副本");
  await sheet.getByText(/需要 S1.*evidence@1/).waitFor();
  await click("停用全部版本");
  await sheet.getByRole("button", { name: "启用全部版本" }).waitFor();
  await click("启用全部版本");
  await sheet.getByRole("button", { name: "停用全部版本" }).waitFor();
  assert(await sheet.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
  await click("角色");
  await sheet
    .getByLabel("职责与交付要求")
    .fill("合成 /Users/example/private/demo 仅评审");
  await click("预览脱敏导出");
  const data = JSON.parse(
    await sheet.getByPlaceholder(/复制脱敏/).inputValue(),
  );
  assert.deepEqual(Object.keys(data), ["name", "instruction", "fields"]);
  assert(!data.instruction.includes("/Users/"));
  await click("导入为新角色");
  await sheet
    .getByLabel("角色修订")
    .locator("option")
    .nth(1)
    .waitFor({ state: "attached" });
  await click("分配");
  await sheet
    .locator("select")
    .filter({ hasText: "跨文件" })
    .selectOption({ label: "跨文件" });
  await click("保存任务草稿");
  await click("生成计划");
  await click("确认并离线试跑");
  await sheet.getByText(/业务不通过/).waitFor();
  await sheet.getByPlaceholder(/本人补充/).fill("合成验证");
  await click("本人采纳");
  await sheet.getByText(/^已完成 ·/).waitFor();
  assert(await sheet.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
  await click("关闭");
  await page.getByTitle("任务管理", { exact: true }).click();
  await page.getByRole("button", { name: "智能体任务", exact: true }).click();
  await sheet
    .getByText(/已完成 ·/)
    .first()
    .click();
  await sheet.getByText(/业务不通过/).waitFor();
  await click("关闭");
  await page.getByTitle("对话", { exact: true }).click();
  await page.getByRole("button", { name: "分配评审", exact: true }).click();
  assert.equal(await sheet.getByLabel("补充材料").inputValue(), "");
  await click("角色");
  await sheet.getByLabel("行动模型").selectOption("0");
  await sheet.getByText(/技能策略与补读工具/).click();
  await sheet.getByLabel(/挂载 合成技能/).selectOption({ label: "必选" });
  await sheet.getByLabel("本地项目片段").check();
  await sheet.getByLabel(/允许选择知识/).check();
  await click("保存新修订");
  await sheet.getByText(/对比最新版本 v2/).waitFor();
  await click("知识与记忆");
  const project = sheet.getByLabel("资料项目", { exact: true });
  const key = await project
    .locator("option")
    .filter({ hasText: "合成资料项目" })
    .getAttribute("value");
  await project.selectOption(key);
  await app.evaluate(({ dialog }, path) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [path] };
    };
  }, pack);
  await click("授权知识目录");
  await sheet.getByText(/synthetic.*已授权/).waitFor();
  await sheet.getByLabel("记忆主题").fill("输出语言");
  await sheet.getByLabel("记忆内容").fill("合成项目偏好");
  await sheet.getByLabel("依据说明").fill("人工录入");
  await click("添加候选");
  await click("确认记忆");
  await sheet.getByText(/输出语言.*已确认/).waitFor();
  assert(await sheet.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
  await click("分配");
  await sheet.getByText(/gpt-4o · auto/).waitFor();
  await sheet.getByLabel(/本机试运行/).uncheck();
  await project.selectOption(key);
  await sheet.getByLabel("知识全文").fill("样例资源");
  await click("检索资料");
  await sheet.getByText(/synthetic \/ references\/test.md/).click();
  await click("选用片段");
  await sheet.getByLabel("本任务文本附件").setInputFiles({
    name: "sample.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("合成附件"),
  });
  await sheet.getByText(/sample.txt.*字符/).waitFor();
  await click("保存任务草稿");
  await click("生成计划");
  await click("确认计划并启动");
  await sheet.getByText(/已用于 0 轮模型请求/).waitFor();
  await click("预览本次操作");
  await sheet.locator("pre").filter({ hasText: "合成说明" }).first().waitFor();
  await sheet.getByText(/接收方.*chat\/completions/).waitFor();
  await sheet.locator("pre").filter({ hasText: "合成项目偏好" }).waitFor();
  await sheet.locator("pre").filter({ hasText: "合成附件" }).waitFor();
  await sheet.locator("pre").filter({ hasText: "样例资源正文 · 更新版" }).waitFor();
  await sheet.getByLabel(/kb.*文档.*test.md/).uncheck();
  await click("预览本次操作");
  await sheet.locator("pre").filter({ hasText: "合成项目偏好" }).waitFor();
  assert.equal(
    await sheet.locator("pre").filter({ hasText: "样例资源正文" }).count(),
    0,
  );
  await click("拒绝本次");
  await sheet.getByText(/^已暂停 ·/).waitFor();
  await click("关闭");
  const task = await page.evaluate(async () =>
    (await window.hub.call({ op: "reviewList" })).tasks.find(
      (t) => t.source === "chat",
    ),
  );
  await app.evaluate(
    ({ BrowserWindow }, id) =>
      BrowserWindow.getAllWindows()[0].webContents.send("hub:event", {
        kind: "navigate",
        id: "review:" + id,
      }),
    task.id,
  );
  await sheet.getByText(/^已暂停 ·/).waitFor();
  const after = await page.evaluate(
    (id) => window.hub.call({ op: "reviewRead", id }),
    task.id,
  );
  assert.equal(after.session.revision, task.revision);
  assert.equal(after.session.trace.length, 0);
  assert(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every(
        (w) => !w.isVisible() && !w.isFocused(),
      ),
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS 知识绑定、检索、记忆确认、附件与取消投影、后台技能目录预览与保存、副本、停用、挂载、MR 跟进分配、角色导入、草稿、计划、修正、复核、任务历史、对话空输入",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
