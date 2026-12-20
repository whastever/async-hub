import test from "node:test";
import assert from "node:assert/strict";
import { builtinAgents, nodeTypes, trialTasks } from "../packages/protocol/src";
import { trialResult } from "../apps/engine/src/agent-trial";
import { flowFixture } from "./flow-fixture";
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
