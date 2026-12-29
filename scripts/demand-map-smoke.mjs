import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";
import { desktopTest } from "./desktop-test.mjs";

const desk = desktopTest(),
  errors = [];
let app, page;
try {
  app = await desk.launch();
  page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(5300);
  /** 仅对隔离窗口设置尺寸，不影响运行中的应用。 */
  const resize = (w, h) =>
    app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [w, h]);
  await resize(1536, 960);
  const area = page.getByRole("region", { name: "需求画布", exact: true }),
    map = area.locator(".dm-map");
  /** 用无障碍名称准确定位按钮。 */
  const click = (name, scope = area) => scope.getByRole("button", { name, exact: true }).click();
  /** 只定位图内节点，排除讨论里的同名文本。 */
  const tile = (name) => map.getByRole("button", { name, exact: true });
  /** 选择画布工作区内带明确标签的输入框。 */
  const field = (name) => area.getByLabel(name, { exact: true });
  /** 等待渲染层应用指定修订。 */
  const revision = async (r) => {
    await area.locator('.dm-studio[data-revision="' + r + '"]').waitFor();
  };
  /** 只在显式指定的隔离目录保存合成画布截图。 */
  const screen = async (name) => {
    if (process.env.HUB_MAP_SCREENSHOTS)
      await area.screenshot({ path: process.env.HUB_MAP_SCREENSHOTS + "/" + name + ".png", scale: "css" });
  };
  await click("打开需求画布", page);
  await field("需求目标").fill("承诺助手");
  await click("建立画布");
  await revision(1);
  const root = await page.evaluate(async () => (await window.hub.call({ op: "demandIndex" }))[0].id);
  /** 对照引擎状态，避免把临时显示当作提交。 */
  const read = () => page.evaluate((canvas) => window.hub.call({ op: "demandRead", canvas }), root);
  /** 用实际键盘事件核对连续创建和焦点恢复，检测输入法确认以外的 Enter。 */
  async function add(key, text, r) {
    await page.keyboard.press(key);
    const box = field("新节点名称");
    await box.fill(text);
    await box.press("Enter");
    await revision(r);
    await tile(text).waitFor();
  }
  await tile("承诺助手").dblclick();
  await field("节点名称").fill("待取消");
  await field("节点名称").press("Escape");
  assert.equal((await read()).revision, 1);
  await tile("承诺助手").dblclick();
  await field("节点名称").fill("约定助手");
  await field("节点名称").press("Enter");
  await revision(2);
  await add("Tab", "提醒", 3);
  await add("Enter", "补发", 4);
  await add("Enter", "录入", 5);
  await tile("查看详情 · 提醒").click();
  assert.equal(await area.locator(".dm-details").count(), 1);
  await tile("验收 · 提醒").click();
  await field("节点验收").fill("十点仅发一次");
  await field("节点验收").press("Enter");
  await revision(6);
  assert.equal((await read()).nodes[1].check, "十点仅发一次");
  await map.press("Control+z");
  await revision(7);
  await map.press("Control+z");
  await revision(8);
  assert.equal((await read()).nodes.length, 3);
  await map.press("Control+Shift+z");
  await revision(9);
  await click("重做画布编辑");
  await revision(10);
  assert.equal((await read()).nodes[1].check, "十点仅发一次");
  await field("信息密度").selectOption({ label: "标准" });
  assert.equal(await area.locator(".dm-tile-conclusion").count(), 4);
  await area.locator(".dm-tile-conclusion").getByText("验收 · 十点仅发一次").click();
  assert.equal(await field("节点验收").inputValue(), "十点仅发一次");
  await field("节点验收").press("Escape");
  await field("信息密度").selectOption({ label: "详细" });
  assert.equal(await area.locator(".dm-details").count(), 4);
  await field("信息密度").selectOption({ label: "精简" });
  await tile("提醒").click();
  await tile("补发").click({ modifiers: ["Shift"] });
  await area.getByText("已选 2 项", { exact: true }).waitFor();
  await click("核对冲突");
  await area.locator(".dm-targets").waitFor();
  assert.match(await area.locator(".dm-targets").innerText(), /提醒、补发/);
  assert.match(await field("讨论输入").inputValue(), /核对选中节点/);
  await click("清除讨论范围");
  await tile("提醒").click();
  await click("节点批注");
  await field("批注类型").selectOption({ label: "待澄清" });
  await field("就地批注").fill("何时补发？");
  await click("保存批注");
  await revision(11);
  await tile("待澄清 · 提醒").click();
  await click("回应此问题");
  await field("就地批注").fill("首次主动打开时");
  await click("保存批注");
  await revision(12);
  assert.equal((await read()).annotations.at(-1).text, "首次主动打开时");
  await tile("提醒").click({ button: "right" });
  await click("聚焦此分支");
  assert.equal(await map.locator(".dm-tile").count(), 1);
  await click("← 完整画布");
  await tile("约定助手").waitFor();
  await click("清除选择");
  const a = await tile("提醒").boundingBox(),
    b = await tile("补发").boundingBox();
  await page.keyboard.down("Shift");
  await page.mouse.move(a.x - 16, a.y - 6);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width + 12, b.y + b.height + 6, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await area.getByText("已选 2 项", { exact: true }).waitFor();
  await tile("提醒").dragTo(tile("录入"));
  await click("采纳", area.locator(".dm-card"));
  await revision(13);
  const grouped = await read();
  assert(grouped.nodes.slice(1, 3).every((n) => n.parent === grouped.nodes[3].id));
  await tile("录入").click();
  await click("更多节点操作");
  await click("收起所选分支");
  assert.equal(await map.locator(".dm-tile").count(), 2);
  await click("展开全部");
  await resize(1000, 730);
  await page.waitForTimeout(500);
  if (!(await map.isVisible())) await click("返回画布");
  await click("适应画布");
  await screen("窄窗");
  await resize(1536, 960);
  await page.waitForTimeout(500);
  await click("定位当前节点");
  /** 成批生成合成测试数据，不触发模型、网络或正式执行。 */
  const total = await page.evaluate(async (canvas) => {
    let revision = 13;
    for (let batch = 0; batch < 10; batch++) {
      const action = {
        kind: "拆解",
        parent: canvas,
        names: Array.from({ length: 50 }, (_, i) => "场景 " + (batch * 50 + i + 1)),
        chain: false,
      };
      const req = { op: "demandPreview", canvas, requestId: crypto.randomUUID(), revision, action };
      const p = await window.hub.call(req);
      const result = await window.hub.call({ ...req, op: "demandDecide", ticket: p.ticket, accept: true });
      revision = result.revision;
    }
    return revision;
  }, root);
  await revision(total);
  await area.getByText("504 / 504 节点", { exact: true }).waitFor();
  const mounted = await map.locator(".dm-tile").count();
  assert(mounted > 0 && mounted < 80);
  await area.locator(".dm-mini svg").click({ position: { x: 58, y: 70 } });
  await page.waitForFunction(() => {
    const el = document.querySelector(".dm-map");
    return el.scrollTop > el.scrollHeight * 0.55;
  });
  await click("收起缩略图");
  await click("显示缩略图");
  await map.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await tile("场景 500").waitFor();
  await tile("场景 500").click();
  await field("信息密度").selectOption({ label: "详细" });
  await click("定位当前节点");
  await tile("场景 500").waitFor();
  await screen("大图定位");
  await click("适应画布");
  await map.locator("rect[data-locate]").first().waitFor();
  const overflow = await map.evaluate((el) => [
    el.scrollWidth - el.clientWidth,
    el.scrollHeight - el.clientHeight,
  ]);
  assert(
    overflow.every((s) => s <= 2),
    String(overflow),
  );
  await click("定位当前节点");
  await tile("场景 500").waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "PASS 原地编辑、连续新增、三档密度、撤销重做、范围草稿、批注回应、框选拖动、聚焦折叠、窄窗及大图",
    { total: 504, mounted, overflow },
  );
} catch (e) {
  if (page && process.env.HUB_MAP_SCREENSHOTS)
    await page
      .screenshot({ path: process.env.HUB_MAP_SCREENSHOTS + "/失败.png", scale: "css" })
      .catch(() => {});
  throw e;
} finally {
  await app?.close();
  rmSync(desk.profile, { recursive: true, force: true });
}
