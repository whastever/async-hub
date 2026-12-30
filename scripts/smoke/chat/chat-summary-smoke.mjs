import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

const { Store } = createRequire(import.meta.url)("../../../apps/engine/src/store.ts");
const {TurnRestore}=createRequire(import.meta.url)("../../../apps/engine/src/development/turn-restore.ts");
const {TurnChanges}=createRequire(import.meta.url)("../../../apps/engine/src/development/turn-changes.ts");
const outer = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-summary-"));
process.env.HOME = outer;
process.env.CODEX_HOME = path.join(outer, "empty-codex");
const desktop = desktopTest({ parent: outer });
let app,observer;
try {
  const projectId = randomUUID(),
    folderId = randomUUID(),
    gitId = randomUUID(),
    planId = randomUUID(),
    normalId = randomUUID(),
    devId = randomUUID(),
    id = randomUUID();
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(outer, "project-")));
  const stat = fs.lstatSync(folder, { bigint: true });
  const db = new Store(path.join(desktop.profile, "hub.sqlite"));
  db.putChatProject({
    id: projectId,
    name: "开发项目",
    pinned: false,
    primaryFolderId: folderId,
    folders: [
      {
        id: folderId,
        path: folder,
        identity: [stat.dev, stat.ino, stat.birthtimeNs].join("/"),
      },
    ],
  });
  const choice = {
    providerId: randomUUID(),
    model: "demo",
    mode: "chat",
    effort: "auto",
    protocol: "codex",
    host: "codex://local",
  };
  const snapshot = {
    folderId,
    name: "谈话",
    captured: Date.now(),
    files: 0,
    excluded: 0,
    direct: "auto_review",
  };
  const segment = randomUUID();
  db.putChatThread({
    id,
    choice,
    projectId,
    title: "文案验证",
    updated: Date.now(),
    pinned: true,
    archived: false,
    segment,
    snapshot,
  });
  /** 临时项目里构造连续对话、审批切换、工作树和中断记录。 */
  function addTurn(n, scope, status = "已完成", section = segment) {
    db.putChatTurn(id, {
      id: randomUUID(),
      time: Date.now() + n,
      input: { text: "示例提问 " + n, files: [] },
      reply: "示例回复",
      choice,
      providerName: "测试模型",
      status,
      segment: section,
      snapshot: scope,
    });
  }
  addTurn(1, snapshot);
  addTurn(2, snapshot);
  addTurn(3, { ...snapshot, direct: "user" });
  addTurn(4, { ...snapshot, direct: "user" }, "已停止");
  const tree = {
    ...snapshot,
    worktree: randomUUID(),
    name: "Worktree · 示例",
    direct: "full",
  };
  addTurn(5, tree, "失败", randomUUID());
  addTurn(6, { ...snapshot, direct: undefined }, "已完成", randomUUID());
  /** 只向隔离库写入合成会话，不连接供应商。 */
  function seed(threadId, title, mode, scope, data) {
    const model = { ...choice, mode };
    db.putChatThread({
      id: threadId,
      choice: model,
      projectId,
      title,
      updated: Date.now(),
      pinned: true,
      archived: false,
      segment,
      snapshot: scope,
    });
    db.putChatTurn(threadId, {
      id: randomUUID(),
      time: Date.now(),
      choice: model,
      providerName: "测试模型",
      snapshot: scope,
      segment,
      status: "已完成",
      input: { text: "整理项目资料", files: [] },
      reply: "已整理。",
      ...data,
    });
  }
  seed(gitId, "项目资料", "chat", snapshot, {
    input: {
      text: "整理项目资料，生成一份目录索引",
      files: [{ name: "目录说明.md", type: "text", data: "临时附件正文" }],
    },
    reply:
      "已按主题整理项目资料，生成了目录索引。\n\n[项目索引.md](docs/index.md) · [参考文档](https://example.org/guide)\n\n`[不是来源](https://example.invalid)`",
    plan: [
      { status: "completed", step: "检查目录结构" },
      { status: "completed", step: "整理项目资料" },
      { status: "completed", step: "生成目录索引" },
    ],
    operations: { 0: { kind: "search", state: "done" } },
    activity: ["已搜索网页：Markdown 目录规范"],
  });
  seed(planId, "计划示例", "plan", undefined, {
    reply: "## 整理方案\n1. 检查文件\n2. 按类型归档",
  });
  seed(normalId, "普通示例", "chat", undefined, {
    reply: "普通回答。",
    generatedImages: [
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    ],
  });
  const dev = {
    ...snapshot,
    direct: undefined,
    development: { kind: "edit", revision: 3 },
  };
  seed(devId, "副本示例", "chat", dev, {});
  // 真实落盘的轮次证据在窗口重开后仍只显示数量，未授权时不能泄漏相对路径。
  const original={id:folderId,path:folder,identity:[stat.dev,stat.ino,stat.birthtimeNs].join("/")};
  const grant={view:{...snapshot,id:gitId,version:gitId,keepChanges:true,projectId,providerId:choice.providerId,account:"本地测试"},source:original,plan:{base:fs.realpathSync(outer),root:original,account:{key:"test",fallback:[]}}};
  const turn=db.chatTurns(gitId)[0].id;
  fs.writeFileSync(path.join(folder,"before.ts"),"原有行\n旧值\n");
  fs.writeFileSync(path.join(folder,"manual.ts"),"前\n");
  const sample=db.changes.start(grant,folder,gitId,turn,randomUUID());
  const signal=new AbortController().signal;
  await sample.begin(signal);
  sample.events.receive("item/completed",{item:{id:"a",type:"fileChange",status:"completed",
    changes:[{path:"before.ts",kind:{type:"update"},diff:"@@ -2 +2 @@\n-旧值\n+新值\n"}]}});
  fs.writeFileSync(path.join(folder,"before.ts"),"原有行\n新值\n");
  fs.writeFileSync(path.join(folder,"manual.ts"),"手工修改\n");
  await sample.seal(signal);
  db.changes.finish(sample.record,grant);
  // 取真实引擎生成的历史差异投影交给 IPC 替身。磁盘随后有新修改也不能换掉历史版本。
  fs.writeFileSync(path.join(folder,"manual.ts"),"后来写入的内容");
  const query={op:"chatTurnDiff",projectId,id:gitId,version:gitId,turn};
  const list=await db.changes.review(grant,query,false);
  const details=await Promise.all(list.files.map((_,index)=>db.changes.review(grant,{...query,detail:{attempt:list.attempt,index,pair:"turn"}},false)));
  db.changes.start(grant,folder,id,db.chatTurns(id)[3].id,randomUUID());
  db.setPrefs({ ...db.settings(), collapseTestFiles: true, diffMarkers: "color" });
  db.close();
  // 只读接入测试副本。原生授权与确认由测试桥代替，真实写入器只接触临时文件夹。
  observer=new DatabaseSync(path.join(desktop.profile,"hub.sqlite"),{readOnly:true});
  const changes=new TurnChanges(observer);
  const restore=new TurnRestore(changes,path.resolve("resources/patch.node"));
  const captured=changes.record(gitId,turn);
  if(process.platform==="darwin")Object.assign(details[0],restore.availability(grant,captured,0));
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  // 真实状态读取由引擎测试覆盖，隐藏窗口只模拟运行授权和本地 Git 回执。
  await app.evaluate(
    (
      { ipcMain, BrowserWindow },
      { gitId, devId, snapshot, projectId, segment, dev, list, details, turn },
    ) => {
      BrowserWindow.getAllWindows()[0].setSize(1560, 930);
      const original = ipcMain._invokeHandlers.get("hub:call");
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (e, cmd) => {
        // 两个文件的原始清单始终完整。展开只影响详情请求，绝不调用回写。
        if (cmd.op === "chatDevelopmentDiff" && cmd.id === devId) {
          if (cmd.detail) {
            const text = cmd.detail.index ? "business-file" : "test-file";
            return { data: { kind: "detail", saved: { text, size: text.length } } };
          }
          return {
            data: {
              kind: "list",
              scan: "fixture",
              checked: Date.now(),
              changes: ["src/plan.test.ts", "src/plan.ts"].map((path, index) => ({
                path,
                index,
                kind: "新增",
                state: "待审阅",
              })),
            },
          };
        }
        if(cmd.op==="chatSourceRead"||cmd.op==="chatSourceList"){
          // 沿用隔离授权替身，选中的文件通过真实的绑定目录读取。会话和授权先匹配。
          const {grant,...scope}=cmd.scope;
          if(grant?.id!==gitId||grant.version!==gitId||scope.folderId!==snapshot.folderId)throw Error("源码跨会话或跨目录");
          return original(e,{...cmd,scope});
        }
        if(cmd.op==="chatTurnApply"){
          if(cmd.id!==gitId||cmd.turn!==turn||cmd.attempt!==list.attempt||cmd.index!==0)throw Error("写入范围不符");
          globalThis.turnRequest=cmd;
          return new Promise(resolve=>{globalThis.answerTurn=(answer,available)=>{
             Object.assign(details[0],available);
             globalThis.turnRequest=undefined;
             resolve(answer);
          }});
        }
        if(cmd.op==="chatTurnDiff"){
          if(cmd.id!==gitId||cmd.turn!==turn||cmd.detail&&cmd.detail.attempt!==list.attempt)throw Error("跨轮读取");
          return {data:cmd.detail?details[cmd.detail.index]:list};
        }
        if (cmd.op === "chatGitSummary") {
          if (cmd.id !== gitId) throw Error("误读其他项目");
          globalThis.gitReads = (globalThis.gitReads || 0) + 1;
          return {
            data: {
              branch: "main",
              total: 2,
              files: [
                { path: "docs/index.md", status: "A" },
                { path: "README.md", status: "M" },
              ],
            },
          };
        }
        const result = await original(e, cmd);
        if (cmd.op === "chatList")
          result.data.readAccess = [
            {
              ...snapshot,
              id: gitId,
              projectId,
              version: gitId,
              segment,
              account: "本地测试",
            },
            { ...dev, id: devId, projectId, version: devId, segment },
          ];
        return result;
      });
    },
    { gitId, devId, snapshot, projectId, segment, dev, list, details, turn },
  );
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  /** 只点击当前窗口中精确匹配的按钮。 */
  const btn = (name) => page.getByRole("button", { name, exact: true });
  /** 从会话列表切换，等待正文和对应摘要都已更新。 */
  async function open(title) {
    await page
      .locator(".chat-history")
      .getByText(title, { exact: true })
      .first()
      .click();
    await page
      .locator(".chat-toolbar strong")
      .getByText(title, { exact: true })
      .waitFor();
    await page.locator(".chat-turn").first().waitFor();
  }
  await btn("对话").click();
  await page.getByText("文案验证", { exact: true }).first().click();
  const rows = page.locator(".chat-turn");
  await rows.nth(5).waitFor();
  const actual = await rows.evaluateAll((list) =>
    list.map((row) =>
      Array.from(row.querySelectorAll(".chat-segment"), (el) => el.innerText),
    ),
  );

  assert.deepEqual(actual.slice(0, 5), [
    ["谈话 · 直接开发 · 帮我审批"],
    [],
    ["谈话 · 直接开发 · 请求批准"],
    ["修改不会回滚"],
    ["Worktree · 示例 · 直接开发 · 完全访问权限 · 不带上文 · 修改不会回滚"],
  ]);
  assert.equal(actual[5].length, 1);
  assert.match(actual[5][0], /项目只读/);
  assert.equal(
    await rows.first().locator(".chat-segment").getAttribute("title"),
    "直接修改原文件",
  );
  await rows.nth(3).getByText("变更采集中断 · 请核对实际文件").waitFor();
  console.log("6 轮文案和证据中断降级检查通过");
  const panel = page.getByRole("complementary", { name: "对话摘要" });
  await open("项目资料");
  const evidence=page.locator(".chat-changes");
  await evidence.getByText("本轮改动 1 · 期间观察到 1 · 不完整 0").click();
  await evidence.getByText(/变化可能来自命令/).waitFor();
  assert.doesNotMatch(await evidence.innerText(),/原有行|旧值|新值/);
  await evidence.getByRole("button",{name:"查看 2 个文件"}).click();
  const history=page.getByRole("dialog").filter({hasText:"本轮文件差异"});
  await history.getByText("新值",{exact:true}).waitFor();
  assert.doesNotMatch(await history.innerText(),/后来写入/);
  await history.getByRole("button",{name:"在项目文件中查看",exact:true}).click();
  const browsing=page.getByRole("dialog",{name:"项目文件 · 只读",exact:true});
  await browsing.locator(".source-code").getByText("新值",{exact:true}).waitFor();
  await browsing.getByRole("button",{name:"关闭",exact:true}).click();
  await history.getByText("新值",{exact:true}).waitFor();
  console.log("✓ 轮次差异打开当前文件，退出后仍停在原轮次");
  if(process.platform==="darwin"){
    /** 将界面真实提交交给原生交换器，观察确认取消、成功和后续编辑冲突。 */
    async function operate(label,decision){
      await history.getByRole("button",{name:label,exact:true}).click();
      const until=Date.now()+5000;
      let command;
      while(Date.now()<until&&!(command=await app.evaluate(()=>globalThis.turnRequest)))await new Promise(done=>setTimeout(done,15));
      assert(command);
      let result;
      try{
        const {ticket}=await restore.submit(grant,command,"preview",()=>{});
        result={data:await restore.submit(grant,command,decision+":"+ticket,()=>{})};
      }catch(e){result={error:e.message}}
      await app.evaluate((_,[answer,available])=>globalThis.answerTurn(answer,available),[result,restore.availability(grant,captured,0)]);
      await history.getByText(result.error??result.data.message,{exact:true}).waitFor();
      return result;
    }
    const undo="撤销此文件的本轮修改",redo="重做此文件的本轮修改";
    const file=path.join(folder,"before.ts");
    assert.match((await operate(undo,"cancel")).data.message,/取消/);
    assert.equal(fs.readFileSync(file,"utf8"),"原有行\n新值\n");
    await operate(undo,"accept");
    assert.equal(fs.readFileSync(file,"utf8"),"原有行\n旧值\n");
    await operate(redo,"accept");
    assert.equal(fs.readFileSync(file,"utf8"),"原有行\n新值\n");
    fs.appendFileSync(file,"后来编辑");
    assert.match((await operate(undo,"accept")).error,/变化|冲突/);
    assert.equal(fs.readFileSync(file,"utf8"),"原有行\n新值\n后来编辑");
    assert.equal(fs.readFileSync(path.join(folder,"manual.ts"),"utf8"),"后来写入的内容");
    console.log("实际原生文件交换 · 取消、撤销、重做、后续修改冲突和并发文件不变通过");
  }
  await history.getByRole("button",{name:/manual.ts/}).click();
  await history.getByText("手工修改",{exact:true}).waitFor();
  assert.doesNotMatch(await history.innerText(),/原有行|新值|后来写入|撤销此文件/);
  await page.keyboard.press("Escape");
  await history.waitFor({state:"detached"});
  console.log("轮次文件对比、并行变化和切换详情通过");
  assert.equal(await app.evaluate(() => globalThis.gitReads), undefined);
  await btn("切换摘要").click();
  await panel.getByText("README.md").waitFor();
  await panel.getByText("参考文档").waitFor();
  assert.equal(await panel.getByText("不是来源").count(), 0);
  assert.equal(await panel.locator(".cs-step").count(), 3);
  assert.equal(await panel.getByText("项目索引.md").count(), 1);
  assert.equal(await panel.getByText("Markdown 目录规范").count(), 1);
  assert.equal(
    await panel.evaluate((el) => getComputedStyle(el).position),
    "static",
  );
  if (process.env.HUB_SUMMARY_PREVIEW)
    await page
      .locator(".chat-workspace")
      .screenshot({ path: process.env.HUB_SUMMARY_PREVIEW, scale: "css" });
  await btn("切换主题").click();
  await page.locator("html[data-theme=dark]").waitFor();
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await btn("刷新 Git 状态").click();
  await panel.getByText("README.md").waitFor();
  assert.equal(await app.evaluate(() => globalThis.gitReads), 2);
  // 没有已关联的工作树时只提示登记，退出后仍在原来源。
  await panel.getByRole("button",{name:"关联交付清单"}).click();
  const edition=page.getByRole("dialog",{name:"固定交付版本"});
  await edition.getByText(/工作树须在「多仓库」登记/).waitFor();
  await edition.getByRole("button",{name:"关闭",exact:true}).click();
  await panel.getByText("目录说明.md").click();
  assert.equal(await page.getByLabel("引用正文").inputValue(), "临时附件正文");
  await page.getByRole("dialog").getByText("关闭", { exact: true }).click();
  await panel.locator("summary").filter({ hasText: "计划" }).click();
  assert.equal(await panel.locator(".cs-step").first().isVisible(), false);
  await open("计划示例");
  await panel
    .locator(".cs-section")
    .getByText("整理方案", { exact: true })
    .waitFor();
  assert.equal(await panel.getByText("README.md").count(), 0);
  await open("普通示例");
  assert.equal(await panel.locator(".chat-reply-image img").count(),0);
  await panel.getByRole("button",{name:"查看生成图片 1",exact:true}).click();
  await panel.locator(".chat-reply-image img").waitFor();
  assert.equal(await panel.getByText("目录说明.md").count(), 0);
  await page.emulateMedia({ contrast: "no-preference" });
  await open("副本示例");
  await panel.getByText("查看差异").click();
  const diff = page.getByRole("dialog", { name: "开发差异" });
  const files = diff.getByRole("navigation", { name: "变更文件" });
  await btn("展开测试文件").waitFor();
  fs.mkdirSync("test-results/task0022", { recursive: true });
  await page.screenshot({
    path: "test-results/task0022/collapsed.png",
    animations: "disabled",
    scale: "css",
  });
  assert.equal(await files.getByRole("button").count(), 2);
  assert.equal(await diff.getByText(/test-file/).count(), 0);
  await files.getByText("src/plan.ts", { exact: true }).click();
  await diff.getByText(/business-file/).waitFor();
  // 在真正的差异行检查颜色模式和高对比度覆盖，不只读取设置页中的示例。
  const plus = diff.locator('.chat-project-diff-code [data-sign="+"] b').first();
  assert.equal(await plus.innerText(), "+");
  assert.equal(await plus.evaluate((el) => getComputedStyle(el).color), "rgba(0, 0, 0, 0)");
  await page.emulateMedia({ contrast: "more" });
  await page.locator('html[data-contrast="high"]').waitFor();
  assert.notEqual(await plus.evaluate((el) => getComputedStyle(el).color), "rgba(0, 0, 0, 0)");
  await page.emulateMedia({ contrast: "no-preference" });
  await files.getByText("src/plan.test.ts", { exact: true }).click();
  await btn("展开测试文件").click();
  await diff.getByText(/test-file/).waitFor();
  await page.screenshot({
    path: "test-results/task0022/expanded.png",
    animations: "disabled",
    scale: "css",
  });
  await diff.getByRole("button", { name: "关闭", exact: true }).click();
  await panel.getByText("查看差异").click();
  await btn("展开测试文件").waitFor();
  await diff.getByRole("button", { name: "关闭", exact: true }).click();
  console.log("✓ 24.01.04 测试文件默认折叠、展开与重新打开，保留完整文件清单");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 720),
  );
  await page.locator(".cs-backdrop").waitFor();
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await btn("关闭摘要").click();
  await panel.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log(
    "计划、来源、结果、Git、附件预览、切换会话、开发副本和窄窗收起通过",
  );
} finally {
  observer?.close();
  if (app) await app.close().catch(() => app.process().kill());
  fs.rmSync(outer, { recursive: true, force: true });
}
