import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 仅在临时用户目录准备样本，原生选择器使用替身，不接触个人目录和真实模型。
const desktop = desktopTest();
const first = join(desktop.profile, "前端");
const second = join(desktop.profile, "项目资料");
const moved = join(desktop.profile, "文档");
const requests = [],
  errors = [];
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  const suggesting = JSON.parse(data).messages[0].content.includes("代用户");
  if (!suggesting) requests.push(data);
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        {
          message: { content: suggesting ? "接下来呢？" : "回环完成" },
          finish_reason: "stop",
        },
      ],
    }),
  );
});
let app, page;
/** 每次重启复用同一临时数据库，验证绑定持久性。 */
async function launch() {
  app = await desktop.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.message));
  await button("对话").waitFor();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
}
/** 按可访问名称定位操作，避开同页其他按钮。 */
function button(name) {
  return page.getByRole("button", { name, exact: true });
}
/** 仅替换测试进程的原生目录选择，不替换业务桥、存储或文件读写。 */
async function choose(paths, single = false) {
  await app.evaluate(
    ({ dialog }, { paths, single }) => {
      dialog.showOpenDialog = async (_win, opts) => {
        if (
          !opts.properties.includes("openDirectory") ||
          opts.properties.includes("multiSelections") === single
        )
          throw Error("选择类型不符");
        return { canceled: !paths.length, filePaths: paths };
      };
    },
    { paths, single },
  );
}
/** 核对窄窗可见区，保留合成样本的实际界面供目视检查。 */
async function capture(selector, name) {
  const area = page.locator(selector);
  await area.waitFor();
  assert(await area.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await area.screenshot({
    path: "test-results/project-" + name + ".png",
    animations: "disabled",
  });
}
try {
  mkdirSync("test-results", { recursive: true });
  mkdirSync(join(first, "src"), { recursive: true });
  mkdirSync(second);
  const file = join(first, "src", "guide.ts");
  writeFileSync(file, "开头\r\n保留内容\r\n结尾");
  writeFileSync(join(second, "guide.ts"), "不应发送");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await launch();
  await page.evaluate(async (port) => {
    await window.hub.call({ op: "pref", data: { mode: 1, alerts: false } });
    await window.hub.call({
      op: "chatSaveProvider",
      data: {
        name: "本机测试",
        enabled: true,
        protocol: "chat",
        models: ["demo"],
        host: "http://127.0.0.1:" + port + "/v1",
      },
    });
  }, server.address().port);
  await button("对话").click();
  await button("新建项目").click();
  const name = page.getByRole("textbox", { name: "项目名称" });
  await name.waitFor();
  assert(await button("创建项目").isDisabled());
  assert(await name.evaluate((el) => el === document.activeElement));
  await capture(".modal", "create");
  await choose([]);
  await button("添加").click();
  await page.waitForFunction(
    () => !document.querySelector(".project-add button").disabled,
  );
  assert.equal(await name.inputValue(), "");
  await choose([first, second]);
  await button("添加").click();
  await button("移除 前端").waitFor();
  assert.equal(await name.inputValue(), "前端");
  await button("添加文件夹").click();
  await page.getByText("已跳过重复的文件夹").waitFor();
  assert.equal(await page.locator(".project-roots li").count(), 2);
  await button("取消").click();
  assert.equal(
    (await page.evaluate(() => window.hub.call({ op: "chatFolders" }))).length,
    0,
  );
  await button("新建项目").click();
  await name.fill("供价反馈");
  await button("添加").click();
  await button("移除 项目资料").waitFor();
  assert.equal(
    await button("创建项目").evaluate((el) => getComputedStyle(el).color),
    "rgb(255, 255, 255)",
  );
  await capture(".modal", "sources");
  await button("创建项目").click();
  await page.getByText("在 供价反馈 中开始对话").waitFor();
  await button("管理项目 供价反馈").click();
  await button("管理源文件夹").click();
  await button("移除 前端").waitFor();
  await button("取消").click();
  await app.close();
  await launch();
  await button("对话").click();
  await button("在 供价反馈 中新建对话").click();
  const editor = page.getByLabel("输入消息", { exact: true });
  await editor.fill("对照@guide.ts");
  await page.getByRole("option", { name: /^项目文件/ }).click();
  const matches = page.getByRole("listbox", { name: "项目文件列表" });
  await matches.getByRole("option", { name: /项目资料/ }).waitFor();
  assert.equal(await matches.getByRole("option").count(), 2);
  await capture(".modal", "files");
  await page.getByRole("combobox", { name: "搜索项目文件" }).fill("src/guide");
  await matches.getByRole("option", { name: /前端/ }).click();
  const preview = page.getByLabel("引用正文");
  await preview.waitFor();
  assert.equal(await preview.inputValue(), "开头\n保留内容\n结尾");
  await preview.focus();
  await preview.evaluate((input) => input.setSelectionRange(3, 7));
  await preview.press("Shift");
  await button("引用选中片段").click();
  assert.equal(requests.length, 0);
  writeFileSync(file, "预览后的版本");
  await button("发送消息").click();
  await page.getByText("回环完成", { exact: true }).waitFor();
  assert.equal(requests.length, 1);
  assert.match(requests[0], /保留内容/);
  assert.doesNotMatch(
    requests[0],
    /预览后的版本|开头|结尾|不应发送|项目资料|folderId/,
  );
  assert(!requests[0].includes(desktop.profile));
  renameSync(second, moved);
  await page.evaluate(() => window.hub.call({ op: "pref", data: { mode: 2 } }));
  await button("设置").click();
  await button("资源管理").click();
  await page.locator(".project-resource-head").getByText("1 个不可用", { exact: true }).waitFor();
  await capture(".settings-panel", "resources");
  const search = page.getByLabel("搜索项目或文件夹");
  await search.fill("无匹配");
  await page.getByText("未找到匹配的项目").waitFor();
  await search.fill("不可用");
  await button("管理源文件夹 供价反馈").click();
  await choose([moved], true);
  await button("重新绑定 项目资料").waitFor();
  await capture(".modal", "edit");
  await button("重新绑定 项目资料").click();
  await button("移除 文档").waitFor();
  await button("移除 前端").click();
  await button("保存更改").click();
  await page.getByText("1 个绑定", { exact: true }).waitFor();
  const [project] = await page.evaluate(() =>
    window.hub.call({ op: "chatFolders" }),
  );
  assert.equal(project.folders.length, 1);
  assert(project.folders[0].available && project.folders[0].path === moved);
  assert.equal(readFileSync(file, "utf8"), "预览后的版本");
  await button("数据与迁移").click();
  await capture(".settings-panel", "data");
  await button("查看资产清单").click();
  await page.getByText("项目源文件夹绑定 · 1", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await button("对话").click();
  await button("管理项目 供价反馈").click();
  await button("删除项目").click();
  await button("确认删除").click();
  await button("管理项目 供价反馈").waitFor({ state: "detached" });
  const list = await page.evaluate(() => window.hub.call({ op: "chatList" }));
  assert.equal(list.projects.length, 0);
  assert.equal(list.threads.length, 1);
  assert.equal(list.threads[0].projectId, undefined);
  assert.equal(readFileSync(join(moved, "guide.ts"), "utf8"), "不应发送");
  await button("新建项目").click();
  const plain = page.getByRole("textbox", { name: "项目名称" });
  await plain.fill("仅分组");
  await plain.press("Enter");
  await page.getByText("在 仅分组 中开始对话").waitFor();
  const [simple] = await page.evaluate(() =>
    window.hub.call({ op: "chatFolders" }),
  );
  assert.deepEqual(simple.folders, []);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 创建与取消、多选去重、重启、同名文件、预览选段、回环发送、目录失效与重绑、解绑、资产与删除保留",
  );
} finally {
  await app?.close();
  server.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
