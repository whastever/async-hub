import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  agentAction,
  agentModel,
  Problem,
  type AgentAction,
  type AgentCheckpoint,
  type AgentSpec,
  type AgentTask,
} from "../../../packages/protocol/src";
import {
  checkAgentDecision,
  agentCapabilities,
  agentReadiness,
} from "./agent-boundary";

const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const names = z
  .array(key)
  .max(256)
  .refine((xs) => new Set(xs).size === xs.length);
const use = z.enum(["read", "tool", "send"]);
// 各层都需显式允许。来源引用跟随派生字段，摘要、历史和委派不能去掉原限制。
const rule = z.strictObject({
  allow: z.array(use),
  resources: names,
  fields: names,
});
const material = z.strictObject({
  kind: z.enum(["read", "tool", "model"]),
  subject: key,
  account: key,
  receiver: key,
  resource: key,
  version: key,
  model: agentModel,
  capabilities: agentCapabilities.optional(),
  role: z.strictObject({ id: key, version: z.int().positive() }),
  policy: z.strictObject({
    system: rule,
    user: rule,
    agent: rule,
    project: rule,
    task: rule,
    parent: rule,
  }),
  policyVersion: key,
  revoked: z.boolean(),
  autoReturn: z.literal(false),
  outbound: z.boolean(),
  selected: names,
  fields: z
    .array(z.strictObject({ name: key, value: z.string(), sources: names }))
    .max(256),
  maxCost: z.int().nonnegative().nullable(),
  paths: z
    .array(z.strictObject({ path: z.string().min(1), write: z.boolean() }))
    .max(64),
});
export type AgentMaterial = z.infer<typeof material>;
export type Priority = "foreground" | "background" | "scheduled";
type Base = { task: AgentTask; spec: AgentSpec; checkpoint: AgentCheckpoint };
export type DispatchInput = {
  action: AgentAction;
  live: () => AgentMaterial;
  expires: number;
  priority: Priority;
};
export type AgentPayload = ReturnType<typeof inspect>["payload"];

/** 仅对引擎重新构建的确定字段求摘要，摘要不会替代权限复核。 */
export function fingerprint(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

/** 真实路径逐级摘要用于跨进程检测父子重叠，数据库不记录宿主目录。 */
export function fileClaim(path: string, write: boolean) {
  if (!isAbsolute(path)) throw new Problem("资源路径须为绝对路径");
  const chain: string[] = [];
  let item = realpathSync.native(path);
  for (;;) {
    const normalized =
      process.platform === "linux" ? item : item.normalize("NFC").toLowerCase();
    chain.push(fingerprint(normalized));
    if (dirname(item) === item) break;
    item = dirname(item);
  }
  return { chain, write };
}

/** 预览、预留、发送和结果采纳均重新取得绑定；仅把选中的字段交给受信适配器。 */
function inspect(base: Base, action: AgentAction, input: AgentMaterial) {
  const { task, spec, checkpoint: c } = base;
  const m = material.parse(input);
  if (
    action.attemptId !== c.attemptId ||
    action.runId !== c.runId ||
    action.generation !== c.generation ||
    action.taskId !== task.taskId ||
    action.planRevision !== c.planRevision ||
    action.inputFingerprint !== spec.inputFingerprint ||
    m.version !== spec.inputFingerprint ||
    !task.scope.includes(m.resource)
  )
    throw new Problem("任务、范围或输入版本已变化");
  if (
    m.revoked ||
    !isDeepStrictEqual(m.role, spec.role) ||
    !isDeepStrictEqual(m.model, spec.model)
  )
    throw new Problem("角色、账号或模型绑定已变化");
  if (task.mode === "自动执行" || task.source === "automation")
    throw new Problem("后台派发未开放");
  if (m.kind === "model") {
    const reason = agentReadiness(m.capabilities, m.model, spec, "structured");
    if (reason) throw new Problem(reason);
    if (
      !m.outbound ||
      m.receiver !== spec.model.endpoint ||
      m.account !== spec.model.account ||
      action.operation.id !== "model"
    )
      throw new Problem("模型接收方不匹配");
  } else if (
    task.mode !== "受控执行" ||
    !spec.tools.some((t) => isDeepStrictEqual(t, action.operation))
  )
    throw new Problem("工具未获准");
  const needs: Array<z.infer<typeof use>> =
    m.kind === "model"
      ? ["send"]
      : m.kind === "read"
        ? ["read", "tool"]
        : ["tool"];
  if (m.outbound && !needs.includes("send")) needs.push("send");
  const fields = m.selected.map((name) => {
    const found = m.fields.filter((f) => f.name === name);
    if (found.length !== 1) throw new Problem("材料不存在或重复");
    return found[0];
  });
  for (const layer of Object.values(m.policy)) {
    if (
      !layer.resources.includes(m.resource) ||
      !needs.every((k) => layer.allow.includes(k)) ||
      fields.some(
        (f) => ![f.name, ...f.sources].every((k) => layer.fields.includes(k)),
      )
    )
      throw new Problem("操作、资源或来源字段未授权");
  }
  const paths = m.paths
    .map((p) => fileClaim(p.path, p.write))
    .sort((a, b) => a.chain[0].localeCompare(b.chain[0]));
  const payload = {
    kind: m.kind,
    receiver: m.receiver,
    account: m.account,
    resource: m.resource,
    version: m.version,
    operation: action.operation,
    fields: fields.map(({ name, value }) => ({ name, value })),
  };
  const { fields: all, ...binding } = m;
  return {
    payload,
    requirements: needs,
    subject: m.subject,
    sources: fields.map(({ name, sources }) => ({ name, sources })),
    paths,
    maxCost: m.maxCost,
    bounded: m.kind !== "model" || m.capabilities?.costBound === "verified",
    digest: fingerprint([action, task.revision, spec, binding, fields, paths]),
  };
}

/** 每次预览携带独立随机值；只在当前引擎内保留用于重建内容的函数。 */
export class AgentAccess {
  private pending = new Map<
    string,
    {
      input: DispatchInput;
      digest: string;
      preview: string;
      revision: number;
      approved: boolean;
    }
  >();
  /** 生成单动作预览，不把可执行能力交给渲染进程。 */
  preview(base: Base, request: DispatchInput, now: number) {
    const action = agentAction.parse(request.action);
    for (const [id, entry] of this.pending)
      if (!entry.approved && entry.input.expires <= now)
        this.pending.delete(id);
    if (this.pending.get(action.actionId)?.approved)
      throw new Problem("动作已有授权");
    const input = { ...request, action };
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(input.expires) ||
      input.expires <= now
    )
      throw new Problem("预览已过期");
    const checked = inspect(base, action, input.live());
    const preview = fingerprint([
      randomUUID(),
      checked.digest,
      input.expires,
      input.priority,
    ]);
    this.pending.set(action.actionId, {
      input,
      digest: checked.digest,
      preview,
      revision: base.task.revision,
      approved: false,
    });
    return {
      preview,
      expires: input.expires,
      payload: structuredClone(checked.payload),
      requirements: checked.requirements,
      subject: checked.subject,
      sources: checked.sources,
      revision: base.task.revision,
      maxCost: checked.maxCost,
    };
  }
  /** 核对一次审批与原始预览，重复请求另由持久化去重。 */
  decide(id: string, raw: unknown, now: number) {
    const row = this.pending.get(id);
    if (!row || row.approved) throw new Problem("无待确认预览");
    const decision = checkAgentDecision(
      raw,
      {
        action: row.input.action,
        revision: row.revision,
        preview: row.preview,
        expires: row.input.expires,
        revoked: false,
      },
      now,
    );
    row.approved = decision.approve;
    if (!decision.approve) this.forget(id);
    return {
      decision,
      action: row.input.action,
      priority: row.input.priority,
      digest: row.digest,
    };
  }
  /** 授权仅随当前会话存在，重启、撤销或任何绑定变化后必须重新预览。 */
  check(base: Base, id: string, digest: string, now: number) {
    const entry = this.pending.get(id);
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !entry?.approved ||
      entry.input.expires <= now
    )
      throw new Problem("预览已过期或撤销");
    const checked = inspect(base, entry.input.action, entry.input.live());
    if (checked.digest !== digest || checked.digest !== entry.digest)
      throw new Problem("接收方、参数、权限或材料已变化");
    return checked;
  }
  /** 移除闭包，避免跨动作复用材料。 */
  forget(id: string) {
    this.pending.delete(id);
  }
  /** 关闭时清空尚未确认的临时授权。 */
  clear() {
    this.pending.clear();
  }
}
