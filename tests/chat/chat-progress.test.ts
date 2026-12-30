import assert from "node:assert/strict";
import test from "node:test";
import type { ChatTurn } from "@orbit/protocol";
import { ChatUpdates } from "../../apps/engine/src/chat/chat-updates";
import {
  activityGroups,
  activityText,
  operationSummary,
  turnActivity,
} from "../../apps/desktop/src/renderer/chat/chat-progress";

/** 构造独立的活动轮，所有事件经产品聚合器生成，不依赖账号或网络。 */
function replay() {
  const turn: ChatTurn = {
    id: "local",
    time: 0,
    status: "生成中",
    providerName: "本地",
    input: { text: "核对导出", files: [] },
    reply: "",
    choice: {
      providerId: "mock",
      host: "codex://local",
      protocol: "codex",
      mode: "chat",
      effort: "auto",
      model: "mock",
    },
  };
  const updates = new ChatUpdates(turn, () => {});
  return { turn, updates };
}

test("进度 · 迟到阶段、撤行、选择工具和重复回执保持首次顺序，原始编号不出引擎", () => {
  const { turn, updates } = replay();
  updates.reserve("message:remote0");
  updates.selectedTool("remote1", "one", "running");
  updates.selectedTool("remote2", "two", "running");
  updates.selectedTool("remote2", "two", "done");
  updates.selectedTool("remote2", "two", "running");
  updates.selectedTool("remote2", "two", "failed");
  updates.step("message:remote0", "公开说明");
  assert.deepEqual(
    turn.activityEntries?.map((x) => x.order),
    [1, 2, 3],
  );
  updates.removeCommentary("remote0");
  assert.deepEqual(
    turn.activityEntries?.map((x) => x.order),
    [2, 3],
  );
  assert.equal(turn.operations?.[0].state, "running");
  assert.equal(turn.operations?.[1].state, "done");
  assert.doesNotMatch(JSON.stringify(turn), /remote/);
});

test("进度 · 过程超限时优先保留待答、失败和进行项，超出并发上限的回执仍归原处", () => {
  const { turn, updates } = replay();
  updates.question("q", "继续吗", true);
  updates.operation("command", "one", true, {});
  updates.operation("command", "two", false, { exitCode: 1 });
  for (let i = 0; i < 150; i++) updates.step("message:" + i, "字".repeat(1800));
  assert.ok((turn.activity?.join("").length ?? 0) <= 48000);
  assert.deepEqual(
    turn.activityEntries?.slice(0, 3).map((e) => e.order),
    [1, 2, 3],
  );
  updates.operation("command", "one", false, {});
  updates.operation("command", "one", true, {});
  assert.equal(turn.operations?.[1].state, "done");
  for (let i = 0; i < 130; i++)
    updates.operation("command", "multi" + i, true, {});
  assert.equal(turn.activity?.length, 120);
  assert.equal(turn.omittedActivity?.running, 10);
  updates.operation("command", "multi0", false, { exitCode: 1 });
  updates.operation("command", "multi0", false, { exitCode: 1 });
  assert.equal(turn.omittedActivity?.running, 9);
  assert.equal(turn.omittedActivity?.failed, 2);
  assert.equal(updates.finishStats(100).toolCalls, 132);
  assert.equal(operationSummary(turn).running, 129);
});

test("进度 · A、B 逆序与跨类并行，完成数与运行数始终分开", () => {
  const { turn, updates } = replay();
  updates.operation("command", "A", true, {});
  updates.operation("command", "B", true, {});
  assert.equal(turnActivity(turn).label, "正在运行命令 · 2 项");
  updates.operation("command", "B", false, {});
  assert.equal(turnActivity(turn).label, "正在运行命令 · 1 项");
  assert.equal(turnActivity(turn).done, 1);
  assert.equal(
    operationSummary(turn, Object.values(turn.operations!)).action,
    turnActivity(turn).label,
  );
  updates.operation("search", "S", true, {});
  assert.equal(turnActivity(turn).label, "正在执行操作 · 2 项");
  updates.operation("search", "S", false, {});
  updates.operation("command", "A", false, {});
  assert.equal(turnActivity(turn).label, "等待模型回复");
  updates.operation("command", "C", true, {});
  turn.reply = "正在收到正文";
  updates.stage("生成回复");
  assert.equal(turnActivity(turn).label, "正在运行命令 · 1 项 · 正在生成回复");
  turn.status = "已停止";
  assert.equal(turnActivity(turn).missing, 1);
  assert.equal(turnActivity(turn).running, 0);
});

/** 计划进度与完成数来自独立字段，回退不能沿用上次第 2 步的完成状态。 */
function plan(at: number): NonNullable<ChatTurn["plan"]> {
  return ["定位入口", "修复重复表头", "验证两页数据"].map((step, i) => ({
    step,
    status: i < at ? "completed" : i === at ? "inProgress" : "pending",
  }));
}

for (const explain of [false, true])
  for (const late of [false, true])
    test(
      "进度 · A 至 D 回退" +
        (explain ? "有" : "无") +
        "说明，C " +
        (late ? "迟到" : "先结束"),
      () => {
        const { turn, updates: u } = replay();
        u.plan(plan(1));
        u.operation("command", "A", true, {});
        u.operation("command", "B", true, {});
        u.operation("command", "B", false, {});
        u.operation("command", "A", false, {});
        u.plan(plan(2));
        u.operation("command", "C", true, {});
        if (!late) u.operation("command", "C", false, { exitCode: 1 });
        u.plan(plan(1));
        u.plan(plan(1));
        assert.equal(activityText(turn, 5), "已回到第 2 步 · 修复重复表头");
        if (explain) u.step("message:why", "按验证结果修改。");
        u.operation("command", "D", true, {});
        assert.equal(turnActivity(turn).running, late ? 2 : 1);
        u.operation("command", "C", false, { exitCode: 1 });
        u.operation("command", "D", false, {});
        assert.deepEqual(
          activityGroups(turn).filter(
            (g) => turn.operations?.[g[0]]?.kind === "command",
          ),
          [[1, 2], [4], [explain ? 7 : 6]],
        );
        assert.equal(turn.operations?.[4].error, "命令退出码 1");
        assert.equal(turnActivity(turn).label, "等待模型回复");
        assert.equal(turnActivity(turn).failed, 1);
        assert.equal(turn.plan?.[2].status, "pending");
        assert.equal(u.finishStats(1).toolCalls, 4);
      },
    );

test("进度 · 计划重排、清空、重新进入及用户引导切段，无依据时不推断修复", () => {
  const { turn, updates: u } = replay();
  u.plan(plan(1));
  u.plan(plan(1).slice(0, 2));
  assert.equal(turn.activity?.length, 1);
  u.plan(plan(1).slice(1));
  assert.equal(activityText(turn, 1), "第 1 步 · 修复重复表头");
  u.plan([]);
  u.plan(plan(1));
  assert.match(activityText(turn, 3), /已回到/);
  u.operation("command", "1", false, { exitCode: 1 });
  u.operation("command", "2", false, {});
  u.guided();
  u.operation("command", "3", false, {});
  assert.deepEqual(activityGroups(turn).slice(-3), [[4, 5], [6], [7]]);
  assert.doesNotMatch(turn.activity!.join(""), /验证通过|已恢复|已修复/);
});

test("进度 · 审批、阻塞问题、非阻塞问题和断线分别报告，历史不复用等待状态", () => {
  const { turn, updates: u } = replay();
  u.operation("command", "A", true, {});
  const question = { blocking: false, sending: false };
  assert.match(
    turnActivity(turn, { question }).label,
    /正在运行命令 · 1 项 · 有问题待答/,
  );
  question.blocking = true;
  assert.equal(
    turnActivity(turn, { question }).label,
    "1 项待回执 · 等待你回答",
  );
  assert.equal(
    turnActivity(turn, { approval: "原生审批", checking: true }).label,
    "正在核对审批 · 1 项待回执",
  );
  assert.equal(
    turnActivity(turn, { approval: "工具审批" }).label,
    "等待工具审批 · 1 项待回执",
  );
  question.sending = true;
  assert.match(turnActivity(turn, { question }).label, /正在提交回答/);
  u.reconnecting(true);
  assert.equal(turnActivity(turn).label, "连接中断，服务正在重试");
  assert.match(turnActivity(turn, { offline: true }).label, /引擎已失联/);
  turn.status = "失败";
  const end = turnActivity(turn, { question, offline: true });
  assert.equal(end.label, "失败");
  assert.equal(end.issues, "1 次未返回");
  turn.truncated = true;
  assert.equal(turnActivity(turn).label, "回复已截断");
});

test("进度 · 无计划旧历史不捏造分段，预览文字和已确认正文分别处理", () => {
  const { turn } = replay();
  turn.reply = "先到的预览";
  assert.equal(turnActivity(turn).final, false);
  turn.replyPhase = "final";
  assert.equal(turnActivity(turn).final, true);
  turn.activity = ["旧说明", "命令 1", "命令 2", "旧回复"];
  turn.operations = {
    1: { kind: "command", state: "done" },
    2: { kind: "command", state: "running" },
  };
  turn.status = "已完成";
  assert.deepEqual(activityGroups(turn), [[0], [1, 2], [3]]);
  assert.equal(activityText(turn, 0), "旧说明");
  assert.equal(turnActivity(turn).issues, "1 次未返回");
  assert.equal(turn.plan, undefined);
});

test("进度 · 活动对象只复用本轮公开文字，已隐藏对象不进入标题", () => {
  const { turn, updates: u } = replay();
  u.operation("command", "one", true, { command: "git status" });
  assert.equal(turnActivity(turn).label, "正在运行 git status · 1 项");
  u.operation("command", "one", false, {});
  u.operation("command", "two", true, { command: "[已隐藏]" });
  assert.equal(turnActivity(turn).label, "正在运行命令 · 1 项");
});

test("进度 · 迟到说明在原位置切段，不把后续连续操作拆开或带出回退步骤", () => {
  const { turn, updates: u } = replay();
  u.plan(plan(2));
  u.operation("command", "C", true, {});
  u.reserve("message:why");
  u.operation("command", "check", true, {});
  u.plan(plan(1));
  u.operation("command", "D", true, {});
  const previous = turn.activityEntries!;
  u.step("message:why", "我会复查验证结果");
  u.operation("command", "E", true, {});
  u.operation("command", "C", false, { exitCode: 1 });
  const events = turn.activityEntries!;
  assert.deepEqual(
    events.map((e) => e.order),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.equal(events[2].section, events[3].section);
  assert.notEqual(events[1].section, events[3].section);
  assert.equal(events[4].section, events[5].section);
  assert.equal(events[4].section, events[6].section);
  assert.equal(previous[1].section, previous[2].section);
  assert.deepEqual(activityGroups(turn).at(-1), [5, 6]);
  assert.equal(turn.operations?.[1].error, "命令退出码 1");
});

test("进度 · 先预留后确认的说明与异步答题同时存在，答复只划分之后的操作", () => {
  const { turn, updates: u } = replay();
  u.reserve("message:early");
  u.question("q", "采用哪一项", true);
  u.operation("command", "A", true, {});
  u.question("q", "已答复", false);
  u.operation("command", "B", true, {});
  u.step("message:early", "我有一项需要确认");
  u.operation("command", "C", true, {});
  assert.deepEqual(activityGroups(turn), [[0], [1], [2], [3, 4]]);
  assert.equal(turn.activityEntries?.[1].kind, "answer");
});

test("进度 · 并行步骤按完整集合切段，不重复记录，回到原组合保留失败位置", () => {
  const { turn, updates: u } = replay();
  const list = plan(1);
  list[0].status = "inProgress";
  u.plan(list);
  u.operation("command", "a", false, { exitCode: 1 });
  const next = plan(2);
  next[0].status = "inProgress";
  u.plan(next);
  u.plan(next);
  u.operation("command", "b", true, {});
  u.plan(list);
  assert.deepEqual(activityGroups(turn), [[0], [1], [2], [3], [4]]);
  assert.match(activityText(turn, 0), /第 1 步.*第 2 步/);
  assert.match(activityText(turn, 2), /第 1 步.*第 3 步/);
  assert.match(activityText(turn, 4), /已回到/);
  assert.equal(turn.operations![1].state, "failed");
});

test("进度 · 行数与字符淘汰不改变连续组身份，新分组不继承旧组号", () => {
  for (const size of [10, 1900]) {
    const { turn, updates: u } = replay();
    for (let i = 0; i < 122; i++)
      u.step("cmd:" + i, "字".repeat(size), false, { kind: "command", state: "done", detail: "" });
    assert.ok(turn.activityEntries![0].order > 1);
    assert.equal(turn.activityEntries![0].group, 1);
    assert.equal(activityGroups(turn).length, 1);
    u.operation("tool", "break", false, { name: "local" });
    u.operation("command", "new", true, {});
    assert.notEqual(turn.activityEntries!.at(-1)?.group, 1);
    assert.equal(activityGroups(turn).length, 3);
  }
});
