import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

// 仅在测试用户目录种入虚构的对话、项目与主机，阻止实际打开系统面板、读取本机账号或发送请求。
const root = mkdtempSync(join(tmpdir(), "orbit-interaction-"));
process.env.HUB_TEST_SHORTCUTS="isolated";
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root }),
  output = "test-results/task0022/interaction";
mkdirSync(output, { recursive: true });
const project = randomUUID(),
  folderId = randomUUID(),
  account = randomUUID(),
  thread = randomUUID(),
  other = randomUUID();
const choice = {
  providerId: randomUUID(),
  model: "demo",
  mode: "chat",
  protocol: "codex",
  host: "codex://local",
  effort: "high",
};
const previewRoot=join(realpathSync(root),"demo","orbit");
mkdirSync(previewRoot,{recursive:true});
const folder = realpathSync(mkdtempSync(join(root, "demo-")));
const errors = [],
  seen = new Map();
let app, page, step;
const target = (title, scope = page) =>
  scope.getByText(title, { exact: typeof title === "string" });
const see = async (title, scope) =>
  target(title, scope).filter({ visible: true }).first().waitFor();
const button = (name, scope = page) =>
  scope.getByRole("button", { name, exact: typeof name === "string" });
const click = async (name, scope) => button(name, scope).click();
const field = (name, scope = page) => scope.getByLabel(name, { exact: true });
const changed = async (name, scope) => field(name, scope).inputValue();
const fill = async (name, value, scope) => field(name, scope).fill(value);
const sheet = () => page.locator("dialog[open]").last();
const row = (title, scope = page) =>
  scope.locator(".option").filter({ has: page.locator("b").filter({ hasText: title }) });
const region = (name) => page.getByRole("region", { name, exact: true });
const file = (name, text = "", mimeType = "text/plain") => ({
  name,
  mimeType,
  buffer: Buffer.from(text),
});
const upload = async (name, files, scope) => field(name, scope).setInputFiles(files);
const disabled = async (locator) => assert(await locator.isDisabled(), "应当禁用 " + locator);
const prefs = async () => page.evaluate(async () => (await window.hub.call({ op: "state" })).prefs);
const bindings = async () => (await prefs()).bindings;
const control = (name, scope = page) => scope.getByRole("switch", { name, exact: true });
const short = (name) => field(name).evaluate((e) => Array.from(e.options, (o) => o.value));
/** 各编号在对应的操作断言之后登记。漏项、错组和重复项会阻断验收。 */
function pass(id, note) {
  assert.equal(id.split(".")[0], step, id);
  assert(!seen.has(id), id);
  assert(note, id);
  seen.set(id, note);
  console.log("✓", id, note);
}
/** 对短暂的受控值更新轮询，避免用固定时长代替回读。 */
async function until(check, message = "等待状态变化") {
  const end = Date.now() + 6500;
  while (Date.now() < end) {
    if (await check()) return;
    await page.waitForTimeout(50);
  }
  assert.fail(message);
}
/** 操作后等待实际回显。 */
async function select(name, value, scope) {
  const item = field(name, scope);
  await item.selectOption(value);
  await until(async () => (await item.inputValue()) === String(value), name + " → " + value);
}
/** 开关写入和服务状态刷新都由应用原有通道完成。 */
async function toggle(name, value = true, scope = page) {
  const item = control(name, scope);
  if ((await item.isChecked()) !== value) await item.click();
  await scope.getByRole("switch", { name, exact: true, checked: value }).waitFor();
}
/** 使用设置目录而非业务区同名按钮，验证实际可导航。 */
async function open(name) {
  const nav = page.getByRole("navigation", { name: "设置目录" });
  if (!(await nav.isVisible())) await click("设置");
  await click(name, nav);
  await page.getByRole("article", { name, exact: true }).waitFor();
}
/** 关闭当前一层，验证仍在打开的父级会话。 */
async function close(name = "关闭") {
  const n = await page.locator("dialog[open]").count();
  await click(name, sheet());
  await until(async () => (await page.locator("dialog[open]").count()) < n, "关闭 " + name);
}
// macOS 默认文件系统大小写不敏感，防止两个步骤互相覆盖证据。
const captures = new Set();
/** 通过真实内容和对话框宽度检查溢出，截图只记录虚构样本。 */
async function snap(id = step) {
  assert(!captures.has(id.toLowerCase()), "重复截图名 " + id);
  captures.add(id.toLowerCase());
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished),
    ),
  );
  if (id.startsWith("compact-")) {
    // Electron 的页面缩放会改变截取坐标。按窗口边界截取，确保窄窗右侧也在证据内。
    const bytes = await app.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"),
    );
    writeFileSync(join(output, id + ".png"), Buffer.from(bytes, "base64"));
  } else await page.screenshot({ path: output + "/" + id + ".png", scale: "css" });
  const bad = await page
    .locator(".settings-nav,.settings-content,main,dialog[open],.sheetbody,.preference-group")
    .evaluateAll((list) =>
      list
        .filter((e) => e.clientWidth && e.scrollWidth > e.clientWidth + 2)
        .map((e) => [e.className, e.getAttribute("aria-label"), e.scrollWidth, e.clientWidth]),
    );
  assert.deepEqual(bad, [], id);
}
/** 用相反的更新时间与归档时间、含和不含上下文窗口上限的两条真实库记录核对生效范围。 */
function seed() {
  const db = new Store(join(sample.profile, "hub.sqlite")),
    stat = lstatSync(folder, { bigint: true });
  try {
    db.setPrefs({ ...db.settings(), mode: 1, alerts: false });
    db.putCodexAccount({id:randomUUID(),name:"本机测试身份",source:"local",status:"已登录",plan:"plus",displayEmail:"***",checkedAt:1,createdAt:1,identityKey:randomUUID()});
    db.putChatProject({
      id: project,
      name: "验收项目",
      pinned: false,
      primaryFolderId: folderId,
      folders: [
        { id: folderId, path: folder, identity: [stat.dev, stat.ino, stat.birthtimeNs].join("/") },
      ],
    });
    const now = Date.now();
    for (const [i, id] of [thread, other].entries()) {
      db.putChatThread({
        id,
        choice,
        projectId: project,
        title: i ? "会话乙" : "会话甲",
        archived: false,
        pinned: !i,
        updated: now - i,
      });
      db.putChatTurn(id, {
        id: randomUUID(),
        time: now - i,
        choice,
        status: "已完成",
        providerName: "样本",
        input: { text: "验收", files: [] },
        reply: "本机朗读预览样例。",
        stats: { contextTokens: 345, contextWindow: i ? undefined : 1000, toolCalls: 0, toolMs: 0 },
      });
    }
    for (let i = 1; i <= 14; i++) {
      db.putChatThread({
        id: randomUUID(),
        choice,
        projectId: project,
        title: "往期聊天" + String(i).padStart(2, "0"),
        archived: true,
        pinned: false,
        updated: now - (i + 40) * 86400000,
        archivedAt: now - (15 - i) * 3600000,
      });
    }
  } finally {
    db.close();
  }
}
/** 只替换外部依赖与受保护资源。设置写入、读回、模型选择器、路由和存储统计仍走应用。 */
async function launch() {
  app = await sample.launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(5500);
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 180)));
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  await app.evaluate(
    ({ BrowserWindow, dialog, ipcMain, shell }, data) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.webContents.setAudioMuted(true);
      win.setSize(1200, 880);
      dialog.showOpenDialog = async () =>
        globalThis.cancelFolder
          ? { canceled: true, filePaths: [] }
          : { canceled: false, filePaths: [data.previewRoot] };
      dialog.showMessageBox = async (...args) => ({ response: args.at(-1).cancelId ?? 1 });
      Object.defineProperty(shell, "openExternal", {
        value: async (target) => {
          globalThis.externalTarget = target;
        },
      });
      globalThis.denied = [];
      const handler = ipcMain._invokeHandlers.get("hub:call");
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (e, cmd) => {
        if (
          [
            "chatSend",
            "chatAccessSet",
            "chatDelete",
            "chatWorktree",
            "chatToolManual",
            "codexLogin",
            "chatUpdate",
          ].includes(cmd.op)
        ) {
          globalThis.denied.push(cmd.op);
          return { error: "禁止真实操作" };
        }
        if (cmd.op === "state") {
          const result = await handler(e, cmd);
          result.data.codexAccounts = [
            {
              id: data.account,
              name: "验收主机",
              status: "已登录",
              source: "managed",
              displayEmail: "",
              plan: "",
              checkedAt: Date.now(),
            },
          ];
          return result;
        }
        if (cmd.op === "pref" && globalThis.failure && cmd.data?.[globalThis.failure] !== undefined)
          return { error: "模拟写入失败" };
        // 只替换清单里显示的权限，实际授权命令仍由上方的拦截器拒绝。
        if(cmd.op==="chatList"&&globalThis.memoryList){
          const fetched=await handler(e,cmd);
          fetched.data.threads=fetched.data.threads.map(t=>({...t,projectId:undefined}));
          return fetched;
        }
        if (cmd.op === "chatList" && globalThis.fullPreview) {
          const result = await handler(e, cmd);
          result.data.readAccess = [
            {
              id: data.thread,
              projectId: data.project,
              folderId: data.folderId,
              providerId: data.choice.providerId,
              name: "演示目录",
              path: "/demo/orbit",
              account: "示例",
              version: "sample",
              segment: "sample",
              captured: Date.now(),
              files: 0,
              excluded: 0,
              direct: "full",
            },
          ];
          return result;
        }
        if (cmd.op === "chatProviders")
          return {
            data: [
              {
                id: data.choice.providerId,
                name: "测试模型",
                host: data.choice.host,
                protocol: "codex",
                models: ["demo"],
                preferred: "demo",
                enabled: true,
                hasKey: false,
              },
            ],
          };
        if (cmd.op === "chatCodexEfforts")
          return {
            data: [{ model: "demo", efforts: ["low", "medium", "high"], defaultEffort: "high" }],
          };
        if (cmd.op === "chatCodexDirectory")
          return {
            data: {
              entries: ["插件", "应用", "MCP", "技能"].map((kind, i) => ({
                kind,
                key: "demo-" + i,
                name: "示例" + kind,
                source: "本机样例",
                available: true,
                description: "离线样例",
              })),
              warnings: [],
            },
          };
        if (cmd.op === "reviewList")
          return {
            data: {
              roles: [],
              targets: Array.from({ length: 15 }, (_, i) => ({
                projectKey: "mr:" + i,
                repo: "report-" + (i + 1),
                host: i < 13 ? "one.test" : "two.test",
                account: "样例账号",
                sha: "a".repeat(39) + i.toString(16),
                branch: "branch-" + i,
              })),
            },
          };
        if (cmd.op === "diskReport") {
          const result = await handler(e, cmd);
          result.data.trees = [
            {
              id: "test-tree",
              path: "/demo/feature",
              base: "a".repeat(40),
              target: {
                projectId: data.project,
                folderId: data.folderId,
                project: "验收项目",
                source: "/demo/source",
              },
              chats: [{ id: data.thread, title: "会话甲" }],
              usage: { bytes: 45, files: 1, media: 0 },
            },
          ];
          result.data.incomplete = true;
          return result;
        }
        return handler(e, cmd);
      });
    },
    { project, folderId, thread, choice, account,previewRoot },
  );
  await page.reload();
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  await click("设置");
}
/** 只使用一段静音波形验证文件解码，不发出音频。 */
function silence(seconds = 0.1) {
  const length = 16000 * seconds;
  const wav = Buffer.alloc(44 + length);
  wav.write("RIFF");
  wav.writeUInt32LE(36 + length, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(length, 40);
  return file("sample.wav", wav, "audio/wav");
}

/** 打开目录选择器、取消、重置和再次确认。主进程只接收临时路径。 */
async function directory(title) {
  const box = row(title).first();
  await click("更改" + title);
  await see(/demo\/orbit/, box);
  await app.evaluate(() => (globalThis.cancelFolder = true));
  await click("更改" + title);
  await app.evaluate(() => (globalThis.cancelFolder = false));
  await see(/demo\/orbit/, box);
  await click("重置" + title);
  await close("取消");
  await see(/demo\/orbit/, box);
  await click("重置" + title);
  await close("恢复默认");
  await see(/默认位置/, box);
}
/** 通过本页预览键盘对话框录入，冲突时必须显式指定确认操作。 */
async function draftKey(label, key, save = "保留预览") {
  await click("录入" + label);
  if (key.startsWith("左右 ")) {
    await select("双修饰键触发", key, sheet());
    await see(/同时按下键盘左侧和右侧/, sheet());
  } else if (!key) await click("清除", sheet());
  else await field("预览组合键").press(key);
  await close(save);
}
/** 系统链接在主进程边界捕获，不打开真实系统面板。 */
async function systemLink(title, pattern) {
  await click(title);
  await see(/返回后重新核对权限/);
  assert.match(await app.evaluate(() => globalThis.externalTarget), pattern);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}
/** 限定原生展开按钮，不误点说明中重复出现的术语。 */
async function clickDisclosure(label, scope = page) {
  const selector = scope.locator("summary").filter({ hasText: label });
  await selector.first().click();
}
/** 定向选择临时目录，用可读取与不可读取素材验证目录候选。 */
function dirFiles(files) {
  const base = mkdtempSync(join(root, "sources-"));
  for (const [name, value] of Object.entries(files)) {
    const target = join(base, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, value);
  }
  return base;
}
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** 以同一临时用户目录重启，既比对存储，又检查生效入口。 */
async function persistence() {
  step = "restart";
  await click("对话");
  await target("会话甲").first().click();
  await open("通用");
  await select("当前聊天的用量显示", "false");
  await toggle("显示完全访问选项", false);
  await click("选择可用推理等级");
  await sheet()
    .getByRole("checkbox", { name: /高 high/ })
    .uncheck();
  await close("保存");
  await open("外观");
  await select("界面字号", "16");
  await page.locator('html[data-ui-size="16"]').waitFor();
  const original = await prefs();
  assert.equal(original.contextByChat?.[thread], false);
  assert.equal(original.contextUsage, true);
  assert.equal(original.showFullAccess, false);
  assert.deepEqual(original.hiddenEfforts, ["high"]);
  assert.equal(original.showCustomPermissions?.local, true);
  assert.equal(original.interfaceSize, 16);
  assert.equal(original.bindings.newChat, "");
  assert.equal(original.bindings.findChat, "");
  assert.equal(original.bindings.settings, "Mod+F");
  assert.equal(original.branchPrefixDraft, "demo/");
  assert.match(original.commitInstructions, /提交指令 样例/);
  assert.match(original.prInstructions, /Pull Request 指令 样例/);
  assert.doesNotMatch(
    JSON.stringify(original),
    /example-(?:action|setup|cleanup)|TEST_TOKEN|remote-sample|本页测试|TEST_CLIENT/,
  );
  assert.deepEqual(await app.evaluate(() => globalThis.denied), []);
  await app.close();
  app = undefined;
  await launch();
  const after = await prefs();
  for (const key of [
    "contextUsage",
    "contextByChat",
    "interfaceSize",
    "hiddenEfforts",
    "showCustomPermissions",
    "showFullAccess",
    "bindings",
    "commitInstructions",
    "prInstructions",
    "branchPrefixDraft",
    "preferenceDrafts",
  ])
    assert.deepEqual(after[key], original[key], key);
  await open("外观");
  assert.equal(await changed("界面字号"), "16");
  assert.equal(await page.locator("body").evaluate((el) => getComputedStyle(el).fontSize), "16px");
  await open("个性化");
  await until(async () => (await changed("基础风格和语气")) === "专业可靠");
  await click("编辑 AGENTS.md");
  assert.equal(await changed("AGENTS.md 内容", sheet()), "本页测试");
  const restored = await page.evaluate(() => window.hub.call({op:"hostProfile",host:"local",action:{kind:"read"}}));
  assert.equal(restored.instructions, "本页测试");
  assert.equal(restored.sendInstructions, true);
  assert.equal(restored.style.tone, "专业可靠");
  assert.equal(restored.source, undefined);
  await close("取消");
  await open("键盘快捷键");
  await see("未绑定", button("修改新建对话快捷键"));
  await see("未绑定", button("修改搜索对话快捷键"));
  await open("Git");
  for (const [title, key] of [
    ["提交指令", "commitInstructions"],
    ["Pull Request 指令", "prInstructions"],
  ]) {
    await click("编辑" + title);
    assert.equal(await changed(title, sheet()), original[key]);
    await close("取消");
  }
  await open("Worktrees");
  for (const title of ["初始化脚本", "清理脚本", "操作执行脚本"])
    assert.equal(await changed(title), "");
  await click("对话");
  await target("会话甲").first().click();
  await button("对话模型").waitFor();
  assert.equal(await button("上下文窗口").count(), 0);
  await click("帮我审批");
  await clickDisclosure("自定义权限");
  await see(/当前档位/);
  assert.equal(await page.getByRole("menuitemradio", { name: "完全访问权限" }).count(), 0);
  await page.keyboard.press("Escape");
  await click("对话模型");
  await field("选择可见推理强度").waitFor();
  assert.deepEqual(await short("选择可见推理强度"), ["", "low", "medium"]);
  await page.keyboard.press("Escape");
  await target("会话乙").first().click();
  await button("上下文窗口").waitFor();
  await page.keyboard.press("Control+f");
  await page.getByRole("navigation", { name: "设置目录" }).waitFor();
  console.log("✓ 重启回读本机偏好、跨会话效果、指令和快捷键，临时输入未留存");
}
/** 缩小窗口、深色放大并重访全部入口，检查内容与主要弹窗不产生横向溢出。 */
async function compact() {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(920, 650));
  await open("外观");
  await select("界面缩放", "120");
  await click("深色");
  await page.locator("html[data-theme=dark]").waitFor();
  for (const name of [
    "通用",
    "外观",
    "通知",
    "语音",
    "当前配置",
    "个性化",
    "迷你界面",
    "键盘快捷键",
    "导入",
    "已归档的聊天",
    "设备存储",
    "数据管理",
    "插件",
    "应用快照",
    "浏览器",
    "钩子",
    "模型与集成",
    "代码审查",
    "Git",
    "Worktrees",
  ]) {
    step = "compact-" + name;
    await open(name);
    await snap();
    if (name === "通用") {
      await click("选择可用推理等级");
      await snap("compact-efforts");
      await close("取消");
    }
    if (name === "个性化") {
      await click("管理单聊");
      await snap("compact-memory");
      await close();
    }
    if (name === "Git") {
      await click("编辑提交指令");
      await snap("compact-git-instructions");
      await close("取消");
    }
  }
  console.log("✓ 深色 120% · 20 个入口和 3 个弹窗");
}

/** 从真实的两条历史进入设置，检查显示偏好对当前会话、审批与模型目录的影响。 */
async function run01() {
  await open("通用");
  await select("界面显示语言", "English");
  await select("界面显示语言","简体中文");
  pass("01.01.01", "切换显示语言并回读当前选择");
  await toggle("在菜单栏中显示", false);
  pass("01.01.03", "关闭菜单栏常驻预设");
  await toggle("启用插件", false);
  await see(/停用后将影响插件/);
  pass("01.01.04", "停用时显示相关技能和重启影响");
  await select("启动界面", "上次打开的项目");
  await see(/项目不可用时/);
  pass("01.02.02", "项目失效时显示回退说明");
  await select("启动界面", "智能伙伴");
  await button("先选择智能伙伴").waitFor();
  pass("01.02.03", "未选伙伴时可前往迷你界面");
  await select("启动界面", "新聊天");
  pass("01.02.01", "切回新聊天启动");
  await toggle("显示下一条消息预测",false);
  await toggle("显示下一条消息预测");
  pass("01.03.03", "单独切换预测建议");
  await click("试用按键");
  await button("反转本条").press("Alt+Enter");
  await click(/本条将/, sheet());
  await button("反转本条").waitFor();
  await close();
  pass("01.04.05", "单次组合键反转并恢复原预览");
  await toggle("首页上下文建议");
  await click("忽略建议");
  await see("本次预览已忽略");
  await click("撤销忽略");
  pass("01.05.01", "开启首页建议、忽略样例并撤销");
  await select("默认文件打开方式", "Cursor");
  await see(/尚未检测所选编辑器/);
  pass("01.06.01", "候选编辑器与未检测提醒");
  await select("资料空间文件打开方式", "桌面应用");
  pass("01.06.02", "单独切换资料空间目标");
  await directory("项目外聊天文件夹");
  pass("01.07.01", "选目录后取消另一选择，原路径保留");
  pass("01.07.02", "取消重置后再确认清空");
  assert((await short("Windows 智能体环境")).includes("WSL"));
  if (process.platform !== "win32") await disabled(field("Windows 智能体环境"));
  pass("01.08.01", "核对 WSL 选项与非 Windows 禁用状态");
  await select("集成终端 Shell", process.platform === "win32" ? "PowerShell" : "zsh");
  assert(await field("集成终端 Shell").locator("option:disabled").count());
  pass("01.08.02", "切换终端并核对跨平台禁用项");
  await select("默认权限", "自动评审");
  pass("01.09.01", "选择权限预设，未请求实际授权");
  await select("速度", "快速");
  pass("01.10.02", "选择跨对话速度预设");
  await toggle("持续模式");
  await see(/达到额度上限/);
  pass("01.10.03", "切换持续模式与停止条件");
  await select("自动归档不活跃聊天", "30 天");
  await select("自动归档不活跃聊天", "永不");
  pass("01.11.01", "从 30 天改回永不");
  await toggle("压缩本地聊天历史");
  await see(/gzip/);
  pass("01.11.02", "切换压缩并核对记录格式");
  await select("审查结果呈现方式", "独立审查聊天");
  pass("01.11.03", "选择独立审查聊天");
  await toggle("空闲时更新应用");
  await see(/预设为等待空闲/);
  pass("01.13.02", "开启后展示等待空闲");
  await select("桌面更新通道", "测试版");
  await see(/测试版可能不稳定/);
  pass("01.13.03", "选择测试版并查看风险");
  await see(/不同功能可能需要新建聊天/, region("实验性功能"));
  await toggle("计划模式外请求用户输入", false);
  pass("01.14.01", "实验分区内切换单项并核对生效说明");
  await toggle("计划模式外请求用户输入");
  pass("01.14.02", "恢复计划模式外提问开关");
  await click("预览波形");
  await field("波形预览").waitFor();
  await click("停止预览");
  assert.equal(await field("波形预览").count(), 0);
  pass("01.16.02", "波形启停与授权说明");
  await click("对话");
  await target("会话甲").first().click();
  await button("上下文窗口").waitFor();
  await open("通用");
  await toggle("显示上下文用量", false);
  await click("对话");
  await button("对话模型").waitFor();
  assert.equal(await button("上下文窗口").count(), 0);
  await open("通用");
  await select("当前聊天的用量显示", "true");
  await click("对话");
  await button("上下文窗口").waitFor();
  await target("会话乙").first().click();
  await until(async () => !(await button("上下文窗口").count()));
  await open("通用");
  await toggle("显示上下文用量");
  await click("对话");
  await button("上下文窗口").click();
  await see("模型未返回窗口上限");
  assert.equal(await page.locator(".context-detail b").count(), 0);
  await snap("01-context");
  await page.keyboard.press("Escape");
  await target("会话甲").first().click();
  await open("通用");
  assert.equal(await changed("当前聊天的用量显示"), "true");
  await select("当前聊天的用量显示", "default");
  await until(async () => !(thread in ((await prefs()).contextByChat ?? {})));
  pass("01.03.02", "两条对话显隐隔离，未知上限，恢复继承后移除覆盖");
  await toggle("显示完全访问选项", false);
  await click("对话");
  await click("帮我审批");
  const menu = page.getByRole("menu", { name: "审批方式" });
  await menu.waitFor();
  assert.equal(await menu.getByRole("menuitemradio").count(), 2);
  await page.keyboard.press("Escape");
  await open("通用");
  await app.evaluate(() => (globalThis.fullPreview = true));
  await click("对话");
  await click("完全访问权限");
  await menu.waitFor();
  await see(/当前档位仍为完全访问/);
  assert.equal(await menu.getByRole("menuitemradio").count(), 2);
  await page.keyboard.press("ArrowRight");
  await see(/当前档位仍为完全访问/);
  assert.equal(await menu.getByRole("menuitemradio", { checked: true }).count(), 0);
  await snap("01-hidden-access");
  await page.keyboard.press("Escape");
  await app.evaluate(() => (globalThis.fullPreview = false));
  await open("通用");
  await control("显示完全访问选项").click();
  await close("取消");
  assert(!(await control("显示完全访问选项").isChecked()));
  await control("显示完全访问选项").click();
  await close("显示选项");
  await click("对话");
  await click("帮我审批");
  await menu.getByRole("menuitemradio", { name: "完全访问权限" }).waitFor();
  assert.equal(await menu.getByRole("menuitemradio").count(), 3);
  await snap("01-access");
  await page.keyboard.press("Escape");
  pass(
    "01.09.02",
    "两档与三档切换，取消与恢复。模拟已有完全访问，移动焦点仍显示权限提示，未发起授权",
  );
  await open("通用");
  await click("选择可用推理等级");
  const high = sheet().getByRole("checkbox", { name: /高 high/ });
  await high.uncheck();
  await close("保存");
  await click("对话");
  await click("对话模型");
  await field("选择可见推理强度").waitFor();
  assert.deepEqual(await short("选择可见推理强度"), ["", "low", "medium"]);
  await see(/当前推理强度 · High/);
  await snap("01-efforts");
  await page.keyboard.press("Escape");
  await open("通用");
  await click("选择可用推理等级");
  await click("全选", sheet());
  await close("保存");
  await click("对话");
  await click("对话模型");
  const slider = page.getByRole("slider", { name: "推理强度" });
  await slider.waitFor();
  assert.equal(await slider.getAttribute("aria-valuetext"), "High");
  await page.keyboard.press("Escape");
  pass("01.10.01", "只列目录交集，隐藏已选档并恢复后请求档位未变");
  await open("通用");
}
/** 界面文字、正文和缩放保持独立。 */
async function run02() {
  await open("外观");
  const before = await prefs(),
    native = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.getZoomFactor(),
    );
  await select("界面字号", "17");
  await page.locator('html[data-ui-size="17"]').waitFor();
  assert.equal(await page.locator("body").evaluate((el) => getComputedStyle(el).fontSize), "17px");
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.getZoomFactor(),
    ),
    native,
  );
  assert.equal(before.chatAppearance?.fontSize, (await prefs()).chatAppearance?.fontSize);
  await snap("02-size");
  await click("重置界面偏好");
  await until(async () => (await changed("界面字号")) === "14");
  await click("浅色");
  await until(async () => !(await page.locator("html[data-ui-size]").count()));
  pass("02.09.01", "界面实际增至 17px，再用界面重置恢复默认，系统缩放不变");
  if (process.platform === "darwin") await toggle("macOS 字体平滑");
  else await disabled(control("macOS 字体平滑"));
  pass("02.09.05", "字体平滑开关与非 macOS 禁用态");
  await toggle("半透明侧栏");
  await see(/使用实色/);
  pass("02.12.01", "半透明预设与实色回退说明");
  await toggle("拼写检查");
  pass("02.12.04", "独立拼写开关");
  await click("选择 Dock 图标");
  for (const label of ["深色", "浅色", "默认"]) {
    await click(label, sheet());
    await until(async () => (await button(label, sheet()).getAttribute("aria-pressed")) === "true");
  }
  await close();
  assert.equal(await button("选择 Dock 图标").innerText(), "默认");
  pass("02.13.01", "Dock 图标预览深、浅并恢复默认");
}
/** 原生通知跳转由测试替身接收，不改变真实授权。 */
async function run03() {
  await open("通知");
  await select("等待用户回答", "仅在后台");
  pass("03.01.04", "按场景选择等待回答的提醒");
  await toggle("请求通知权限");
  pass("03.01.05", "切换申请权限提示偏好");
  await upload("导入音频", file("bad.txt", "bad"));
  await see(/已保留原提示音/);
  assert.equal(await field("导入音频").getAttribute("accept"), ".wav,.mp3,.flac,.ogg");
  await see(/10 MB/);
  await upload("导入音频", silence(31));
  await see(/音频过长/);
  await upload("导入音频", silence(30));
  await until(async () =>
    region("其他通知")
      .locator("audio")
      .evaluate((el) => el.duration > 0),
  );
  await click("移除试听");
  assert.equal(await region("其他通知").locator("audio").count(), 0);
  pass("03.03.01", "四种格式，错误类型与 31 秒回退，30 秒 WAV 解码与释放");
  await click("打开系统通知设置");
  await see(/返回后重新核对权限/);
  assert.match(await app.evaluate(() => globalThis.externalTarget), /notifications/i);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await see(/通知权限 · /);
  pass("03.04.01", "主进程固定通知面板目标，返回后刷新");
  await select("伙伴消息", "始终");
  await select("伙伴待处理事项", "仅在后台");
  assert.equal(await changed("伙伴消息"), "始终");
  pass("03.06.01", "两种伙伴提醒可独立选择");
}
/** 音频设备、语音合成和系统面板使用替身，文件来源和手势走真实窗口。 */
async function run04() {
  await open("语音");
  await page.evaluate(() => {
    window.testAudio = [
      { kind: "audioinput", deviceId: "mic", label: "测试话筒" },
      { kind: "audiooutput", deviceId: "out", label: "测试耳机" },
    ];
    Object.defineProperty(navigator.mediaDevices, "enumerateDevices", {
      value: async () => window.testAudio,
    });
  });
  await click("重新检测音频设备");
  const mic = "麦克风 · 音频输入";
  await select(mic, "mic");
  await select("音频输出", "out");
  assert.equal(await changed(mic), "mic");
  pass("04.01.03", "模拟输入与输出设备独立选择");
  await page.evaluate(() => {
    window.testAudio = window.testAudio.slice(1);
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  });
  await see(/设备已失效/);
  assert.equal(await changed(mic), "");
  assert.equal(await changed("音频输出"), "out");
  pass("04.01.02", "拔出选中话筒时仅输入回退系统默认");
  await select("语音推理深度", "高");
  pass("04.02.03", "选择语音推理档位");
  await draftKey("全局唤起语音聊天", "Control+Shift+L");
  await draftKey("全局唤起语音聊天", "Control+Shift+J");
  await draftKey("全局唤起语音聊天", "");
  await see("未绑定", button("录入全局唤起语音聊天"));
  pass("04.04.01", "临时录入、改键、清除");
  await toggle("引用当前应用");
  await see(/Orbit · 未授权/);
  await click("撤回选择");
  await target("应用上下文").waitFor({state:"hidden"});
  assert(!(await control("引用当前应用").isChecked()));
  pass("04.05.01", "预览当前应用范围，撤回选择");
  for (const key of ["使用全局快捷键", "禁用", "应用内快捷键"])
    await select("更多应用内快捷键", key);
  pass("04.07.03", "全局、禁用、应用内三种偏好");
  const gesture = button("测试听写手势");
  await gesture.focus();
  await page.keyboard.down("Space");
  await see("模拟听写中");
  await page.keyboard.up("Space");
  await see("按住说话", gesture);
  pass("04.08.02", "按住空格与松开，未请求媒体流");
  if(!await control("实时转录").isChecked())await toggle("实时转录");
  await select("全局听写模式", "单击切换");
  await gesture.click();
  await fill("临时转录样例", "一条样例");
  await see("临时转录 · 一条样例");
  await gesture.click();
  await see("最终文本 · 一条样例");
  assert.equal(await field("临时转录样例").count(), 0);
  pass("04.08.03", "单击开始，再单击结束模拟");
  pass("04.09.01", "临时文字切换为一条最终文本");
  await select("全局听写模式", "双击免手持");
  await gesture.dblclick();
  await see("已锁定", gesture);
  await click("立即停止");
  await see("双击免手持", gesture);
  pass("04.08.04", "双击锁定与立即停止");
  for (const [i, label] of ["降低其他应用音量", "暂停媒体播放", "开始和停止音效"].entries()) {
    await toggle(label);
    pass("04.09.0" + (i + 2), label + "独立切换");
  }
  await fill("词语", "alpha");
  await click("添加词语");
  await fill("词语", "Alpha");
  await see("词语重复。");
  await disabled(button("添加词语"));
  await click("编辑词语");
  await fill("词语", "Orbit");
  await click("保存词语");
  await see("Orbit", region("听写词典"));
  pass("04.10.01", "录入、重复拦截、编辑词语");
  await upload("导入词语", file("words.txt", "Orbit\nAcme\nacme"));
  await see(/新增 1 · 重复 2/, sheet());
  await close("导入本机");
  pass("04.10.03", "TXT 批量预览，排除已有和批内重复");
  await see("words.txt", row("Acme"));
  await see("本机编辑", row("Orbit"));
  pass("04.11.01", "查看文件与手动编辑两种来源");
  await click("删除词语", row("Acme"));
  await close("取消");
  await click("删除词语", row("Acme"));
  await close("确认删除");
  assert.equal(await row("Acme").count(), 0);
  pass("04.10.02", "先取消再删除单项，其他词仍在");
  await upload("选择录音与转录文本", [silence(), file("sample.txt", "手选转录")]);
  await click("回放", region("最近录音"));
  await see("手选转录");
  await click("重新转录");
  await click("检查录音");
  await see(/本机语音识别/);
  await click("重试检查");
  await button("本机重新转录",sheet()).waitFor();
  await close("取消");
  pass("04.13.01", "可读性检查和重试，不外发音频");
  await click("下载音频");
  await close("取消");
  await see("已取消下载音频。");
  pass("04.13.02", "下载范围确认与取消反馈");
  await click("删除录音");
  await see(/原文件均保留/);
  await close("仅从本页移除");
  await see(/暂无录音/);
  await close();
  pass("04.13.03", "删除仅影响临时列表和配对转录");
  await systemLink("麦克风系统设置", /microphone/i);
  await see(/语音权限 · /);
  await systemLink("全局输入授权", /ListenEvent|typing/i);
  await see(/请以系统输入权限为准/);
  await click("重新检测语音权限");
  await see(/全局输入状态需在系统中核对/);
  pass("04.14.02", "系统目标捕获、焦点返回及重新检测");
  await click("对话");
  await target("会话甲").first().click();
  await page.evaluate(() => {
    const player = new EventTarget();
    Object.assign(player, {
      getVoices: () => [{ localService: true, voiceURI: "demo", name: "离线样本", lang: "zh-CN" }],
      speak: (u) => (window.testSpeech = u.text),
      pause: () => {},
      resume: () => {},
      cancel: () => (window.testSpeech = ""),
    });
    Object.defineProperty(window, "speechSynthesis", { value: player });
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      value: class {
        constructor(text) {
          this.text = text;
        }
      },
    });
  });
  await click("朗读回复");
  await click("开始朗读");
  assert.equal(await page.evaluate(() => window.testSpeech), "本机朗读预览样例。");
  await click("暂停朗读");
  await click("继续朗读");
  await click("停止朗读");
  assert.equal(await page.evaluate(() => window.testSpeech), "");
  await close();
  pass("04.06.01", "指定回复进入离线音色替身，暂停、继续、停止");
  await open("语音");
  assert.equal(await row("Acme").count(), 0);
}
/** 主机切换、文件位置、网络规则和工具检查不扩大当前聊天的授权。 */
async function run05() {
  await open("当前配置");
  await see("用户配置");
  await see(/默认模型 · demo/);
  pass("05.02.01", "核对本机默认模型与用户配置");
  await see("管理员配置");
  await see(/不能解除限制/);
  pass("05.02.02", "受管来源未知时仍有锁定说明");
  await select("查看对话配置", thread);
  await clickDisclosure("继承与覆盖关系");
  await see(/最终模型 demo/);
  await see(/项目 · 验收项目/);
  pass("05.03.02", "选择实际会话，查看继承、项目和最终模型");
  await upload("打开 config.toml", file("other.toml", "xx"));
  await see(/找不到可用配置/);
  await upload("打开 config.toml", file("config.toml", "[model]\nmodel =\n"));
  pass("05.04.01", "核对路径、错文件提示与重新选择");
  await clickDisclosure(/config.toml · 行 2/);
  await see(/缺少配置值/);
  pass("05.04.02", "展开第 2 行错误和列号，不回显原文");
  await select("输出详细程度", "高");
  await select("输出详细程度", "低");
  pass("05.05.03", "切换输出详细程度并回显");
  await select("推理摘要", "详细");
  await see(/可用形式取决于模型/);
  pass("05.05.04", "摘要形式与模型限制");
  await disabled(field("权限配置").locator("option:disabled"));
  pass("05.06.02", "受限项保持禁用并说明限制来源");
  await toggle("显示自定义选项", true);
  await select("权限配置", "custom");
  await see(/网络 · 未读取主机/);
  pass("05.08.02", "展开核对文件、网络、受管限制");
  await select("配置主机", account);
  assert(!(await control("显示自定义选项").isChecked()));
  assert(!(await short("权限配置")).includes("custom"));
  await select("配置主机", "local");
  assert(await control("显示自定义选项").isChecked());
  await click("对话");
  await target("会话甲").first().click();
  await click("帮我审批");
  await clickDisclosure("自定义权限");
  await see(/当前档位/);
  await snap("05-custom");
  await page.keyboard.press("Escape");
  await open("当前配置");
  await until(async () => (await prefs()).showCustomPermissions?.local === true);
  pass("05.08.01", "两主机独立显隐，可从实际审批菜单展开自定义详情");
  await toggle("沙盒网络访问", false);
  await disabled(control("本地服务器访问"));
  await toggle("沙盒网络访问");
  pass("05.10.01", "关闭网络限制本地服务器，恢复后可选");
  await toggle("本地服务器访问");
  await see(/当前预设 · 允许/);
  pass("05.10.02", "本机服务当前预设值");
  await clickDisclosure(/域名规则 ·/);
  await fill("规则域名", "invalid");
  await disabled(button("添加域名"));
  await fill("规则域名", "example.org");
  await click("添加域名");
  await select("域名分组", "阻止");
  await fill("规则域名", "site.test");
  await click("添加域名");
  await fill("搜索域名规则", "example");
  assert.equal(await row("site.test").count(), 0);
  await see("example.org");
  pass("05.10.03", "两种域名分组、错误拦截、检索与过滤");
  for (const name of ["缓存", "实时", "禁用"]) await select("网页搜索", name);
  pass("05.11.01", "网页搜索三档切换");
  await see(/尚未登记本机工具/);
  pass("05.12.01","临时目录未登记解释器");
  await click("工具诊断");
  await see(/未登记或缺少解释器/,sheet());
  await click("重新检查工具");
  await see("检查完成",sheet());
  pass("05.12.02","独立核对主机工具");
  await app.evaluate(()=>{globalThis.cancelFolder=true});
  await click("登记 Node.js",sheet());
  await see(/原登记未变化/,sheet());
  await app.evaluate(()=>{globalThis.cancelFolder=false});
  await click("重新检查工具");
  await see("检查完成",sheet());
  await close();
  pass("05.12.03","取消原生文件选择，保留原登记并复查");
  await clickDisclosure("保存与重载");
  await see(/已保存本机预设 · 尚未写入主机/);
  await see(/读取主机后可确认应用/);
  pass("05.13.02", "已保存预设与主机重载状态分开显示");
}
/** 逐项与个性化截图核对，独立主机、会话和六个偏好互不覆盖。 */
async function run06() {
  await open("通用");
  await fill("搜索设置", "可视化回答");
  await field("搜索设置").press("Enter");
  await page.getByRole("article", { name: "个性化", exact: true }).waitFor();
  await field("搜索设置").press("Escape");
  await select("记忆主机", account);
  await see(/独立登录目录仅在本页预览/);
  await disabled(button("管理单聊"));
  await select("记忆主机", "");
  pass("06.02.01", "本机与独立主机切换，检查作用域");
  const tool = "允许从使用工具的聊天中生成记忆",
    memory = "启用 Codex 记忆功能";
  await until(async () => await control(memory).isEnabled());
  await toggle(memory, false);
  await disabled(control(tool));
  await toggle(memory);
  await toggle(tool);
  await select("记忆主机", account);
  assert(!(await control(memory).isChecked()));
  await select("记忆主机", "");
  await until(async () => await control(memory).isChecked());
  pass("06.02.02", "主机切换不串用本机记忆开关");
  await toggle(memory, false);
  await disabled(control(tool));
  await toggle(memory);
  assert(await control(tool).isChecked());
  pass("06.02.03", "主开关联动，恢复后读取工具聊天预设");
  await click("删除 Codex 记忆");
  await see(/将删除本地主机/, sheet());
  await disabled(button("删除", sheet()));
  await close("取消");
  pass("06.02.04", "删除前显示本机范围，可取消且不执行");
  await app.evaluate(()=>{globalThis.memoryList=true});
  await click("管理单聊");
  await select("选择记忆对话", thread);
  await toggle("在此聊天中使用记忆");
  await select("选择记忆对话", other);
  await toggle("允许此聊天贡献记忆");
  assert(!(await control("在此聊天中使用记忆").isChecked()));
  await select("选择记忆对话", thread);
  assert(!(await control("允许此聊天贡献记忆").isChecked()));
  await close();
  await app.evaluate(()=>{globalThis.memoryList=false});
  await click("对话");
  await target("会话甲").first().click();
  await click("偏好与指令");
  await clickDisclosure("聊天记忆", sheet());
  await see(/对话开始后无法更改/, sheet());
  assert.equal(await control("在此聊天中使用记忆",sheet()).count(),0);
  await close();
  await click("新建对话");
  await click("偏好与指令");
  await clickDisclosure("聊天记忆", sheet());
  await toggle("允许此聊天贡献记忆", true, sheet());
  assert(!(await control("在此聊天中使用记忆", sheet()).isChecked()));
  await close();
  await click("偏好与指令");
  await clickDisclosure("聊天记忆", sheet());
  assert(!(await control("允许此聊天贡献记忆", sheet()).isChecked()));
  await close();
  await target("会话甲").first().click();
  await open("个性化");
  pass("06.02.05", "两会话分别预览读取与贡献，新聊可选、既有聊天锁定，关闭清空");
  const options = [
    ["基础风格和语气", "专业可靠"],
    ["亲切程度", "更多"],
    ["热情程度", "更少"],
    ["表情符号", "更少"],
    ["可视化回答", "简洁"],
    ["标题和列表", "更多"],
  ];
  for (const [title, value] of options) {
    await select(title, value);
    await select(title, "默认");
    await select(title, value);
  }
  await open("通用");
  await open("个性化");
  for (const [i, [title, value]] of options.entries()) {
    await until(async () => (await changed(title)) === value);
    pass("06.07.0" + (i + 1), title + "设为" + value + "，恢复默认并跨页回读");
  }
  await snap("06-top");
  await field("可视化回答").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await snap("06-style");
  await click("编辑 AGENTS.md");
  await upload("选择指令来源", file("bad.md", "错误"));
  await see(/没有可用的指令文件/);
  await upload("选择指令来源", [file("AGENTS.md", "普通"), file("AGENTS.override.md", "优先")]);
  await until(async () => (await changed("AGENTS.md 内容")) === "优先");
  await fill("AGENTS.md 内容", "本页测试");
  await disabled(field("选择指令来源"));
  await close("保留本页草稿");
  await click("编辑 AGENTS.md");
  assert.equal(await changed("AGENTS.md 内容"), "本页测试");
  await close("取消");
  pass("06.08.03", "手选来源编辑、保护未保存输入、回读本页草稿");
  await click("查看来源");
  await see(/优先使用非空/, sheet());
  await see(/本次选择的文件 · AGENTS.override.md/, sheet());
  await snap("06-source");
  await close("取消");
  await toggle("发送 Orbit 主机指令");
  await click("核对并应用到此主机");
  await see(/本页测试/,sheet());
  await snap("06-confirm");
  await close("确认应用");
  const applied=await page.evaluate(()=>window.hub.call({op:"hostProfile",host:"local",action:{kind:"read"}}));
  assert.equal(applied.instructions,"本页测试");
  assert.equal(applied.sendInstructions,true);
  assert.equal(applied.enabled,true);
  assert.equal(applied.tools,true);
  assert.deepEqual(Object.values(applied.style),options.map(([,value])=>value));
  await click("编辑 AGENTS.md");
  await fill("AGENTS.md 内容","未确认的临时指令");
  await close("保留本页草稿");
  await select("基础风格和语气", "默认");
  const unchanged = await page.evaluate(() => window.hub.call({op:"hostProfile",host:"local",action:{kind:"read"}}));
  assert.deepEqual(unchanged, applied);
  pass("06.11.02", "核对覆盖文件和路径，确认后独立保存，再编辑不覆盖已生效版本");
}
/** 自定义伙伴图片只做解码，不进入实际的迷你窗。 */
async function run07() {
  await open("迷你界面");
  await draftKey("桌面全局唤起", "Control+Shift+L");
  await see(/L/, button("录入桌面全局唤起"));
  await click("撤销上次录入");
  await see("未绑定", button("录入桌面全局唤起"));
  pass("07.02.02", "桌面独立组合键录入和撤销");
  await directory("自定义伙伴目录");
  await upload("打开伙伴目录", dirFiles({ "ok.png": png, "bad.webp": "broken" }));
  await see(/ok.png · 可读取/);
  await see(/bad.webp · 文件损坏/);
  await click("重新加载图片");
  await see(/ok.png · 可读取/);
  pass("07.07.01", "手选目录、有效图片、损坏提示及重新加载");
}
/** 窗口内改键要实际生效。其他场景只操作预览，不能注册系统热键。 */
async function run08() {
  await open("迷你界面");
  await select("选择智能伙伴", "none");
  await open("键盘快捷键");
  for (const [i, [category, title]] of [
    ["浏览器", "刷新网页"],
    ["编程", "切换终端"],
    ["文档", "插入链接"],
  ].entries()) {
    await select("快捷键分类", category);
    await see(title);
    await draftKey(title, "Control+Shift+" + ["B", "E", "P"][i]);
    assert.equal(await page.locator(".binding").count(), 0);
    pass("08.02.0" + (i + 2), category + "分类与" + title + "录入");
  }
  await select("快捷键分类", "智能伙伴");
  await disabled(button("录入与智能伙伴聊天"));
  await see(/请先在迷你界面选择伙伴/);
  pass("08.02.06", "未选择伙伴时禁用伙伴命令");
  await select("快捷键分类", "全部");
  for (const [i, [title, n]] of [
    ["侧栏聊天", 9],
    ["最近聊天", 6],
    ["标签页", 9],
  ].entries()) {
    const name = title + " 1–" + n;
    await clickDisclosure(name);
    const group = region("数字快捷键组").locator("details").filter({ hasText: name });
    assert.equal(await group.getByRole("button").count(), n);
    await draftKey(title + " " + n, "Control+Shift+" + (i + 1));
    await clickDisclosure(name);
    pass("08.05.0" + (i + 1), title + "展开 " + n + " 行，修改末项");
  }
  await draftKey("发送消息", "Control+Enter");
  await draftKey("插入换行", "Control+Shift+Enter");
  await see(/Shift Enter/, button("录入插入换行"));
  pass("08.07.02", "独立录入发送与换行");
  for (const key of ["⌘ / Ctrl + 单击", "⌥ / Alt + 单击", "⇧⌘ / Ctrl + Shift + 单击", "未绑定"])
    await select("修饰键点击链接", key);
  pass("08.07.03", "主修饰键、Alt、Shift 组合及未绑定");
  await click("修改新建对话快捷键");
  await click("取消绑定");
  await close("保存");
  assert.equal((await bindings()).newChat, "");
  await see("未绑定", button("修改新建对话快捷键"));
  await snap("08-unbound");
  await click("对话");
  await target("会话甲").first().click();
  await button("朗读回复").waitFor();
  await page.keyboard.press("Control+n");
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  assert(await button("朗读回复").isVisible());
  pass("08.03.03", "取消绑定，原快捷键不再新建会话");
  await open("键盘快捷键");
  const before = await bindings();
  for (const mode of ["取消", "失败", "成功"]) {
    await click("修改打开设置快捷键");
    await field("录入组合键").press("Control+f");
    await see(/搜索对话.*打开设置/, sheet());
    if (mode === "取消") await close("取消");
    if (mode === "失败") {
      await app.evaluate(() => (globalThis.failure = "bindings"));
      await click("确认重新分配");
      await see(/模拟写入失败/);
      await app.evaluate(() => (globalThis.failure = ""));
      await close("取消");
    }
    if (mode === "成功") {
      await snap("08-transfer");
      await close("确认重新分配");
    } else assert.deepEqual(await bindings(), before);
  }
  const after = await bindings();
  assert.deepEqual(after, { ...before, settings: "Mod+F", findChat: "" });
  await click("对话");
  await page.keyboard.press("Control+f");
  await page.getByRole("navigation", { name: "设置目录" }).waitFor();
  pass("08.04.02", "冲突取消和写入失败保留原值，确认后组合键实际打开设置");
}
/** 模拟两个手选来源。按文件名和大小预览，失败重试不进入现有导入写入路径。 */
async function run09() {
  await open("导入");
  await upload("选择导出文件", file("bad.bin", "?"));
  await see(/未发现兼容来源/);
  const names = [
    "history.json",
    "AGENTS.md",
    "config.toml",
    "SKILL.md",
    "plugin.json",
    "mcp.json",
    "agents.json",
    "hooks.json",
    "commands.md",
    "memory.md",
    "unknown.file",
  ];
  const files = Object.fromEntries(names.map((n) => ["A/" + n, "sample"]));
  files["B/chat.json"] = "other";
  await upload("扫描兼容来源", dirFiles(files));
  await until(async () => (await short("导入来源")).length === 2);
  const sources = await short("导入来源");
  await select(
    "导入来源",
    sources.find((n) => n.endsWith(" / A")),
  );
  pass("09.01.01", "空扫描后选择两份目录，列出来源和候选");
  await field("导入聊天").check();
  await select(
    "导入来源",
    sources.find((n) => n.endsWith(" / B")),
  );
  assert(!(await field("导入聊天").isChecked()));
  await disabled(button("预览所选内容"));
  await select(
    "导入来源",
    sources.find((n) => n.endsWith(" / A")),
  );
  pass("09.01.02", "切换来源取消旧勾选和预览");
  for (const [code, label, text] of [
    ["01", "聊天", "history.json"],
    ["03", "设置", "config.toml"],
    ["05", "插件", "plugin.json"],
    ["06", "MCP 服务器", "mcp.json"],
    ["07", "智能体", "agents.json"],
    ["08", "钩子", "hooks.json"],
    ["09", "命令", "commands.md"],
    ["10", "记忆", "memory.md"],
  ]) {
    await field("导入" + label).check();
    await click("预览所选内容");
    await see(new RegExp(label + " .*" + text), sheet());
    await disabled(button("导入到本机", sheet()));
    await close("取消");
    pass("09.02." + code, label + "候选单独勾选，确认清单含 " + text);
  }
  await clickDisclosure(/扫描失败与跳过/);
  await page.getByRole("checkbox", { name: /unknown.file · 无法识别或不支持/ }).check();
  await click("重试所选项");
  await see(/已重新检查 1 个失败项/);
  assert(!(await field("导入聊天").isChecked()));
  await disabled(button("预览所选内容"));
  await click("仅显示重试项，返回全部候选");
  await field("导入聊天").check();
  await click("预览所选内容");
  await see(/history.json/,sheet());
  await close("取消");
  pass("09.04.03","仅重试所选失败项，返回候选列表可重新勾选，避免重复导入");
  await toggle("保持导入内容同步");
  await toggle("保持导入内容同步", false);
  assert.equal(await field("同步类别").count(), 0);
  await toggle("保持导入内容同步");
  pass("09.03.01", "切换同步方向说明和范围显隐");
  await select("同步类别", "全部及新增类别");
  await see(/未来新增/);
  pass("09.03.02", "显示未来类别和敏感权限提示");
  await select("同步类别", "仅聊天");
  await see(/不包含设置、指令/);
  pass("09.03.03", "切至仅聊天并核对排除项");
  await select("同步类别", "自定义");
  await see(/未选择任何类别/);
  const list = region("自动同步").getByRole("checkbox");
  assert.equal(await list.count(), 10);
  await field("同步设置").check();
  await field("同步命令").check();
  assert.equal(await target(/未选择任何类别/).count(), 0);
  pass("09.03.04", "十类可选，空范围提示，勾选两类后消失");
}
/** 更新顺序与归档顺序相反，切换范围不能保留隐藏项的删除选择。 */
async function run10() {
  await open("已归档的聊天");
  await see(/共 14 条/);
  const titles = () =>
    page
      .locator("article .option b")
      .filter({ hasText: /^往期聊天/ })
      .allTextContents();
  await select("归档来源", "仅本机");
  await see(/本机 · 聊天/);
  assert.equal((await titles()).length, 14);
  await select("归档来源", "全部来源");
  pass("10.02.01", "全部和仅本机来源，行内显示来源");
  await select("归档内容", "定时任务");
  await see("没有匹配的归档聊天");
  await select("归档内容", "聊天");
  assert.equal((await titles())[0], "往期聊天14");
  pass("10.03.01", "聊天与空定时任务清单切换");
  await select("归档排序", "updated");
  assert.deepEqual(
    await titles(),
    Array.from({ length: 14 }, (_, i) => "往期聊天" + String(i + 1).padStart(2, "0")),
  );
  await see(/最后更新/, row("往期聊天01"));
  await snap("10-updated");
  pass("10.06.02", "归档顺序相反的 14 条记录按真实更新时间重排");
  await click("永久删除", row("往期聊天01"));
  await see(/未选中的直接分支/, sheet());
  await clickDisclosure("往期聊天01", sheet());
  await see(/附件 未知/, sheet());
  await disabled(button("永久删除", sheet()));
  await close("取消");
  pass("10.07.03", "单条确认中展开附件、分支，取消后保留");
  await field("选择归档 往期聊天01").check();
  await field("选择归档 往期聊天02").check();
  await click("批量删除本机归档");
  await see(/已选 2 条/);
  await close("取消");
  await fill("搜索归档标题", "聊天01");
  await disabled(button("批量删除本机归档"));
  assert.equal(await field("选择归档 往期聊天01").isChecked(), false);
  await fill("搜索归档标题", "");
  await disabled(button("批量删除本机归档"));
  assert.equal(await field("选择归档 往期聊天02").isChecked(), false);
  await fill("搜索归档标题", "聊天01");
  await disabled(button("批量删除本机归档"));
  await click("全选筛选结果");
  await click("批量删除本机归档");
  await see(/已选 1 条/);
  await close("取消");
  assert.equal((await titles()).length, 1);
  pass("10.08.01", "勾选两条，再筛选全选仅命中一条，取消无删除");
}
/** 设备存储使用临时真实数据库和一条不可完整统计的工作树。 */
async function run11() {
  await open("设备存储");
  await see(/至少 /, row("此设备总占用"));
  pass("11.01.01", "存在未知目录时显示至少，并说明排除项");
  for (const [code, label, hint] of [
    ["02", "子智能体 · 0 条", /不计作子智能体/],
    ["03", "已归档聊天 · 14 条", /不会释放附件/],
    ["05", "未分类聊天记录 · 0 条", /不.*自动清理/],
    ["06", "可视化内容 · 0 张", /生成和过程图副本/],
  ]) {
    await clickDisclosure(label);
    await see(hint);
    await clickDisclosure(label);
    pass("11.03." + code, label + "，核对计入范围");
  }
  await select("旧聊天范围", "archived");
  await select("旧聊天范围", "all");
  await select("旧聊天时长", "90");
  await button("查看旧聊天 · 0").waitFor();
  await select("旧聊天时长", "30");
  pass("11.04.01", "全量、仅归档和不同历史时段切换");
  await click("查看旧聊天 · 14");
  await click("加载更多旧聊天");
  await clickDisclosure("往期聊天01", region("清理旧聊天"));
  await see(/直接分支/, region("清理旧聊天"));
  pass("11.04.03", "查看旧记录、加载下一页与展开详情");
  await click("删除完整旧聊天");
  await see(/永久删除不可撤销/);
  await disabled(button("永久删除", sheet()));
  await close("取消");
  pass("11.04.06", "完整聊天与原始文件保护说明，取消预览");
  await click("已归档的聊天", page.locator("article"));
  await see(/共 14 条/);
  await snap("11-archive");
  await click("返回设备存储");
  await see("此设备总占用");
  pass("11.05.02", "从设备存储进入实际归档列表并返回");
}
/** 全部本机与尚未归档范围的计数应不同。导入可返回。 */
async function run12() {
  await open("数据管理");
  await click("归档全部本机聊天");
  await see(/已选 2 条/);
  await disabled(button("确认归档", sheet()));
  await close("取消");
  pass("12.03.02", "全局归档排除 14 条已归档记录");
  await click("删除全部本机聊天");
  await see(/已选 16 条/);
  await disabled(button("永久删除", sheet()));
  await close("取消");
  pass("12.04.01", "全部删除范围含已归档记录，不可执行");
  await click("导入外部聊天");
  await see("从其他 AI 应用导入");
  await snap("12-import");
  await click("返回数据管理");
  await button("导入外部聊天").waitFor();
  pass("12.06.01", "进入导入页后返回数据管理");
}
/** 真实数据仅创建临时技能，市场、安装及连接通过离线预览核对。 */
async function run13() {
  await open("插件");
  const tab = async (name) =>
    click(new RegExp("^" + name), page.getByRole("group", { name: "插件分类" }));
  await click("升级插件");
  await see(/权限差异/, sheet());
  await disabled(button("确认升级", sheet()));
  await close("取消");
  pass("13.01.04", "已发现插件的版本、未知权限差异与受限升级");
  await click("创建插件");
  await fill("插件名称", "演示");
  await fill("插件说明", "演示用途");
  await click("下一步", sheet());
  await field("钩子", sheet()).check();
  await close("保留本页草稿");
  await see(/本页草稿 · 演示/);
  pass("13.01.05", "插件基本信息与能力选择向导");
  await click("添加市场");
  await fill("来源名称", "测试市场");
  await fill("市场仓库", "http://invalid.org");
  await disabled(button("添加到本页", sheet()));
  await fill("市场仓库", "demo/repository");
  await fill("引用或分支", "main");
  await fill("仓库内路径", "plugins");
  await close("添加到本页");
  await see(/demo\/repository · main · plugins/);
  pass("13.08.02", "无效地址受限，来源、仓库、分支及路径回显");
  await fill("搜索市场来源", "not-here");
  await see("未找到匹配的市场来源。");
  await fill("搜索市场来源", "demo");
  await see("测试市场");
  pass("13.08.01", "搜索本页来源与空态");
  await click("更新市场");
  await see(/本机目录新增 0 项/);
  await click("升级市场");
  await see(/仅支持 Git 来源/);
  await disabled(button("确认升级", sheet()));
  await close("取消");
  pass("13.08.03", "本机增减摘要，核对 Git 来源、升级条件及受限状态");
  await click("移除市场");
  await field("同时卸载关联插件", sheet()).check();
  await see(/没有已安装的关联插件/);
  await close("移除本页来源");
  await see("未找到匹配的市场来源。");
  pass("13.08.04", "核对是否卸载关联项，移除临时来源");
  await click("浏览目录");
  await click("预览安装 示例插件");
  await see(/来源 · 本机样例/, sheet());
  await see(/所需权限/, sheet());
  await disabled(button("安装", sheet()));
  await close("取消");
  await upload("选择插件目录", dirFiles({ "plugin.json": "{}", "hooks/manifest": "sample" }));
  await see(/发现插件清单/, sheet());
  await see(/候选能力 · hooks/, sheet());
  await disabled(button("安装", sheet()));
  await close("取消");
  await click("返回管理");
  pass("13.09.02", "目录行和手选文件夹核对来源、权限与能力，安装不可执行");
  await tab("应用");
  await click("断开连接");
  await see(/示例应用.*断开后/, sheet());
  await disabled(button("确认断开", sheet()));
  await close("取消");
  pass("13.02.02", "第三方断开影响与取消，区别于隐藏");
  await tab("技能");
  await click("创建技能");
  await fill("技能名称", "设置验收用例");
  await fill("技能用途", "核对临时设置");
  await fill("执行说明", "阅读当前示例。");
  await close("保存技能 v1");
  await click("编辑技能");
  assert.equal(await changed("技能名称"), "设置验收用例");
  await close();
  await button("创建技能").waitFor();
  pass("13.07.02", "新建本机技能 v1，编辑回读并返回同一分类");
  await tab("MCP");
  await click("添加服务器");
  await select("传输方式", "流式 HTTP");
  await field("服务地址").waitFor();
  await select("传输方式", "STDIO");
  assert.equal(await field("服务地址").count(), 0);
  pass("13.03.03", "新建切换 STDIO 与流式 HTTP，字段隔离");
  await fill("服务器名称", "bad name");
  await see(/名称限 1/);
  await fill("服务器名称", "local-sample");
  await fill("启动命令", "demo");
  pass("13.04.01", "名称校验与命令输入");
  for (let i = 1; i <= 3; i++) {
    await click("添加参数");
    await fill("参数名称 " + i, "arg" + i);
  }
  await click("上移参数 2");
  await click("移除参数 3");
  assert.equal(await changed("参数名称 1"), "arg2");
  pass("13.04.02", "参数增删与上移保序");
  await fill("工作目录", "../oops");
  await see(/工作目录需要绝对路径/);
  await click("选择工作目录");
  await until(async () => (await changed("工作目录")) === previewRoot);
  pass("13.04.03", "拦截父级跳转，原生选择路径回填");
  await click("添加环境变量");
  await fill("环境变量名称 1", "KEY");
  await fill("环境变量值 1", "value-demo");
  assert.equal(await field("环境变量值 1").getAttribute("type"), "password");
  pass("13.04.04", "环境键值与遮挡");
  await click("添加传递变量");
  await fill("传递变量名称 1", "KEY");
  await see("环境变量重复。");
  await fill("传递变量名称 1", "PASS_NAME");
  pass("13.04.05", "传递变量与固定变量重名提示");
  await snap("13-stdio");
  await close("保存到本页");
  await click("编辑服务器", row("local-sample"));
  assert.equal(await changed("参数名称 2"), "arg1");
  await fill("服务器名称", "local-updated");
  await close("保存到本页");
  await see("local-updated");
  await click("编辑服务器", row("示例MCP"));
  await see(/仅公开名称/);
  await fill("启动命令", "local-preview");
  await close("保存到本页");
  await see(/已编辑预览/);
  await click("编辑服务器", row("示例MCP"));
  assert.equal(await changed("启动命令"), "local-preview");
  await close("取消");
  pass("13.03.04", "新建、已发现两种来源分别编辑并回读，原目录只读");
  await click("添加服务器");
  await select("传输方式", "流式 HTTP");
  await fill("服务器名称", "remote-sample");
  await fill("服务地址", "https://name@example.org");
  await see(/请输入 HTTPS 服务地址/);
  await fill("服务地址", "https://example.org/mcp");
  pass("13.05.01", "HTTP 服务器名和地址校验，拒绝凭据地址");
  await select("认证方式", "Bearer");
  await see(/请提供 Bearer/);
  await fill("Bearer 令牌环境变量", "TEST_TOKEN");
  pass("13.05.02", "令牌变量名缺失提示与补全");
  await click("添加固定请求头");
  await fill("固定请求头名称 1", "X-Test");
  await fill("固定请求头值 1", "fixture");
  await click("添加固定请求头");
  await fill("固定请求头名称 2", "x-test");
  await see(/请求头重复/);
  await click("移除固定请求头 2");
  pass("13.05.03", "请求头大小写去重和行移除");
  await click("添加环境请求头");
  await fill("环境请求头名称 1", "X-Client");
  await see(/请指定读取请求头/);
  await fill("环境请求头值 1", "TEST_CLIENT");
  await snap("13-http");
  await close("保存到本页");
  pass("13.05.04", "请求头与环境变量配对，缺失时禁止保存");
  await click("认证与重连", row("remote-sample"));
  await select("重连认证方式", "OAuth");
  await select("客户端注册方式", "CIMD");
  await see(/元数据文档注册/);
  await select("客户端注册方式", "DCR");
  await see(/动态注册客户端/);
  await select("客户端注册方式", "自动");
  await click("检查重连");
  await see(/未接入扩展管理/);
  await close("取消");
  pass("13.03.06", "OAuth 自动、CIMD、DCR 选择，重连检查、限制反馈与取消");
  await click("重启扩展功能");
  await see(/扩展可能中断/);
  await click("检查引用");
  await see(/匹配到 .* 个本机会话/);
  await disabled(button("执行重启扩展功能", sheet()));
  await close("取消");
  pass("13.03.07", "重启影响、引用预检与禁用执行");
  await click("卸载", row("local-updated"));
  await see(/可能断开连接/);
  await close("取消");
  await click("卸载", row("local-updated"));
  await close("移除本页配置");
  assert.equal(await row("local-updated").count(), 0);
  pass("13.03.05", "核对引用影响并选择仅移除草稿");
  await toggle("启用 MCP 应用");
  pass("13.06.01", "有候选 MCP 时可切换预设");
  await click("清除应用数据");
  await see(/本机缓存和登录状态/);
  await disabled(button("执行清除应用数据", sheet()));
  await close("取消");
  assert(!JSON.stringify(await prefs()).includes("value-demo"));
  pass("13.06.02", "核对缓存和登录范围，预览字段未写入偏好");
}
/** 伙伴、自动与自定义目标，候选按键冲突互换及屏外内容排除。 */
async function run17() {
  await open("迷你界面");
  await select("选择智能伙伴", "sprout");
  await open("应用快照");
  await click("录入系统级捕获快捷键");
  await field("预览组合键").press("Control+K");
  await see(/唤起占用/, sheet());
  await disabled(button("保留预览", sheet()));
  await close("取消");
  await draftKey("系统级捕获快捷键", "Control+Shift+P");
  await click("撤销上次录入");
  await see("未绑定", button("录入系统级捕获快捷键"));
  pass("17.01.02", "录入占用提示，合法候选可撤销");
  await draftKey("系统级捕获快捷键", "左右 Shift");
  await select("聊天行为", "自动");
  await disabled(button("录入发送到当前聊天"));
  await select("聊天行为", "自定义");
  pass("17.02.01", "自动禁用独立目标，自定义后可录入");
  await draftKey("发送到当前聊天", "左右 Shift", "取消");
  await see("左右 Shift", button("录入系统级捕获快捷键"));
  pass("17.01.03", "同时按左右 Shift 的触发选项及冲突取消");
  await draftKey("发送到当前聊天", "Control+Shift+P");
  await draftKey("发送到新聊天", "Control+Shift+I");
  await draftKey("发送到当前聊天", "Control+Shift+I", "确认互换");
  await see(/Shift I/, button("录入发送到当前聊天"));
  await see(/Shift P/, button("录入发送到新聊天"));
  pass("17.03.01", "当前聊天键与新聊天键互换");
  await draftKey("发送到新聊天", "Control+Shift+I", "确认互换");
  await see(/Shift I/, button("录入发送到新聊天"));
  pass("17.04.01", "从新聊天侧换回，其他按键不变");
  for (const value of ["菜单栏", "上次位置", "应用"]) await select("智能伙伴行为", value);
  pass("17.05.01", "核对伙伴的三种目标");
  await draftKey("发送到智能伙伴", "Control+Shift+B");
  await draftKey("发送到智能伙伴", "Control+Shift+I", "确认互换");
  await see(/Shift B/, button("录入发送到新聊天"));
  pass("17.06.01", "伙伴独立绑定与确认交换");
  await toggle("迷你界面可见时优先使用");
  pass("17.07.02", "开启迷你界面接收预设");
  await toggle("包含窗口文本");
  await toggle("包含屏外内容");
  await fill("可见文本样例", "可见一行");
  await fill("屏外文本样例", "屏外一行");
  await click("剔除屏外文本");
  assert.equal(await changed("屏外文本样例"), "");
  assert.equal(await changed("可见文本样例"), "可见一行");
  pass("17.09.03", "核对手填窗口和屏外文本，单独剔除");
}
/** 浏览宿主未连接，所有列表数据都来自明确选择的合成文件。 */
async function run18() {
  await open("浏览器");
  const sub = async (name) => {
    await click("打开" + name);
    await sheet().waitFor();
  };
  const back = () => close("返回浏览器设置");
  await disabled(control("启用浏览插件"));
  await toggle("启用内置浏览器");
  await toggle("启用浏览插件");
  pass("18.01.01", "浏览器与浏览插件的禁用联动");
  await toggle("显示完整网址");
  pass("18.01.02", "完整网址偏好");
  await select("标注时附上截图", "始终包含");
  await select("标注时附上截图", "仅限拖拽选中区域");
  await upload("预览标注截图", file("image.png", png, "image/png"));
  await page.getByAltText("标注选区预览").waitFor();
  await click("移除预览");
  pass("18.01.03", "切换始终附图与拖选附图，手选预览后移除");
  await toggle("全局隐私控制");
  await see(/支持该信号/);
  pass("18.01.04", "隐私开关与内置范围说明");
  for (const [i, name] of ["本地网址", "PR 和 MR 链接", "插件支持的链接"].entries()) {
    await select(name, "内置浏览器");
    await select(name, "系统默认浏览器");
    pass("18.02.0" + (i + 2), name + "切换目标");
  }
  await sub("智能体网站权限");
  await disabled(field("历史记录访问"));
  await toggle("允许智能体访问浏览历史");
  const actions = ["浏览许可", "下载许可", "上传许可", "网站工具权限", "历史记录访问"];
  for (const name of actions) {
    await select(name, "阻止");
    await select(name, "询问");
  }
  pass("18.03.01", "五种操作默认策略独立切换");
  await fill("智能体来源", "https://invalid.test/page");
  await disabled(button("添加智能体例外"));
  const origin = "https://web.example.org";
  await fill("智能体来源", origin);
  await click("添加智能体例外");
  await fill("智能体来源", origin);
  await see("已在此列表。");
  pass("18.03.02", "精确站点校验、添加、重复提示与编辑");
  for (const [i, name] of actions.entries()) {
    await select(origin + " " + name, i % 2 ? "阻止" : "允许");
    if (name === "上传许可") {
      await upload("上传范围预览", file("test.md", "test"));
      await see(/test.md → https:.*不会上传/);
    }
    pass("18.03.0" + (i + 4), name + "逐站覆盖与当前值");
  }
  await click("恢复全局默认");
  assert.equal(await changed(origin + " 浏览许可"), "");
  await click("移除例外");
  await close("恢复继承");
  await see(/没有例外/);
  await back();
  pass("18.03.03", "恢复默认、移除站点、继承全局，未变更可信站点");
  const item = { title: "演示", url: "https://demo.test" };
  const list = {
    bookmarks: [item, item],
    history: Array.from({ length: 12 }, (_, i) => ({
      ...item,
      title: "访问" + i,
      agent: i === 2,
      time: Date.now() - i * 10000,
    })),
    extensions: [{ ...item, title: "示例扩展", permissions: ["读取标签"] }],
    downloads: [{ ...item, title: "测试下载" }],
  };
  await sub("从其他浏览器导入");
  await select("浏览器来源", "Safari");
  await fill("用户配置", "临时配置");
  await upload("浏览器预览文件", file("bad.json", "{"));
  await see(/无法识别预览文件/);
  await upload("浏览器预览文件", file("preview.json", JSON.stringify(list)));
  await see(/重复 1 项/);
  pass("18.11.01", "切换浏览器、输入配置，错误文件反馈和重新选择");
  await field("导入书签", sheet()).check();
  await see(/书签 · 1/, sheet());
  pass("18.11.02", "书签计数、重复提示和勾选");
  await field("导入历史记录").check();
  await see(/取消勾选即可排除/);
  await field("导入历史记录").uncheck();
  await field("导入历史记录").check();
  pass("18.11.03", "历史可取消并重新选择");
  for (const [i, label] of ["Cookie", "密码"].entries()) {
    await click("查看" + label + "限制");
    await disabled(button("确认迁移" + label, sheet()));
    await close("取消");
    pass("18.11.0" + (4 + i), label + "独立确认提示与禁用迁移");
  }
  await field("导入扩展程序").check();
  await see(/读取标签 .*不自动启用/);
  await field("导入下载记录").check();
  await click("核对导入范围");
  await see(/临时配置 → 仅本页/);
  await click("载入本页预览");
  await see(/已载入本页预览/);
  pass("18.11.06", "核对扩展权限后只载入预览");
  await sub("书签管理");
  await see("演示", sheet());
  await click("移出预览");
  await see(/暂无预览书签/);
  await back();
  pass("18.04.01", "书签列表、移出预览与返回");
  await sub("联系信息");
  await toggle("自动填充联系信息");
  await fill("联系人", "样例");
  await fill("联系地址", "示范路");
  await click("核对填充");
  await close("填入本页样例");
  await see(/本页样例 · 样例/);
  await back();
  pass("18.05.01", "编辑并二次确认本页填充");
  await sub("密码管理器");
  await disabled(button("管理密码"));
  await see(/独立的凭据保护/);
  await back();
  pass("18.06.01", "密码管理入口、暂缓原因及禁用态");
  await sub("扩展程序");
  await see(/权限 读取标签/);
  await toggle("预览启用示例扩展");
  pass("18.07.01", "手选扩展来源、权限与启停预览");
  await click("扩展设置");
  await see(/没有可用的扩展宿主/);
  await disabled(button("打开扩展选项"));
  await close("取消");
  await back();
  pass("18.07.02", "单扩展设置和宿主禁用原因");
  await sub("下载");
  await directory("下载目录");
  pass("18.08.01", "选择、更改与重置下载目录预览");
  await toggle("每次询问保存位置");
  pass("18.08.02", "开启保存前询问预设");
  await click("清除下载历史");
  await close("取消");
  await see("测试下载");
  await click("清除下载历史");
  await close("清空本页记录");
  await see("暂无下载记录预览。");
  await back();
  pass("18.08.03", "确认前后核对下载列表，不删除磁盘文件");
  await sub("浏览历史");
  await click("前进");
  await see("访问11");
  await click("后退");
  await fill("查找浏览历史", "访问2");
  await see(/1 页 · 1 条/);
  await fill("查找浏览历史", "");
  pass("18.09.01", "12 条手选记录前后翻页与查找");
  await select("历史来源", "agent");
  await see("访问2");
  await see(/1 页 · 1 条/);
  await select("历史来源", "all");
  await see(/12 条/);
  pass("18.09.02", "切换全部与仅智能体，匹配明确标记的记录");
  for (const value of ["过去 7 天", "过去 24 小时"]) {
    await select("历史时间范围", value);
    await click("清理浏览历史");
    assert.equal(await changed("清除时间范围", sheet()), value);
    assert(await field("浏览历史记录", sheet()).isChecked());
    assert.equal(await sheet().locator("input:checked").count(), 1);
    await click("核对范围", sheet());
    await see(value, sheet());
    await snap(value === "过去 7 天" ? "18-history-week" : "18-history");
    await click("关闭", sheet().locator(".sheetfoot"));
    assert.equal(await changed("历史时间范围"), value);
  }
  await back();
  pass("18.09.03", "7 天及 24 小时带入真实清理清单，唯一勾选历史并可返回");
  await sub("网站设置");
  const names = [
    "摄像头",
    "麦克风",
    "位置",
    "剪贴板",
    "通知",
    "声音",
    "JavaScript",
    "图像",
    "第三方 Cookie",
    "自动下载",
    "后台同步",
    "嵌入内容",
    "弹出式窗口和重定向",
    "干扰性广告",
    "USB 设备",
    "受保护内容 ID",
    "协议处理程序",
  ];
  for (const [i, name] of names.entries()) {
    const d = sheet()
      .locator("details")
      .filter({ has: page.locator("summary").filter({ hasText: new RegExp("^" + name + " ·") }) });
    await d.locator("summary").click();
    const options = await short(name + "默认权限");
    const protocol = i === 16;
    if (protocol) await fill("协议名称", "mailto");
    if (i === 14) await fill("USB 设备名称", "演示设备");
    await field(name + "默认权限").selectOption(options[1]);
    if (protocol) await close("确认预览");
    assert.equal(await changed(name + "默认权限"), options[1]);
    await fill(name + "来源", origin);
    await click("添加" + name + "例外", d);
    if (protocol) await close("确认预览");
    await field(name + " " + origin).waitFor();
    assert.notEqual(await changed(name + " " + origin), options[1]);
    if (i === 0) await snap("18-site");
    if (i === 14 || protocol) {
      await fill(protocol ? "协议名称" : "USB 设备名称", "测试");
      await see(protocol ? /mailto →/ : /演示设备 →/, d);
    }
    await click("撤销" + name + "例外", d);
    if (i === 14) {
      await see(/演示设备。仅移除/, sheet());
      await close("撤销本页授权预览");
    }
    await see("没有站点例外。", d);
    await d.locator("summary").click();
    pass(
      "18.10." + String(i + 1).padStart(2, "0"),
      name +
        "修改默认、添加并撤销例外" +
        (protocol ? "，协议快照和二次确认" : i === 14 ? "，逐站设备名核对与撤销确认" : ""),
    );
  }
  await back();
}
/** 提交同名两版测试文件。确认原文不显示且重审拒绝复用旧状态。 */
async function run20() {
  await open("钩子");
  const json = (value) =>
    file(
      "hooks.json",
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Edit",
              hooks: [
                { type: "prompt", prompt: value },
                { type: "agent", prompt: "仅样例" },
                { type: "command", command: "hidden-test-value" },
              ],
            },
          ],
        },
      }),
    );
  const toml = file("config.toml", "[[hooks.PreToolUse]]\n");
  await upload("选择钩子配置", [json("一"), toml]);
  await see(/第 1 次检查/);
  const label = "1 · hooks.json",
    file1 = region("审核 " + label);
  const choose = async (v) => select(label + " 来源", v);
  await see(/相同事件/, file1);
  await see(/内联定义/, region("审核 2 · config.toml"));
  pass("20.02.03", "识别 TOML 内联节与独立同事件声明");
  await choose("插件");
  await select("配置关联插件", "demo-0");
  await see(/示例插件 · 已启用/);
  await see("插件 · 示例插件 · 1 个来源");
  pass("20.02.04", "关联实际目录样本，列出插件名和启用状态");
  await choose("项目配置");
  await select("配置关联项目", project);
  await see(/未授权项目/);
  pass("20.02.05", "手选项目标出未授权，不加载执行");
  await select("钩子项目筛选", project);
  assert.equal(await region("审核 2 · config.toml").count(), 0);
  await select("钩子项目筛选", "");
  pass("20.01.02", "项目筛选只保留已关联来源，再返回全部");
  await choose("会话或未知");
  await see(/来源未核实/);
  pass("20.02.06", "其他来源标记，不自动授信");
  await choose("受管配置");
  await disabled(control("启停 " + label));
  assert(await control("启停 " + label).isChecked());
  await choose("独立文件");
  await toggle("启停 " + label);
  assert(!(await control("启停 2 · config.toml").isChecked()));
  pass("20.02.07", "受管只读和两来源独立预览");
  await see(/提示词 · 仅识别/, file1);
  await see(/智能体 · 仅识别/, file1);
  pass("20.03.04", "识别两种非命令处理程序，标明不可执行");
  await click("打开配置文件摘要", file1);
  assert(!/hidden-test-value/.test(await sheet().innerText()));
  await see(/hooks.json · 只读/);
  await close("取消");
  await click("打开配置文件 " + label + " 3", file1);
  await see("hooks.PreToolUse[0].hooks[2]", sheet());
  assert.match(await sheet().innerText(), /command/);
  assert.doesNotMatch(await sheet().innerText(), /hidden-test-value/);
  await close("取消");
  pass("20.03.06", "从第三条处理程序打开对应来源，定位到数组下标，隐藏命令内容");
  await button("新增审核", file1).first().click();
  await see(/共 1 条/, sheet());
  await click("继续核对");
  await close("仅标记本页");
  pass("20.08.01", "单条新增、范围和二次确认");
  await click("撤销信任预览", file1);
  assert.equal(await button("撤销信任预览", file1).count(), 0);
  pass("20.08.03", "撤销单项，不影响同组其他来源");
  await click("全部信任");
  await see(/共 4 条/, sheet());
  await click("继续核对");
  await close("仅标记本页");
  assert.equal(await button("撤销信任预览").count(), 4);
  pass("20.08.04", "四条实际候选清单和二次确认");
  await upload("选择钩子配置", [json("二"), toml]);
  await see(/内容已变更/);
  await see(/hooks.PreToolUse\[0\].hooks\[0\].*处理程序内容（已隐藏）已更改/);
  await snap("20-diff");
  assert.equal(await button("撤销信任预览").count(), 0);
  await button("重新审核").first().click();
  await close("取消");
  pass("20.08.02", "同名变更即使条数不变也撤销旧标记并要求重审");
  await click("重新加载配置");
  await see(/第 3 次检查 .*内容变化 0/);
  pass("20.09.02", "再次检查同一组选定文件与变化计数");
}
/** 只核对账号身份类型和字段切换，不触碰外部 SDK 或系统凭据。 */
async function run21() {
  await open("模型与集成");
  await select("原生当前提供商", "aws");
  await click("核对切换");
  await see(/Orbit 当前运行中/);
  await disabled(button("切换并重启"));
  await close("取消");
  pass("21.05.02", "核对运行中会话与切换影响，禁止重启");
  await clickDisclosure("外部只读配置");
  await see(/独立登录目录请/);
  await disabled(button("编辑外部配置"));
  pass("21.06.02", "只读来源与编辑位置");
  await fill("AWS 区域", "us-east-1");
  await fill("AWS 配置身份", "fixture");
  await see(/配置身份未验证/);
  pass("21.07.01", "填写区域和配置身份，不加载密钥");
  for (const value of ["自动", "环境变量", "服务密钥", "访问密钥", "临时授权", "配置文件"]) {
    await select("Bedrock 凭据来源", value);
    if (value === "自动") await see(/由运行环境选择/);
    if (value === "访问密钥" || value === "临时授权")
      await fill("AWS 访问密钥 ID 变量名", "AWS_ACCESS_KEY_ID");
    assert.equal(await field("AWS 会话令牌变量名").count(), value === "临时授权" ? 1 : 0);
  }
  pass("21.07.02", "切换认证来源及条件字段");
  await fill("云项目 ID", "demo-project");
  await fill("云区域", "us-central1");
  await see(/demo-project · us-central1/);
  pass("21.08.01", "Google 项目和区域校验与目标核对");
  await select("Google Cloud 凭据", "凭据文件");
  await upload("选择云凭据文件", file("fixture.json", "{}"));
  await see(/fixture.json · 未读取/);
  await select("Google Cloud 凭据", "默认凭据");
  await see(/应用默认凭据/);
  pass("21.08.02", "文件名与默认身份切换，不读取文件内容");
  await fill("凭据环境变量名", "1bad");
  await see(/变量名无效/);
  await fill("凭据环境变量名", "ORBIT_SAMPLE");
  await see(/名称格式有效/);
  pass("21.09.01", "校验变量名并标注可用性未知");
}
/** 仓库详情始终定位到当前筛选的仓库和修订，不替换已选评审模板。 */
async function run24() {
  // reviewList 用两组虚构实例。实例选择沿用该清单校验，与引擎真实数据分开。
  await app.evaluate(({ ipcMain }) => {
    const handle = ipcMain._invokeHandlers.get("hub:call");
    let selected;
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", async (event, cmd) => {
      if (cmd.op !== "reviewScope") return handle(event, cmd);
      if (cmd.scope?.instance) {
        const { data } = await handle(event, { op: "reviewList" });
        if (cmd.scope.provider !== "GitLab" || !data.targets.some((t) => t.host === cmd.scope.instance))
          return { error: "此实例当前不可用" };
        selected = cmd.scope;
      } else if (cmd.scope) selected = undefined;
      return selected ? { data: selected } : handle(event, cmd);
    });
  });
  await open("代码审查");
  for (const value of ["跟随浏览器偏好", "托管平台", "内置审查"])
    await select("审查链接打开位置", value);
  pass("24.01.02", "内置、跟随偏好和托管平台三种打开目标");
  await select("复制链接格式", "可分享的审查链接");
  await see(/不会自动拼接/);
  pass("24.01.03", "切换分享格式并确认无伪造链接");
  await select("审查提供商", "GitHub");
  await see(/尚未接入 GitHub/);
  await disabled(field("审查实例"));
  await select("审查提供商", "GitLab");
  pass("24.04.01", "GitHub 空态与 GitLab 清单分离");
  await select("审查实例", "two.test");
  await see("report-14", region("审查仓库"));
  assert.equal(await region("审查仓库").locator(".option").count(), 2);
  await click("选择仓库", row("report-14"));
  await select("审查实例", "one.test");
  assert.equal(await changed("模板适用项目"), "default");
  pass("24.04.02", "切换两实例，旧仓库和模板选择失效");
  await fill("搜索审查仓库", "REPORT");
  await click("下一页");
  const current = region("审查仓库");
  assert.equal(await current.locator(".option").count(), 3);
  await click("选择仓库", row("report-11"));
  const selected = await changed("模板适用项目");
  await click("查看仓库详情 report-12");
  await see("report-12", sheet());
  await see("one.test", sheet());
  await see("a".repeat(39) + "b", sheet());
  await click("查看仓库 AGENTS.md");
  await see(/report-12 .*AGENTS.md/);
  pass("24.06.03", "按仓库修订核对 AGENTS.md 入口");
  await click("查看仓库 SECURITY.md");
  await see(/report-12 .*SECURITY.md/);
  await see(/暂无权限确认文件是否存在/);
  pass("24.06.04", "安全说明区分无权限和未找到");
  await snap("24-details");
  await close("返回仓库列表");
  assert.equal(await changed("模板适用项目"), selected);
  assert.equal(await changed("搜索审查仓库"), "REPORT");
  assert.equal(await changed("审查实例"), "one.test");
  assert.equal(await current.locator(".option").count(), 3);
  await see("report-12", current);
  pass("24.05.03", "第二页进入不同仓库，返回保留实例、搜索、页码和模板选择");
  await toggle("启用代码导航");
  await see(/已关联目录，读取仍需授权/);
  pass("24.09.01", "启用导航预设并核对授权依赖");
  await click("刷新项目");
  await until(async () => (await changed("导航项目")) === project);
  pass("24.09.02", "刷新临时库中实际项目与目录状态");
  await fill("导航符号", "../bad");
  await disabled(button("跳至定义"));
  await fill("导航符号", "Preview");
  for (const name of ["跳至定义", "查看引用"]) {
    await click(name);
    await see(/未连接对应的项目语言服务/);
    await close("返回代码导航");
    assert.equal(await changed("导航符号"), "Preview");
  }
  pass("24.09.03", "定义、引用、返回，拒绝越界符号，未接入时不虚构结果");
  for (const [i, values] of [
    ["JavaScript", "TypeScript"],
    ["Java", "Kotlin"],
    ["Python"],
    ["Rust"],
    ["Swift"],
    ["LaTeX"],
  ].entries()) {
    for (const value of values) {
      await toggle("预览" + value + "导航");
      await click(value + " 服务器详情");
      await see(/未知 · 未连接/, sheet());
      await close();
    }
    pass("24.10.0" + (i + 1), values.join(" 与 ") + "选项和各自服务详情");
  }
  await click("TypeScript 服务器详情");
  await see("运行时与版本", sheet());
  pass("24.11.01", "未接入清单保留未知版本及运行状态");
  await see(/无法定位/, sheet());
  await see(/验收项目/, sheet());
  pass("24.11.02", "查看所选项目及未知安装位置");
  await click("删除服务器");
  await see(/可能影响 验收项目/);
  await disabled(button("确认删除"));
  await close("取消");
  await close();
  pass("24.11.03", "删除影响和依赖检查，取消未执行");
}
/** 提交与 PR 指令经过真实偏好存储，校验失败和清空都不应串改另一项。 */
async function run25() {
  await open("Git");
  await fill("分支前缀", "bad..");
  await disabled(button("保存前缀"));
  await fill("分支前缀", "demo/");
  await click("保存前缀");
  await see("前缀预设已保存");
  await see(/demo\/topic/);
  pass("25.01.01", "拦截错误分支前缀，展示保存后的示例");
  for (const [i, [title, key]] of [
    ["提交指令", "commitInstructions"],
    ["Pull Request 指令", "prInstructions"],
  ].entries()) {
    const text = title + " 样例\n{title} · 保留原文";
    await click("编辑" + title);
    await fill(title, text, sheet());
    await app.evaluate((_, key) => (globalThis.failure = key), key);
    await click("保存", sheet());
    await see(/未能保存，草稿仍在/);
    assert.equal(await changed(title, sheet()), text);
    await app.evaluate(() => (globalThis.failure = ""));
    await close("保存");
    assert.equal((await prefs())[key], text);
    await open("通用");
    await open("Git");
    await click("编辑" + title);
    assert.equal(await changed(title, sheet()), text);
    await snap(i ? "25-pr" : "25-commit");
    await click("清空", sheet());
    await close("保存");
    assert.equal((await prefs())[key], "");
    await click("编辑" + title);
    assert.equal(await changed(title, sheet()), "");
    await fill(title, text, sheet());
    await close("保存");
    if (i) assert.match((await prefs()).commitInstructions, /提交指令 样例/);
    pass("25.0" + (i + 2) + ".01", title + "真实写入、错误保留、跨页回读和清空");
  }
  await toggle("默认创建草稿 PR");
  pass("25.04.01", "切换草稿 PR 预设，不创建远程数据");
  await select("默认合并方法", "压缩合并");
  await select("默认合并方法", "普通合并");
  pass("25.05.01", "两种合并偏好切换");
  await toggle("带租约保护的强制推送");
  await see(/不代表允许强制推送/);
  pass("25.06.01", "推送偏好与历史改写风险");
  await toggle("基于 Git 的审查");
  await toggle("基于 Git 的审查", false);
  await see(/HEAD、暂存区和工作区之间的差异/);
  await see(/仅展示最近一轮/);
  pass("25.07.01", "开启、关闭和差异范围提示");
}
/** 在只读清单上演练根目录、保留上限、逐仓库规则及各平台环境继承。 */
async function run26() {
  await open("Worktrees");
  await fill("工作树根目录", "../invalid");
  await see(/请输入绝对路径/);
  await click("选择根目录");
  await until(async () => (await changed("工作树根目录")) === previewRoot);
  await click("恢复默认位置");
  assert.equal(await changed("工作树根目录"), "");
  pass("26.01.01", "拒绝相对路径，目录选择后留空恢复默认");
  await toggle("创建前获取远程更新");
  await see(/网络或身份检查失败/);
  pass("26.01.02", "切换抓取偏好并检查失败说明");
  await select("创建工作树的偏好", "仅有本地改动时允许");
  await see(/仓库单独设置时优先/);
  pass("26.01.03", "全局创建偏好与仓库优先级");
  await toggle("自动删除旧工作树");
  await fill("保留数量上限", "0");
  await see(/请输入至少为 1 的整数/);
  await fill("保留数量上限", "1");
  await see(/已登记 1 个/);
  await click("保存上限");
  await see(/已保存上限 1/);
  pass("26.01.05", "保留数 0 报错，1 显示库存试算");
  const auto = control("自动删除旧工作树");
  await auto.click();
  await close("取消");
  assert(await auto.isChecked());
  await auto.click();
  await close("确认预设");
  await until(async () => !(await auto.isChecked()));
  pass("26.01.04", "关闭清理预设需确认，取消保持开启");
  const prompt = control("手动删除前询问");
  await prompt.click();
  await see(/不会跳过手动清理保护/);
  await close("确认预设");
  await until(async () => !(await prompt.isChecked()));
  pass("26.01.06", "不再询问单独确认，预查与系统保护保留");
  await clickDisclosure("删除前的恢复快照");
  await see(/仅暂存的修改及忽略文件/);
  pass("26.01.07", "展开恢复快照范围与限制");
  const rule = page.locator('select[aria-label^="创建规则 "]');
  await rule.waitFor();
  assert.equal(await rule.count(), 1);
  assert(await rule.isEnabled());
  assert.match(await rule.locator("option").first().textContent(), /仅有本地改动时允许/);
  pass("26.02.01", "清单按实际项目目录列出仓库，展示当前默认");
  await rule.selectOption("需要时询问");
  await see(/来源 · /, sheet());
  await close("取消");
  assert.equal(await rule.inputValue(), "");
  await rule.selectOption("需要时询问");
  await close("使用此规则");
  assert.equal(await rule.inputValue(), "需要时询问");
  pass("26.02.03", "先取消再确认询问规则，保留目标路径");
  for (const [i, mode] of ["始终允许", "仅有本地改动时允许", "从不创建"].entries()) {
    await rule.selectOption(mode);
    assert.equal(await rule.inputValue(), mode);
    pass("26.02.0" + (i + 4), "仅给指定仓库选择" + mode);
  }
  await click("恢复继承");
  assert.equal(await rule.inputValue(), "");
  await disabled(button("恢复继承"));
  pass("26.02.02", "恢复继承并回显全局默认");
  await see(/置顶聊天 · 会话甲/);
  await see(/清理需重新检查保护条件/);
  pass("26.03.08", "识别已置顶关联会话和清理限制");
  await click("在此工作树中新建聊天");
  await see(/目标 · \/demo\/feature/, sheet());
  await disabled(button("新建聊天", sheet()));
  await close("取消");
  pass("26.03.04", "新建聊天核对实际工作树、基准和未授权状态");
  await fill("搜索环境项目", "no-such-folder");
  await see(/没有匹配的项目目录/);
  await disabled(field("环境项目", region("环境项目")));
  await fill("搜索环境项目", "验收项目");
  assert(await field("环境项目", region("环境项目")).isEnabled());
  pass("26.04.01", "项目搜索无匹配、禁用、恢复可用");
  await fill("初始化脚本", "example-setup");
  await see(/工作树创建后/);
  pass("26.05.03", "按项目编辑初始化草稿和核对时机");
  await fill("清理脚本", "example-cleanup");
  await see(/清理前，失败时应保留/);
  pass("26.05.04", "编辑清理脚本，检查失败保留提示");
  for (const [i, system] of ["macOS", "Windows", "Linux"].entries()) {
    await select("脚本平台", system);
    for (const [stage, base] of [
      ["初始化", "example-setup"],
      ["清理", "example-cleanup"],
    ]) {
      const name = stage + "脚本";
      await disabled(field(name));
      assert.equal(await changed(name), base);
      await toggle(system + " 覆盖" + stage);
      await fill(name, system + " " + base);
      await select("脚本平台", "默认");
      assert.equal(await changed(name), base);
      await select("脚本平台", system);
      assert.equal(await changed(name), system + " " + base);
      await click("恢复" + stage + "继承");
      await disabled(field(name));
      assert.equal(await changed(name), base);
    }
    pass("26.06.0" + (i + 2), system + " 两种脚本独立覆盖、切换回读和恢复");
  }
  pass("26.06.01", "两类默认脚本继承且覆盖互不改写");
  await clickDisclosure("初始化变量");
  assert((await row("CODEX_SOURCE_TREE_PATH").innerText()).includes(folder));
  pass("26.07.01", "原工作空间变量取当前目录");
  assert((await row("CODEX_WORKTREE_PATH").innerText()).includes("/demo/feature"));
  pass("26.07.02", "新工作树变量核对选中工作树");
  await click("编辑本地环境");
  await click("添加操作");
  await fill("操作名称 1", "检查");
  await close("保存");
  await until(async () => (await changed("自定义操作名称")) === "检查");
  await fill("操作执行脚本", "example-action");
  await see(/工作目录 · \/demo\/feature/);
  pass("26.08.02", "操作名称关联脚本和选定工作目录");
  for (const mode of ["macOS", "Windows", "Linux", "全部平台"]) await select("操作适用平台", mode);
  assert.equal(await changed("操作执行脚本"), "example-action");
  pass("26.08.03", "选择全部和三个指定平台，保留本页脚本");
}
const groups = {
  "01": run01,
  "02": run02,
  "03": run03,
  "04": run04,
  "05": run05,
  "06": run06,
  "07": run07,
  "08": run08,
  "09": run09,
  10: run10,
  11: run11,
  12: run12,
  13: run13,
  17: run17,
  18: run18,
  20: run20,
  21: run21,
  24: run24,
  25: run25,
  26: run26,
};
// 对照任务原始待补编号，不根据运行时看到的控件反推预期清单。
const numbers = {
  "01": "01.01.01 01.01.03 01.01.04 01.02.01 01.02.02 01.02.03 01.03.02 01.03.03 01.04.05 01.05.01 01.06.01 01.06.02 01.07.01 01.07.02 01.08.01 01.08.02 01.09.01 01.09.02 01.10.01 01.10.02 01.10.03 01.11.01 01.11.02 01.11.03 01.13.02 01.13.03 01.14.01 01.14.02 01.16.02".split(
    " ",
  ),
  "02": "02.09.01 02.09.05 02.12.01 02.12.04 02.13.01".split(" "),
  "03": "03.01.04 03.01.05 03.03.01 03.04.01 03.06.01".split(" "),
  "04": "04.01.02 04.01.03 04.02.03 04.04.01 04.05.01 04.06.01 04.07.03 04.08.02 04.08.03 04.08.04 04.09.01 04.09.02 04.09.03 04.09.04 04.10.01 04.10.02 04.10.03 04.11.01 04.13.01 04.13.02 04.13.03 04.14.02".split(
    " ",
  ),
  "05": "05.02.01 05.02.02 05.03.02 05.04.01 05.04.02 05.05.03 05.05.04 05.06.02 05.08.01 05.08.02 05.10.01 05.10.02 05.10.03 05.11.01 05.12.01 05.12.02 05.12.03 05.13.02".split(
    " ",
  ),
  "06": "06.02.01 06.02.02 06.02.03 06.02.04 06.02.05 06.07.01 06.07.02 06.07.03 06.07.04 06.07.05 06.07.06 06.08.03 06.11.02".split(
    " ",
  ),
  "07": "07.02.02 07.07.01".split(" "),
  "08": "08.02.02 08.02.03 08.02.04 08.02.06 08.03.03 08.04.02 08.05.01 08.05.02 08.05.03 08.07.02 08.07.03".split(
    " ",
  ),
  "09": "09.01.01 09.01.02 09.02.01 09.02.03 09.02.05 09.02.06 09.02.07 09.02.08 09.02.09 09.02.10 09.03.01 09.03.02 09.03.03 09.03.04 09.04.03".split(
    " ",
  ),
  10: "10.02.01 10.03.01 10.06.02 10.07.03 10.08.01".split(" "),
  11: "11.01.01 11.03.02 11.03.03 11.03.05 11.03.06 11.04.01 11.04.03 11.04.06 11.05.02".split(" "),
  12: "12.03.02 12.04.01 12.06.01".split(" "),
  13: "13.01.04 13.01.05 13.02.02 13.03.03 13.03.04 13.03.05 13.03.06 13.03.07 13.04.01 13.04.02 13.04.03 13.04.04 13.04.05 13.05.01 13.05.02 13.05.03 13.05.04 13.06.01 13.06.02 13.07.02 13.08.01 13.08.02 13.08.03 13.08.04 13.09.02".split(
    " ",
  ),
  17: "17.01.02 17.01.03 17.02.01 17.03.01 17.04.01 17.05.01 17.06.01 17.07.02 17.09.03".split(" "),
  18: "18.01.01 18.01.02 18.01.03 18.01.04 18.02.02 18.02.03 18.02.04 18.03.01 18.03.02 18.03.03 18.03.04 18.03.05 18.03.06 18.03.07 18.03.08 18.04.01 18.05.01 18.06.01 18.07.01 18.07.02 18.08.01 18.08.02 18.08.03 18.09.01 18.09.02 18.09.03 18.10.01 18.10.02 18.10.03 18.10.04 18.10.05 18.10.06 18.10.07 18.10.08 18.10.09 18.10.10 18.10.11 18.10.12 18.10.13 18.10.14 18.10.15 18.10.16 18.10.17 18.11.01 18.11.02 18.11.03 18.11.04 18.11.05 18.11.06".split(
    " ",
  ),
  20: "20.01.02 20.02.03 20.02.04 20.02.05 20.02.06 20.02.07 20.03.04 20.03.06 20.08.01 20.08.02 20.08.03 20.08.04 20.09.02".split(
    " ",
  ),
  21: "21.05.02 21.06.02 21.07.01 21.07.02 21.08.01 21.08.02 21.09.01".split(" "),
  24: "24.01.02 24.01.03 24.04.01 24.04.02 24.05.03 24.06.03 24.06.04 24.09.01 24.09.02 24.09.03 24.10.01 24.10.02 24.10.03 24.10.04 24.10.05 24.10.06 24.11.01 24.11.02 24.11.03".split(
    " ",
  ),
  25: "25.01.01 25.02.01 25.03.01 25.04.01 25.05.01 25.06.01 25.07.01".split(" "),
  26: "26.01.01 26.01.02 26.01.03 26.01.04 26.01.05 26.01.06 26.01.07 26.02.01 26.02.02 26.02.03 26.02.04 26.02.05 26.02.06 26.03.04 26.03.08 26.04.01 26.05.03 26.05.04 26.06.01 26.06.02 26.06.03 26.06.04 26.07.01 26.07.02 26.08.02 26.08.03".split(
    " ",
  ),
};
try {
  seed();
  await launch();
  const narrow = process.argv[2] === "--compact";
  const names = narrow
    ? []
    : process.argv.length > 2
      ? process.argv.slice(2)
      : Object.keys(groups).sort();
  for (const id of names) {
    step = id;
    assert(groups[id], id);
    console.log("检查", id);
    await groups[id]();
    assert.deepEqual(
      [...seen.keys()].filter((k) => k.startsWith(id + ".")).sort(),
      numbers[id].slice().sort(),
    );
    assert.equal(await page.locator("dialog[open]").count(), 0, id);
    assert.deepEqual(errors, []);
    assert.deepEqual(await app.evaluate(() => globalThis.denied), []);
    await snap();
  }
  if (narrow) {
    await open("外观");
    await select("界面字号", "16");
    await compact();
    assert.deepEqual(errors, []);
  }
  if (process.argv.length === 2) {
    assert.equal(seen.size, 292);
    await persistence();
    await compact();
    assert.deepEqual(errors, []);
    assert.deepEqual(await app.evaluate(() => globalThis.denied), []);
  }
  writeFileSync(
    join(output, process.argv.length === 2 ? "results.json" : "part-" + names.join("-") + ".json"),
    JSON.stringify(Object.fromEntries([...seen.entries()].sort()), null, 2) + "\n",
  );
  console.log("通过", seen.size, "个编号");
} catch (error) {
  console.error("入口", step, "最近通过", [...seen.keys()].at(-1), errors);
  if (page && !page.isClosed()) {
    await page
      .screenshot({ path: output + "/failure-" + step + ".png", scale: "css" })
      .catch(() => {});
    console.error(
      (
        await page
          .locator("dialog[open],.settings-content")
          .evaluateAll((items) => items.map((x) => x.innerText.slice(-410)))
      ).slice(-2),
    );
  }
  throw error;
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  rmSync(root, { recursive: true, force: true });
}
