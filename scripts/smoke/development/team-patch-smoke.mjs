import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { Store } from "../../../apps/engine/src/store.ts";
import { patchFixture } from "../../../tests/development/patch-fixture.ts";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
let app;
try {
  const root = join(desktop.profile, "synthetic");
  mkdirSync(root);
  const store = new Store(join(desktop.profile, "hub.sqlite"));
  const repo = patchFixture(store, root);
  store.close();
  const original = readFileSync(join(root, ".git/index"));
  app = await desktop.launch();
  const page = await app.firstWindow({ timeout: 18000 }),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);
  await page.locator("h1").waitFor();
  await page.getByText("正在连接任务引擎…").waitFor({ state: "hidden" });
  const tab = page.getByText("技能管理", { exact: true }).first();
  if (!(await tab.isVisible()))
    await page.getByText("智能体编排", { exact: true }).first().click();
  await tab.click();
  await page.evaluate(async () => {
    const canvas = crypto.randomUUID(),
      call = window.hub.call;
    let revision = 0;
    /** 从同一正式需求建立人工接管、成果采纳及独立证据。 */
    async function save(action) {
      const key = { requestId: crypto.randomUUID(), canvas, revision, action };
      const { ticket } = await call({ op: "demandPreview", ...key });
      const r = await call({
        op: "demandDecide",
        ticket,
        accept: true,
        ...key,
      });
      revision = r.revision;
      return r;
    }
    /** 走生产确认入口。 */
    function move(data) {
      return save({ kind: "推进任务", node: canvas, move: data });
    }
    await save({ kind: "新建", goal: "组合核对", scope: "临时" });
    await save({
      kind: "编辑",
      node: canvas,
      details: {
        name: "组合核对",
        goal: "核实",
        scope: "",
        delivery: "报告",
        check: "检查",
        required: true,
        kind: "人工",
        deps: [],
        inputs: [],
      },
    });
    await move({ op: "开始" });
    const { id, version } = (await call({ op: "reviewList" })).roles[0],
      role = { id, version };
    const parent = (await call({ op: "demandRead", canvas })).work.attempts[0]
        .id,
      child = crypto.randomUUID();
    await move({
      op: "授权委派",
      roles: [role],
      depth: 1,
      parallel: 1,
      calls: 1,
      inputs: [],
    });
    await move({
      op: "委派清单",
      children: [
        {
          id: child,
          goal: "子项",
          role,
          parent,
          required: true,
          acceptance: [canvas],
          delivery: "报告",
          inputs: [],
        },
      ],
    });
    await move({ op: "改派子项", child, role: null, reason: "人工核实" });
    await move({ op: "保存成果", name: "报告", body: "内容", fields: [] });
    await move({ op: "采纳版本", version: 1 });
    const { turn } = await save({
      kind: "记录",
      room: canvas,
      question: "逐项检查",
      answer: "通过",
    });
    await move({
      op: "复核子项",
      child: (await call({ op: "demandRead", canvas })).work.teams[0]
        .children[0].id,
      result: "通过",
      version: 1,
      proof: turn,
      reason: "核实",
    });
  });
  await page.getByRole("button", { name: "本地开发", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "本地开发" });
  /** 限定临时实例内的开发弹窗。 */
  async function click(name) {
    await sheet.getByRole("button", { name, exact: true }).click();
  }
  await click("检查注册测试");
  await sheet.getByText(/注册测试未派发/).waitFor();
  await sheet.getByLabel("补丁仓库").selectOption(repo);
  await sheet.getByLabel("相对路径").fill("main.txt\nsrc/new.txt");
  /** 两次使用实际工作树内容生成可核查的差异。 */
  async function prepare() {
    await click("冻结输入");
    await sheet.getByLabel(/main.txt.*有暂存变化/).check();
    await sheet
      .getByLabel("目标正文 · main.txt")
      .fill("staged\ncurrent\nadded\n");
    await click("预览补丁");
    await sheet.locator("pre").filter({ hasText: "+added" }).waitFor();
  }

  await sheet.getByLabel("关联已复核子项").selectOption({ index: 1 });
  await prepare();
  await sheet.getByPlaceholder("本次差异的核实依据").fill("先核对子项");
  await click("核对本次选择");
  await click("保留子项副本");
  await click("汇总父级补丁");
  await sheet.getByText(/父级组合，必须按完整差异重新验证/).waitFor();
  await sheet.getByPlaceholder("本次差异的核实依据").fill("最终组合重验");
  await click("核对本次选择");
  await sheet.getByText("已记录组合人工核对").waitFor();
  assert.ok(
    await sheet.getByRole("button", { name: "确认应用到工作树" }).isDisabled(),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(readFileSync(join(root, ".git/index")), original);
  assert.equal(
    readFileSync(join(root, "main.txt"), "utf8"),
    "staged\ncurrent\n",
  );
  console.log("PASS 隐藏桌面独立子副本与父级核验，必需 L3 待核实且原件未写");
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
