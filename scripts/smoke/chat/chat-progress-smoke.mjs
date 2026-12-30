import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import { ChatStream } from "../../../apps/engine/src/chat/chat-stream.ts";
import { ChatUpdates } from "../../../apps/engine/src/chat/chat-updates.ts";
import { desktopTest } from "../../desktop-test.mjs";

// 隔离窗口只接收聚合后的合成帧。真实供应商协议、重试次数与历史存储由引擎用例单独验证。
const desktop = desktopTest();
const choice = {
  providerId: randomUUID(),
  model: "demo",
  host: "codex://local",
  protocol: "codex",
  mode: "chat",
  effort: "auto",
};
const id = randomUUID(),
  legacy = randomUUID(),
  project = randomUUID();
const turns = new Map();
const db = new Store(join(desktop.profile, "hub.sqlite"));
db.putChatProject({ id: project, name: "导出验证", folders: [], pinned: true });
for (const [key, title] of [
  [id, "修复表头"],
  [legacy, "早期记录"],
]) {
  db.putChatThread({
    id: key,
    title,
    choice,
    updated: Date.now(),
    pinned: true,
    archived: false,
    projectId: key === id ? project : undefined,
  });
  const turn = {
    id: randomUUID(),
    time: Date.now(),
    choice,
    providerName: "隔离回放",
    status: "已完成",
    input: { text: title, files: [] },
    reply: "历史回复",
    activity: ["历史说明"],
    plan: [{ step: "旧计划", status: "completed" }],
  };
  db.putChatTurn(key, turn);
  turns.set(key, turn);
}
db.close();
mkdirSync("test-results", { recursive: true });
let app;
try {
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  await app.evaluate(
    ({ ipcMain }, { id }) => {
      const original = ipcMain._invokeHandlers.get("hub:call");
      globalThis.progressRequests = [];
      ipcMain.removeHandler("hub:call");
      ipcMain.handle("hub:call", async (event, cmd) => {
        const frame = globalThis.progressFrame;
        if (
          [
            "chatSend",
            "chatProjectSend",
            "chatStop",
            "chatAnswer",
            "chatNativeDecision",
            "chatToolDecision",
          ].includes(cmd.op)
        ) {
          globalThis.progressRequests.push(cmd.op);
          throw Error("回放不应产生任何写请求");
        }
        if (frame && cmd.op === "chatProgress" && cmd.id === id)
          return {
            data: frame.delta ?? { ...frame.turn, revision: frame.revision },
          };
        const result = await original(event, cmd);
        if (!frame) return result;
        if (cmd.op === "chatList" && frame.turn.status === "生成中")
          result.data.running = [id];
        if (cmd.op === "chatRead" && cmd.id === id) {
          result.data.turns = [frame.turn];
          result.data.revision = frame.revision;
          result.data.epoch = frame.epoch;
          result.data.questions = frame.questions;
          result.data.nativeReviews = frame.nativeReviews;
        }
        return result;
      });
    },
    { id },
  );
  /** 按实际 UI 名称找入口，避免两个会话有相似标题时误触。 */
  function button(name) {
    return page.getByRole("button", { name, exact: true });
  }
  let stream, base;
  /** 第二轮使用引擎真实的差量生成器。特意跳过一版，中途重放旧帧并断线重连。 */
  async function publish(turn, kind = "chatProgress", extra = {}) {
    const n = extra.revision ?? ++revision;
    const delta =
      stream && base && kind === "chatProgress"
        ? stream.frame(id, turn, n, base)
        : undefined;
    if (stream && kind !== "offline" && extra.revision === undefined) {
      stream.remember(turn, n);
      base = { turnId: turn.id, epoch: stream.epoch, revision: n };
    }
    await app.evaluate(
      ({ BrowserWindow }, { id, frame, kind }) => {
        globalThis.progressFrame = frame;
        BrowserWindow.getAllWindows()[0].webContents.send("hub:event", {
          kind,
          id,
        });
      },
      {
        id,
        frame: { turn, revision: n, epoch: stream?.epoch, delta, ...extra },
        kind,
      },
    );
  }
  let revision = 0;
  const plan = page.getByRole("region", { name: "本轮计划" });
  const trigger = plan.locator("button");
  const label = page.locator(".chat-stage-label");
  const row = page.locator(".chat-plan-stage");
  const outer = page.locator(".chat-activity > summary");
  const group = page.locator(".chat-operation summary");
  const thread = page.getByText("修复表头", { exact: true }).first();
  /** 仅在要求留图时保存已通过对应文字与交互检查的合成回放，不接触日用窗口。 */
  async function capture(name) {
    if (!process.argv.includes("--capture")) return;
    await page.screenshot({
      path: "test-results/progress-" + name + ".png",
      scale: "css",
    });
  }
  /** 从界面逐帧读取当前动作，避免把未渲染状态当作成功。 */
  async function action(value) {
    await label.filter({ hasText: value }).waitFor();
    assert.equal(await label.innerText(), value);
    await page.waitForFunction((expected) => {
      const box = document
        .querySelector(".chat-transcript")
        .getBoundingClientRect();
      const title = document.querySelector(".chat-stage-label");
      const bounds = title.getBoundingClientRect();
      const dock = document.querySelector(".chat-running-status > span");
      if (bounds.top >= box.top - 1 && bounds.bottom <= box.bottom + 1)
        return title.innerText === expected && !dock;
      return (
        dock?.innerText === expected &&
        dock.getBoundingClientRect().bottom <= innerHeight
      );
    }, value);
  }
  /** 使用不同快照确认活动步骤、完成数、回退和待办。 */
  function steps(active) {
    return ["定位入口", "修复重复表头", "验证两页数据"].map((step, i) => ({
      step,
      status:
        i < active ? "completed" : i === active ? "inProgress" : "pending",
    }));
  }
  await button("对话").click();
  await thread.click();
  await page.getByText("历史回复", { exact: true }).waitFor();
  assert.equal(await plan.count(), 0);
  for (const late of [false, true]) {
    stream = late ? new ChatStream() : undefined;
    base = undefined;
    const turn = {
      ...turns.get(id),
      id: randomUUID(),
      time: Date.now(),
      status: "生成中",
      activity: [],
      reply: "",
      plan: undefined,
    };
    const u = new ChatUpdates(turn, () => {});
    await publish(turn, "chat");
    await action("处理中");
    assert.equal(await plan.count(), 0);
    u.plan(steps(1));
    await publish(turn);
    await trigger.filter({ hasText: "计划已完成 1 / 3" }).waitFor();
    assert.match(
      await trigger.innerText(),
      /第 2 步 · 修复重复表头.*已完成.*定位入口.*待处理.*验证两页数据/s,
    );
    if (late) {
      const long = steps(1);
      long[0].step += " · 需要保留的前序工作".repeat(20);
      u.plan(long);
      await publish(turn);
      await trigger
        .locator("small span")
        .filter({ hasText: "需要保留" })
        .waitFor();
      assert(
        await trigger
          .locator("small span")
          .last()
          .evaluate((el) => {
            const r = el.getBoundingClientRect(),
              p = el.parentElement.getBoundingClientRect();
            return (
              el.innerText.startsWith("待处理") &&
              r.width > 80 &&
              r.right <= p.right + 1
            );
          }),
      );
      u.plan(steps(1));
      await publish(turn);
    }
    await trigger.click();
    await plan.locator("li").nth(2).waitFor();
    assert.deepEqual(
      await plan
        .locator("li")
        .evaluateAll((items) => items.map((el) => el.dataset.state)),
      ["completed", "inProgress", "pending"],
    );
    await page.keyboard.press("Escape");
    assert.equal(await trigger.getAttribute("aria-expanded"), "false");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await plan.locator("li").nth(2).waitFor();
    await page.keyboard.press("Escape");
    u.operation("command", "A", true, {});
    await publish(turn);
    await action("正在运行命令 · 1 项");
    const outdated = structuredClone(turn),
      oldRevision = revision;
    u.operation("command", "B", true, {});
    await publish(turn);
    await action("正在运行命令 · 2 项");
    if (!late) await capture("parallel");
    u.operation("command", "B", false, {});
    await publish(turn);
    await action("正在运行命令 · 1 项");
    await group.filter({ hasText: "已完成 1 项" }).waitFor();
    if (!late) await capture("reverse");
    if (late) {
      await group.click();
      const rows = page.locator(".chat-operation-row:visible");
      assert.match(await rows.first().innerText(), /#2.*正在运行/s);
      assert.match(await rows.last().innerText(), /#3.*已运行/s);
      await capture("reverse-detail");
      await publish(outdated, "chatProgress", { revision: oldRevision });
      await page.evaluate(() =>
        window.hub.call({ op: "chatList" }).then(() => true),
      );
      assert.equal(await rows.count(), 2);
      await page.getByText("早期记录", { exact: true }).first().click();
      await page.getByText("历史回复", { exact: true }).waitFor();
      assert.equal(await plan.count(), 0);
      assert.equal(await page.locator(".chat-activity[open]").count(), 0);
      await outer.click();
      await page.getByText("历史说明", { exact: true }).waitFor();
      await thread.click();
      await publish(turn, "chat");
      await rows.nth(1).waitFor();
    }
    u.operation("command", "A", false, {});
    await publish(turn);
    await action("等待模型回复");
    u.plan(steps(2));
    u.operation("command", "C", true, {});
    await publish(turn);
    await trigger.filter({ hasText: "第 3 步 · 验证两页数据" }).waitFor();
    if (!late) {
      await action("正在运行命令 · 1 项");
      await capture("verify");
      u.operation("command", "C", false, { exitCode: 1 });
      await publish(turn);
      await action("等待模型回复");
      await outer.filter({ hasText: "1 次失败" }).waitFor();
      await capture("failed");
    }
    u.plan(steps(1));
    u.plan(steps(1));
    await publish(turn);
    await row
      .nth(2)
      .filter({ hasText: "已回到第 2 步 · 修复重复表头" })
      .waitFor();
    assert.equal(await row.count(), 3);
    if (!late) await capture("reentry");
    if (late) u.step("message:why", "我会调整表头生成条件。");
    if (late) {
      // 本次公开说明与 D 一起补回，不能漏掉，也不能重复显示。
      stream.remember(turn, ++revision);
    }
    u.operation("command", "D", true, {});
    await publish(turn);
    await action("正在运行命令 · " + (late ? 2 : 1) + " 项");
    if (late)
      assert.equal(
        await page.getByText("我会调整表头生成条件。", { exact: true }).count(),
        1,
      );
    u.operation("command", "C", false, { exitCode: 1 });
    await publish(turn);
    await row.nth(1).filter({ hasText: "1 次失败" }).waitFor();
    await action("正在运行命令 · 1 项");
    assert.doesNotMatch(await row.nth(2).innerText(), /失败/);
    await page.screenshot({
      path: "test-results/progress-" + (late ? "late" : "rollback") + ".png",
      scale: "css",
    });
    if (late) {
      const q = {
        turnId: turn.id,
        nonce: randomUUID(),
        blocking: false,
        questions: [
          { header: "范围", question: "需要检查哪些页？", options: [] },
        ],
      };
      await publish(turn, "chat", { questions: [q] });
      await action("正在运行命令 · 1 项 · 有问题待答");
      await capture("question");
      await button("定位问题").click();
      assert.ok(
        await page
          .locator(".chat-inquiry-top")
          .evaluate((el) => el === document.activeElement),
      );
      await publish(turn, "chat", { questions: [{ ...q, blocking: true }] });
      await action("1 项待回执 · 等待你回答");
      await capture("waiting");
      await publish(turn, "chat", {
        nativeReviews: [
          {
            turnId: turn.id,
            nonce: randomUUID(),
            files: ["fixture.ts"],
            deadline: Date.now() + 45000,
          },
        ],
      });
      await action("等待原生审批 · 1 项待回执");
      await capture("approval");
      await button("定位审批").click();
      assert.ok(
        await page
          .locator(".chat-native")
          .evaluate((el) => el === document.activeElement),
      );
      await publish(turn, "offline");
      await action("引擎已失联，等待核对本轮结果");
      await capture("offline");
      u.reconnecting(true);
      await publish(turn, "online");
      await action("连接中断，服务正在重试");
      await capture("reconnect");
      u.reconnecting(false);
    }
    u.operation("command", "D", false, {});
    await publish(turn);
    await action("等待模型回复");
    assert.doesNotMatch(
      await page.locator(".chat-live-receipt").innerText(),
      /已修复|验证通过/,
    );
    assert.equal(await plan.locator("li[data-state=pending]").count(), 1);
    if (!late) await capture("idle");
    turn.reply = "本轮调整了表头生成条件。";
    u.stage("生成回复");
    u.replyPhase(true);
    await publish(turn);
    await action("正在生成回复");
    assert.equal(
      await page.locator(".chat-activity[open]").count(),
      Number(late),
    );
    assert.equal(await page.locator(".chat-receipt").count(), 0);
    if (!late) await capture("reply");
    if (late) {
      turn.reply += "行尾仍有回复。".repeat(320);
      await publish(turn);
      await page
        .locator(".chat-running-status")
        .filter({ hasText: "正在生成回复" })
        .waitFor();
      await page.waitForFunction(() => {
        const r = document.querySelector(".chat-transcript");
        return r.scrollHeight - r.clientHeight - r.scrollTop < 2;
      });
      assert.equal(
        await page
          .locator(".chat-running-status")
          .getByText("1 次失败")
          .count(),
        1,
      );
      await page.screenshot({
        path: "test-results/progress-long.png",
        scale: "css",
      });
    }
    turn.reply += "仍需核对跨页输出。";
    turn.status = "已完成";
    turn.elapsedMs = 3000;
    await publish(turn, "chat");
    await page.locator(".chat-receipt").filter({ hasText: "已完成" }).waitFor();
    assert.equal(
      await page.locator(".chat-activity[open]").count(),
      Number(late),
    );
    assert.equal(await plan.count(), 0);
    assert.equal(await page.locator(".chat-running-status").count(), 0);
    if (late)
      await page
        .locator(".chat-end-status")
        .filter({ hasText: "已完成 · 1 次失败" })
        .waitFor();
    assert.equal(await page.getByText(turn.reply, { exact: true }).count(), 1);
    if (!late) await capture("finished");
    if (!late) await outer.click();
    const verification = row.nth(1);
    await verification.locator("details > summary").first().click();
    await verification.locator(".chat-operation summary").click();
    await verification.getByText("命令退出码 1", { exact: true }).waitFor();
    assert.equal(await verification.locator(".chat-operation-row").count(), 1);
    assert.equal(
      await page.locator(".chat-operation-error:visible").count(),
      1,
    );
    if (!late) await capture("history");
    assert.equal(
      await page.locator(".chat-operation-row[role=status]").count(),
      0,
    );
    if (!late) {
      await button("切换主题").click();
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].setSize(920, 660),
      );
    }
  }
  // 先出现一段用途未定的正文，回退后已有一步在执行，协议这时才确认早先的是说明。
  stream = new ChatStream();
  base = undefined;
  const after = {
    ...turns.get(id),
    id: randomUUID(),
    time: Date.now(),
    status: "生成中",
    reply: "",
    activity: [],
    plan: undefined,
  };
  const back = new ChatUpdates(after, () => {});
  back.plan(steps(2));
  back.operation("command", "C", true, {});
  back.reserve("message:before-return");
  back.plan(steps(1));
  back.operation("command", "D", true, {});
  await publish(after, "chat");
  await action("正在运行命令 · 2 项");
  await row.nth(1).filter({ hasText: "已回到第 2 步" }).waitFor();
  back.step("message:before-return", "验证中发现需检查的边界");
  back.operation("command", "E", true, {});
  back.operation("command", "C", false, { exitCode: 1 });
  await publish(after);
  await page.getByText("验证中发现需检查的边界", { exact: true }).waitFor();
  await row.first().filter({ hasText: "1 次失败" }).waitFor();
  const returned = row.nth(1).locator(".chat-operation summary");
  await returned.filter({ hasText: "2 项运行中" }).waitFor();
  assert.equal(await returned.count(), 1);
  await returned.click();
  assert.equal(
    await row.nth(1).locator(".chat-operation-row:visible").count(),
    2,
  );
  await capture("late-group");
  // 在有界窗口内淘汰首行，用户打开的是整组，不能因此折叠。
  stream = undefined;
  base = undefined;
  const many = {
    ...turns.get(id),
    id: randomUUID(),
    time: Date.now(),
    status: "生成中",
    reply: "",
    activity: [],
  };
  const batch = new ChatUpdates(many, () => {});
  for (let i = 0; i < 119; i++) batch.operation("command", "x" + i, false, { exitCode: 0 });
  batch.operation("command", "x119", true, {});
  await publish(many, "chat");
  await group.filter({ hasText: "119 项" }).click();
  const visible = page.locator(".chat-operation-row:visible");
  assert.equal(await visible.count(), 120);
  const anchor = page.getByLabel("本轮过程序号 60", { exact: true });
  await anchor.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.getByRole("button", { name: "滚动到底部" }).waitFor();
  /** 先等待锚点滚动和底部提示完成布局，再测量可见行。 */
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))),
    );
  await settle();
  const top = await anchor.evaluate((el) => el.getBoundingClientRect().top);
  batch.operation("command", "x120", true, {});
  await publish(many);
  await group.filter({ hasText: "2 项运行中" }).waitFor();
  assert.equal(await visible.count(), 120);
  await settle();
  const drift = (await anchor.evaluate((el) => el.getBoundingClientRect().top)) - top;
  batch.operation("command", "x121", true, {});
  await publish(many);
  await group.filter({ hasText: "3 项运行中" }).waitFor();
  await settle();
  const nextDrift = (await anchor.evaluate((el) => el.getBoundingClientRect().top)) - top;
  assert.ok(Math.max(Math.abs(drift), Math.abs(nextDrift)) < 2, "上翻定位偏移 " + [drift, nextDrift]);
  await group.click();
  batch.operation("command", "x122", true, {});
  await publish(many);
  await group.filter({ hasText: "4 项运行中" }).waitFor();
  assert.equal(await visible.count(), 0);
  const parallel = {
    ...turns.get(id),
    id: randomUUID(),
    time: Date.now(),
    status: "生成中",
    reply: "",
    activity: [],
  };
  const stages = new ChatUpdates(parallel, () => {});
  stages.plan([
    { step: "基础检查", status: "inProgress" },
    { step: "分支甲", status: "inProgress" },
    { step: "分支乙", status: "pending" },
  ]);
  stages.operation("command", "aa", false, { exitCode: 1 });
  await publish(parallel, "chat");
  await trigger.filter({ hasText: "分支甲" }).waitFor();
  stages.plan([
    { step: "基础检查", status: "inProgress" },
    { step: "分支甲", status: "completed" },
    { step: "分支乙", status: "inProgress" },
  ]);
  stages.operation("command", "bb", true, {});
  await publish(parallel);
  await trigger.filter({ hasText: "第 3 步" }).waitFor();
  await row.nth(1).filter({ hasText: "分支乙" }).waitFor();
  assert.equal(await row.count(), 2);
  assert.match(await row.first().innerText(), /分支甲.*失败/s);
  assert.doesNotMatch(await row.nth(1).innerText(), /失败/);
  assert.deepEqual(await app.evaluate(() => globalThis.progressRequests), []);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 两轮 A 至 D 与补发说明后的连续操作，逆序、重复、晚到、回退、聚焦、审批、失联、重连、历史和手动收纳，未新增写请求",
  );
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
