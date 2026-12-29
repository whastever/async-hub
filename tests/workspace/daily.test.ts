import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  dailyActions,
  exampleWorkflow,
  actionReason,
  ticketAction,
  type LocalTodo,
  type Snapshot,
  type WorkIndex,
} from "../../packages/protocol/src";
import { facts } from "../../apps/engine/src/brief/brief";
import { flowFixture } from "../flow/flow-fixture";
import { seedMRs } from "../engine/iteration-fixture";

test("0.8 A1 多来源、编排、早期构建在三处责任一致，已跟进退出，新提交重新进入", async (t) => {
  const f = flowFixture(t),
    { db, engine } = f;
  const { task, rows, space } = seedMRs(db);
  const other = randomUUID();
  db.putTask({ ...task, id: other, name: "第二个来源" });
  db.replace(other, rows);
  const [mr, watch] = db.checklist();
  assert.equal(mr.sources.length, 2);
  await engine.handle({
    op: "follow",
    key: mr.identity,
    data: { status: "等待他人", note: "不进入今日重点" },
  });
  await engine.handle({
    op: "follow",
    key: watch.identity,
    data: { until: Date.now() + 60000, status: "待跟进" },
  });
  const build = randomUUID();
  db.putBuild({
    id: build,
    authId: randomUUID(),
    time: 1,
    user: "demo",
    status: "失败",
    job: ["refund"],
  });
  const run = await f.start(await f.preview(exampleWorkflow()));
  const dash = (await engine.handle({ op: "state" })) as Snapshot;
  const work = (await engine.handle({ op: "workIndex" })) as WorkIndex;
  const query = {
    kind: "今日重点" as const,
    from: Date.now() - 60000,
    to: Date.now() + 60000,
  };
  const { items } = await facts(db, query);
  assert.deepEqual(
    dash.daily!.groups.map((x) => x.total),
    [2, 1, 1],
  );
  assert.equal(dash.daily!.count, 4);
  assert.equal(dash.flowHome!.nodes, 2);
  assert.equal(items.length, 4);
  assert.deepEqual(
    work.actions,
    dash.daily!.groups.flatMap((x) => x.rows),
  );
  for (const [i, x] of work.actions.entries()) {
    assert.deepEqual(items[i].source, x.source);
    assert.equal(items[i].group, x.queue);
    assert.equal(items[i].text, x.next + " · " + actionReason(x));
  }
  assert(!JSON.stringify(items).includes("不进入今日重点"));
  assert.equal(
    items.find((x) => x.source?.id === run.id)?.source?.key,
    dash.flowHome?.rows[0].action?.node,
  );
  assert.equal(
    (await facts(db, { ...query, space: space.id })).items.length,
    2,
  );
  await engine.handle({
    op: "follow",
    key: mr.identity,
    data: { status: "已跟进" },
  });
  assert.equal((await facts(db, query)).items.length, 3);
  const next = rows.map((x) => ({ ...x, sha: "new" }));
  db.replace(task.id, next);
  db.replace(other, next);
  assert.equal(
    (await facts(db, query)).items.filter((x) => x.group === "轮到我").length,
    4,
  );
});
test("0.8 A1 禅道重复任务、时间边界与未知提交只建议核对", () => {
  const now = Date.now(),
    t: LocalTodo = {
      identity: "task:x:1",
      key: "1",
      s: 1,
      account: "demo",
      who: "other",
      code: "#1",
      repo: "web",
      space: "demo",
      status: "doing",
      title: "验证",
      due: "2000-01-01",
      time: 10,
    };
  assert.equal(ticketAction(t, now)?.queue, "等别人");
  assert(ticketAction(t, now)?.late);
  assert.equal(
    ticketAction({ ...t, follow: { until: now + 1 } }, now)?.queue,
    "稍后处理",
  );
  assert.equal(
    ticketAction({ ...t, follow: { until: now } }, now)?.next,
    "到期跟进",
  );
  const rows = dailyActions([t, { ...t, time: 12, who: "demo" }], [], now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].queue, "轮到我");
  assert.equal(
    ticketAction({ ...t, s: 3, status: "提交未确认" }, now)?.next,
    "核对提交结果",
  );
});

test("0.8 A1 失去绑定的禅道工作区保留历史，不挡住其他待办", async (t) => {
  const f = flowFixture(t),
    { space, auth } = seedMRs(f.db),
    authId = randomUUID();
  f.db.putRecord("workspace", space.id, { ...space, authId });
  f.db.putRecord("story", space.id, {
    time: 1,
    tasks: [{ id: "3", account: "demo", status: "doing", name: "任务" }],
  });
  const snapshot = async () =>
    ((await f.engine.handle({ op: "state" })) as Snapshot).daily!;
  assert.equal((await snapshot()).count, 2);
  f.db.putAuth({ ...auth, s: 1, id: authId });
  assert.equal((await snapshot()).count, 3);
});
