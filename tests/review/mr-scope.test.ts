import test from "node:test";
import assert from "node:assert/strict";
import {
  candidates,
  chooseMR,
  mrGaps,
  mrDrift,
  splitMR,
  syncMRs,
  inspectPlan,
  builtinAgents,
  type FlowPlan,
} from "../../packages/protocol/src";
import { flowFixture, supply } from "../flow/flow-fixture";
import { seedMRs } from "../engine/iteration-fixture";

/** 选中所有候选并为每个目标明确指定构建。 */
export function ready(plan: FlowPlan) {
  let p = plan;
  for (const x of plan.mrs ?? []) p = chooseMR(p, x.identity, "本次目标");
  return {
    ...p,
    subjects: p.subjects.map((s) => ({ ...s, job: s.name + "/test" })),
  };
}

test("0.7.3 同仓候选排序、不同服务及缺失成员分别处理", async (t) => {
  const f = flowFixture(t),
    { space, plan } = seedMRs(f.db);
  assert.deepEqual(plan.subjects, []);
  assert.equal(
    mrGaps(plan).filter((x) => x.reason.includes("待确认")).length,
    2,
  );
  const members = f.db.checklist();
  const rows = candidates(
    { ...space, members: [...space.members].reverse() },
    [...members].reverse(),
  );
  assert.deepEqual(rows, plan.mrs);
  const target = rows.find((x) => x.code === "!22")!;
  const chosen = chooseMR(plan, target.identity, "本次目标");
  assert.equal(chosen.subjects[0].sha, "sha-22");
  assert.equal(syncMRs(chosen, rows).subjects[0].sha, "sha-22");
  const cross = {
    ...members[0],
    identity: JSON.stringify([
      0,
      "https://git2.example.test",
      "17",
      members[0].key,
    ]),
  };
  const many = candidates({ members: [...space.members, cross.identity] }, [
    ...members,
    cross,
  ]);
  assert.equal(new Set(many.map((c) => c.host)).size, 2);
  assert.equal(many.length, 3);
  assert.equal(mrDrift(plan, many).length, 1);
  assert(candidates(space, []).every((x) => x.missing));
  const split = splitMR(plan, target.identity);
  assert.equal(split.subjects.length, 1);
  assert.equal(split.subjects[0].sha, "sha-22");
  assert.deepEqual(mrGaps(split), []);
  assert(!split.nodes.some((n) => n.tool === "GitLab"));
  const pending = await f.preview(plan);
  await assert.rejects(f.start(pending), /计划/);
});

test("0.7.3 原范围不可绕开，选择、排除、合并和错选来源各自核对", async (t) => {
  const f = flowFixture(t),
    { plan } = seedMRs(f.db);
  const [a, b] = plan.mrs!;
  const p = ready(plan);
  assert.deepEqual(inspectPlan(p, builtinAgents), []);
  assert.equal(p.nodes.filter((n) => n.kind === "审核").length, 2);
  const excluded = chooseMR(p, b.identity, "本次排除");
  assert(mrGaps(excluded)[0].reason.includes("依据"));
  excluded.mrs!.find((c) => c.identity === b.identity)!.reason = "第二期";
  assert.deepEqual(mrGaps(excluded), []);
  const merge = chooseMR(p, b.identity, "合并覆盖");
  assert(mrGaps(merge).some((i) => i.reason.includes("合并提交")));
  const fake = structuredClone(p);
  fake.nodes.find((n) => n.mr === a.identity)!.tool = "GitLab";
  fake.nodes.find((n) => n.mr === a.identity)!.mr = b.identity;
  assert.match(mrGaps(fake)[0].reason, /身份不符/);
  const missing = await f.preview({ ...p, mrs: p.mrs!.slice(0, 1) });
  assert(missing.issues.some((i) => i.reason.includes("尚未纳入")));
  await assert.rejects(f.start(missing));
});

test("0.7.3 预览到执行间换提交必须重选，报告生成后新增 MR 不沿用旧签收范围", async (t) => {
  const f = flowFixture(t),
    { plan, rows, task, space } = seedMRs(f.db);
  const p = ready(plan),
    preview = await f.preview(p);
  assert.deepEqual(preview.issues, []);
  const changed = [rows[0], { ...rows[1], sha: "v2" }];
  f.db.replace(task.id, changed);
  await assert.rejects(f.start(preview), /MR 范围已变化/);
  const fresh = syncMRs(
    { ...p, version: 1 },
    candidates(space, f.db.checklist()),
  );
  assert.equal(fresh.mrs?.find((r) => r.code === "!21")?.decision, "本次目标");
  assert.equal(fresh.mrs?.find((r) => r.code === "!22")?.decision, "待确认");
  const fixed = ready(fresh);
  const run = await supply(await f.start(await f.preview(fixed)), f.post);
  assert.equal(run.report?.grade, "通过");
  assert.match(run.report!.body, /!21/);
  assert.match(run.report!.body, /!22/);
  f.db.replace(task.id, [
    ...changed,
    { ...rows[0], key: "1:33", code: "!33", sha: "v33" },
  ]);
  await f.engine.handle({
    op: "workSave",
    data: { ...space, members: f.db.checklist().map((t) => t.identity) },
  });
  await assert.rejects(
    f.call({
      op: "flowSign",
      id: run.id,
      at: run.report!.time,
      by: "本人",
      reason: "已核对",
      exceptions: [],
    }),
    /尚未纳入/,
  );
  assert.equal((await f.read(run.id)).report?.grade, "通过");
});
