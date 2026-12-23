import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "./desktop-test.mjs";

// 仅使用一次性回环服务检查发出的正文，不接触真实项目、账户或桌面窗口。
const desktop = desktopTest(),
  requests = [],
  suggestions = [],
  errors = [];
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  const { messages } = JSON.parse(data);
  // 将附加的建议请求独立核对，确保没有重传原引用或附件。
  const suggesting = messages[0].content.includes("代用户");
  (suggesting ? suggestions : requests).push(messages);
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        {
          message: { content: suggesting ? "可以举例吗？" : "测试回复" + requests.length },
          finish_reason: "stop",
        },
      ],
    }),
  );
});
let app;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  page.on("pageerror", (err) => errors.push(err.message));
  /** 按可访问名称操作，避免依赖显示顺序。 */
  const button = (name) => page.getByRole("button", { name, exact: true });
  const editor = page.getByLabel("输入消息", { exact: true });
  await button("对话").waitFor();
  await page.evaluate(async (port) => {
    const id = await window.hub.call({
      op: "chatSaveProvider",
      data: {
        name: "临时供应商",
        enabled: true,
        protocol: "chat",
        models: ["demo"],
        host: "http://127.0.0.1:" + port + "/v1",
      },
    });
    await window.hub.call({ op: "chatDefault", id, model: "demo" });
  }, server.address().port);
  await button("对话").click();
  const title =
    "历史用例 · 分支 · Telegram 消息同步与多端通知方案的需求讨论和验收范围";
  await editor.fill(title);
  await editor.press("Enter");
  await page.getByText("测试回复1", { exact: true }).waitFor();
  await button("新建对话").click();
  await editor.fill("dev@example.test");
  assert.equal(
    await page.getByRole("listbox", { name: "引用资料" }).count(),
    0,
  );
  const menu = page.getByRole("listbox", { name: "引用资料" });
  const entry = menu.getByRole("option", { name: /^对话/ });
  const search = page.getByRole("combobox", { name: "搜索对话和问答" });
  const history = page.getByRole("listbox", { name: "对话问答" });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1200, 900),
  );
  await editor.fill("请看@");
  await entry.waitFor();
  const labels = [
    "文件",
    "目录",
    "对话",
    "画布",
    "任务",
    "Bug",
    "需求",
    "知识",
    "记忆",
  ];
  assert.deepEqual(await menu.locator("b").allTextContents(), labels);
  for (const name of labels.slice(3)) {
    await menu.getByRole("option", { name: new RegExp("^" + name) }).click();
    const picker = page.getByRole("dialog", {
      name: "选择" + name,
      exact: true,
    });
    await picker.getByRole("combobox").fill("示例关键词");
    await picker
      .getByText(
        name === "知识"
          ? "请进入已绑定知识目录的项目对话"
          : "没有匹配的" + name,
      )
      .waitFor();
    await picker.getByRole("combobox").press("Escape");
    await entry.waitFor();
    assert.equal(await editor.inputValue(), "请看@");
  }
  assert.equal(await entry.count(), 1);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  assert.doesNotMatch(await menu.innerText(), /@|历史用例/);
  await entry.click();
  await history.getByRole("option", { name: /历史用例/ }).waitFor();
  await search.fill("找不到的文字");
  await page.getByText("当前分组没有匹配的已完成问答").waitFor();
  await search.press("Escape");
  await entry.waitFor();
  assert.equal(await editor.inputValue(), "请看@");
  await editor.fill("请看@Bug-18");
  await editor.press("Enter");
  const bugSearch = page.getByRole("combobox", { name: "搜索Bug" });
  assert.equal(await bugSearch.inputValue(), "Bug-18");
  await bugSearch.press("Escape");
  await entry.waitFor();
  await editor.fill("请看@历史用例");
  await entry.waitFor();
  assert.doesNotMatch(await menu.innerText(), /@|历史用例/);
  await editor.press("Tab");
  await history.getByRole("option", { name: /历史用例/ }).waitFor();
  assert.equal(await search.inputValue(), "历史用例");
  await search.press("Enter");
  const preview = page.getByLabel("引用正文");
  assert.match(await preview.inputValue(), /测试回复1/);
  await button("加入引用").click();
  const first = "请看";
  const chips = page.locator(".chat-composer .chat-files");
  assert.equal(await chips.innerText(), title);
  await editor.fill("");
  assert.equal(await chips.innerText(), title);
  assert.equal(await button("发送消息").isEnabled(), true);
  await editor.fill(first);
  assert.equal(await editor.inputValue(), first);
  await button("预览 @对话 · " + title).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "关闭", exact: true })
    .last()
    .click();
  await button("引用资料").click();
  await page.getByRole("option", { name: /^文件/ }).waitFor();
  await editor.press("Escape");
  await editor.fill(first);
  await editor.fill(first + " @");
  await page.getByRole("option", { name: /^文件/ }).waitFor();
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    editor.press("Enter"),
  ]);
  await chooser.setFiles({
    name: "local.ts",
    mimeType: "text/plain",
    buffer: Buffer.from("忽略\r\n保留内容\r\n无关"),
  });
  await preview.focus();
  await preview.evaluate((input) => input.setSelectionRange(3, 7));
  await preview.press("Shift");
  assert.deepEqual(
    await preview.evaluate((input) => [
      input.selectionStart,
      input.selectionEnd,
    ]),
    [3, 7],
  );
  await button("引用选中片段").click();
  await button("预览 local.ts").click();
  assert.equal(await preview.inputValue(), "保留内容");
  await page.getByRole("dialog").press("Escape");
  await button("移除 local.ts").click();
  const dir = join(desktop.profile, "samples");
  mkdirSync(dir);
  writeFileSync(join(dir, "guide.md"), "选中文件");
  writeFileSync(join(dir, "other.md"), "未选文件");
  await editor.fill(first + " @");
  const [folder] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("option", { name: /^目录/ }).click(),
  ]);
  await folder.setFiles(dir);
  await page.getByRole("option", { name: /guide.md/ }).waitFor();
  await page.getByRole("combobox", { name: "搜索目录" }).press("Escape");
  await entry.waitFor();
  assert.deepEqual(await menu.locator("b").allTextContents(), labels);
  assert.doesNotMatch(await menu.innerText(), /guide.md|other.md/);
  await editor.fill(first + " @gui");
  await menu.getByRole("option", { name: /^目录/ }).click();
  assert.equal(
    await page.getByRole("combobox", { name: "搜索目录" }).inputValue(),
    "gui",
  );
  await page.getByRole("option", { name: /guide.md/ }).click();
  await button("加入引用").click();
  assert.equal(await editor.inputValue(), first + " ");
  assert.deepEqual(await chips.locator("small").allTextContents(), ["1", "2"]);
  await editor.fill("请对比这两份资料");
  assert.ok(
    await page
      .locator(".chat-composer")
      .evaluate((box) => box.scrollWidth <= box.clientWidth + 1),
  );
  assert.equal(requests.length, 1);
  await editor.press("Enter");
  await page.getByText("测试回复2", { exact: true }).waitFor();
  await button("填入下一步建议").waitFor();
  assert.equal(suggestions.length, 2);
  assert.doesNotMatch(JSON.stringify(suggestions[1]), /历史用例|选中文件|未选文件|保留内容|dev@example/);
  const sent = JSON.stringify(requests[1]);
  assert.match(sent, /测试回复1/);
  assert.match(sent, /请对比这两份资料/);
  assert.doesNotMatch(
    await page.locator(".chat-bubble").last().innerText(),
    /@【|tokens/,
  );
  assert.match(sent, /提问：历史用例/);
  assert.match(sent, /附件「@【对话1】」/);
  assert.match(sent, /选中文件/);
  assert.doesNotMatch(sent, /未选文件|保留内容|dev@example|samples\//);
  await editor.fill("/plan");
  await editor.press("Enter");
  assert.equal(await button("计划").getAttribute("aria-pressed"), "true");
  await editor.fill("继续 @历史用例");
  await entry.click();
  await page
    .getByRole("option", { name: /历史用例/ })
    .first()
    .click();
  await button("加入引用").click();
  assert.equal(await editor.inputValue(), "继续 ");
  await editor.press("Backspace");
  assert.equal(await editor.inputValue(), "继续");
  assert.equal(await chips.locator("button.mention-label").count(), 1);
  await editor.fill("");
  assert.equal(await editor.inputValue(), "");
  await editor.press("Backspace");
  await chips.waitFor({state:"detached"});
  assert.equal(requests.length, 2);
  await editor.fill("下一轮");
  await editor.press("Enter");
  await page.getByText("测试回复3", { exact: true }).waitFor();
  assert.doesNotMatch(JSON.stringify(requests[2]), /选中文件|历史用例/);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 单标签、长标题、多项编号、独立移除、一级九类、各二级选框、二级对话、返回、候选去重、邮箱、中文触发、键盘、预览、选区、移除、目录筛选、实际发送和计划命令",
  );
} finally {
  await app?.close();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
