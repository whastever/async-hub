import assert from "node:assert/strict";
import test from "node:test";
import { describeAction } from "../../apps/desktop/src/main/app/recent";
import { activities, serviceFor } from "../../apps/desktop/src/renderer/app/activity";
import { prefs, type Run, type Snapshot } from "../../packages/protocol/src";

/** 用空快照隔离工作台投影与本机历史、真实凭据。 */
function snapshot(): Snapshot {
  return {
    prefs,
    tasks: [],
    items: [],
    pendingItems: [],
    logs: [],
    auths: [],
    builds: [],
    buildPresets: [],
    buildFavorites: [],
    telegramBots: [],
    conns: [],
    dwsAuths: [],
    dwsMessages: [],
    dwsStatus: {},
    dwsReadFailures: [],
  };
}

test("工作台只合并同一任务同日无变化的定时成功，跳转定位最新一次", () => {
  const state = snapshot();
  const time = new Date(2026, 11, 17, 10).getTime();
  const run: Run = {
    id: "latest",
    task: "a",
    name: "任务",
    s: 0,
    version: 1,
    range: 1,
    scope: "",
    way: "定时",
    time,
    end: time + 1,
    result: "成功",
    note: "",
    pages: 1,
    tries: 0,
    n: 0,
  };
  const cases: Partial<Run>[] = [
    {},
    { id: "manual", way: "手动" },
    { id: "failure", result: "失败" },
    { id: "delivery", delivery: "投递失败" },
    { id: "changed", n: 1 },
    { id: "other", task: "b" },
    { id: "repeated" },
    { id: "yesterday" },
  ];
  state.logs = cases.map((fields, i) => {
    const at = time - (fields.id === "yesterday" ? 86400000 : i * 60000);
    return { ...run, ...fields, time: at, end: at + 1 };
  });
  const compact = activities(state, true);
  assert.deepEqual(
    compact.map((r) => r.id),
    [
      "latest",
      "manual",
      "failure",
      "delivery",
      "changed",
      "other",
      "yesterday",
    ],
  );
  assert.match(compact[0].detail, /2 次无变化/);
  assert.equal(compact[3].outcome, "投递失败");
  assert.equal(
    activities({ ...state, logs: [{ ...run, way: "补查" }] }, true)[0].detail,
    "补查 · 无变化",
  );
  assert.deepEqual(
    activities(state, false).map((r) => r.id),
    state.logs.map((r) => r.id),
  );
});

test("工作台操作摘要不记录凭据或响应，关联服务消失后回到认证管理", () => {
  const state = snapshot();
  const data = {
    name: "服务",
    s: 0 as const,
    host: "https://example.invalid",
    token: "mock-token",
  };
  const action = describeAction(
    { op: "addService", data },
    { id: "connection", user: "mock-user" },
    false,
  );
  assert.ok(action);
  assert.doesNotMatch(JSON.stringify(action), /mock-|example.invalid/);
  const auth = {
    id: "account",
    tested: 10,
    user: "user",
    uid: "uid",
    name: data.name,
    host: data.host,
    s: data.s,
  };
  state.auths = [auth];
  state.conns = [{ ...auth, id: "connection", authId: auth.id, active: true }];
  assert.equal(activities(state, true)[0].detail, "验证服务认证");
  state.recent = [action];
  assert.equal(serviceFor(state, action.id)?.id, auth.id);
  assert.equal(activities(state, true).length, 1);
  state.auths = [];
  state.conns = [];
  assert.equal(serviceFor(state, action.id), undefined);
  assert.equal(activities(state, true)[0].detail, "认证管理");
});

test("Telegram 最近操作只定位目标机器人，移除后不再显示账号", () => {
  const state = snapshot();
  state.telegramBots = [
    { id: "a", username: "first_bot", status: "在线" },
    { id: "b", username: "next_bot", status: "在线" },
  ];
  const bind = describeAction(
    { op: "telegramBind", token: "mock-token", code: "mock-code" },
    { id: "b" },
    false,
  );
  const route = describeAction(
    {
      op: "telegramRoute",
      id: "dws",
      data: { bot: "b", direct: true, mention: false, reply: false },
    },
    undefined,
    false,
  );
  assert.ok(bind && route);
  state.recent = [bind, route];
  assert.doesNotMatch(JSON.stringify(state.recent), /mock-|next_bot|dws/);
  assert.deepEqual(
    activities(state, true).map((a) => a.title),
    ["@next_bot", "@next_bot"],
  );
  const rename = describeAction(
    { op: "telegramRename", id: "b", name: "研发提醒" },
    undefined,
    false,
  );
  assert.ok(rename);
  state.recent.push(rename);
  state.telegramBots[1].name = "研发提醒";
  assert.doesNotMatch(JSON.stringify(state.recent), /研发提醒/);
  assert.ok(activities(state, true).every((a) => a.title === "研发提醒"));
  state.telegramBots.pop();
  assert.equal(serviceFor(state, route.id), undefined);
  assert.ok(activities(state, true).every((a) => a.detail === "认证管理"));
});

test("工作台不重复记录检查或后台刷新，保留提交和续期失败", () => {
  assert.equal(describeAction({ op: "state" }, null, false), undefined);
  assert.equal(
    describeAction({ op: "pref", data: { hint: true } }, null, false),
    undefined,
  );
  assert.equal(describeAction({ op: "all" }, 3, false), undefined);
  assert.equal(
    describeAction({ op: "run", id: "a" }, null, true)?.outcome,
    "失败",
  );
  assert.equal(
    describeAction({ op: "testDws", id: "a" }, { renewalFailed: true }, false)
      ?.outcome,
    "失败",
  );
});

test("工作台钉钉提示跟随已读状态，链接仅用本地标识，不复制预览和发送人", () => {
  const state = snapshot();
  state.dwsMessages = [
    {
      id: "local",
      authId: "account",
      time: 1,
      kind: "direct",
      sender: "mock-sender",
      source: "mock-source",
      preview: "mock-body",
      read: false,
    },
  ];
  const rows = activities(state, true);
  assert.equal(rows[0].outcome, "未读");
  assert.doesNotMatch(JSON.stringify(rows), /mock-/);
  state.dwsMessages[0].read = true;
  const action = describeAction({ op: "readDws", id: "local" }, null, false);
  assert.ok(action);
  state.recent = [action];
  assert.deepEqual(
    activities(state, true).map((r) => [r.id, r.outcome]),
    [
      ["local", "完成"],
      ["local", "已读"],
    ],
  );
});
