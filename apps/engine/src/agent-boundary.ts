import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  agentCommand,
  agentReceipt,
  agentAction,
  agentProposal,
  agentContext,
  agentArtifact,
  agentModel,
  type AgentModel,
  type AgentProposal,
  type AgentReceipt,
  type AgentAction,
  type AgentContext,
  type AgentArtifact,
  type AgentSpec,
} from "../../../packages/protocol/src";

/** 比较引擎冻结的尝试与完整轮次，不能只认模型返回的操作 ID。 */
function sameRound(
  a: AgentContext | AgentAction,
  b: AgentReceipt | AgentProposal,
) {
  return (
    a.taskId === b.taskId &&
    a.runId === b.runId &&
    a.attemptId === b.attemptId &&
    a.generation === b.generation &&
    a.roundId === b.roundId &&
    a.planRevision === b.planRevision &&
    a.stepId === b.stepId
  );
}

/** 仅核对当前待审批动作，不签发授权或替代派发时的权限检查。 */
export function checkAgentDecision(
  raw: unknown,
  pending: {
    action: AgentAction;
    revision: number;
    preview: string;
    expires: number;
    revoked: boolean;
  },
  now: number,
) {
  const c = agentCommand.parse(raw),
    a = agentAction.parse(pending.action);
  if (
    c.op !== "decision" ||
    c.taskId !== a.taskId ||
    c.runId !== a.runId ||
    c.attemptId !== a.attemptId ||
    c.generation !== a.generation ||
    c.actionId !== a.actionId ||
    c.expectedRevision !== pending.revision ||
    c.preview !== pending.preview ||
    pending.revoked ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(pending.expires) ||
    now >= pending.expires
  )
    throw Error("审批已失效");
  return c;
}

/** 只接收当前动作的回执，产物必须来自受信登记表，不能由模型自报。 */
export function checkAgentReceipt(
  raw: unknown,
  action: AgentAction,
  project: string,
  lookup: (ref: string) => AgentArtifact | undefined,
  now: number,
) {
  const r = agentReceipt.parse(raw),
    a = agentAction.parse(action);
  if (
    !sameRound(a, r) ||
    r.actionId !== a.actionId ||
    !Number.isSafeInteger(now) ||
    now < 0
  )
    throw Error("回执已失效");
  const artifacts = r.results.map((ref) => {
    const entry = agentArtifact.parse(lookup(ref));
    if (
      entry.ref !== ref ||
      entry.taskId !== a.taskId ||
      entry.runId !== a.runId ||
      entry.attemptId !== a.attemptId ||
      entry.generation !== a.generation ||
      entry.actionId !== a.actionId ||
      entry.project !== project ||
      entry.expires <= now
    )
      throw Error("产物引用无效");
    return entry;
  });
  return { receipt: r, artifacts };
}

const level = z.enum(["verified", "limited", "unsupported", "unknown"]);
export const agentCapabilities = z.strictObject({
  model: agentModel,
  evidence: z.string().min(1),
  native: level,
  structured: level,
  completion: level,
  identity: level,
  returnControl: level,
  cancellation: level,
  usage: level,
  costBound: level,
  context: z.int().positive().nullable(),
  output: z.int().positive().nullable(),
  efforts: z.array(z.string().min(1)).max(32),
});
type Capabilities = z.infer<typeof agentCapabilities>;
/** 核验模型、账号、接收方、工具版本及本轮所需能力，缺证时不给出执行资格。 */
export function agentReadiness(
  raw: unknown,
  current: AgentModel,
  spec: AgentSpec,
  path: "structured" | "native",
) {
  const parsed = agentCapabilities.safeParse(raw);
  if (!parsed.success) return "缺少能力证明";
  const c = parsed.data;
  if (
    !isDeepStrictEqual(current, spec.model) ||
    !isDeepStrictEqual(c.model, current)
  )
    return "模型绑定已变化";
  if (
    c[path] !== "verified" ||
    c.completion !== "verified" ||
    c.identity !== "verified" ||
    c.returnControl !== "verified" ||
    c.cancellation !== "verified"
  )
    return "行动、身份、结束、取消或回传控制未验证";
  if (c.context === null || c.output === null || c.context <= c.output)
    return "上下文边界未知";
  if (spec.budget.costMicros !== null && c.costBound !== "verified")
    return "无法限制费用";
  return null;
}

// 两种路径的结束证明由本机适配器提供，不允许模型在建议正文中指定。
const completed = z.discriminatedUnion("path", [
  z.strictObject({
    path: z.literal("chat"),
    finish_reason: z.literal("stop"),
    content: z.string(),
  }),
  z.strictObject({
    path: z.literal("codex"),
    status: z.literal("completed"),
    content: z.string(),
  }),
]);

const turnEnd = z.strictObject({
  response: completed,
  ends: z.literal(1),
  candidates: z.literal(1),
  cancelled: z.literal(false),
  error: z.literal(false),
  complete: z.literal(true),
});

/** 工具只登记结构与受控资源，当前阶段不提供调用实现。 */
export type AgentToolContract = {
  id: string;
  version: number;
  resources: readonly string[];
  args: z.ZodType;
};
export type AgentTurn = {
  context: AgentContext;
  spec: AgentSpec;
  current: AgentModel;
  capabilities: Capabilities;
  path: "chat" | "codex";
  allowed: readonly AgentProposal["action"]["type"][];
  tools: readonly AgentToolContract[];
};

/** 只解析完成的一项建议。传输层负责汇总候选数、错误和结束次数，解析过程不执行工具。 */
export function parseAgentTurn(turn: AgentTurn, raw: unknown) {
  const resultEnd = turnEnd.safeParse(raw);
  if (!resultEnd.success) throw Error("缺少完整且唯一的轮次结束证明");
  const end = resultEnd.data;
  const problem = agentReadiness(
    turn.capabilities,
    turn.current,
    turn.spec,
    "structured",
  );
  if (problem) throw Error(problem);
  const c = agentContext.parse(turn.context);
  if (
    end.response.path !== turn.path ||
    turn.current.protocol !== turn.path ||
    turn.spec.taskId !== c.taskId ||
    c.tokenLimit > turn.capabilities.context! ||
    c.reserved > turn.capabilities.output! ||
    c.reserved === 0
  )
    throw Error("模型协议或上下文不匹配");
  let data: unknown;
  try {
    data = JSON.parse(end.response.content);
  } catch {
    throw Error("行动格式错误");
  }
  const result = agentProposal.safeParse(data);
  if (!result.success || !isDeepStrictEqual(data, result.data))
    throw Error("行动格式错误");
  const proposal = result.data,
    a = proposal.action;
  if (!sameRound(c, proposal) || !turn.allowed.includes(a.type))
    throw Error("行动不属于本轮");
  if (a.type === "tool_call") {
    const matches = turn.tools.filter(
      (t) => t.id === a.tool.id && t.version === a.tool.version,
    );
    if (
      matches.length !== 1 ||
      !turn.spec.tools.some((t) => isDeepStrictEqual(t, a.tool)) ||
      !matches[0].resources.includes(a.resource)
    )
      throw Error("工具或资源不可用");
    const checked = matches[0].args.safeParse(a.args);
    if (!checked.success || !isDeepStrictEqual(a.args, checked.data))
      throw Error("工具参数无效");
  }
  return proposal;
}

/** 外部执行器只保留类型扩展位，运行时不注册或启动外部实现。 */
export interface AgentExecutor {
  readonly capabilities: Capabilities;
  /** 启动已核准的单次动作。 */
  start(action: AgentAction, signal: AbortSignal): Promise<AgentReceipt>;
  /** 请求取消，终态以查询或回执为准。 */
  stop(actionId: string): Promise<void>;
  /** 无法证明结果时返回未知，不重发。 */
  query(actionId: string): Promise<AgentReceipt | null>;
  /** 按受控引用读取产物元数据。 */
  evidence(ref: string): Promise<AgentArtifact | null>;
}
