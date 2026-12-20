import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSeed,
  documentText,
  briefPrompt,
  redact,
  seedLimits,
  seedSections,
  seedWarnings,
  seedRequirements,
  reviseSeed,
  type TaskSeed,
} from "../packages/protocol/src";
import { flowFixture } from "./flow-fixture";

/** 同一个验收词可以重复。后续清单行的真实位置用于报告溯源。 */
function sample() {
  return {
    id: randomUUID(),
    time: 1,
    ...parseSeed(
      "默认",
      "目标：验证退款\n范围：Web、H5\n约束：不能写远端\n验收：Web 必填\n验收：H5 必填",
    ),
  };
}
test("0.7.2 重复标题、同义词、原文行号、空段和未识别段", () => {
  const seed = sample();
  assert.equal(seed.scope, "Web、H5");
  assert.equal(seed.constraints, "不能写远端");
  assert.equal(seed.criteria, "Web 必填\nH5 必填");
  assert.deepEqual(
    seedRequirements(seed).map((r) => r.origin),
    [4, 5],
  );
  assert.deepEqual(seedWarnings(seed), []);
  const another = {
    ...seed,
    ...parseSeed(
      "目标保底",
      "说明待核\n## 范围\n前台\n**限制**：不能发布\n约束：只读\n材料：\n【验收条件】\n- [ ] 字段 #1\n2. 字段 #1\n验收标准：版本 *2*\n## 其他\n密码：test",
    ),
  };
  assert.equal(another.goal, "目标保底");
  assert.equal(another.constraints, "不能发布\n只读");
  assert.deepEqual(
    seedRequirements(another).map((r) => [r.text, r.origin]),
    [
      ["字段 #1", 8],
      ["字段 #1", 9],
      ["版本 *2*", 10],
    ],
  );
  assert.equal(seedSections(another.original)[0].line, 1);
  assert.deepEqual(seedWarnings(another), [
    "原文第 1 行起未归类",
    "原文第 6 行的材料为空",
    "原文第 11 行起未归类",
  ]);
  assert(!another.original.includes("test"));
  const data = "密钥：演示值\n密码：\n验收：保留";
  assert.match(redact(data), /验收：保留/);
  assert(
    !briefPrompt("日报", [{ label: "样例", text: data }]).includes("演示值"),
  );
  assert(
    !documentText({ title: "测试", text: data, sections: [] }).includes(
      "演示值",
    ),
  );
});
test("0.7.2 超长和总容量分别提示，不限制草稿原容量", async (t) => {
  const { db, engine } = flowFixture(t);
  const seed = sample();
  for (const k of [
    "goal",
    "scope",
    "constraints",
    "inputs",
    "output",
    "criteria",
  ] as const) {
    assert.deepEqual(seedLimits({ ...seed, [k]: "字".repeat(4000) }), []);
    assert.match(seedLimits({ ...seed, [k]: "字".repeat(4001) })[0], /4001/);
  }
  assert.match(
    seedLimits({ ...seed, criteria: "x\n".repeat(100) }, 85)[0],
    /185/,
  );
  const criteria = "甲".repeat(4000) + "这是需要完整保留的尾句呀";
  await engine.handle({ op: "taskSeed", data: { ...seed, criteria } });
  const saved = db.record<TaskSeed>("seed", seed.id)!;
  assert.equal(saved.criteria.length, 4012);
  assert.equal(saved.criteria, criteria);
  assert.match(seedLimits(saved)[0], /4012/);
});
test("0.7.2 草稿增改顺序沿用稳定编号，旧版静态读取不回写", async (t) => {
  const { db, engine } = flowFixture(t),
    s = sample();
  db.putRecord("seed", s.id, s);
  await engine.handle({ op: "taskSeeds" });
  assert.deepEqual(db.record("seed", s.id), s);
  await engine.handle({
    op: "taskSeed",
    data: {
      ...s,
      criteria: "H5 必填\n新的条件\nWeb 必填",
      original: "尝试覆盖",
    },
  });
  const saved = db.record<TaskSeed>("seed", s.id)!;
  assert.equal(saved.original, s.original);
  assert.deepEqual(saved.ids, [2, 3, 1]);
  await assert.rejects(engine.handle({ op: "taskSeed", data: s }), /已更新/);
  const next = reviseSeed({ ...s, criteria: "新的条件\n手工改写" }, saved);
  assert.deepEqual(next.ids, [3, 4]);
  assert.equal(next.revision, 2);
});
