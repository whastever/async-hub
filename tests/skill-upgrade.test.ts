import test from "node:test";
import assert from "node:assert/strict";
import {
  builtinSkills,
  inspectGuide,
  skillPaths,
  refOf,
} from "../packages/protocol/src";
import { flowFixture } from "./flow-fixture";

test("0.9 B2 技能对照显示共享前置、循环、缺失、停用与逐项原词来源，不替代规则", async (t) => {
  const f = flowFixture(t),
    [e, r, b] = builtinSkills,
    tree = { ...b, id: "all", name: "交付", needs: [refOf(r), refOf(b)] };
  const paths = skillPaths([...builtinSkills, tree], [tree]);
  assert.deepEqual(paths, [
    "交付 v1 → MR 评审 v1 → 证据核对 v1",
    "交付 v1 → 构建排障 v1 → 证据核对 v1 → 已展开",
  ]);
  const loop = { ...tree, needs: [refOf(tree), { id: "lost", version: 1 }] };
  assert.match(skillPaths([loop], [loop]).join(), /循环.*缺失 lost@1/);
  const before = inspectGuide(builtinSkills, r, "GitLab", "证据出处、讨论数量");
  assert.deepEqual(
    before.checks.map((x) => x.found),
    [["证据核对 v1"], []],
  );
  const draft = { ...r, version: 2, instructions: "展示讨论数量" };
  const view = inspectGuide(
    [{ ...e, disabled: true }, r],
    draft,
    "禅道",
    "证据出处、讨论数量",
  );
  assert.match(view.errors.join(), /不适用/);
  assert.match(view.errors.join(), /已停用/);
  assert.deepEqual(view.checks[1].found, ["MR 评审 v2"]);
  for (const [task, sample, grade] of [
    ["审核", "阻塞", "不通过"],
    ["构建", "缺证", "待验证"],
    ["组合验收", "阻塞", "不通过"],
  ] as const) {
    const x = await f.call({ op: "flowSkillTrial", task, sample });
    assert.equal(x.result.grade, grade);
  }
  assert.equal(f.db.records("skill").length, 0);
  assert.equal(f.db.records("flow").length, 0);
});
