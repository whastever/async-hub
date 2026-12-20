import test from "node:test";
import assert from "node:assert/strict";
import {
  shareBuild,
  inspectPlan,
  mrGaps,
  builtinAgents,
  copyFresh,
  type FlowPlan,
} from "../packages/protocol/src";
import { flowFixture, supply } from "./flow-fixture";
import { seedMRs, mergedRefund } from "./iteration-fixture";
test("0.8 A3 三条审核、两次构建，合并版本错误不通过，复制后恢复独立构建", async (t) => {
  const f = flowFixture(t),
    plan = mergedRefund(seedMRs(f.db, true).plan);
  assert.deepEqual(inspectPlan(plan, builtinAgents), []);
  const preview = await f.preview(plan);
  assert.deepEqual(preview.issues, []);
  const nodes = preview.plan.nodes;
  assert.equal(nodes.filter((n) => n.kind === "审核").length, 3);
  assert.equal(nodes.filter((n) => n.kind === "构建").length, 2);
  const run = await supply(await f.start(preview), f.post);
  assert.equal(run.report?.grade, "通过");
  assert.match(run.report!.body, /!22 · 共享构建 !21 · merged-web/);
  const fresh = copyFresh(run, []);
  assert.equal(fresh.nodes.filter((n) => n.kind === "构建").length, 3);
  assert(!JSON.stringify(fresh).includes("merged-web"));
  const other = await supply(
    await f.start(await f.preview({ ...plan, version: 1 })),
    f.post,
    "C." + plan.subjects.find((s) => s.mrLabel === "!21")!.id,
  );
  assert.equal(other.report?.grade, "不通过");
  for (const c of ["!21", "!22"])
    assert(
      other.report!.why.some((x) => x.includes(c) && x.includes("earlier")),
    );
});
test("0.8 A3 拒绝跨仓共享、旧依据、循环和资源冲突，不能删除自定义构建", (t) => {
  const f = flowFixture(t),
    p = mergedRefund(seedMRs(f.db, true).plan);
  const child = p.subjects.find((s) => s.sharedBuild)!,
    other = p.subjects.find((s) => s.mrLabel === "!23")!;
  const check = (mutate: (p: FlowPlan) => void) => {
    const draft = structuredClone(p);
    mutate(draft);
    assert(mrGaps(draft).length);
  };
  check((d) => {
    d.subjects.find((x) => x.sharedBuild)!.sharedBuild = other.id;
  });
  check((d) => {
    d.subjects.find((x) => x.sharedBuild)!.sharedBuild = child.id;
  });
  check((d) => {
    d.mrs!.find((x) => x.code === "!22")!.reason = "变更依据";
  });
  check((d) => {
    d.subjects.find((x) => x.sharedBuild)!.environment = "UAT";
  });
  check((d) => {
    d.subjects.find((x) => x.sharedBuild)!.mergeProof = "";
  });
  check((d) => {
    d.subjects.find((x) => x.sharedBuild)!.mergeSha = "其他提交";
  });
  const own = shareBuild(p, child.id, "");
  assert.equal(own.nodes.filter((n) => n.kind === "构建").length, 3);
  own.nodes.find((n) => n.id === "C." + child.id)!.check = "额外核对";
  assert.throws(() => shareBuild(own, child.id, child.sharedBuild!), /已配置/);
});
