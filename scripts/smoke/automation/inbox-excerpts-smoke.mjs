import { strict as assert } from "node:assert";
import {
  mkdirSync,
  rmSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 在桌面实例捕获环境前建立独立 HOME，DWS 只执行本脚本的临时替身，未匹配的调用直接报错。
const home = mkdtempSync(join(tmpdir(), "orbit-dws-test-"));
const original = process.env.HOME;
process.env.HOME = home;
const desktop = desktopTest();
if (original === undefined) delete process.env.HOME;
else process.env.HOME = original;
const bin = join(home, ".local", "bin");
mkdirSync(bin, { recursive: true });
mkdirSync("test-results", { recursive: true });
writeFileSync(
  join(bin, "dws"),
  "#!" +
    process.execPath +
    "\n" +
    `
const args=process.argv.slice(2);
const fs=require("node:fs");
const now=Date.now();
const has=v=>args.includes(v);
fs.appendFileSync(process.env.HOME+"/calls",args.slice(0,3).join(" ")+"\\n");
const output=data=>console.log(JSON.stringify(data));
if(has("auth"))output({success:true,authenticated:true,refresh_token_valid:false,corp_id:"org",user_id:"me",corp_name:"演练组织",user_name:"测试用户",expires_at:new Date(now+3600000).toISOString()});
else if(has("get-self"))output({success:true,result:[{orgEmployeeModel:{corpId:"org",userId:"me",openDingTalkId:"self"}}]});
else if(has("status"))output({subscriptions:[]});
else if(has("consume")){
  console.error("[event] ready");
  const direct=has("user_im_message_receive_o2o_all");
  output({type:args[2],conversation_title:direct?"小林":"评审群",conversation_id:direct?"one":"g",message_id:direct?"1":"2",
    sender:direct?"小林":"小杨",sender_open_dingtalk_id:"other",event_time:now,content:direct?"仅选目标"+"不能转入".repeat(52):"补充验收条件"});
  process.stdin.resume();
}
else if(has("list-all-conversations")||has("list-unread-conversations"))output({success:true,result:{conversations:[]}});
else if(has("+recent-conversations"))output({complete:true,conversations:[{type:"direct",name:"小齐",conversationId:"d"}]});
else if(has("+search-msg"))output({complete:true,messages:has("--at-me")?[]:[{conversationId:"d",messageId:"old",senderId:"another",sender:"小齐",createTime:new Date(now-60000).toISOString(),text:"会议确认时间"}]});
else process.exit(2);
`,
  { mode: 0o700 },
);
let app, page;
const errors = [];
/** 所有准备和断言都使用桌面公开的业务操作。 */
async function call(cmd) {
  return page.evaluate((x) => window.hub.call(x), cmd);
}
/** 通过工作台入口进入收件箱。 */
async function navigate() {
  await page
    .getByText(/^钉钉消息(?: \d+)?$/, { exact: true })
    .first()
    .click();
  await page.getByRole("region", { name: "钉钉消息" }).waitFor();
}
try {
  app = await desktop.launch();
  assert.equal(await app.evaluate(() => process.env.HOME), home);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByText(/^钉钉消息(?: \d+)?$/,{exact:true}).first().waitFor();
  const { id } = await call({
    op: "bindDws",
    profile: "org:me",
    name: "演练账号",
  });
  await call({
    op: "dwsOptions",
    id,
    data: { direct: true, mention: true, notify: false },
  });
  await navigate();
  /** 按可访问名称选择消息操作，防止误点同名片段。 */
  const button = (name) => page.getByRole("button", { name, exact: true });
  /** 用消息摘要定位选择框，不依赖补查前后的行位置。 */
  const check = (name) =>
    page.getByRole("checkbox", { name: new RegExp("^选择消息 " + name) });
  await check("小林").check();
  await check("小杨").check();
  const sheet = page.getByRole("dialog", { name: "建立需求草稿" });
  /** 选择真实预览内一段文字，不把截断后的其余部分带入需求。 */
  async function review() {
    await button("建立需求草稿").click();
    await sheet.getByLabel("需求标题").fill("收件箱演练草稿");
    const text = sheet.getByLabel("消息预览 1");
    await text.focus();
    await text.evaluate((input) => input.setSelectionRange(0, 4));
    await sheet.getByRole("button", { name: "仅保留选区" }).first().click();
    await sheet.getByText("将保存「仅选目标」").waitFor();
    await button("核对摘录").click();
    await button("确认保存摘录").waitFor();
    const copy = await sheet.innerText();
    assert.match(copy, /截断预览/);
    assert.match(copy, /评审群/);
    assert.doesNotMatch(copy, /不能转入/);
    assert(await sheet.evaluate((n) => n.scrollWidth <= n.clientWidth + 1));
  }
  await review();
  await page.screenshot({
    path: "test-results/inbox-confirm.png",
    scale: "css",
  });
  await sheet.getByRole("button", { name: "取消" }).click();
  assert.deepEqual(await call({ op: "demandIndex" }), []);
  await review();
  await button("确认保存摘录").click();
  const doc = page.getByRole("region", { name: "需求文稿" });
  await doc
    .getByText(/原预览可核对/)
    .first()
    .waitFor();
  assert.match(await doc.innerText(), /补充验收条件/);
  const [board] = await call({ op: "demandIndex" });
  assert.equal(board.phase, "草稿");
  assert.equal(board.revision, 1);
  await page.reload();
  await navigate();
  await page.getByText("手动补查历史", { exact: true }).click();
  await button("补查前 30 分钟").click();
  await page.getByText(/已查完 · 新增 1 条/).waitFor();
  await check("小齐").check();
  await button("补充到已有节点").click();
  await page.getByLabel("目标需求").selectOption(board.id);
  await page.getByLabel("目标节点").waitFor();
  await button("核对摘录").click();
  await button("确认保存摘录").click();
  await doc.getByText("会议确认时间", { exact: true }).waitFor();
  const latest = await call({ op: "demandDocument", canvas: board.id });
  assert.equal(latest.annotations.length, 2);
  assert.doesNotMatch(JSON.stringify(latest), /不能转入/);
  await page.screenshot({
    path: "test-results/inbox-document.png",
    scale: "css",
  });
  assert.doesNotMatch(readFileSync(join(home, "calls"), "utf8"), /send|reply/);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 临时 DWS、原文选区、双消息、取消、保存、文稿跳转、手动静默补查及追加批注",
  );
} catch (e) {
  if (page) console.error((await page.locator("body").innerText()).slice(-750));
  throw e;
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
