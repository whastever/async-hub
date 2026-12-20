import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { flowFixture } from "./flow-fixture";
import { belongs, type BuildRun } from "../packages/protocol/src";
import { extraTodos } from "../apps/engine/src/workspace";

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
