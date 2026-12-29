import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";
import { desktopTest } from "../../desktop-test.mjs";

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
  /** 测量屏幕实际变换，不能把节点已挂载当作已进入可见区域。 */
  const scene = () => map.locator(".orbit-tree").boundingBox();
  /** 允许高分屏和鼠标位置造成不足一个像素的舍入差。 */
  const near = (actual, expected) => assert(Math.abs(actual - expected) < 1, actual + " ≠ " + expected);
  /** 小图无溢出时也能拖动，松手后记录的负坐标可以跨清单切换恢复。 */
  async function checkViewport() {
    const frame = await map.boundingBox(),
      start = await scene();
    await page.mouse.move(frame.x + 36, frame.y + 65);
    await page.mouse.down();
    await page.mouse.move(frame.x + 156, frame.y + 155, { steps: 10 });
    await page.mouse.up();
    const moved = await scene();
    near(moved.x, start.x + 120);
    near(moved.y, start.y + 90);
    await page.waitForFunction(async (canvas) => {
      const { position } = await window.hub.call({ op: "demandRead", canvas });
      return position.x === -120 && position.y === -90;
    }, root);
    const nav = area.locator(".orbit-actions");
    await click("清单", nav);
    await click("画布", nav);
    await map.locator(".orbit-tree").waitFor();
    near((await scene()).x, moved.x);
    near((await scene()).y, moved.y);
    await page.mouse.move(frame.x + 36, frame.y + 65);
    await page.mouse.wheel(170, 130);
    await page.waitForFunction(
      (x) => document.querySelector(".orbit-tree").getBoundingClientRect().x < x,
      start.x,
    );
    const shifted = await scene();
    near(shifted.x, moved.x - 170);
    near(shifted.y, moved.y - 130);
    // 在远离视口中心的固定点缩放，指针下的图坐标应保持不动。
    const x = Math.round(shifted.x + 16),
      y = Math.round(shifted.y + 10);
    await page.mouse.move(x, y);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -60);
    await page.keyboard.up("Control");
    await page.waitForFunction(
      (w) => document.querySelector(".orbit-tree").getBoundingClientRect().width > w + 1,
      shifted.width,
    );
    const scaled = await scene();
    near(scaled.x, x - (x - shifted.x) * scaled.width / shifted.width);
    near(scaled.y, y - (y - shifted.y) * scaled.height / shifted.height);
    await click("清单", nav);
    await click("画布", nav);
    near((await scene()).width, scaled.width);
    await map.press("Control+0");
    await page.mouse.move(frame.x + 36, frame.y + 65);
    await page.keyboard.down("Shift");
    await page.mouse.wheel(0, -1800);
    await page.keyboard.up("Shift");
    await page.waitForFunction(() => document.querySelector(".orbit-tree").getBoundingClientRect().left > innerWidth);
    await map.press("F2");
    const editor = await field("节点名称").boundingBox();
    assert(editor.x > frame.x && editor.x + editor.width < frame.x + frame.width);
    await field("节点名称").press("Escape");
    await click("定位当前节点");
    near((await scene()).x, start.x);
    near((await scene()).y, start.y);
  }
  await checkViewport();
  /** 用实际键盘事件核对连续创建和焦点恢复，检测输入法确认以外的 Enter。 */
  async function add(key, text, r) {
    await page.keyboard.press(key);
    const box = field("新节点名称");
    await box.fill(text);
    await box.press("Enter");
    await revision(r);
    await tile(text).waitFor();
  }
  const form = area.locator(".dm-in-place");
  /** 单击正文只选中对应节点。真正双击后才可修改指定字段。 */
  async function editField(target, name, node) {
    await target.click();
    assert.equal(await form.count(), 0);
    assert.equal(await tile(node).getAttribute("aria-pressed"), "true");
    await target.dblclick();
    await form.getByRole("textbox", { name: "节点" + name, exact: true }).waitFor();
    const bounds = await map.boundingBox(),
      box = await form.boundingBox(),
      cancel = await form.getByRole("button", { name: "取消" }).boundingBox(),
      save = await form.getByRole("button", { name: "保存" }).boundingBox();
    near(cancel.y, save.y);
    assert(cancel.x + cancel.width < save.x);
    assert(box.x >= bounds.x && box.y >= bounds.y);
    assert(box.x + box.width <= bounds.x + bounds.width && box.y + box.height <= bounds.y + bounds.height);
    assert(await form.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
  }
  await editField(tile("承诺助手"), "名称", "承诺助手");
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
  for (const key of ["目标", "范围", "交付"]) {
    await editField(tile(key + " · 提醒"), key, "提醒");
    if (key === "交付") {
      await field("节点交付").fill("可启动的基础服务、公共模块及健康检查接口。");
      await screen("交付编辑");
    }
    await click("取消", form);
  }
  assert.equal((await read()).revision, 5);
  await editField(tile("验收 · 提醒"), "验收", "提醒");
  await field("节点验收").fill("十点仅发一次");
  await click("保存", form);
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
  const summary = map
    .locator(".dm-tile")
    .filter({ has: page.getByRole("button", { name: "提醒", exact: true }) })
    .locator(".dm-tile-conclusion");
  await editField(summary.locator("button").first(), "目标", "提醒");
  await field("节点目标").press("Escape");
  await editField(summary.getByText("验收 · 十点仅发一次"), "验收", "提醒");
  assert.equal(await field("节点验收").inputValue(), "十点仅发一次");
  await field("节点验收").press("Escape");
  await field("信息密度").selectOption({ label: "详细" });
  assert.equal(await area.locator(".dm-details").count(), 4);
  await tile("范围 · 提醒").click();
  await tile("交付 · 补发").click({ modifiers: ["Shift"] });
  await area.getByText("已选 2 项", { exact: true }).waitFor();
  assert.equal(await form.count(), 0);
  await click("清除选择");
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
  await click("放大");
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
  await map.press("Control+0");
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
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await click("缩小");
  await click("缩小");
  await editField(tile("录入"), "名称", "录入");
  near((await form.boundingBox()).width, 332);
  await screen("窄窗编辑");
  await click("取消", form);
  await map.press("Control+0");
  await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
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
  const mini = area.locator(".dm-mini svg");
  await mini.click({ position: { x: 58, y: 70 } });
  const frame = await map.boundingBox(),
    focused = await scene();
  // 鼠标事件按整像素派发，换回缩略图坐标核对点击点，避免在 500 行大图上放大取整误差。
  near((frame.y + frame.height / 2 - focused.y) * 110 / focused.height, 70);
  near((frame.x + frame.width / 2 - focused.x) * 128 / focused.width, 58);
  assert.deepEqual(
    await map.evaluate((el) => {
      el.scrollTo(800, 800);
      const css = getComputedStyle(el);
      return [css.overflowX, css.overflowY, el.scrollLeft, el.scrollTop];
    }),
    ["clip", "clip", 0, 0],
  );
  const tools = area.locator(".orbit-actions");
  await click("清单", tools);
  await map.evaluate((el) => el.scrollTo(0, 600));
  await page.waitForFunction(() => document.querySelector(".dm-list").scrollTop === 600);
  await click("画布", tools);
  near((await scene()).y, focused.y);
  await click("清单", tools);
  assert.equal(await map.evaluate((el) => el.scrollTop), 600);
  await click("画布", tools);
  await click("收起缩略图");
  await click("显示缩略图");
  const thumb = await mini.boundingBox();
  await page.mouse.click(thumb.x + thumb.width / 2, Math.ceil(thumb.y + thumb.height) - 1);
  await tile("场景 500").waitFor();
  await tile("场景 500").click();
  await field("信息密度").selectOption({ label: "详细" });
  await click("定位当前节点");
  await tile("场景 500").waitFor();
  await screen("大图定位");
  await click("适应画布");
  await map.locator("rect[data-locate]").first().waitFor();
  const overflow = await map.evaluate((el) => {
    const viewport = el.getBoundingClientRect(),
      tree = el.querySelector(".orbit-tree").getBoundingClientRect();
    return [
      Math.max(0, viewport.left - tree.left, tree.right - viewport.right),
      Math.max(0, viewport.top - tree.top, tree.bottom - viewport.bottom),
    ];
  });
  assert(
    overflow.every((s) => s <= 2),
    String(overflow),
  );
  await click("定位当前节点");
  await tile("场景 500").waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "PASS 自由平移、滚轮缩放、位置恢复、原地编辑、连续新增、三档密度、撤销重做、范围草稿、批注回应、框选拖动、聚焦折叠、窄窗及大图",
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
