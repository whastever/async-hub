import test from "node:test";
import assert from "node:assert/strict";
import { builtinAgents, nodeTypes, trialTasks } from "../../packages/protocol/src";
import { trialResult } from "../../apps/engine/src/agent/agent-trial";
import {
  feedbackGroups,
  feedbackSummary,
  matchesFor,
  stepOf,
} from "../../packages/protocol/src";
import { flowFixture, examplePlan, supply } from "../flow/flow-fixture";
test("0.9 B2 每类任务的三种样例按既有规则判断，人工与模型质量不推断", async (t) => {
  const f = flowFixture(t);
  for (const task of nodeTypes)
    for (const s of ["符合", "缺证", "阻塞"] as const) {
      const x = trialResult(task, s);
      assert.equal(x.result.grade, x.expected, task + " " + s);
      assert.ok(x.required && x.example);
    }
  for (const [id, kind] of [
    ["reviewer", "审核"],
    ["builder", "构建"],
    ["tester", "缺陷"],
    ["person", "补充验证"],
  ]) {
    const agent = builtinAgents.find((a) => a.id === id)!;
    assert.equal(trialTasks(agent, "人工举证")[0], kind);
    const text = await f.call({ op: "flowTrial", agent, tool: "人工举证" });
    assert.ok(text.includes("任务　" + kind));
    assert.match(text, /与预期一致/);
  }
  await assert.rejects(
    f.call({
      op: "flowTrial",
      agent: builtinAgents[1],
      tool: "GitLab",
      task: "构建",
    }),
    /不兼容/,
  );
  assert.equal(f.db.records("flow").length, 0);
  assert.equal(f.db.chatThreads().length, 0);
  assert.deepEqual(await f.call({ op: "flowFeedback" }), []);
});

test("0.9 B2 先筛正式样本再取最近一百次，试跑及旧版空索引均不挤走正式反馈", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web"]);
  const run = await supply(await f.start(await f.preview(plan)), f.post);
  assert.equal(run.report?.grade, "通过");
  for (let i = 0; i < 100; i++) {
    f.advance(1000);
    const fragment = await f.start(
      await f.call({
        op: "flowPreview",
        id: plan.id,
        version: 1,
        branch: "C.web",
      }),
    );
    const done = await supply(fragment, f.post);
    assert.equal(stepOf(done, "C.web").state, "已完成");
    f.db.putRecord("flowUse", "legacy-" + i, []);
  }
  const samples = await f.call({ op: "flowFeedback" });
  assert.equal(samples.length, run.steps.length);
  assert.ok(
    samples.every(
      (x) =>
        x.run === run.id && x.source?.version === 1 && x.outcome === "业务通过",
    ),
  );
  assert.match(feedbackSummary(samples), /暂无采纳评价/);
});
test("0.9 B2 正确发现业务阻塞可采纳，退回只保留一次，跨角色修订、依赖版本和旧反馈不混计", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web"]),
    n = plan.nodes[1];
  n.verify = "本人";
  n.skills = [{ id: "review", version: 1 }];
  const start = await f.start(await f.preview(plan));
  const r = await f.post(start.id, n.id, {
    facts: "仍有一条讨论",
    citation: "!1",
    version: "web-v1",
    approved: true,
    branch: "main",
    open: 1,
  });
  const key = { id: r.id, node: n.id, epoch: stepOf(r, n.id).epoch };
  const done = await f.call({
    op: "flowReview",
    ...key,
    reviewer: "本人",
    reason: "确认仍有异议",
    decision: "不通过",
    adoption: "采纳",
  });
  assert.equal(stepOf(done, n.id).current?.grade, "不通过");
  const sample = (await f.call({ op: "flowFeedback" })).find(
    (x) => x.node === n.id,
  )!;
  assert.equal(sample.outcome, "业务阻塞");
  assert.match(feedbackSummary([sample]), /采纳 1\/1.*业务阻塞 1/);
  assert.deepEqual(
    sample.resolved?.map((x) => x.id),
    ["evidence", "review"],
  );
  const who = done.plan.agents.find((x) => x.id === n.agent)!,
    book = await f.call({ op: "flowSkills" });
  const samples = [
    sample,
    { ...sample, resolved: [{ id: "review", version: 1 }] },
    { ...sample, at: undefined, revision: undefined },
    { ...sample, revision: 2 },
  ];
  assert.equal(matchesFor(n, [who], book, samples)[0].total, 1);
  assert.equal(
    matchesFor(n, [{ ...who, revision: 3 }], book, samples)[0].total,
    0,
  );
  assert.equal(feedbackGroups(samples).length, 4);
  await f.call({
    op: "flowStep",
    ...key,
    action: "驳回",
    reason: "请给出原文",
  });
  const rows = (await f.call({ op: "flowFeedback" })).filter(
    (x) => x.node === n.id,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].review, "退回");
  assert.match(feedbackSummary(rows), /采纳 0\/1.*退回 1/);
  await f.call({ op: "flowControl", id: r.id, action: "取消" });
  assert.deepEqual(await f.call({ op: "flowFeedback" }), []);
});
