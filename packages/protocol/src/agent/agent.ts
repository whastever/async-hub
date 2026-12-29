import { z } from "zod";

// v1 仅供任务引擎内部交换。旧编排和对话继续使用各自的 request，不能借此开启执行。
const v = z.literal(1),
  id = z.uuid(),
  positive = z.int().positive(),
  count = z.int().nonnegative();
const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const text = z
  .string()
  .min(1)
  .max(8192)
  .refine((s) => !!s.trim());
const keys = z
  .array(key)
  .max(256)
  .refine((xs) => new Set(xs).size === xs.length);
const required = keys.refine((xs) => xs.length > 0);
const revision = z.strictObject({ id: key, version: positive });
const budget = z.strictObject({
  deadline: positive,
  actions: count,
  models: count,
  tools: count,
  parallel: positive,
  costMicros: count.nullable(),
});
const kind = z.enum(["report", "file", "patch", "test", "evidence"]);
const coverage = z.enum([
  "complete",
  "partial",
  "unavailable",
  "not_requested",
]);
const relative = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !/[\\:\x00-\x1f]/.test(path) &&
      path.split("/").every((p) => p !== "" && p !== "." && p !== ".."),
  );
export const agentTask = z
  .strictObject({
    v,
    taskId: id,
    revision: positive,
    source: z.enum([
      "direct",
      "chat",
      "mr",
      "workflow",
      "delegate",
      "automation",
    ]),
    sourceKey: key,
    rootId: id,
    parentId: id.nullable(),
    project: key,
    goal: text,
    scope: required,
    inputs: keys,
    deliverables: z.array(kind).min(1).max(5),
    acceptance: required,
    mode: z.enum(["咨询", "计划", "受控执行", "自动执行"]),
  })
  .refine((t) =>
    t.parentId === null
      ? t.rootId === t.taskId && t.source !== "delegate"
      : t.source === "delegate" &&
        t.parentId !== t.taskId &&
        t.rootId !== t.taskId,
  );
export const agentModel = z.strictObject({
  provider: key,
  account: key,
  endpoint: key,
  model: key,
  protocol: key,
  version: key,
  toolsFingerprint: key,
});
export const agentSpec = z.strictObject({
  v,
  taskId: id,
  revision: positive,
  project: key,
  role: revision,
  skills: z.array(revision).max(256),
  model: agentModel,
  tools: z.array(revision).max(256),
  budget,
  inputFingerprint: key,
  workflow: z.strictObject({ id, budget }).optional(),
});
const attempt = {
  v,
  taskId: id,
  runId: id,
  attemptId: id,
  generation: positive,
};
const round = { ...attempt, roundId: id, planRevision: positive, stepId: key };
const step = z.strictObject({
  id: key,
  inputs: keys,
  depends: keys,
  outputs: required,
  acceptance: required,
  attempts: count,
  state: z.enum(["待依赖", "可执行", "执行中", "等待", "成功", "失败", "失效"]),
});

/** 拒绝重复步骤、悬空引用和依赖环，避免计划永远等待。 */
function validSteps(steps: z.infer<typeof step>[]) {
  const all = new Map(steps.map((s) => [s.id, s]));
  if (all.size !== steps.length) return false;
  const done = new Set<string>();
  /** 仅沿当前路径识别环，多个步骤可以共用一个前置。 */
  function visit(k: string, path: Set<string>): boolean {
    if (done.has(k)) return true;
    const s = all.get(k);
    if (!s || path.has(k)) return false;
    path.add(k);
    if (!s.depends.every((d) => visit(d, path))) return false;
    path.delete(k);
    done.add(k);
    return true;
  }
  return steps.every((s) => visit(s.id, new Set()));
}
export const agentPlan = z
  .strictObject({
    ...attempt,
    planId: id,
    revision: positive,
    parent: positive.nullable(),
    goalFingerprint: key,
    reason: text,
    steps: z.array(step).min(1).max(256).refine(validSteps),
  })
  .refine((p) => p.parent === (p.revision === 1 ? null : p.revision - 1));
export const agentContext = z
  .strictObject({
    ...round,
    goalFingerprint: key,
    mandatory: required,
    included: required,
    omitted: keys,
    outbound: keys,
    tokenLimit: positive,
    used: count,
    reserved: count,
  })
  .refine(
    (c) =>
      c.used <= c.tokenLimit - c.reserved &&
      [...c.mandatory, ...c.outbound].every((k) => c.included.includes(k)) &&
      !c.omitted.some((k) => c.included.includes(k)),
  );

// 工具参数由注册项二次严格校验，只有标量能进入首版建议，不提供 shell 或进程入口。
const suggestion = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("plan"),
    base: positive,
    changes: z
      .array(
        z
          .strictObject({ id: key, remove: z.literal(true) })
          .or(step.omit({ attempts: true, state: true })),
      )
      .min(1)
      .max(256),
    reason: text,
  }),
  z.strictObject({
    type: z.literal("tool_call"),
    tool: revision,
    resource: key,
    args: z.record(key, z.union([text, z.boolean(), z.number()])),
  }),
  z.strictObject({
    type: z.literal("skill_load"),
    skill: revision,
    resources: required,
  }),
  z.strictObject({
    type: z.literal("knowledge_search"),
    sources: required,
    query: text,
    filters: keys,
  }),
  z.strictObject({
    type: z.literal("delegate"),
    role: revision,
    goal: text,
    inputs: keys,
    deliverables: required,
    acceptance: required,
    budget,
  }),
  z.strictObject({ type: z.literal("ask_user"), question: text, impact: text }),
  z.strictObject({
    type: z.literal("verify"),
    criteria: required,
    artifacts: required,
    evidence: keys,
  }),
  z.strictObject({
    type: z.literal("complete"),
    artifacts: required,
    coverage,
    gaps: z.array(text).max(256),
  }),
  z.strictObject({
    type: z.literal("blocked"),
    missing: text,
    tried: z.array(text).max(256),
    resume: text,
  }),
]);
export const agentProposal = z
  .strictObject({ ...round, action: suggestion })
  .refine((p) => p.action.type !== "plan" || p.action.base === p.planRevision);
export const agentAction = z
  .strictObject({
    ...round,
    actionId: id,
    operation: revision,
    parameters: key,
    inputFingerprint: key,
    grantId: id,
    reservationId: id,
    retryOf: id.nullable(),
  })
  .refine((a) => a.actionId !== a.retryOf);
export const agentReceipt = z
  .strictObject({
    ...round,
    actionId: id,
    status: z.enum(["success", "failure", "cancelled", "unknown"]),
    results: keys,
    coverage,
    error: key.nullable(),
    usage: z
      .strictObject({
        input: count.nullable(),
        output: count.nullable(),
        costMicros: count.nullable(),
      })
      .nullable(),
    started: count,
    ended: count,
  })
  .refine(
    (r) =>
      r.started <= r.ended &&
      (r.status === "success"
        ? r.error === null
        : r.results.length === 0 && r.error !== null),
  );
const artifact = {
  ...attempt,
  actionId: id,
  project: key,
  ref: key,
  version: key,
  fingerprint: key,
  expires: positive,
  fields: required,
};
export const agentArtifact = z
  .discriminatedUnion("kind", [
    z.strictObject({
      ...artifact,
      kind: z.literal("report"),
      issues: keys,
      evidence: keys,
      coverage,
      gaps: keys,
    }),
    z.strictObject({ ...artifact, kind: z.literal("file"), path: relative }),
    z.strictObject({
      ...artifact,
      kind: z.literal("patch"),
      base: key,
      files: z.array(relative).min(1).max(256),
      selection: z.array(relative).min(1).max(256),
      target: key,
    }),
    z.strictObject({
      ...artifact,
      kind: z.literal("test"),
      command: revision,
      environment: key,
      patch: key,
      exit: z.int(),
      report: key,
    }),
    z.strictObject({
      ...artifact,
      kind: z.literal("evidence"),
      source: key,
      collected: count,
      scope: required,
      coverage,
    }),
  ])
  .refine(
    (a) =>
      a.kind !== "patch" ||
      (new Set(a.selection).size === a.selection.length &&
        new Set(a.files).size === a.files.length &&
        a.selection.every((p) => a.files.includes(p))),
  );

const mutation = { ...attempt, requestId: id, expectedRevision: positive };
export const agentCommand = z
  .discriminatedUnion("op", [
    z.strictObject({
      ...mutation,
      op: z.literal("decision"),
      actionId: id,
      preview: key,
      approve: z.boolean(),
    }),
    z.strictObject({
      ...mutation,
      op: z.literal("control"),
      action: z.enum(["pause", "resume", "cancel", "retry", "takeover"]),
    }),
    z.strictObject({ ...mutation, op: z.literal("input"), inputs: required }),
    z.strictObject({
      ...mutation,
      op: z.literal("review"),
      report: key,
      decision: z.enum(["accept", "reject"]),
      reason: text,
    }),
    z.strictObject({
      v,
      op: z.literal("draft"),
      requestId: id,
      expectedRevision: count,
      task: agentTask,
    }),
    z.strictObject({
      v,
      op: z.literal("start"),
      taskId: id,
      requestId: id,
      expectedRevision: positive,
      preview: key,
    }),
    z.strictObject({
      v,
      op: z.literal("preview"),
      taskId: id,
      expectedRevision: positive,
    }),
    z.strictObject({ v, op: z.literal("read"), taskId: id, after: count }),
  ])
  .refine(
    (c) => c.op !== "draft" || c.task.revision === c.expectedRevision + 1,
  );
const state = z.enum([
  "待启动",
  "规划中",
  "执行中",
  "验证中",
  "待确认计划",
  "待授权",
  "待输入",
  "待子任务",
  "待复核",
  "已暂停",
  "已阻塞",
  "结果待核实",
  "已完成",
  "已取消",
  "已超期",
]);
export const agentCheckpoint = z.strictObject({
  ...attempt,
  sequence: positive,
  state,
  planRevision: positive,
  remaining: budget,
  refs: keys,
});
export const agentEvent = z.strictObject({
  ...attempt,
  sequence: positive,
  time: count,
  state,
  category: z.enum([
    "queue",
    "model",
    "tool",
    "wait",
    "pause",
    "review",
    "close",
  ]),
  actionId: id.optional(),
  // 只记录阶段、耗时和数字用量，不复制提问、工具返回或路径。
  phase: z
    .enum([
      "approved",
      "denied",
      "reserved",
      "running",
      "settled",
      "unknown",
      "released",
      "verified",
      "cancelled",
      "suspended",
      "resumed",
      "shutdown",
    ])
    .optional(),
  elapsedMs: count.optional(),
  priority: z.enum(["foreground", "background", "scheduled"]).optional(),
  usage: z
    .strictObject({
      input: count.nullable(),
      output: count.nullable(),
      costMicros: count.nullable(),
    })
    .nullable()
    .optional(),
});

export type AgentTask = z.infer<typeof agentTask>;
export type AgentAction = z.infer<typeof agentAction>;
export type AgentProposal = z.infer<typeof agentProposal>;
export type AgentReceipt = z.infer<typeof agentReceipt>;
export type AgentArtifact = z.infer<typeof agentArtifact>;
export type AgentEvent = z.infer<typeof agentEvent>;
export type AgentCheckpoint = z.infer<typeof agentCheckpoint>;
export type AgentSpec = z.infer<typeof agentSpec>;
export type AgentModel = z.infer<typeof agentModel>;
export type AgentContext = z.infer<typeof agentContext>;
export type AgentPlan = z.infer<typeof agentPlan>;
export type AgentCommand = z.infer<typeof agentCommand>;
