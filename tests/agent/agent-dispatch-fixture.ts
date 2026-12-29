import { randomUUID } from "node:crypto";
import type { Store } from "../../apps/engine/src/store";
import type {
  AgentMaterial,
  DispatchInput,
  Priority,
} from "../../apps/engine/src/agent/agent-access";
import { agentFixture } from "./agent-fixture";

export const testLimits = {
  parallel: 3,
  perProvider: 3,
  perAccount: 3,
  perTool: 3,
  maxChildren: 12,
  maxDepth: 3,
};
/** 固定的合成输入不包含项目代码。替身标记分别代表获准版本和禁止外发的讨论。 */
export function dispatchFixture() {
  const f = agentFixture();
  const layer = () => ({
    allow: ["tool", "read", "send"] as AgentMaterial["policy"]["task"]["allow"],
    resources: ["mr42"],
    fields: ["version", "summary"],
  });
  const material: AgentMaterial = {
    kind: "read",
    subject: "owner",
    account: "git",
    receiver: "gitlab",
    resource: "mr42",
    version: "S1",
    model: structuredClone(f.spec.model),
    role: { ...f.spec.role },
    policy: {
      system: layer(),
      user: layer(),
      agent: layer(),
      project: layer(),
      task: layer(),
      parent: layer(),
    },
    policyVersion: "p1",
    revoked: false,
    autoReturn: false,
    outbound: false,
    selected: ["version"],
    fields: [
      { name: "version", value: "ALLOWED_MARKER", sources: [] },
      { name: "discussion", value: "DENIED_MARKER", sources: [] },
    ],
    maxCost: 5,
    paths: [],
  };
  const input: DispatchInput = {
    action: f.action,
    live: () => material,
    priority: "background",
    expires: 800,
  };
  return {
    ...f,
    material,
    input,
    outcome: { receipt: f.receipt, artifacts: [f.artifact] },
  };
}
export type Example = ReturnType<typeof dispatchFixture>;
/** 每个任务使用独立编号，子任务通过父级快照共用额度。 */
export function seedAgent(db: Store, f: Example, parent?: Example) {
  if (parent) {
    f.task.parentId = parent.task.taskId;
    f.task.rootId = parent.task.rootId;
    f.task.source = "delegate";
  }
  f.checkpoint.remaining = { ...f.spec.budget };
  db.agentHistory.create(f.task);
  db.agentHistory.begin(f.spec, f.plan, f.checkpoint, f.event);
}
/** 完成一次独立预览，测试可在批准或派发前改变实际绑定。 */
export function previewAgent(
  db: Store,
  f: Example,
  priority: Priority = "background",
  now = 2,
) {
  const ledger = db.agentHistory.ledger;
  const view = ledger.preview({ ...f.input, priority }, now);
  const { v, taskId, runId, attemptId, generation, actionId } = f.action;
  const decision = {
    v,
    taskId,
    runId,
    attemptId,
    generation,
    actionId,
    op: "decision",
    requestId: randomUUID(),
    expectedRevision: 1,
    preview: view.preview,
    approve: true,
  };
  return { view, decision };
}
/** 通过正式账本消费临时审批。 */
export function approveAgent(
  db: Store,
  f: Example,
  priority: Priority = "background",
  now = 2,
) {
  const { decision } = previewAgent(db, f, priority, now);
  db.agentHistory.ledger.decide(f.action.actionId, decision, now);
  return f.action.actionId;
}
