import { test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import {
  agentCommand,
  agentContext,
  agentPlan,
  agentTask,
  agentArtifact,
  agentEvent,
  request,
} from "../../packages/protocol/src";
import {
  agentReadiness,
  checkAgentDecision,
  checkAgentReceipt,
  parseAgentTurn,
} from "../../apps/engine/src/agent/agent-boundary";
import { agentFixture } from "./agent-fixture";

test("智能体协议 新旧命令隔离，拒绝未知版本、环、遗漏约束与未授权字段", () => {
  const { task, plan, turn, event } = agentFixture();
  const draft = {
    op: "draft",
    v: 1,
    requestId: randomUUID(),
    expectedRevision: 0,
    task,
  };
  assert.deepEqual(
    agentCommand.parse(JSON.parse(JSON.stringify(draft))),
    draft,
  );
  assert.equal(request.safeParse(draft).success, false);
  assert.equal(
    agentCommand.safeParse({ op: "flowRead", id: task.taskId }).success,
    false,
  );
  assert.equal(agentTask.safeParse({ ...task, v: 2 }).success, false);
  assert.equal(agentEvent.safeParse({ ...event, body: "正文" }).success, false);
  const s = plan.steps[0];
  for (const steps of [
    [s, s],
    [{ ...s, depends: ["missing"] }],
    [
      { ...s, depends: ["next"] },
      { ...s, id: "next", depends: ["first"] },
    ],
  ]) {
    assert.equal(agentPlan.safeParse({ ...plan, steps }).success, false);
  }
  for (const change of [
    { included: ["S1"] },
    { outbound: ["discussion"] },
    { used: 701 },
  ]) {
    assert.equal(
      agentContext.safeParse({ ...turn.context, ...change }).success,
      false,
    );
  }
});

test("智能体协议 审批逐次绑定预览、动作、代次与有效期", () => {
  const { action } = agentFixture();
  const { taskId, runId, attemptId, generation, actionId } = action;
  const cmd = {
    v: 1,
    op: "decision",
    requestId: randomUUID(),
    expectedRevision: 1,
    taskId,
    runId,
    attemptId,
    generation,
    actionId,
    preview: "test",
    approve: true,
  };
  const pending = {
    action,
    revision: 1,
    preview: "test",
    expires: 12,
    revoked: false,
  };
  assert.deepEqual(checkAgentDecision(cmd, pending, 11), cmd);
  for (const change of [
    { generation: 2 },
    { actionId: randomUUID() },
    { expectedRevision: 2 },
    { preview: "old" },
    { grant: true },
  ]) {
    assert.throws(() => checkAgentDecision({ ...cmd, ...change }, pending, 11));
  }
  assert.throws(() => checkAgentDecision(cmd, pending, 12));
  assert.throws(() =>
    checkAgentDecision(cmd, { ...pending, revoked: true }, 11),
  );
});

test("智能体协议 受控引用核对来源，跨轮、跨代次和伪造产物拒收", () => {
  const { receipt, action, artifact } = agentFixture();
  const read = () => artifact;
  assert.deepEqual(checkAgentReceipt(receipt, action, "web", read, 3), {
    receipt,
    artifacts: [artifact],
  });
  for (const change of [
    { generation: 2 },
    { roundId: randomUUID() },
    { actionId: randomUUID() },
    { results: ["other"] },
    { results: ["result", "result"] },
  ]) {
    assert.throws(() =>
      checkAgentReceipt({ ...receipt, ...change }, action, "web", read, 3),
    );
  }
  assert.throws(() =>
    checkAgentReceipt(receipt, action, "web", () => undefined, 3),
  );
  assert.throws(() => checkAgentReceipt(receipt, action, "other", read, 3));
  assert.throws(() => checkAgentReceipt(receipt, action, "web", read, 800));
  const { source, collected, scope, coverage, ...meta } =
    artifact.kind === "evidence" ? artifact : assert.fail();
  assert.ok(source && collected && scope && coverage);
  for (const path of ["../x", "/home/file", "file\\x", "a/../b", "C:/file"]) {
    assert.equal(
      agentArtifact.safeParse({ ...meta, kind: "file", path }).success,
      false,
    );
  }
  assert.equal(
    agentArtifact.safeParse({
      ...meta,
      kind: "patch",
      files: ["a"],
      selection: ["b"],
      base: "S1",
      target: "S2",
    }).success,
    false,
  );
});

test("智能体适配 仅完整单次结束的 Codex 和 chat 建议给出等价参数", () => {
  const decisions = [];
  for (const path of ["codex", "chat"] as const) {
    const { turn, end, proposal } = agentFixture(path);
    decisions.push(parseAgentTurn(turn, end).action);
    for (const change of [
      { ends: 0 },
      { ends: 2 },
      { complete: false },
      { cancelled: true },
      { error: true },
      { candidates: 2 },
    ]) {
      assert.throws(() => parseAgentTurn(turn, { ...end, ...change }));
    }
    for (const stop of [undefined, null, "length", "tool_calls"]) {
      const field = path === "chat" ? "finish_reason" : "status";
      assert.throws(() =>
        parseAgentTurn(turn, {
          ...end,
          response: { ...end.response, [field]: stop },
        }),
      );
    }
    for (const bad of [
      "纯文本",
      [proposal, proposal],
      { ...proposal, approved: true },
      { ...proposal, roundId: randomUUID() },
      { ...proposal, action: { type: "shell" } },
      { ...proposal, action: { ...proposal.action, resource: "other" } },
      {
        ...proposal,
        action: { ...proposal.action, args: { iid: 42, extra: 1 } },
      },
    ]) {
      assert.throws(() =>
        parseAgentTurn(turn, {
          ...end,
          response: { ...end.response, content: JSON.stringify(bad) },
        }),
      );
    }
  }
  assert.deepEqual(decisions[0], decisions[1]);
});

test("智能体适配 绑定变化、未知能力、无法强制的金额限制均降级", () => {
  const { turn, end, spec } = agentFixture();
  const { capabilities, current } = turn;
  assert.equal(agentReadiness(capabilities, current, spec, "structured"), null);
  assert.ok(agentReadiness(capabilities, current, spec, "native"));
  assert.ok(
    agentReadiness(
      capabilities,
      current,
      { ...spec, budget: { ...spec.budget, costMicros: 0 } },
      "structured",
    ),
  );
  for (const key of Object.keys(current)) {
    assert.throws(() =>
      parseAgentTurn({ ...turn, current: { ...current, [key]: "other" } }, end),
    );
  }
  for (const change of [
    { structured: "unknown" },
    { completion: "limited" },
    { identity: "unknown" },
    { cancellation: "unsupported" },
    { returnControl: "limited" },
    { context: null },
    { output: null },
  ]) {
    assert.ok(
      agentReadiness(
        { ...capabilities, ...change },
        current,
        spec,
        "structured",
      ),
    );
  }
});
