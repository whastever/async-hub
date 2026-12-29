import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import { reminderIndex } from "../../apps/engine/src/automation/reminders";
import { flowFixture } from "../flow/flow-fixture";
import {
  clock,
  defaultPolicy,
  eventStamp,
  belongs,
  type BuildRun,
  type Follow,
} from "../../packages/protocol/src";
import { extraTodos } from "../../apps/engine/src/workspace/workspace";

/** 同一账号和编号可分属两个 Job，身份只能取本机提交 ID。 */
function sample(status: BuildRun["status"] = "失败"): BuildRun {
  return {
    id: randomUUID(),
    authId: randomUUID(),
    user: "demo",
    number: 1,
    job: ["web", "refund"],
    presetId: randomUUID(),
    time: Date.now(),
    status,
  };
}

for (const count of [0, 99, 100])
  test("0.7.1 构建跟进在新增 " + count + " 条之后仍可编辑和定位", async (t) => {
    const { db, engine } = flowFixture(t);
    const a = sample(count === 99 ? "不稳定" : "失败"),
      key = "ci:" + a.id;
    db.beginBuild(a, "fixture");
    await engine.handle({
      op: "follow",
      key,
      data: { until: Date.now() + 10000, status: "待跟进" },
    });
    for (let i = 1; i <= count; i++)
      db.beginBuild(
        {
          ...a,
          id: randomUUID(),
          job: ["another"],
          status: "成功",
          presetId: undefined,
          time: a.time + i,
        },
        "other",
      );
    const snapshot = db.snapshot(true);
    const all = [...snapshot.builds, ...(snapshot.followedBuilds ?? [])];
    assert.equal(snapshot.builds.length, Math.min(count + 1, 100));
    assert.deepEqual(
      all.filter((b) => b.id === a.id),
      [a],
    );
    assert.equal(
      db.buildInputCipher(a.id),
      count === 100 ? undefined : "fixture",
    );
    assert(!JSON.stringify(snapshot).includes("fixture"));
    assert(a.presetId);
    const space = { runs: [], presets: [a.presetId] };
    assert.deepEqual(
      all.filter((b) => belongs(space, b)),
      [a],
    );
    assert.equal(extraTodos(db).filter((x) => x.identity === key).length, 1);
    await engine.handle({
      op: "follow",
      key,
      data: { note: "检查配置", status: "等待他人" },
    });
    assert.equal(extraTodos(db)[0].follow?.note, "检查配置");
    await engine.handle({ op: "follow", key, data: { status: "已跟进" } });
    assert.equal(db.snapshot().followedBuilds?.length, 0);
    assert.equal(extraTodos(db).length, Number(count < 100));
    if (count === 100) {
      await engine.handle({ op: "follow", key, data: { status: "待跟进" } });
      assert.deepEqual(db.snapshot().followedBuilds, [a]);
    }
    db.putBuild({ ...a, status: "成功" });
    assert.equal(extraTodos(db).length, 0);
    await assert.rejects(
      engine.handle({ op: "follow", key, data: { note: "已失效" } }),
      /移出清单/,
    );
  });

for (const count of [0, 99, 100])
  test("0.7.1 到期预约防重与回执 · " + count, async (t) => {
    const { db, engine, host, advance } = flowFixture(t),
      a = sample(),
      key = "ci:" + a.id,
      until = Date.now() + 5000,
      requests: string[] = [];
    host.notify = (id) => requests.push(id);
    db.putBuild(a);
    await engine.handle({
      op: "follow",
      key,
      data: { until, note: "不可写入记录" },
    });
    for (let i = 0; i < count; i++)
      db.putBuild({ ...a, status: "成功", id: randomUUID(), job: ["other"] });
    advance(6000);
    engine.tick();
    engine.tick();
    assert.equal(requests.length, 1);
    assert.equal(reminderIndex(db)[0].phase, "已请求");
    assert(!JSON.stringify(reminderIndex(db)).includes("不可写入记录"));
    engine.receipt(requests[0], true);
    engine.receipt(requests[0], false);
    assert.equal(reminderIndex(db)[0].phase, "系统已接收");
    await engine.handle({ op: "follow", key, data: { until, note: "换备注" } });
    engine.tick();
    assert.equal(requests.length, 1);
    await engine.handle({ op: "follow", key, data: { until: until + 30000 } });
    advance(32000);
    engine.tick();
    assert.equal(requests.length, 2);
    engine.receipt(requests[1], false);
    assert.equal(reminderIndex(db)[0].phase, "结果未知");
  });

test("0.7.1 暂缓至可提醒时段，通知关闭、目标变化、结束和异常分别记录", async (t) => {
  const { db, engine, host, advance } = flowFixture(t),
    time = Date.now(),
    a = sample(),
    key = "ci:" + a.id;
  db.putBuild(a);
  const requests: string[] = [];
  host.notify = (id) => requests.push(id);
  const schedule = (offset: number) =>
    engine.handle({ op: "follow", key, data: { until: time + offset } });
  const row = () => reminderIndex(db, key)[0];
  await schedule(1000);
  db.putRecord("settings", "policy", {
    ...defaultPolicy,
    quietFrom: clock(time - 60000),
    quietTo: clock(time + 60000),
  });
  advance(2000);
  engine.tick();
  engine.tick();
  assert.equal(row().phase, "已暂缓");
  assert.equal(row().events.length, 1);
  assert.equal(requests.length, 0);
  db.putRecord("settings", "policy", defaultPolicy);
  engine.tick();
  assert.equal(requests.length, 1);
  await schedule(3000);
  db.setPrefs({ ...db.settings(), alerts: false });
  advance(2000);
  engine.tick();
  assert.equal(row().phase, "已抑制");
  db.setPrefs({ ...db.settings(), alerts: true });
  engine.tick();
  assert.equal(requests.length, 1);
  await schedule(5000);
  db.putBuild({ ...a, status: "不稳定" });
  advance(2000);
  engine.tick();
  assert.match(row().reason, /版本已变化/);
  await schedule(7000);
  db.putBuild({ ...a, status: "成功" });
  advance(2000);
  engine.tick();
  assert.equal(row().phase, "已失效");
  assert.equal(requests.length, 1);
  db.putBuild(a);
  await schedule(9000);
  await engine.handle({ op: "follow", key, data: { status: "已跟进" } });
  advance(2000);
  engine.tick();
  assert.equal(requests.length, 1);
  assert.equal(row().phase, "已失效");
  host.notify = () => {
    throw Error("临时失败");
  };
  await schedule(11000);
  advance(2000);
  engine.tick();
  engine.tick();
  assert.equal(row().phase, "结果未知");
  assert.equal(db.record<Follow>("follow", key)?.reminded, false);
});

test("0.7.1 文件库重启核对旧标记与未收到回执的预约，不补发", async (t) => {
  const { host } = flowFixture(t),
    dir = mkdtempSync(join(tmpdir(), "orbit-reminder-")),
    path = join(dir, "test.sqlite");
  const a = sample(),
    b = sample(),
    key = "ci:" + a.id,
    other = "ci:" + b.id,
    ids: string[] = [];
  host.notify = (id) => ids.push(id);
  let db = new Store(path);
  db.putBuild(a);
  db.putBuild(b);
  db.putRecord("follow", key, {
    key,
    stamp: eventStamp({ ...a, s: 3, who: a.user }),
    until: 1,
    reminded: true,
  });
  let engine = new Engine(db, host);
  try {
    await engine.handle({ op: "follow", key: other, data: { until: 1 } });
    engine.tick();
    assert.equal(ids.length, 1);
    engine.close();
    db = new Store(path);
    engine = new Engine(db, host);
    engine.tick();
    engine.tick();
    const legacy = reminderIndex(db)[0];
    assert(legacy.legacy);
    assert.equal(legacy.phase, "结果未知");
    await engine.handle({ op: "reminderReview", id: legacy.id });
    assert(reminderIndex(db, key)[0].reviewed);
    assert.match(reminderIndex(db, other)[0].reason, /引擎重启/);
    assert.equal(ids.length, 1);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
