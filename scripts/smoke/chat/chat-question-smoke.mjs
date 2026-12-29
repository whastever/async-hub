import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

// 引擎原生协议由 tests/chat/chat.test.ts 复核。此处只在独立窗口模拟两组连续提问，不连接本机账号或模型。
const desktop = desktopTest();
const id = randomUUID();
const turnId = randomUUID();
const requests = [
  {
    nonce: randomUUID(),
    turnId,
    blocking: false,
    questions: [
      {
        header: "交付形式",
        question: "你希望我用哪种形式总结这周的工作？",
        options: [
          {
            label: "短文 (Recommended)",
            description: "保留结论与关键证据，适合发在团队群。",
          },
          { label: "表格", description: "按项目逐项对照进展、风险和负责人。" },
        ],
      },
      { header: "补充说明", question: "有哪些细节需要重点交代？", options: [] },
    ],
  },
  {
    nonce: randomUUID(),
    turnId,
    blocking: true,
    questions: [
      {
        header: "排序",
        question: "优先列出哪些项目？",
        options: [
          { label: "进行中", description: "先看本周仍有风险的工作。" },
          { label: "已完成", description: "先看已交付的成果。" },
        ],
      },
    ],
  },
];
let app;
try {
  const db = new Store(join(desktop.profile, "hub.sqlite"));
  const choice = {
    providerId: randomUUID(),
    model: "demo",
    mode: "chat",
    effort: "auto",
    protocol: "codex",
    host: "codex://local",
  };
  const title = "帮我总结这周的工作";
  db.putChatThread({
    id,
    title,
    choice,
    updated: Date.now(),
    pinned: false,
    archived: false,
  });
  db.putChatTurn(id, {
    id: turnId,
    time: Date.now(),
    choice,
    providerName: "模拟",
    status: "已完成",
    input: { text: title, files: [] },
    reply: "已收到你的选择。",
  });
  db.close();

  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  await app.evaluate(
    ({ ipcMain }, { id, requests }) => {
      const original = ipcMain._invokeHandlers.get("hub:call");
      const replies = (globalThis.questionReplies = []);
      // 不启用系统麦克风。通过现有听写通道回放开始、停止、取消和预览。
      const audio = (globalThis.questionAudio = []);
      // 模拟另一轮在用户仍编辑回答时自行结束；只切换隔离窗口读到的测试快照。
      const handoff = { ...requests[1], nonce: "handoff", blocking: false };
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (event, cmd) => {
        const question =
          globalThis.handoff === "pending" ? handoff : requests[replies.length];
        if (cmd.op === "chatAnswer") {
          replies.push(cmd);
          event.sender.send("hub:event", { kind: "chat", id });
          return {};
        }
        if (cmd.op === "chatSend" || cmd.op === "chatStop" || cmd.op === "chatQueue")
          throw Error("问题卡片不能另开或中止轮次");
        if (cmd.op === "voiceAccess") return { data: "ready" };
        if (cmd.op === "dictation") {
          audio.push(cmd.action);
          const state = cmd.action === "stop" ? "done" : cmd.action === "cancel" ? "idle" : "listening";
          return { data: { state, text: "口述的内容" } };
        }
        const result = await original(event, cmd);
        if (question && cmd.op === "chatList") {
          result.data.running = [id];
          result.data.pendingQuestions = { [id]: 1 };
        }
        if (question && cmd.op === "chatRead" && cmd.id === id) {
          result.data.questions = [question];
          const turn = result.data.turns.at(-1);
          turn.status = "生成中";
          turn.reply = "";
          turn.activity = [];
          if (!question.blocking)
            turn.activity.push(
              "我会先整理已有的进度和风险，等你选择交付形式。",
            );
          turn.activity.push(question.questions.map(q => q.question).join("\n"));
        }
        if (
          ["ended", "listed", "history"].includes(globalThis.handoff) &&
          cmd.op === "chatRead" &&
          cmd.id === id
        ) {
          const turn = result.data.turns.at(-1);
          turn.reply = globalThis.handoff === "listed"
            ? "请选择进行中或已完成。"
            : "当前内容已经整理，等你确认优先级。";
          // 较晚的请求补充了标题，题面和原选项未变，临时回答仍能取回。
          turn.awaitingReply = [handoff.questions.map(q => ({ ...q, header: "项目优先级" }))];
          if (globalThis.handoff === "history") {
            const newer = { ...turn, id: "next-turn", input: { text: "继续下一项", files: [] }, reply: "收到。" };
            delete newer.awaitingReply;
            result.data.turns.push(newer);
          }
        }
        return result;
      });
    },
    { id, requests },
  );
  /** 限定确切名称，避免误点下一轮输入框中的同名操作。 */
  function button(name) {
    return page.getByRole("button", { name, exact: true });
  }
  const card = page.getByRole("region", { name: "本轮问题" });
  const box = page.getByLabel("输入消息", { exact: true });
  const option = card.locator(".chat-inquiry-option");
  const custom = card.getByLabel("自填回答");
  const thread = page.locator(".chat-link").filter({ hasText: title });
  await button("对话").click();
  await thread.filter({ hasText: "待答 1" }).click();
  await card.getByText("待答", { exact: true }).waitFor();
  assert.match(await option.first().innerText(), /短文（推荐）/);
  assert.doesNotMatch(await card.innerText(), /Recommended/);
  const question = requests[0].questions[0].question;
  assert.equal(await card.getByText(question, { exact: true }).count(), 1);
  const transcript = page.locator(".chat-activity li").filter({ hasText: question });
  assert.equal(await transcript.count(), 1);
  assert.doesNotMatch(await transcript.innerText(), /Recommended|按项目逐项对照/);
  await page.getByText("等待你回答", { exact: true }).first().waitFor();
  assert.ok(await page.locator(".chat-composer .chat-send.stop").isVisible());
  assert.doesNotMatch(await box.getAttribute("placeholder"), /排队/);
  await card.locator(".chat-inquiry-top").focus();
  assert.equal(await box.getAttribute("rows"), "1");
  assert.equal(
    await page
      .locator(".chat-compose-wrap[data-compact=true] .chat-hint")
      .isVisible(),
    false,
  );
  mkdirSync("test-results", { recursive: true });
  await page.screenshot({
    path: "test-results/chat-question-compact.png",
    scale: "css",
  });
  await page
    .getByText(/我会先整理已有的进度和风险/)
    .first()
    .waitFor();
  await custom.fill("暂存的回答");
  await button("关闭问题卡片").click();
  await card.waitFor({ state: "hidden" });
  await transcript.waitFor();
  await thread.filter({ hasText: "待答 1" }).waitFor();
  await page.screenshot({path:"test-results/chat-question-closed.png",scale:"css"});
  const reopen = page.getByRole("button", { name: /^重新打开本轮问题/ });
  await reopen.click();
  assert.equal(await custom.inputValue(), "暂存的回答");
  assert.deepEqual(await app.evaluate(() => globalThis.questionReplies), []);
  await button("打开听写设置").click();
  await page.getByLabel("启用按键听写").click();
  await page.waitForFunction(async () => (await window.hub.call({op:"trayState"})).prefs.voiceInput);
  assert.deepEqual(await app.evaluate(() => globalThis.questionAudio), []);
  await button("对话").click();
  await custom.waitFor();
  assert.equal(await custom.inputValue(), "暂存的回答");
  await box.fill("这里仅存下一轮草稿");
  await box.press("Enter");
  assert.equal(
    await card
      .locator(".chat-inquiry-top")
      .evaluate((el) => document.activeElement === el),
    true,
  );
  assert.equal(await box.inputValue(), "这里仅存下一轮草稿");
  assert.deepEqual(await app.evaluate(() => globalThis.questionReplies), []);
  const next = button("下一题");
  await custom.fill("");
  assert.ok(await next.isDisabled());
  await option.first().press("2");
  assert.equal(await option.nth(1).getAttribute("aria-pressed"), "true");
  await next.click();
  // 一次快捷键只启动一处听写，结果由用户校订后插入回答，不能影响主框或隐式提交。
  await custom.fill("只列风险");
  await custom.evaluate(el => el.setSelectionRange(2, 2));
  await page.keyboard.press("Control+Shift+d");
  await button("结束听写").click();
  const speech = page.getByLabel("听写文本", { exact: true });
  await speech.fill("高优先级");
  await page.screenshot({path:"test-results/chat-question-dictation.png",scale:"css"});
  await button("填入回答").click();
  assert.equal(await custom.inputValue(), "只列高优先级风险");
  assert.equal(await box.inputValue(), "这里仅存下一轮草稿");
  assert.deepEqual(await app.evaluate(() => globalThis.questionAudio.filter(v=>v==="start")), ["start"]);
  await button("听写回答").click();
  await button("结束听写").waitFor();
  await page.keyboard.press("Escape");
  await speech.waitFor({state:"hidden"});
  assert.equal(await custom.inputValue(), "只列高优先级风险");
  assert.deepEqual(await app.evaluate(() => globalThis.questionReplies), []);
  await box.focus();
  await page.keyboard.press("Control+Shift+d");
  await button("结束听写").click();
  await button("加入草稿").waitFor();
  await page.keyboard.press("Escape");
  await speech.waitFor({state:"hidden"});
  assert.equal(await box.inputValue(), "这里仅存下一轮草稿");
  assert.equal(await app.evaluate(() => globalThis.questionAudio.filter(v=>v==="start").length), 3);
  await button("新建对话").click();
  await card.waitFor({ state: "hidden" });
  await thread.click();
  await custom.waitFor();
  assert.equal(await custom.inputValue(), "只列高优先级风险");
  await custom.press("Escape");
  await custom.waitFor({ state: "hidden" });
  await card.locator(".chat-inquiry-top").click();
  await button("上一题").click();
  assert.equal(await option.nth(1).getAttribute("aria-pressed"), "true");
  await next.click();
  assert.equal(await custom.inputValue(), "只列高优先级风险");
  await custom.press("Enter");
  await card.getByText("优先列出哪些项目？").waitFor();
  await card.getByText("需要回答后继续").waitFor();
  await page
    .locator(".chat-stage-label")
    .filter({ hasText: "等待你回答" })
    .waitFor();
  assert.equal(await custom.inputValue(), "");
  assert.ok(
    await card.getByRole("button", { name: "发送", exact: true }).isDisabled(),
  );
  await button("切换主题").click();
  await page.locator("html[data-theme=dark]").waitFor();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(920, 640),
  );
  await page.waitForFunction(() => innerWidth <= 920);
  assert.ok(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.screenshot({
    path: "test-results/chat-question.png",
    scale: "css",
  });
  await button("跳过").click();
  await card.waitFor({ state: "hidden" });
  await page.getByText("已收到你的选择。", { exact: true }).waitFor();
  assert.equal(await box.inputValue(), "这里仅存下一轮草稿");
  assert.deepEqual(await app.evaluate(() => globalThis.questionReplies), [
    {
      op: "chatAnswer",
      id,
      turnId,
      nonce: requests[0].nonce,
      answers: [{ option: 1 }, { text: "只列高优先级风险" }],
    },
    { op: "chatAnswer", id, turnId, nonce: requests[1].nonce, answers: [] },
  ]);
  /** 自然收尾后只允许填入新草稿，旧问题不可再发送给原连接。 */
  async function handoff(phase) {
    await app.evaluate(
      ({ BrowserWindow }, { id, phase }) => {
        globalThis.handoff = phase;
        BrowserWindow.getAllWindows()[0].webContents.send("hub:event", {
          kind: "chat",
          id,
        });
      },
      { id, phase },
    );
  }
  await handoff("pending");
  await custom.fill("优先确认项目");
  // 从文字中间继续编辑，验证原生节点和选区不被整轮收尾重建。
  const originalEditor = await custom.elementHandle();
  await custom.evaluate(el => el.setSelectionRange(4, 4));
  await handoff("ended");
  await card.waitFor({ state: "hidden" });
  const retained = page.getByRole("region", { name: "待确认草稿" });
  const free = retained.getByLabel("自填回答");
  await retained.getByText("本轮已结束 · 仅填入草稿").waitFor();
  assert.ok(await originalEditor.evaluate(el => el.isConnected && document.activeElement === el && el.selectionStart === 4));
  await page.keyboard.insertText("下周要交付的");
  assert.equal(await free.inputValue(), "优先确认下周要交付的项目");
  await free.press("Enter");
  assert.equal(await free.inputValue(), "优先确认下周要交付的\n项目");
  await free.press("Backspace");
  assert.ok(await retained.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.screenshot({ path: "test-results/chat-question-retained.png", scale: "css" });
  const recap = page.locator(".chat-recap");
  assert.equal(await recap.count(), 0);
  assert.equal(await box.inputValue(), "这里仅存下一轮草稿");
  assert.equal(await app.evaluate(() => globalThis.questionReplies.length), 2);
  await button("收起到正文").click();
  await recap.getByText(/有未发送的回答/).waitFor();
  assert.ok(await recap.evaluate(el => el.open));
  assert.equal(await box.inputValue(), "这里仅存下一轮草稿");
  // 复制和朗读预览只包含公开内容，不接触系统剪贴板、音频设备或真实账户。
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async text => { globalThis.copied = text; } },
    });
  });
  await button("复制消息").click();
  const copied = await page.evaluate(() => globalThis.copied);
  assert.match(copied, /当前内容已经整理[\s\S]*优先列出哪些项目[\s\S]*进行中[\s\S]*已完成/);
  assert.doesNotMatch(copied, /下周要交付|下一轮草稿/);
  await button("朗读回复").click();
  assert.equal(await page.getByRole("dialog").locator("pre").textContent(), copied);
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({state:"hidden"});
  await recap.getByRole("button", { name: /优先确认下周要交付的项目/ }).click();
  assert.equal(
    await box.inputValue(),
    "这里仅存下一轮草稿\n\n优先确认下周要交付的项目",
  );
  assert.equal(await app.evaluate(() => globalThis.questionReplies.length), 2);
  await handoff("closed");
  await recap.waitFor({ state: "hidden" });
  // 自然结束后不能再回传旧问题。选择意向可追加到现有草稿，不能代替用户发送。
  await handoff("pending");
  await option.first().click();
  await handoff("ended");
  await retained.waitFor();
  assert.equal(await retained.locator(".chat-inquiry-option").first().getAttribute("aria-pressed"), "true");
  await button("填入草稿").click();
  await retained.waitFor({ state: "hidden" });
  assert.equal(await box.inputValue(), "这里仅存下一轮草稿\n\n优先确认下周要交付的项目\n\n我选第 1 项。");
  assert.equal(await app.evaluate(() => globalThis.questionReplies.length), 2);
  await handoff("closed");
  await recap.waitFor({ state: "hidden" });
  // 关闭后服务自行收尾，待答入口应交接给正文，未发回答仍然可取回。
  await handoff("pending");
  await custom.fill("补充说明");
  await button("关闭问题卡片").click();
  await reopen.waitFor();
  await handoff("ended");
  await reopen.waitFor({state:"hidden"});
  await recap.getByText(/有未发送的回答/).waitFor();
  assert.equal(await app.evaluate(() => globalThis.questionReplies.length), 2);
  await handoff("closed");
  await recap.waitFor({ state: "hidden" });
  // 短暂的异步卡片收尾后，正文未列出的选择要立即可见；历史只允许回看。
  await handoff("ended");
  await recap.getByText(/选择后填入草稿/).waitFor();
  assert.equal(await recap.getByRole("button").count(), 2);
  await handoff("history");
  await recap.getByText("当时的待确认问题").waitFor();
  assert.equal(await recap.getByRole("button").count(), 0);
  await handoff("closed");
  await recap.waitFor({ state: "hidden" });
  await handoff("listed");
  await recap.getByText(/查看上一轮问题/).waitFor();
  assert.equal(await recap.evaluate(el => el.open), false);
  await handoff("closed");
  await recap.waitFor({ state: "hidden" });
  // 使用真实模板存储，检查明确授权、手动加入和本轮停用之间的联动。
  await button("设置").click();
  await page
    .getByRole("navigation", { name: "设置目录" })
    .getByRole("button", { name: "个性化", exact: true })
    .click();
  await button("编辑模板").click();
  const automatic = page.getByRole("switch", { name: "自动应用于桌面对话" });
  assert.equal(await automatic.getAttribute("aria-checked"), "false");
  await automatic.click();
  await page.getByLabel("如何称呼你").fill("小明");
  await page.getByLabel("模板补充说明").fill("先列风险");
  await page
    .getByRole("dialog")
    .screenshot({ path: "test-results/chat-preference.png", scale: "css" });
  await button("保存模板").click();
  await page.getByText(/保存成功/).waitFor();
  await button("对话").click();
  await button("偏好与指令").click();
  const include = page.getByLabel("本轮自动附加以下偏好给所选模型");
  assert.ok(await include.isChecked());
  await button("加入草稿").click();
  assert.match(await box.inputValue(), /「小明」/);
  assert.match(await box.inputValue(), /^这里仅存下一轮草稿[\s\S]*先列风险$/);
  await button("偏好与指令").click();
  assert.equal(await include.isChecked(), false);
  await page.keyboard.press("Escape");
  await include.waitFor({ state: "hidden" });
  await button("新建对话").click();
  await button("偏好与指令").click();
  assert.ok(await include.isChecked());
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 待答提示、多题、跨会话、窄窗、跳过、光标与续写、迟到回车、复制与朗读、草稿隔离、历史只读和偏好授权",
  );
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  rmSync(desktop.profile, { recursive: true, force: true });
}
