import { randomUUID } from "node:crypto";
import type { DeliveryView, Repository } from "../../packages/protocol/src";
import test from "node:test";
import assert from "node:assert/strict";
import {
  shareBuild,
  inspectPlan,
  mrGaps,
  builtinAgents,
  copyFresh,
  type FlowPlan,
} from "../../packages/protocol/src";
import { flowFixture, supply } from "./flow-fixture";
import { seedMRs, mergedRefund, seedDelivery } from "../engine/iteration-fixture";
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

test("0.8 A3 工作区交付按实际证据对照，新增与移除不沿用旧签收，历史保持原样", async (t) => {
  const f = flowFixture(t),
    { db, engine } = f;
  const { space, plan, rows, task } = seedDelivery(db);
  const view = async (run?: string) =>
    (await engine.handle({
      op: "workDelivery",
      id: space.id,
      run,
    })) as DeliveryView;
  const before = await view();
  assert.equal(before.items.length, 8);
  assert(!before.current);
  const preview = await f.preview(plan);
  const run = await supply(await f.start(preview), async (id, node, p) =>
    f.post(id, node, node === "D" ? { ...p, pending: ["#43"] } : p),
  );
  const signed = await f.call({
    op: "flowSign",
    id: run.id,
    at: run.report!.time,
    by: "测试",
    reason: "范围核对",
    exceptions: [],
  });
  const result = await view();
  assert.equal(result.current, true);
  assert.match(result.next!, /待验证/);
  assert.equal(result.targets.length, 3);
  assert.equal(new Set(result.targets.map((x) => x.buildId)).size, 2);
  assert.equal(new Set(result.targets.map((x) => x.reviewId)).size, 3);
  assert.equal(result.items.filter((x) => x.kind === "构建").length, 2);
  assert.equal(result.items.filter((x) => x.pending).length, 1);
  assert.equal(result.reports[0].signed, signed.signed!.time);
  await assert.rejects(view(randomUUID()), /本需求/);
  const repo = db.record<Repository>("repo", space.roots[0])!;
  db.putRecord("repo", repo.id, { ...repo, sha: "later" });
  db.replace(task.id, [...rows, { ...rows[0], key: "1:44", code: "!44" }]);
  await engine.handle({
    op: "workSave",
    data: {
      ...space,
      members: db.checklist().map((x) => x.identity),
      runs: space.runs.slice(0, 1),
    },
  });
  const drift = await view();
  assert(!drift.current);
  for (const s of ["!44 尚未纳入", "已解除关联", "later"])
    assert(
      drift.changes.some((x) => x.includes(s)),
      s,
    );
  assert.deepEqual((await f.read(run.id)).report, signed.report);
});
test("0.8 A3 预览后改缺陷或签收前新增仓库均拦截，未知来源单列", async (t) => {
  const f = flowFixture(t),
    { db, engine } = f,
    { space, plan, bug } = seedDelivery(db);
  const first = await f.preview(plan);
  db.replace(bug.id, []);
  await assert.rejects(f.start(first), /重新预览/);
  const view = (await engine.handle({
    op: "workDelivery",
    id: space.id,
  })) as DeliveryView;
  assert(view.items.some((x) => x.unknown && x.kind === "Bug"));
  const run = await supply(
    await f.start(await f.preview({ ...plan, version: 1 })),
    f.post,
  );
  await engine.handle({
    op: "workSave",
    data: { ...space, roots: [...space.roots, randomUUID()] },
  });
  await assert.rejects(
    f.call({
      op: "flowSign",
      id: run.id,
      at: run.report!.time,
      by: "示例",
      reason: "检查",
      exceptions: [],
    }),
    /尚未纳入/,
  );
  assert.equal((await f.read(run.id)).signed, undefined);
});
