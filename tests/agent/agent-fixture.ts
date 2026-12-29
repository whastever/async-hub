import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  agentAction,
  agentArtifact,
  agentCheckpoint,
  agentContext,
  agentEvent,
  agentPlan,
  agentReceipt,
  agentSpec,
  agentTask,
} from "../../packages/protocol/src";
import {
  agentCapabilities,
  type AgentTurn,
} from "../../apps/engine/src/agent/agent-boundary";

/** 单一合成 MR 与匿名绑定，无真实服务、命令、路径或授权。 */
export function agentFixture(path: "chat" | "codex" = "chat") {
  const taskId = randomUUID();
  const task = agentTask.parse({
    v: 1,
    taskId,
    revision: 1,
    rootId: taskId,
    parentId: null,
    source: "mr",
    sourceKey: randomUUID(),
    project: "web",
    scope: ["mr42"],
    goal: "核对分页",
    inputs: ["S1"],
    deliverables: ["report"],
    acceptance: ["page"],
    mode: "受控执行",
  });
  const tool = { id: "version", version: 1 };
  const spec = agentSpec.parse({
    v: 1,
    taskId,
    revision: 1,
    project: task.project,
    role: { id: "review", version: 1 },
    skills: [],
    tools: [tool],
    model: {
      provider: "test",
      account: "account",
      endpoint: "receiver",
      model: "model",
      version: "v1",
      protocol: path,
      toolsFingerprint: "registry1",
    },
    budget: {
      deadline: 900,
      actions: 5,
      models: 2,
      tools: 3,
      parallel: 1,
      costMicros: null,
    },
    inputFingerprint: "S1",
  });
  const attempt = {
    v: 1,
    taskId,
    runId: randomUUID(),
    attemptId: randomUUID(),
    generation: 1,
  } as const;
  const plan = agentPlan.parse({
    ...attempt,
    planId: randomUUID(),
    revision: 1,
    parent: null,
    goalFingerprint: "page",
    reason: "取得版本",
    steps: [
      {
        id: "first",
        depends: [],
        inputs: ["S1"],
        outputs: ["version"],
        acceptance: ["page"],
        attempts: 0,
        state: "可执行",
      },
    ],
  });
  const round = {
    ...attempt,
    roundId: randomUUID(),
    planRevision: 1,
    stepId: "first",
  };
  const context = agentContext.parse({
    ...round,
    goalFingerprint: "page",
    mandatory: ["goal"],
    included: ["goal", "S1"],
    omitted: ["discussion"],
    outbound: ["S1"],
    tokenLimit: 800,
    used: 500,
    reserved: 100,
  });
  const capabilities = agentCapabilities.parse({
    model: spec.model,
    evidence: "fixture",
    native: "unknown",
    structured: "verified",
    completion: "verified",
    identity: "verified",
    returnControl: "verified",
    cancellation: "verified",
    usage: "unknown",
    costBound: "unknown",
    context: 800,
    output: 100,
    efforts: [],
  });
  const turn: AgentTurn = {
    context,
    spec,
    current: spec.model,
    capabilities,
    path,
    allowed: ["tool_call"],
    tools: [
      {
        ...tool,
        resources: ["mr42"],
        args: z.strictObject({ iid: z.literal(42) }),
      },
    ],
  };
  const proposal = {
    ...round,
    action: { type: "tool_call", tool, resource: "mr42", args: { iid: 42 } },
  } as const;
  const content = JSON.stringify(proposal);
  const end = {
    response:
      path === "chat"
        ? { path, content, finish_reason: "stop" }
        : { path, content, status: "completed" },
    ends: 1,
    candidates: 1,
    complete: true,
    cancelled: false,
    error: false,
  };
  const action = agentAction.parse({
    ...round,
    actionId: randomUUID(),
    operation: tool,
    parameters: "args42",
    inputFingerprint: "S1",
    grantId: randomUUID(),
    reservationId: randomUUID(),
    retryOf: null,
  });
  const receipt = agentReceipt.parse({
    ...round,
    actionId: action.actionId,
    status: "success",
    results: ["result"],
    coverage: "complete",
    error: null,
    usage: null,
    started: 1,
    ended: 2,
  });
  const artifact = agentArtifact.parse({
    ...attempt,
    actionId: action.actionId,
    project: "web",
    ref: "result",
    version: "S1",
    fingerprint: "e1",
    expires: 800,
    fields: ["sha"],
    kind: "evidence",
    source: "version",
    collected: 2,
    scope: ["mr42"],
    coverage: "complete",
  });
  const checkpoint = agentCheckpoint.parse({
    ...attempt,
    sequence: 1,
    state: "待启动",
    planRevision: 1,
    remaining: spec.budget,
    refs: [],
  });
  const event = agentEvent.parse({
    ...attempt,
    sequence: 1,
    state: "待启动",
    time: 1,
    category: "queue",
  });
  return {
    task,
    spec,
    plan,
    turn,
    proposal,
    end,
    action,
    receipt,
    artifact,
    checkpoint,
    event,
  };
}
