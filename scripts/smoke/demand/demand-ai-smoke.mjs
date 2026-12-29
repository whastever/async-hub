import assert from "node:assert/strict";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { desktopTest } from "../../desktop-test.mjs";

const desktop = desktopTest();
const errors = [], requests = [];
// 固定输出顺序，刻意让过去能命中快捷操作的措辞得到澄清问题。
const responses = [
  { changes: [{ op: "add", parent: 0, name: "站内提醒" }, { op: "add", parent: 0, name: "邮件" }] },
  { changes: [{ op: "edit", node: 2, name: "邮件摘要" }] },
  "你是想调整提醒还是邮件？",
  "仅供讨论的方案",
  { changes: [{ op: "delete", node: 2 }] },
  { task: 1 },
  { changes: [{ op: "add", parent: 1, name: "角标" }] },
  {answer:"保留站内角标，核对显示规则。",changes:[
    {op:"edit",node:2,goal:"提示未读",check:"清空后隐藏",delivery:"数字角标"},
    {op:"add",parent:1,name:"声音提示"}],
    reason:"减少打扰",questions:[{node:2,text:"批量已读也隐藏吗？"}]},
  {answer:"还需要检查零条消息。", changes:[{op:"edit",node:2,scope:"仅站内"}]},

];
let release;
const complete = new Promise(resolve => { release = resolve; });
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  const { messages } = JSON.parse(data);
  const i = requests.push(messages) - 1;
  const canvas = messages[0].content.split("本轮 canvas 值为 ")[1]?.split("。")[0];
  const response = responses[i];
  const text = typeof response === "string" ? response : JSON.stringify({ canvas, ...response });
  res.setHeader("Content-Type", "text/event-stream");
  /** 通过真实流式适配器喂入半帧，确认未结束时没有改图或暴露操作数据。 */
  function frame(content, finish_reason = null) {
    res.write("data: " + JSON.stringify({ model: "gpt-4o", choices: [{ delta: {content}, finish_reason }] }) + "\n\n");
  }
  if (!i) {
    frame(text.slice(0, -3));
    await complete;
    frame(text.slice(-3), "stop");
  } else frame(text, "stop");
  res.end("data: [DONE]\n\n");
});
let app;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(7000);
  page.on("pageerror", e => errors.push(e.message));
  /** 只在指定界面点击精确命名的操作。 */
  const click = (name, scope = page) => scope.getByRole("button", {name, exact:true}).first().click();
  await page.getByRole("button", {name:"对话", exact:true}).waitFor();
  const canvas = await page.evaluate(async port => {
    const { call } = window.hub;
    const id = await call({ op: "chatSaveProvider", data: {
      name: "本机画布测试", enabled: true, protocol: "chat", models: ["gpt-4o"],
      host: "http://127.0.0.1:" + port,
    } });
    await call({op:"chatDefault",id,model:"gpt-4o"});
    const request = { canvas: crypto.randomUUID(), revision: 0, requestId: crypto.randomUUID(),
      action: {kind:"新建", goal:"提醒渠道", scope:"仅限合成测试"} };
    const {ticket} = await call({...request,op:"demandPreview"});
    await call({...request,op:"demandDecide",ticket,accept:true});
    return request.canvas;
  }, server.address().port);
  /** 直接回读临时数据库的当前画布，避免只判断界面回显。 */
  const read = () => page.evaluate(canvas => window.hub.call({ op:"demandRead", canvas }), canvas);
  const editor = page.getByLabel("输入消息", {exact:true});
  const region = page.getByRole("region", {name:"需求画布", exact:true});
  const input = region.getByLabel("讨论输入");
  const log = region.locator(".dm-log");
  /** 通过普通对话真实的引用选择器选中唯一目标，只有显式按钮能投递。 */
  async function target(category, title, text) {
    await editor.fill(text + "@");
    await page.getByRole("listbox", {name:"引用资料"}).getByRole("option", {name:new RegExp("^" + category)}).click();
    const picker = page.getByRole("dialog", {name:"选择" + category, exact:true});
    await picker.getByRole("option").filter({hasText:title}).click();
    await click("加入引用");
    await click("发送到画布");
    await region.waitFor();
  }
  /** 连续追问走真实回车入口，沿用当前讨论的上下文。 */
  async function send(text) {
    await input.fill(text);
    await input.press("Enter");
  }
  await click("对话");
  await target("画布", "提醒渠道", "先给我们留两个渠道吧，一个站内一个邮件");
  try {
    await log.locator(".dm-stream").waitFor();
    await page.waitForFunction(async canvas => (await window.hub.call({op:"demandRead", canvas})).pending.length === 1, canvas);
    await page.waitForTimeout(400);
    assert.equal((await read()).nodes.length, 1);
    assert.doesNotMatch(await log.innerText(), /"canvas"|changes/);
  } finally { release(); }
  await region.locator(".dm-map [aria-label='邮件']").waitFor();
  assert.equal((await read()).nodes.length, 3);
  assert.equal(requests.length, 1);
  await send("第二个叫邮件摘要更好，换一下");
  await region.locator(".dm-map [aria-label='邮件摘要']").waitFor();
  assert.match(requests[1][1].content, /一个站内一个邮件/);
  await click("撤销",region);
  await region.locator(".dm-map [aria-label='邮件']").waitFor();
  await send("拆成空状态和筛选");
  await log.getByText("你是想调整提醒还是邮件？", {exact:true}).waitFor();
  assert.equal((await read()).nodes.length, 3);
  await input.fill("想改提醒，先聊聊");
  await click("更多操作",region);
  await click("本轮只讨论",region);
  await log.getByText("仅供讨论的方案", {exact:true}).waitFor();
  assert.doesNotMatch(requests[3][0].content, /本轮 canvas/);
  await send("邮件这条先去掉");
  await click("图上预演", region);
  await region.locator('.dm-tile[data-op="删除"]').waitFor();
  await click("排除此项",region);
  assert(await region.getByRole("button",{name:"预览所选",exact:true}).isDisabled());
  await click("选回此项",region);
  await click("预览所选",region);
  assert.equal((await read()).nodes.length, 3);
  await click("采纳", region);
  await region.locator(".dm-map [aria-label='邮件']").waitFor({state:"detached"});
  assert.equal((await read()).nodes.length, 2);
  await send("剩下的这项请开始做");
  await click("查看任务并确认",region);
  await region.locator(".dm-inspector").waitFor();
  assert.equal((await read()).work?.attempts.length ?? 0, 0);
  await click("关闭",region);
  await click("移除 @画布 · 提醒渠道");
  await target("任务", "站内提醒", "还漏了角标，把它挂这里");
  await region.locator(".dm-map [aria-label='角标']").waitFor();
  const board = await read();
  assert.equal(board.nodes[2].parent, board.nodes[1].id);
  assert.equal(board.rooms[1].turns.length, 1);
  await send("只需要站内角标，减少打扰");
  const suggestions = region.locator(".dm-suggestions");
  await suggestions.locator("summary").first().click();
  assert.match(await log.innerText(), /批量已读也隐藏吗/);
  assert.equal((await read()).nodes[2].check, "");
  await click("图上预演",suggestions);
  await region.locator('.dm-tile[data-op="新增"]').waitFor();
  await region.locator('.dm-tile[data-op="调整"]').waitFor();
  await region.getByLabel("建议交付").fill("仅未读时显示数字角标");
  assert.equal((await read()).nodes[2].delivery,"");
  await suggestions.locator("label").filter({hasText:"新增 · 声音提示"}).click();
  await region.locator('.dm-tile[data-op="新增"][data-skipped="true"]').waitFor();
  const ownership=suggestions.getByLabel("问题归属 · 批量已读也隐藏吗？");
  assert.equal(await ownership.inputValue(),board.nodes[2].id);
  await ownership.selectOption(board.nodes[1].id);
  await suggestions.getByText("将本轮我的原话记为决定").click();
  assert.equal(await suggestions.getByLabel("决定依据").inputValue(),"减少打扰");
  await click("预览画布变更",suggestions);
  await click("采纳",region.locator(".dm-card"));
  await suggestions.waitFor({state:"detached"});
  const confirmed=await read();
  assert.equal(confirmed.nodes.length,3);
  assert.equal(confirmed.nodes[2].check,"清空后隐藏");
  assert.equal(confirmed.nodes[2].delivery,"仅未读时显示数字角标");
  assert.equal(confirmed.annotations.at(-1).node,board.nodes[1].id);
  assert.equal(confirmed.marks.at(-1).reason,"减少打扰");
  await region.getByRole("button",{name:/^AI 核对/}).click();
  await suggestions.waitFor();
  assert.match(requests.at(-1)[1].content,/清空后隐藏/);
  assert.equal(await suggestions.getByText("将本轮我的原话记为决定").count(),0);
  await click("预览画布变更",suggestions);
  await click("拒绝",region.locator(".dm-card"));
  assert.equal((await read()).nodes[2].scope,"");
  assert.equal(requests.length, responses.length);
  assert.deepEqual(errors, []);
  console.log("PASS 普通对话指定画布与子任务、分片隔离、追问改名、撤销、澄清、只讨论、确认删除、任务定位、选择采纳、决定依据和完整性核对");
} finally {
  release();
  await app?.close();
  server.closeAllConnections();
  server.close();
  rmSync(desktop.profile, {recursive:true, force:true});
}
