import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as turn } from "node:timers/promises";
import {
  type Connection,
  type Entry,
  type Run,
  type Task,
  type RuleLog,
  type SpaceRecord,
  type BuildRun,
  defaultPolicy,
  defaults,
  initialRule,
  request,
} from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { WorkspaceService } from "../../apps/engine/src/workspace/workspace";
import type { Host } from "../../apps/engine/src/engine";
import { Reader } from "../../apps/engine/src/connections/reader";
import {
  recoverNotices,
  noticeReceipt,
  requested,
  timeline,
} from "../../apps/engine/src/automation/notice-trail";
import { prepareNotices } from "../../apps/engine/src/automation/notices";
import { Rules } from "../../apps/engine/src/automation/rules";
import {
  observed,
  acceptance,
  failedBuild,
  unreviewed,
  relayText,
} from "../../apps/engine/src/automation/events";
const time = new Date(2026, 11, 21, 10, 0).getTime();
const conn: Connection = {
  s: 0,
  id: randomUUID(),
  name: "test",
  authId: randomUUID(),
  user: "alice",
  uid: "5",
  active: true,
  host: "https://example.test",
  tested: 1,
};
const task: Task = {
  ...defaults,
  conn: conn.id,
  s: 0,
  id: randomUUID(),
  name: "t",
  on: true,
  notify: true,
  last: time,
  arch: false,
  version: 1,
  range: 1,
  due: null,
};
const item: Entry = {
  key: "1:5",
  s: 0,
  code: "!5",
  title: "评审",
  who: "bob",
  url: "https://example.test/a/-/merge_requests/5",
  repo: "demo",
  updated: "now",
  status: "开放",
  reviewRequested: true,
  reviewSince: time,
  sha: "abc",
};
const run: Run = {
  id: randomUUID(),
  task: task.id,
  s: 0,
  name: "test",
  range: 1,
  version: 1,
  time,
  end: time,
  scope: "指定我审核",
  way: "手动",
  result: "成功",
  pages: 1,
  tries: 0,
  note: "",
  n: 1,
};
const relay = {
  bot: randomUUID(),
  botId: 33,
  owner: 20,
  fields: ["项目" as const, "编号" as const],
};
/** 规则与消息始终使用隔离内存库，传输只统计本机调用。 */
function fixture(t: TestContext) {
  let now = time;
  const db = new Store(":memory:"),
    messages: string[] = [],
    sent: string[] = [];
  const host: Host = {
    unlock: async () => "fake",
    seal: async () => "fake",
    open: () => {},
    notify: (_, text) => {
      messages.push(text);
    },
    refresh: () => {},
  };
  db.setPrefs({ ...db.settings(), alerts: true, pause: false });
  db.putAuth({ ...conn, id: conn.authId, cipher: "fake" });
  db.putConn(conn);
  db.putTask(task);
  db.replace(task.id, [item]);
  const space = new WorkspaceService(db, host, () => now);
  const create = () =>
    new Rules(
      db,
      host,
      space,
      async (_, text) => {
        sent.push(text);
      },
      () => now,
    );
  const rules = create();
  t.after(() => {
    rules.close();
    space.close();
    db.close();
  });
  return {
    db,
    now: (time: number) => {
      now = time;
    },
    rules,
    messages,
    sent,
    create,
  };
}
test("0.5 两次相同事件、已合并基础提醒和重启不重发。模拟无写入或通知", async (t) => {
  const { db, rules, sent, messages, create } = fixture(t);
  const input = {
    ...initialRule("新增审核", randomUUID()),
    task: task.id,
    relay,
  };
  await rules.handle({ op: "ruleSave", data: input, enabled: true });
  rules.observe(task, conn, run, undefined, [item]);
  rules.tick();
  assert.equal(sent.length, 0);
  for (let i = 0; i < 2; i++)
    rules.observe(task, conn, { ...run, delivery: "待投递" }, [], [item]);
  const preview = await rules.handle({
    op: "rulePreview",
    data: input,
    from: time - 1,
    to: time + 1,
  });
  assert.ok(Array.isArray(preview));
  assert.equal(preview.length, 1);
  assert.equal(messages.length + sent.length, 0);
  assert.equal(db.records("ruleQueue").length, 1);
  rules.tick();
  await turn();
  assert.deepEqual(sent, ["Orbit\n项目 demo\n编号 !5"]);
  assert.equal(messages.length, 0);
  assert.equal(db.records<RuleLog>("ruleLog")[0].result, "已合并");
  rules.close();
  const another = create();
  another.observe(task, conn, run, [], [item]);
  another.tick();
  await turn();
  assert.equal(sent.length, 1);
  another.close();
});
test("0.5 免打扰跨午夜延迟，暂停作废，更新任务范围和撤销不能沿用外发授权", async (t) => {
  const { db, rules, sent, now } = fixture(t);
  const input = {
    ...initialRule("新增审核", randomUUID()),
    task: task.id,
    relay,
    quietFrom: "22:00",
    quietTo: "11:00",
  };
  await rules.handle({ op: "ruleSave", data: input, enabled: true });
  rules.observe(task, conn, run, [], [item]);
  rules.tick();
  assert.equal(db.records("ruleQueue").length, 1);
  await rules.handle({ op: "ruleDisable", id: input.id });
  assert.equal(db.records("ruleQueue").length, 0);
  now(time + 7200000);
  await rules.handle({ op: "ruleSave", data: input, enabled: true });
  rules.tick();
  assert.equal(sent.length, 0);
  db.putTask({ ...task, range: 2 });
  rules.observe(
    { ...task, range: 2 },
    conn,
    { ...run, end: time + 7200000 },
    [],
    [item],
  );
  rules.tick();
  await turn();
  assert.equal(sent.length, 0);
  assert.equal(db.records<RuleLog>("ruleLog")[0].result, "已失效");
});
test("0.5 只对完整范围、明确解决全部旧缺陷的需求提示验收", (t) => {
  const { db } = fixture(t);
  const s: SpaceRecord = {
    id: randomUUID(),
    authId: conn.authId,
    number: "77",
    product: "5",
    name: "test",
    updated: time,
    owner: "",
    status: "开放",
    due: "",
    threads: [],
    taskIds: [],
    roots: [],
    members: [],
    links: [],
    presets: [],
    runs: [],
  };
  const zen: Task = {
    ...task,
    s: 1,
    status: "全部状态",
    scope: 1,
    target: "77",
    priority: "全部优先级",
  };
  const bug: Entry = {
    ...item,
    s: 1,
    key: "5",
    code: "#5",
    priority: "P1",
    status: "激活",
    story: "77",
    productId: "5",
    assigned: true,
  };
  const resolved = { ...bug, status: "已解决" };
  db.putRecord("workspace", s.id, s);
  assert.equal(acceptance(zen, conn, s, [bug], [resolved]), "");
  assert.ok(acceptance(zen, conn, s, [], []));
  assert.ok(acceptance(zen, conn, s, [bug], []));
  assert.ok(acceptance({ ...zen, scope: 0 }, conn, s, [bug], [resolved]));
  assert.ok(acceptance({ ...zen, status: "激活" }, conn, s, [bug], [resolved]));
  assert.ok(acceptance({ ...zen, priority: "P1" }, conn, s, [bug], [resolved]));
  assert.ok(acceptance(zen, conn, s, [bug, { ...bug, key: "6" }], [resolved]));
  assert.ok(acceptance(zen, conn, s, [bug], [{ ...resolved, productId: "8" }]));
  assert.equal(
    observed(
      db,
      zen,
      conn,
      run,
      [{ ...bug, priority: "P2" }],
      [bug],
      [],
    ).filter((x) => x.kind === "P1 指派").length,
    1,
  );
  assert.equal(
    observed(db, zen, conn, run, [bug], [bug], []).filter(
      (x) => x.kind === "P1 指派",
    ).length,
    0,
  );
});
test("0.5 审核人只认可本人明确未审核，权限不足时不发送", async () => {
  const read = (state: string) =>
    new Reader(
      conn,
      "fake",
      {
        run: "1",
        way: "手动",
        deadline: () => false,
        progress: () => {},
        signal: new AbortController().signal,
      },
      async (url) =>
        url.includes("reviewers")
          ? state
            ? Response.json([{ user: { id: 5 }, state }])
            : new Response(null, { status: 403 })
          : Response.json({ sha: "a", state: "opened" }),
    );
  assert.equal(await unreviewed(read("unreviewed"), "1:2", "5", "a"), true);
  for (const state of ["active", "reviewed", "approved", "requested_changes"])
    assert.equal(await unreviewed(read(state), "1:2", "5", "a"), false);
  assert.equal(await unreviewed(read("unreviewed"), "1:2", "9", "a"), false);
  await assert.rejects(unreviewed(read(""), "1:2", "5", "a"), /权限/);
});
test("0.5 构建失败只处理已确认编号。私聊字段白名单不泄露日志或密钥", () => {
  const b: BuildRun = {
    id: randomUUID(),
    authId: randomUUID(),
    job: ["app"],
    user: "demo",
    number: 42,
    time,
    status: "构建中",
  };
  const x = { ...b, status: "失败" as const };
  const event = failedBuild(b, x, time, true)!;
  assert.equal(event.code, "#42");
  assert.ok(!failedBuild(x, x, time, true));
  assert.ok(!failedBuild(b, { ...x, number: undefined }, time, true));
  assert.doesNotMatch(
    relayText(relay, {
      ...event,
      project: "token=secretword",
      status: "不可转发",
    }),
    /secretword|不可转发/,
  );
  assert.equal(
    request.safeParse({
      op: "serviceSave",
      data: {
        id: randomUUID(),
        repo: randomUUID(),
        script: "dev && exit",
        port: 3000,
        manager: "npm",
      },
    }).success,
    false,
  );
  assert.equal(
    request.safeParse({
      op: "ruleSave",
      data: { ...initialRule("新增审核", randomUUID()), relay },
      enabled: true,
    }).success,
    false,
  );
});
test("0.5 工作日到点生成一次本地日报，全局暂停期间不积压", async (t) => {
  const { db, rules, now } = fixture(t);
  const data = { ...initialRule("日报草稿", randomUUID()), at: "10:01" };
  await rules.handle({ op: "ruleSave", data, enabled: true });
  rules.tick();
  assert.equal(db.records("brief").length, 0);
  now(time + 61000);
  rules.tick();
  await turn();
  rules.tick();
  assert.equal(db.records("brief").length, 1);
  db.setPrefs({ ...db.settings(), pause: true });
  rules.pause();
  now(time + 86400000 + 61000);
  rules.tick();
  db.setPrefs({ ...db.settings(), pause: false });
  rules.pause();
  rules.tick();
  assert.equal(db.records("brief").length, 1);
});

test("0.8 A4 规则与模拟共用事件，免打扰只记一次，撤销和未命中可解释，查询不补发", async (t) => {
  const { db, rules, sent, messages } = fixture(t);
  const input = {
    ...initialRule("新增审核", randomUUID()),
    task: task.id,
    relay,
    quietFrom: "09:00",
    quietTo: "11:00",
  };
  await rules.handle({ op: "ruleSave", data: input, enabled: true });
  const byRule = { op: "noticeTrail", by: "rule", id: input.id } as const;
  assert.equal(timeline(db, byRule)[0].phase, "未采集");
  rules.observe(task, conn, run, undefined, [item]);
  rules.observe({ ...task, id: randomUUID() }, conn, run, [], [item]);
  rules.observe(task, conn, run, [], [item]);
  rules.tick();
  rules.tick();
  const preview = await rules.handle({
    op: "rulePreview",
    data: input,
    from: time - 1,
    to: time + 1,
  });
  assert.ok(
    Array.isArray(preview) &&
      preview.length === 1 &&
      "event" in preview[0] &&
      preview[0].event,
  );
  const query = {
    op: "noticeTrail",
    by: "event",
    id: preview[0].event,
  } as const;
  assert.deepEqual(
    timeline(db, query).map((x) => x.phase),
    ["免打扰", "待提醒"],
  );
  await rules.handle({ op: "ruleDisable", id: input.id });
  assert.deepEqual(
    timeline(db, query).map((x) => x.phase),
    ["已失效", "免打扰", "待提醒"],
  );
  assert.ok(timeline(db, byRule).some((x) => x.phase === "未命中"));
  assert.deepEqual(await rules.handle(query), timeline(db, query));
  assert.equal(
    db.records("ruleQueue").length + messages.length + sent.length,
    0,
  );
});
test("0.8 A4 同批变化的基础通知和规则按事项合并，保留实际回执和未确认边界", async (t) => {
  const { db, rules, messages } = fixture(t);
  const input = { ...initialRule("新增审核", randomUUID()), task: task.id };
  await rules.handle({ op: "ruleSave", data: input, enabled: true });
  db.putRecord("settings", "policy", {
    ...defaultPolicy,
    modes: { 新提交: "静音" },
  });
  const r: Run = { ...run, delivery: "待投递" };
  const changes = ["新增审核", "新提交"].map((type, i) => ({
    ...item,
    key: "1:" + (5 + i),
    code: "!" + (5 + i),
    id: randomUUID(),
    read: false,
    time,
    task: task.id,
    run: r.id,
    type,
  }));
  db.replace(task.id, changes);
  const covered = prepareNotices(db, conn, r, changes, time);
  db.putRun(r);
  assert.deepEqual([...covered], [changes[0].key]);
  rules.observe(task, conn, r, [], changes, covered, changes);
  rules.tick();
  await turn();
  assert.equal(messages.length, 1);
  const queue = db.records<{ id: string }>("noticePending");
  assert.equal(queue.length, 1);
  assert.ok(noticeReceipt(db, queue[0].id, true, time + 1));
  assert.equal(noticeReceipt(db, queue[0].id, false, time + 2), false);
  const phases = changes.map((x) =>
    timeline(db, { op: "noticeTrail", by: "event", id: x.id }).map(
      (e) => e.phase,
    ),
  );
  assert.ok(phases[0].includes("已合并"));
  assert.ok(phases[1].includes("静音") && phases[1].includes("系统已接收"));
  const key = JSON.stringify([conn.s, conn.host, conn.uid, changes[1].key]);
  assert.deepEqual(
    timeline(db, { op: "noticeTrail", by: "key", id: key }).map((x) => x.phase),
    phases[1],
  );
  requested(
    db,
    r.id,
    [{ channel: "基础通知", run: r.id, event: changes[0].id }],
    time + 1,
  );
  const untouched = randomUUID();
  db.putRun({ ...r, id: untouched });
  recoverNotices(db, time + 2);
  recoverNotices(db, time + 3);
  assert.equal(db.run(untouched).delivery, "待投递");
  assert.equal(db.run(r.id).delivery, "结果未知");
  assert.equal(
    timeline(db, { op: "noticeTrail", by: "run", id: r.id }).filter(
      (x) => x.phase === "结果未知",
    ).length,
    1,
  );
  assert.equal(db.records("noticePending").length, 0);
});

test("1.0 规则队列缺标识、来源或事件时启动与停用均不触发发送", async (t) => {
  const { db, rules, sent, messages } = fixture(t);
  const data = {
    ...initialRule("新增审核", randomUUID()),
    task: task.id,
    relay,
  };
  await rules.handle({ op: "ruleSave", data, enabled: true });
  const rule = db.record<{ revision: string }>("rule", data.id)!;
  db.putRecord("ruleQueue", "broken", { data: "旧记录" });
  db.putRecord("ruleQueue", "missing", {
    rule: data.id,
    revision: rule.revision,
  });
  db.putRecord("ruleQueue", "blank", null);
  rules.tick();
  await rules.handle({ op: "ruleDisable", id: data.id });
  assert.equal(sent.length + messages.length, 0);
  assert.equal(db.records("ruleQueue").length, 3);
});

/** 事件只携带中性模板引用，不带真实账号、资料或脚本。 */
function rulePattern(db:Store){
 const id=randomUUID(),step={slot:1,kind:"人工",required:true,deps:[],inputs:[],sign:true,automatic:false,skills:[]};
 db.putRecord("demandPattern",id,{id,version:1,steps:[step]});
 return {pattern:id,version:1,limit:1};
}
test("T8.1 A17 A62 模拟事件不建任务，实投一次，定时投递只读建议且不生成日报",async t=>{
 const {db,rules,sent,messages,now}=fixture(t);
 const draft=rulePattern(db);
 const data={...initialRule("新增审核",randomUUID()),task:task.id,draft,notify:false};
 await rules.handle({op:"ruleSave",data,enabled:true});
 for(let i=0;i<2;i++)rules.observe(task,conn,run,[],[item]);
 const preview=await rules.handle({op:"rulePreview",data,from:time-1,to:time+1});
 assert.match(JSON.stringify(preview),/模拟，不创建/);
 assert.equal(db.records("demand").length,0);
 rules.tick();await turn();rules.tick();
 const rows=db.records<import("../../packages/protocol/src").DemandBoard>("demand");
 assert.equal(rows.length,1);assert.equal(rows[0].work?.phase,"草稿");
 assert.equal(rows[0].work?.attempts.length,0);assert.equal(rows[0].rooms[0].turns.length,0);
 const daily={...initialRule("日报草稿",randomUUID()),notify:false,at:"10:01",draft:{...draft,canvas:rows[0].id}};
 await rules.handle({op:"ruleSave",data:daily,enabled:true});
 now(time+61000);rules.tick();rules.tick();await turn();
 assert.equal(db.records("demandSuggestion").length,2);
 assert.deepEqual(db.records("demand"),rows);
 for(const type of ["brief","flow","demandUsage","reviewTask"])assert.equal(db.records(type).length,0);
 assert.equal(sent.length+messages.length,0);
});

test("T8.2 A17 A39 A47 A65 票据绑定接收方与模板，真实字段超界、限额及重放转待处理",async t=>{
 const {db,rules,sent,create}=fixture(t);
 const draft={...rulePattern(db),until:time+90000};
 const data={...initialRule("新增审核",randomUUID()),task:task.id,relay,draft,notify:false};
 const enable={op:"ruleSave" as const,data,enabled:true};
 assert.equal(request.safeParse({...enable,data:{...data,draft:{...draft,script:"node"}}}).success,false);
 await assert.rejects(rules.handle(enable),/预览/);
 const cards=await rules.handle({op:"rulePreview",data,from:time-1,to:time+1}) as import("../../packages/protocol/src").RuleReview[];
 const approval=cards[0].approval;assert.ok(approval);
 await assert.rejects(rules.handle({...enable,approval,data:{...data,relay:{...relay,owner:21}}}),/预览/);
 await rules.handle({...enable,approval});
 await assert.rejects(rules.handle({...enable,approval}),/预览/);
 rules.observe(task,conn,run,[],[{...item,repo:"extra\n正文",sha:"a"}]);rules.tick();await turn();
 assert.equal(db.records("demandPending").length,1);assert.equal(sent.length,0);
 rules.observe(task,conn,run,[],[item]);rules.tick();await turn();
 assert.deepEqual(sent,["Orbit\n项目 demo\n编号 !5"]);
 rules.close();const next=create();t.after(()=>next.close());
 next.observe(task,conn,run,[],[item]);next.tick();
 next.observe(task,conn,run,[],[{...item,sha:"second"}]);next.tick();await turn();
 assert.equal(db.records("demandPending").length,2);assert.equal(sent.length,1);
 assert.equal(db.records("demandSuggestion").length,1);
 assert.equal(db.records("patchLog").length,0);
});
test("T8.2 A17 A62 暂停不积压，跨日恢复不补旧动作，模板改变即停",async t=>{
 const {db,rules,now}=fixture(t);
 const draft=rulePattern(db);
 const data={...initialRule("日报草稿",randomUUID()),at:"10:01",notify:false,draft};
 await rules.handle({op:"ruleSave",data,enabled:true});
 db.setPrefs({...db.settings(),pause:true});rules.pause();now(time+61000);rules.tick();
 db.setPrefs({...db.settings(),pause:false});rules.pause();rules.tick();
 assert.equal(db.records("demand").length,0);
 db.dropRecord("demandPattern",draft.pattern);
 now(time+86400000+61000);rules.tick();rules.tick();await turn();
 assert.equal(db.records("demandPending").length,1);assert.equal(db.records("demand").length,0);
});
