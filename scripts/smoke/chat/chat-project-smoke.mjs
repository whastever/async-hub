import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID as uuid } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { desktopTest } from "../../desktop-test.mjs";

// 使用真实的临时数据库和 Git 工作树。系统弹窗和待批事件由测试进程提供，不访问用户账号。
const { Store } = createRequire(import.meta.url)("../../../apps/engine/src/store.ts");
if (process.platform !== "darwin") throw Error("工作树桌面验证仅支持 macOS");
const outer = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-project-chat-"));
process.env.HOME = outer;
process.env.CODEX_HOME = path.join(outer, "empty-codex");
process.env.HUB_TEST_WINDOW = "hidden";
fs.mkdirSync(process.env.CODEX_HOME);
const desktop = desktopTest({ parent: outer });
let app, page;
try {
  const db = new Store(path.join(desktop.profile, "hub.sqlite"));
  const id = uuid(),
    ordinary = uuid(),
    projectId = uuid(),
    segment = uuid(),
    folderId = uuid();
  const folder = fs.realpathSync.native(
    fs.mkdtempSync(path.join(outer, "source-")),
  );
  /** 仅为临时仓库生成固定测试基准，禁用用户钩子及签名配置。 */
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: folder, env: { HOME: outer, PATH: "/usr/bin:/bin" } },
    );
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(folder, "sample.txt"), "sample");
  git("add", ".");
  git("commit", "-qm", "test");
  const s = fs.lstatSync(folder, { bigint: true });
  db.putChatProject({
    id: projectId,
    name: "验证项目",
    pinned: false,
    folders: [
      {
        id: folderId,
        path: folder,
        identity: [s.dev, s.ino, s.birthtimeNs].join("/"),
      },
    ],
    primaryFolderId: folderId,
  });
  const providerId = uuid();
  const choice = {
    providerId,
    protocol: "chat",
    host: "https://example.invalid/v1",
    model: "demo",
    mode: "chat",
    effort: "auto",
  };
  db.putChatProvider({
    id: providerId,
    name: "测试模型",
    models: ["demo"],
    preferred: "demo",
    enabled: true,
    host: choice.host,
    protocol: "chat",
  });
  // 单独绑定临时账号，模型目录和授权回执由下方测试替身提供。
  const localId = uuid();
  const local = {
    ...choice,
    protocol: "codex",
    providerId: uuid(),
    codexAuthId: uuid(),
    host: "codex://local",
  };
  db.putCodexAccount({
    id: local.codexAuthId,
    source: "managed",
    homeKey: uuid(),
    name: "测试认证",
    identityKey: uuid(),
    status: "已登录",
    createdAt: Date.now(),
  });
  db.putChatProvider({
    id: local.providerId,
    name: "本地测试",
    models: [local.model],
    enabled: true,
    host: local.host,
    protocol: local.protocol,
    codexAuthId: local.codexAuthId,
  });
  db.putChatThread({
    id: localId,
    title: "独立审批入口",
    projectId,
    updated: Date.now(),
    pinned: true,
    archived: false,
    choice: local,
  });
  const snapshot = {
    folderId,
    name: "示例源码",
    captured: Date.now(),
    files: 3,
    excluded: 2,
  };
  const thread = {
    id,
    title: "只读待确认",
    projectId,
    updated: Date.now(),
    pinned: false,
    archived: false,
    choice,
    segment,
    snapshot,
  };
  db.putChatThread(thread);
  db.putChatThread({
    id: ordinary,
    title: "旧版普通会话",
    projectId,
    updated: Date.now(),
    pinned: false,
    archived: false,
    choice,
  });
  const turn = {
    id: uuid(),
    input: { text: "阅读示例", files: [] },
    reply: "以前的只读回复",
    choice,
    providerName: "测试模型",
    status: "已完成",
    time: Date.now(),
    snapshot,
    segment,
  };
  db.putChatTurn(id, turn);
  const development = {
    ...snapshot,
    development: { kind: "edit", revision: 2 },
  };
  const dev = {
    ...thread,
    id: uuid(),
    title: "开发待确认",
    segment: uuid(),
    snapshot: development,
  };
  db.putChatThread(dev);
  db.putChatTurn(dev.id, {
    ...turn,
    id: uuid(),
    segment: dev.segment,
    nativeDecisions: [
      {
        kind: "命令提权",
        decision: "已拦截",
        resolved: true,
        time: Date.now(),
      },
    ],
    snapshot: { ...development, development: { kind: "verify", revision: 2 } },
  });
  const direct = {
    ...thread,
    pinned: true,
    id: uuid(),
    title: "直接开发待确认",
    segment: uuid(),
    snapshot: { ...snapshot, direct: "full" },
  };
  db.putChatThread(direct);
  db.putChatTurn(direct.id, {
    ...turn,
    id: uuid(),
    segment: direct.segment,
    nativeDecisions: [
      {
        kind: "命令提权",
        decision: "自动拒绝",
        resolved: true,
        time: Date.now(),
      },
    ],
    snapshot: { ...snapshot, direct: "auto_review" },
  });
  const missing = {
    ...direct,
    id: uuid(),
    segment: uuid(),
    title: "工作树待确认",
    snapshot: {
      ...direct.snapshot,
      worktree: uuid(),
      name: "Worktree · 已移除",
    },
  };
  db.putChatThread(missing);
  db.putChatTurn(missing.id, {
    ...turn,
    id: uuid(),
    snapshot: missing.snapshot,
    segment: missing.segment,
  });
  const interrupted = uuid();
  db.putChatThread({
    ...dev,
    id: interrupted,
    archived: true,
    title: "中断的开发",
  });
  db.putChatTurn(interrupted, {
    ...turn,
    id: uuid(),
    status: "生成中",
    reply: "",
    snapshot: development,
    segment: dev.segment,
  });
  db.close();
  app = await desktop.launch();
  page = await app.firstWindow();
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  const crash = await page.evaluate(
    (id) => window.hub.call({ op: "chatRead", id }),
    interrupted,
  );
  assert.equal(crash.turns.at(-1).status, "已停止");
  assert(!crash.nativeReviews?.length);
  console.log("重启后中断轮已停止，未恢复审批");
  const errors = [];
  page.setDefaultTimeout(5500);
  page.on("pageerror", (e) => errors.push(e.message));
  /** 通过精确的无障碍名称操作当前窗口，避免同名历史标签干扰。 */
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const popup = page.locator(".chat-access-popup:popover-open");
  const modes = page.getByRole("menu", { name: "工作方式" });
  const approvals = page.getByRole("menu", { name: "审批方式" });
  const option = (name) =>
    popup.getByRole("menuitemradio", { name, exact: true });
  const useTree = page.getByRole("checkbox", { name: "使用独立工作树" });
  /** 按钮只展示图标，提示和读屏名称保留档位，两处盾牌独立着色。 */
  async function checkShield(name, color) {
    const shield = btn(name).locator(
      'svg[aria-hidden="true"]:has(linearGradient)',
    );
    await shield.waitFor();
    assert.equal((await btn(name).innerText()).trim(), "");
    assert((await btn(name).getAttribute("title")).includes(name));
    const actual = await shield.evaluate((svg) => {
      const gradient = svg.querySelector("linearGradient");
      const path = svg.querySelector("path");
      if (
        document.getElementById(gradient.id) !== gradient ||
        path.getAttribute("fill") !== `url(#${gradient.id})`
      )
        throw Error("审批按钮引用了错误的渐变");
      return gradient.querySelector("stop").getAttribute("stop-color");
    });
    assert.equal(actual, color, name);
  }
  /** 两个菜单均在触发按钮上方显示，不遮挡按钮或创建居中对话框。 */
  async function checkMenu(label) {
    await popup.waitFor();
    const box = await popup.boundingBox();
    const anchor = await btn(label).boundingBox();
    assert(box && anchor && box.width <= 320 && box.height > 120);
    assert(
      Math.abs(box.x - anchor.x) <= 1 &&
        box.y > 0 &&
        box.y + box.height < anchor.y,
    );
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert(await popup.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  }
  // 替换临时账号的审批应答与列表事件，其他调用保留原有 IPC 路径。
  await app.evaluate(
    (
      { ipcMain, BrowserWindow },
      { id, turnId, nonces, local, localId, snapshot, projectId, folder },
    ) => {
      let grant;
      // 仅在授权成功后推进版本，取消不改变原票据。
      let grantIndex = 0;
      // 第一次取消、第二次允许，用同一工作树验证两种回执后的图标。
      let cancelFull = true;
      const handler = ipcMain._invokeHandlers.get("hub:call");
      let checkingDirect = true;
      const requests = nonces.slice(0, 3).map((nonce) => ({
        nonce,
        turnId,
        deadline: Date.now() + 120000,
        files: ["sample/package.json", "sample/" + "x".repeat(200) + ".d.ts"],
        checking: false,
      }));
      requests.unshift({
        nonce: nonces[3],
        turnId,
        direct: true,
        deadline: Date.now() + 120000,
        files: ["命令提权 · 在系统窗口核对范围"],
        checking: false,
      });
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (e, cmd) => {
        if (cmd.op === "chatCodexEfforts" && cmd.id === local.providerId)
          return {
            data: [
              {
                model: local.model,
                efforts: ["medium"],
                defaultEffort: "medium",
              },
            ],
          };
        if (cmd.op === "chatAccessSet" && cmd.id === localId) {
          if (
            cmd.mode !== "direct" ||
            cmd.folderId !== snapshot.folderId ||
            cmd.projectId !== projectId ||
            cmd.version !== grant?.version ||
            cmd.choice.providerId !== local.providerId ||
            (grant && (cmd.worktree !== grant.worktree || cmd.setup))
          )
            throw Error("审批切换改变了授权范围或重复执行初始化命令");
          if (cmd.approval === "full" && cancelFull) {
            cancelFull = false;
            return { data: null };
          }
          grant = {
            ...snapshot,
            id: localId,
            projectId,
            path: folder,
            account: "临时账号",
            providerId: local.providerId,
            version: nonces[grantIndex++],
            segment: turnId,
            direct: cmd.approval,
            worktree: cmd.worktree,
          };
          return { data: grant };
        }
        if (cmd.op === "chatNativeDecision" || cmd.op === "chatStop") {
          if (cmd.id !== id || cmd.turnId !== turnId)
            throw Error("session mismatch");
          if (cmd.op === "chatNativeDecision") {
            if (
              cmd.nonce !== requests[0].nonce ||
              (checkingDirect
                ? cmd.file !== 0
                : requests.length === 3
                  ? cmd.file !== 1
                  : cmd.file !== undefined)
            )
              throw Error("decision mismatch");
          } else if (requests.length !== 1) throw Error("stop mismatch");
          requests.shift();
          checkingDirect = false;
          BrowserWindow.getAllWindows()[0].webContents.send("hub:event", {
            kind: "chat",
            id,
          });
          return {};
        }
        const r = await handler(e, cmd);
        if (cmd.op === "chatRead" && cmd.id === id && requests.length)
          r.data.nativeReviews = requests;
        if (cmd.op === "chatList" && grant) r.data.readAccess = [grant];
        if (cmd.op === "chatList" && requests.length)
          r.data.pendingApprovals = { [id]: requests.length };
        return r;
      });
    },
    {
      id: dev.id,
      turnId: uuid(),
      nonces: [uuid(), uuid(), uuid(), uuid()],
      local,
      localId,
      snapshot,
      projectId,
      folder,
    },
  );
  await btn("对话").click();
  await page.getByText("工作树待确认", { exact: true }).first().click();
  await page.getByText(/上次为直接开发 · Worktree · 已移除/).waitFor();
  await btn("待授权").click();
  await option("直接开发").click();
  await page.getByLabel("起始分支").waitFor();
  await btn("审批方式 · 帮我审批").waitFor();
  assert(await useTree.isChecked());
  assert(await btn("确认直接开发").isDisabled());
  await page.keyboard.press("Escape");
  await page.getByText("旧版普通会话", { exact: true }).first().click();
  await app.evaluate(({ dialog }, root) => {
    dialog.showMessageBox = async (_win, opts) => {
      if (
        !opts.message.includes("Worktree") ||
        !opts.detail.includes(root) ||
        opts.defaultId !== 0
      )
        throw Error("unexpected confirmation");
      return { response: 1 };
    };
  }, folder);
  const tid = await page.evaluate(
    ({ projectId, folderId }) =>
      window.hub.call({
        op: "chatWorktree",
        projectId,
        folderId,
        action: { kind: "create" },
      }),
    { projectId, folderId },
  );
  assert(tid);
  const wt = (
    await page.evaluate(
      ({ projectId, folderId }) =>
        window.hub.call({ op: "chatWorktrees", projectId, folderId }),
      { projectId, folderId },
    )
  ).items[0];
  await page.getByText("独立审批入口", { exact: true }).first().click();
  await btn("帮我审批").click();
  await checkMenu("帮我审批");
  assert(await option("帮我审批").isChecked());
  await btn("直接开发").click();
  await checkMenu("直接开发");
  assert(await option("直接开发").isChecked());
  await page.keyboard.press("Escape");
  await popup.waitFor({ state: "hidden" });
  await btn("帮我审批").click();
  await approvals.locator('[aria-checked="true"]:focus').waitFor();
  // 滑过完全访问只预览，移出面板释放不改变审批或进入授权设置。
  const rail = popup.locator(".chat-approval-rail");
  const heading = popup.locator(".chat-approval-heading");
  /** 标题说明保持单行，避免拖动跨档时浮层变高。 */
  async function checkHint() {
    assert(
      await heading.locator("span").evaluate(
        (el) => el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)),
      ),
    );
  }
  const bounds = await rail.boundingBox();
  const middle = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  await page.mouse.move(middle, centerY);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 10, centerY);
  await heading.getByText("完全访问权限", { exact: true }).waitFor();
  assert(await option("帮我审批").isChecked());
  await checkShield("帮我审批", "#FFDF7A");
  await page.mouse.move(bounds.x + bounds.width + 50, centerY);
  await page.mouse.up();
  await heading.getByText("帮我审批", { exact: true }).waitFor();
  await page.keyboard.press("ArrowLeft");
  await heading.getByText("请求批准", { exact: true }).waitFor();
  assert(await option("帮我审批").isChecked());
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowUp");
  assert(
    await option("请求批准").evaluate((el) => el === document.activeElement),
  );
  await page.keyboard.press("Enter");
  await popup.waitFor({ state: "hidden" });
  await btn("请求批准").click();
  // 点击轨道最右端也必须先进入目录核对，Esc 后保留原草稿。
  await rail.click({ position: { x: bounds.width - 10, y: bounds.height / 2 } });
  await btn("审批方式 · 完全访问权限").waitFor();
  await checkShield("审批方式 · 完全访问权限", "#FE9B99");
  await checkShield("请求批准", "#88E3B2");
  await page.keyboard.press("Escape");
  await btn("请求批准").waitFor();
  await btn("直接开发").click();
  await option("直接开发").click();
  await btn("审批方式 · 请求批准").waitFor();
  await checkShield("审批方式 · 请求批准", "#88E3B2");
  await useTree.check();
  await page.getByText(wt.path, { exact: true }).click();
  await page.getByLabel("初始化命令").fill("echo setup");
  await useTree.uncheck();
  assert.equal(await page.getByLabel("初始化命令").count(), 0);
  assert(await btn("确认直接开发").isEnabled());
  await useTree.check();
  assert(await btn("确认直接开发").isDisabled());
  await page.getByText(wt.path, { exact: true }).click();
  assert.equal(await page.getByLabel("初始化命令").inputValue(), "");
  await page.getByLabel("初始化命令").fill("echo setup");
  await btn("确认直接开发").click();
  await btn("请求批准").click();
  assert(await option("请求批准").isChecked());
  await option("完全访问权限").click();
  await btn("请求批准").click();
  assert(await option("请求批准").isChecked());
  await checkShield("请求批准", "#88E3B2");
  // 从已授权工作树拖到自动审批，松手后沿用原目录，且不重放初始化命令。
  const activeRail = await rail.boundingBox();
  const y = activeRail.y + activeRail.height / 2;
  await page.mouse.move(activeRail.x + activeRail.height / 2, y);
  await page.mouse.down();
  await page.mouse.move(activeRail.x + activeRail.width / 2, y);
  await heading.getByText("帮我审批", { exact: true }).waitFor();
  assert(await option("请求批准").isChecked());
  await page.mouse.up();
  await btn("帮我审批").waitFor();
  await checkShield("帮我审批", "#FFDF7A");
  await btn("直接开发").waitFor();
  for (const width of [920, 1220]) {
    await app.evaluate(
      ({ BrowserWindow }, w) =>
        BrowserWindow.getAllWindows()[0].setSize(w, 760),
      width,
    );
    await page.waitForTimeout(120);
    await btn("帮我审批").click();
    await checkMenu("帮我审批");
    await checkHint();
    // 输入框中部可能被上方菜单覆盖，点击菜单左侧的可见输入区域。
    await page.getByLabel("输入消息", { exact: true }).click({
      position: { x: 8, y: 10 },
    });
    await popup.waitFor({ state: "hidden" });
    assert(
      await page.locator(".chat-controls").evaluate((el) => {
        const send = el.querySelector(".chat-send").getBoundingClientRect();
        const model = el.querySelector(".model-select").getBoundingClientRect();
        return (
          el.scrollWidth <= el.clientWidth + 1 &&
          Math.abs(send.right - el.getBoundingClientRect().right) <= 1 &&
          Math.abs(send.top - model.top) < 6
        );
      }),
    );
  }
  await btn("帮我审批").click();
  await option("完全访问权限").click();
  await checkShield("完全访问权限", "#FE9B99");
  // 输入区只突出高风险档位，真实授权目录与账号仍能悬停核对。
  const status = page.locator(".chat-access-status > span");
  const hint = page.locator(".chat-hint > span:first-child");
  const box = page.getByLabel("输入消息", { exact: true });
  assert.equal(await status.innerText(), "完全访问 · 独立目录 · 未自动合并");
  assert.equal(await status.getAttribute("title"), folder + "\n临时账号");
  assert.equal(await status.locator(".chat-full-warning").innerText(), "完全访问");
  assert.equal(await hint.innerText(), "测试认证 · 对话和引用将发送至 OpenAI");
  assert.equal(await hint.getByText("测试认证").getAttribute("title"), "临时账号");
  assert.match(await page.locator(".chat-controls .chat-model-trigger").getAttribute("title"), /本地 Codex.*按需联网、生图/);
  assert.equal(await box.getAttribute("placeholder"), "输入消息，@ 引用资料，/ 命令，$ 技能");
  console.log(
    "独立审批入口、三档盾牌、首次选择、Worktree 换档、取消授权与工具栏布局通过（授权替身）",
  );
  await page.getByText("旧版普通会话", { exact: true }).first().click();
  await btn("普通对话").waitFor();
  assert.equal(await status.count(), 0);
  assert.equal(await box.getAttribute("placeholder"), "输入消息，@ 引用资料，/ 命令");
  assert.equal(await hint.innerText(), "对话和附件将发送至 测试模型");
  fs.writeFileSync(path.join(wt.path, "sample.txt"), "edit");
  await btn("普通对话").click();
  await option("直接开发").click();
  await useTree.check();
  await page.getByText(wt.path, { exact: true }).click();
  // HTTP 模型不能授权开发，目录管理只允许对已登记的工作树操作。
  assert(await page.getByLabel("初始化命令").isDisabled());
  await page.getByText(/限时 90 秒/).waitFor();
  await page.getByText(/查看变更（最多/).click();
  await page.getByText(/M sample.txt/).waitFor();
  assert(await useTree.isChecked());
  assert(await btn("确认直接开发").isDisabled());
  await btn("审批方式 · 帮我审批").waitFor();
  for (const width of [920, 1220]) {
    await app.evaluate(
      ({ BrowserWindow }, w) =>
        BrowserWindow.getAllWindows()[0].setSize(w, 760),
      width,
    );
    await page.waitForTimeout(140);
    assert(
      await page
        .locator(".chat-access-options")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
  }
  await btn("清理工作树").click();
  await page.getByText(/工作树仍有修改/).waitFor();
  fs.writeFileSync(path.join(wt.path, "sample.txt"), "sample");
  await btn("清理工作树").click();
  await page.getByText(wt.path, { exact: true }).waitFor({ state: "detached" });
  assert(!fs.existsSync(wt.path));
  console.log("真实检出、变更摘要、带改动清理拦截、普通移除及面板布局通过");
  await page.keyboard.press("Escape");
  await btn("普通对话").click();
  await modes.waitFor();
  assert.deepEqual(
    await modes
      .getByRole("menuitemradio")
      .evaluateAll((items) =>
        items.map((item) => item.getAttribute("aria-label")),
      ),
    ["直接开发", "项目只读", "副本开发", "副本只读"],
  );
  await option("直接开发").click();
  assert(!(await useTree.isChecked()));
  await btn("审批方式 · 帮我审批").waitFor();
  assert(await btn("确认直接开发").isDisabled());
  assert.equal(await approvals.count(), 0);
  await btn("审批方式 · 帮我审批").click();
  assert(await option("帮我审批").isChecked());
  await option("完全访问权限").click();
  await page.getByText(/可读写电脑上的所有文件/).waitFor();
  for (const width of [920, 1220]) {
    await app.evaluate(
      ({ BrowserWindow }, w) =>
        BrowserWindow.getAllWindows()[0].setSize(w, 760),
      width,
    );
    await page.waitForTimeout(120);
    assert(
      await page
        .locator(".chat-access-options")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
  }
  await btn("审批方式 · 完全访问权限").click();
  await checkHint();
  await btn("返回开发设置").click();
  await btn("审批方式 · 完全访问权限").waitFor();
  await useTree.check();
  await btn("审批方式 · 帮我审批").waitFor();
  await checkShield("审批方式 · 帮我审批", "#FFDF7A");
  await page.keyboard.press("Escape");
  await btn("普通对话").click();
  await option("项目只读").click();
  assert.equal(await useTree.count(), 0);
  assert(await btn("确认项目只读").isDisabled());
  assert.equal(await page.locator(".chat-approval-trigger").count(), 0);
  console.log("默认审批、切档、完全访问警示、HTTP 限制及布局通过");
  await page.getByRole("radio").waitFor();
  assert.equal(await page.getByRole("radio").count(), 1);
  await btn("返回工作方式").click();
  await option("副本开发").click();
  assert.equal(await btn("确认副本开发").isDisabled(), true);
  const dep = page.getByRole("checkbox", { name: /复制本地依赖/ });
  assert(!(await dep.isChecked()));
  await dep.check();
  assert(await dep.isChecked());
  await btn("返回工作方式").click();
  await option("副本只读").click();
  assert(await btn("确认副本只读").isDisabled());
  await page.keyboard.press("Escape");
  await page.getByText("直接开发待确认", { exact: true }).first().click();
  await page.getByText(/上次为直接开发/).waitFor();
  await page.getByText(/原生审批 1 · 自动拒绝/).click();
  await btn("待授权").click();
  await option("直接开发").click();
  await btn("审批方式 · 帮我审批").click();
  assert(!(await option("完全访问权限").isChecked()));
  await btn("返回开发设置").click();
  await page.keyboard.press("Escape");
  console.log("历史直接开发和失效工作树未恢复完全访问");
  await page.getByText("开发待确认", { exact: true }).first().click();
  const region = page.getByRole("region", { name: "原生审批" });
  await region.waitFor();
  await region.getByText(/待审批 4/).waitFor();
  await region.getByText("核对请求").click();
  console.log("人工审批交互通过");
  await page.getByText("待批 3", { exact: true }).first().waitFor();
  for (const width of [920, 1220]) {
    await app.evaluate(
      ({ BrowserWindow }, w) =>
        BrowserWindow.getAllWindows()[0].setSize(w, 760),
      width,
    );
    await page.waitForTimeout(100);
    assert(await region.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  }
  await region.getByRole("radio").nth(1).check();
  await region.getByText("核对所选文件").first().click();
  await region.getByText(/待审批 2/).waitFor();
  await region.getByText("拒绝本次").first().click();
  await region.getByText(/待审批 1/).waitFor();
  await region.getByText("停止本轮").click();
  await region.waitFor({ state: "detached" });
  await page.getByText(/原生审批 1 · 已拦截/).click();
  console.log("并发审批、拒绝及停止交互通过");
  await page.getByText(/临时验证 · 变更不保留/).waitFor();
  await page.getByText(/上次为副本开发 v2/).waitFor();
  assert(await page.locator(".chat-controls .chat-send").isDisabled());
  await btn("待授权").click();
  await option("副本开发").click();
  assert(await btn("确认副本开发").isDisabled());
  assert(!(await dep.isChecked()));
  await btn("返回工作方式").click();
  await modes.getByRole("menuitem", { name: "撤销并切回普通对话" }).click();
  await btn("普通对话").waitFor();
  const prior = await page.evaluate(
    (id) => window.hub.call({ op: "chatRead", id }),
    dev.id,
  );
  assert(
    !prior.thread.snapshot &&
      prior.turns[0].snapshot.development.revision === 2,
  );
  await page.getByText("只读待确认", { exact: true }).first().click();
  await btn("待授权").waitFor();
  assert.equal(await page.locator(".chat-segment").count(), 1);
  await page.getByLabel("输入消息", { exact: true }).fill("未发草稿");
  assert(await page.locator(".chat-controls .chat-send").isDisabled());
  await btn("待授权").click();
  await modes.getByRole("menuitem", { name: "撤销并切回普通对话" }).click();
  await btn("普通对话").waitFor();
  assert.equal(
    await page.getByLabel("输入消息", { exact: true }).inputValue(),
    "未发草稿",
  );
  await btn("引用上一轮").click();
  await btn("加入引用").click();
  const saved = await page.evaluate(
    (id) => window.hub.call({ op: "chatRead", id }),
    id,
  );
  assert(!saved.thread.snapshot && saved.turns[0].snapshot);
  assert.equal(saved.turns.length, 1);
  assert.notEqual(saved.thread.segment, segment);
  const hidden = await app.evaluate(
    ({ BrowserWindow }) =>
      !BrowserWindow.getAllWindows().some((w) => w.isVisible()),
  );
  assert(hidden);
  for (const width of [1220, 920]) {
    await app.evaluate(
      ({ BrowserWindow }, w) =>
        BrowserWindow.getAllWindows()[0].setSize(w, 760),
      width,
    );
    await page.waitForTimeout(120);
    const overflow = await page.evaluate(() =>
      ["body", ".chat-controls", ".chat-main"].filter((s) => {
        const el = document.querySelector(s);
        return el?.scrollWidth > el?.clientWidth + 1;
      }),
    );
    assert.deepEqual(overflow, []);
  }
  assert.deepEqual(errors, []);
  console.log(
    "普通、只读、副本开发、副本只读、撤权、引用、草稿和 920 / 1220 像素窗口通过",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  fs.rmSync(outer, { recursive: true, force: true });
}
