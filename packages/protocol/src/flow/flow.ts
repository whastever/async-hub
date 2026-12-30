import {
  recipeRef as recipeBinding,
  grades,
  condition,
  parityCase,
  fieldRecord,
  alternative,
  transfer,
  type Handoff,
} from "./blocks";
import { z } from "zod";
import {
  skillSpec,
  skillRef,
  canvasPoint,
  type FlowSkill,
  type SkillRef,
} from "../skills/skill-types";
import { chatChoice } from "../chat/chat";
import type { SourceRef } from "../brief/brief";
const id = z.string().uuid();
const key = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[\w.-]+$/)
  .refine((v) => !Object.hasOwn(Object.prototype, v));
const title = z.string().trim().min(1).max(180);
const text = z.string().max(4000);
const note = z.string().trim().min(1).max(4000);
const version = z.number().int().nonnegative();
export const flowTools = [
  "本机规则",
  "人工举证",
  "GitLab",
  "Jenkins",
  "禅道",
  "模型",
] as const;
export const nodeTypes = [
  "范围",
  "审核",
  "构建",
  "缺陷",
  "单端检查",
  "补充验证",
  "分析",
  "组合验收",
  "报告",
] as const;
export { grades };
export type Grade = (typeof grades)[number];
export const agentConfig = z.strictObject({
  revision: z.number().int().positive().optional(),
  id: key,
  name: title,
  duty: note,
  skills: z.array(skillRef).max(64).optional(),
  tools: z.array(z.enum(flowTools)).min(1).max(6),
  choice: chatChoice.optional(),
  format: note,
  verification: note,
});
export type AgentConfig = z.infer<typeof agentConfig>;
export const mrDecisions = [
  "待确认",
  "本次目标",
  "合并覆盖",
  "另行计划",
  "本次排除",
] as const;
export const mrCandidate = z.strictObject({
  identity: z.string().min(1).max(2048),
  host: z.string().max(2048),
  account: z.string().max(500),
  repo: z.string().max(1200),
  code: z.string().max(120),
  sha: z.string().max(128),
  branch: z.string().max(240),
  missing: z.boolean(),
  draft: z.boolean(),
  decision: z.enum(mrDecisions),
  reason: text,
  subject: key.optional(),
  split: id.optional(),
});
export type MRCandidate = z.infer<typeof mrCandidate>;
export const subject = z.strictObject({
  id: key,
  name: title,
  // 多条同路径 MR 的展示标记。资源校验只使用候选身份和仓库原路径。
  mrLabel: z.string().max(180).optional(),
  sha: z.string().trim().max(128),
  branch: z.string().trim().max(240),
  environment: z.string().trim().max(100),
  job: z.string().trim().max(2048),
  mergeSha: z.string().trim().max(128),
  mergeProof: text,
  // 同一服务、账号及仓库下复用另一条 MR 的合并构建，审核仍独立。
  sharedBuild: key.optional(),
  recipe: recipeBinding.optional(),
});
export type Subject = z.infer<typeof subject>;
// 草稿允许新项目尚未填写的条件，运行前由 inspectPlan 拦截。
export const criterion = z.strictObject({
  id: key,
  // 双端原始验收可显式关联字段，未选时只报告整体差异，不从自然语言猜对应关系。
  fields: z.array(title).max(60).optional(),
  title: z.string().trim().max(180),
  required: z.boolean(),
});
export type Criterion = z.infer<typeof criterion>;
export const flowNode = z.strictObject({
  id: key,
  name: title,
  parent: key.optional(),
  /** 手动采纳的拆解建议所依据的原始要求，不能替代原有必需项。 */
  basis: key.optional(),
  subject: key.optional(),
  kind: z.enum(nodeTypes),
  agent: key,
  tool: z.enum(flowTools),
  verify: z.enum(["规则", "本人"]),
  input: text,
  output: z.string().max(200),
  check: text,
  criteria: z.array(key).max(100),
  deps: z.array(key).max(160),
  // 仅本节点选中的技能及其依赖可以进入材料与复核。
  skills: z.array(skillRef).max(24).optional(),
  required: z.boolean(),
  failure: z.enum(["继续汇总", "等待补充"]),
  recipe: recipeBinding.extend({ slot: key }).optional(),
  when: condition.optional(),
  transfers: z.array(transfer).max(60).optional(),
  mr: z.string().max(2048).optional(),
  build: id.optional(),
  logs: z.boolean().optional(),
  auth: id.optional(),
});
export type FlowNode = z.infer<typeof flowNode>;
export const flowPlan = z.strictObject({
  id,
  version,
  name: title,
  goal: note,
  scope: text,
  inputs: text,
  delivery: text,
  space: id.optional(),
  // 固定需求所在的禅道实例，账号本身不代表授权。
  spaceAuth: id.optional(),
  mrs: z.array(mrCandidate).max(2000).optional(),
  seed: id.optional(),
  // 固化来源，排除决定随计划版本保存。正文不依赖之后可能被编辑、删除的对话。
  seedTrace: z
    .strictObject({
      revision: version,
      time: z.number().int().nonnegative(),
      thread: id.optional(),
      turn: id.optional(),
      goal: text,
      scope: text,
      constraints: text,
      inputs: text,
      delivery: text,
      review: text,
      items: z
        .array(
          z.strictObject({
            id: key,
            text: note,
            line: z.number().int().positive(),
            origin: z.number().int().positive().optional(),
          }),
        )
        .max(100),
    })
    .optional(),
  exclusions: z
    .array(z.strictObject({ id: key, reason: text }))
    .max(100)
    .optional(),
  // 未设置时沿用已有提测或跨端计划。布局单独存放，不参与节点授权与证据比较。
  free: z.literal(true).optional(),
  layout: z.array(canvasPoint).max(160).optional(),
  // 独立通用子流程不虚构仓库。相同版本可在一张画布上展开多次，按节点集合隔离。
  fragments: z
    .array(
      z.strictObject({
        source: recipeBinding,
        nodes: z.array(key).min(1).max(60),
      }),
    )
    .max(160)
    .optional(),
  product: z.string().max(180),
  story: z.string().max(30),
  parity: parityCase.optional(),
  alternatives: z.array(alternative).max(50).optional(),
  subjects: z.array(subject).max(40),
  criteria: z.array(criterion).max(100),
  nodes: z.array(flowNode).max(160),
  requireSignature: z.boolean(),
  block: z.array(z.enum(["P1", "P2", "P3", "P4", "未设置"])).max(5),
  requireDiscussion: z.boolean(),
  limits: z.strictObject({
    minutes: z.number().int().min(1).max(10080),
    attempts: z.number().int().min(1).max(100),
    calls: z.number().int().min(0).max(100),
    cost: z.number().min(0).optional(),
  }),
});
export type FlowPlan = z.infer<typeof flowPlan>;
export type SavedPlan = FlowPlan & {
  agents: AgentConfig[];
  updated: number;
  skillBook?: FlowSkill[];
};
export const proof = z.strictObject({
  citation: note,
  facts: text,
  version: z.string().max(240).optional(),
  branch: z.string().max(240).optional(),
  approved: z.boolean().optional(),
  open: z.number().int().nonnegative().optional(),
  job: z.string().max(2048).optional(),
  number: z.string().max(80).optional(),
  environment: z.string().max(100).optional(),
  status: z.string().max(100).optional(),
  product: z.string().max(180).optional(),
  story: z.string().max(30).optional(),
  complete: z.boolean().optional(),
  blockers: z.array(z.string().max(120)).max(1000).optional(),
  pending: z.array(z.string().max(120)).max(1000).optional(),
  unknown: z.boolean().optional(),
  manual: z.enum(grades).optional(),
  condition: z.string().trim().max(600).optional(),
  component: z.string().trim().max(180).optional(),
  submission: z.string().trim().max(600).optional(),
  fields: z.array(fieldRecord).max(60).optional(),
});
export type Proof = z.infer<typeof proof>;
export type Outcome = { grade: Grade; why: string[]; warnings: string[] };
export type Finding = Outcome & {
  id: string;
  expected: string;
  actual: string;
  source: string;
  actor: string;
  reviewer: string;
  time: number;
  start: number;
  proof?: Proof;
  /** 是否采纳证据与业务判定相互独立，未评价时不进入采纳分母。 */
  adoption?: "采纳" | "需补证";
  ref?: SourceRef;
  thread?: string;
  version: number;
};
export type Consent = {
  node: string;
  title: string;
  scope: string;
  fields: string[];
  identity: string;
  recipient: string;
  tool: FlowNode["tool"];
  logs: boolean;
  error?: string;
  changed?: boolean;
};
export type Grant = Consent & {
  at: number;
  expires: number;
  binding: string;
  run: string;
};
export type StepState =
  | "等待依赖"
  | "待授权"
  | "执行中"
  | "待举证"
  | "待发送"
  | "待复核"
  | "已完成"
  | "受阻"
  | "已失效"
  | "已跳过";
export type Step = {
  epoch: string;
  id: string;
  state: StepState;
  /** 供进度和重跑使用，提示文案变化不改变分支行为。 */
  skip?: "等价" | "条件" | "试跑范围外" | "取消";
  grant?: Grant;
  attempts: Finding[];
  /** 中断时的真实派发代号。旧尝试与迟到的会话只供核实，不能当成可执行授权。 */
  outstanding?:{id:string;start:number;kind:"模型"|"只读检查";thread?:string};
  current?: Finding;
  received?: Handoff[];
  token?: string;
  start?: number;
  /** 进入当前待举证状态的时间。重查清除，旧记录不推算。 */
  waitingAt?: number;
  error?: string;
  thread?: string;
  reused?: string;
  /** 多次重新规划也不得延长最初的证据复用期限。 */
  reuseUntil?: number;
};
export type Audit = {
  time: number;
  action: string;
  node?: string;
  note: string;
};
/** 签收意见固化到原报告。节点、差异和版本由引擎按当前证据生成。 */
export type ExceptionPoint = {
  key: string;
  node: string;
  description: string;
  match?: string;
};
export type Conclusion = Outcome & {
  accepted?: (ExceptionPoint & { reason: string })[];
  time: number;
  body: string;
  rows: Finding[];
  states?: Pick<Step, "id" | "state" | "error">[];
  version: number;
  partial: boolean;
};
/** 同一次采集的签收前复查独立保存，不会把原报告改写成新结论。 */
export type SignCheck = {
  batch: string;
  node: string;
  epoch: string;
  report: number;
  version: number;
  time: number;
  identity: string;
  scope: string;
  status: "一致" | "已变化" | "未知";
  details: string[];
};
export type SignView = {
  fingerprint: string;
  drift: string[];
  rows: {
    node: string;
    title: string;
    identity: string;
    scope: string;
    fields: string[];
    time?: number;
    error?: string;
    latest?: SignCheck;
  }[];
};
export type FlowRun = {
  checks?: SignCheck[];
  id: string;
  plan: SavedPlan;
  phase: "运行中" | "已暂停" | "待确认" | "已结束" | "已取消" | "已超期";
  archived?: { time: number; reason: string; replacement?: string };
  started: number;
  deadline: number;
  updated: number;
  calls: number;
  steps: Step[];
  audit: Audit[];
  /** 仅保留已实际退回或工具失败的历史尝试，不复用为当前结论。 */
  feedback?: SkillUsage[];
  history: Conclusion[];
  delivery?: import("../workspace/workspace").DeliveryItem[];
  report?: Conclusion;
  parent?: string;
  selected?: string[];
  trial?: string;
  signed?: {
    time: number;
    by: string;
    reason: string;
    version: number;
    exceptions: string[];
  };
  stale?: string;
};
/** 纯读取的接续判断，固定流程和需求任务共用显示词汇，不存储第二份执行状态。 */
export type ResumeRow={
  node:string; title:string; attempts:number;
  /** 协作子项有独立尝试，定位仍回所属画布任务。 */
  child?:string;
  state:"可沿用"|"可继续"|"核对回执"|"需复核"|"待本人"|"等待前置"|"已跳过";
  reason:string;next:string;
  evidence?:string;
  thread?:string;
};
export type FlowResume={
  id:string; version:number; latest:number; fingerprint:string;
  rows:ResumeRow[]; blockers:string[]; notes:string[];
};
export type FlowIssue = { node?: string; reason: string };
export type RunSummary = Pick<
  FlowRun,
  | "id"
  | "phase"
  | "started"
  | "updated"
  | "stale"
  | "calls"
  | "deadline"
  | "archived"
  | "parent"
  | "trial"
> & {
  name: string;
  space?: string;
  plan: string;
  version: number;
  grade?: Grade;
  pending: number;
  blocked: number;
  signedAt?: number;
  editionKey?: string;
  mode?: "提测" | "自由" | "双端";
  story?: string;
  unavailable?: string;
  action?: { title: string; reason: string; node?: string; rank: number };
  due?: number;
};
export type PlanSummary = Pick<
  SavedPlan,
  "id" | "version" | "name" | "space" | "updated" | "goal"
>;
/** 分组只用来批量勾选，启动仍按节点和原对象重新校验，日志与模型不纳入组内同意。 */
export type ReadGroup = {
  identity: string;
  resource: string;
  purpose: string;
  nodes: string[];
};
export type Preview = {
  groups?: ReadGroup[];
  changes?: { node: string; details: string[] }[];
  token: string;
  plan: SavedPlan;
  issues: FlowIssue[];
  delivery?: import("../workspace/workspace").DeliveryItem[];
  permissions: Consent[];
  /** 候选证据仅在当前授权仍覆盖时可用。说明中不返回任何内部凭据标识。 */
  reuseDetails?: {
    node: string;
    reason: string;
    logs: boolean;
    until?: number;
  }[];
  reuse: string[];
  reuseUntil?: number;
  impact: string[];
  calls: number;
  expires: number;
};
export type SkillUsage = {
  // 用标题和版本引用区分同一次运行中的多项任务，不重复存放输入、说明或证据。
  title?: string;
  skills?: SkillRef[];
  resolved?: SkillRef[];
  revision?: number;
  at?: number;
  attempt?: string;
  review?: "采纳" | "需补证" | "退回";
  outcome?: "业务阻塞" | "材料缺失" | "工具失败" | "业务通过" | "已退回";
  run?: string;
  source?: Pick<RunSummary, "name" | "updated" | "version">;
  node?: string;
  agent: string;
  kind: FlowNode["kind"];
  tool: FlowNode["tool"];
  state: StepState;
  grade?: Grade;
};
/** 翻页使用末项的位置，即使第一页又多出新的运行，后续页也不会重复。 */
const flowPage = z
  .strictObject({
    scope: z.enum(["计划", "运行", "角色"]),
    space: id.optional(),
    plan: id.optional(),
    compare: id.optional(),
    query: z.string().trim().max(180).optional(),
    after: z.strictObject({ updated: z.number().int().nonnegative(), id }),
    size: z.union([z.literal(10), z.literal(20), z.literal(50)]),
  })
  .partial({ after: true, size: true });
export type FlowPageQuery = z.infer<typeof flowPage>;
export type FlowIndex = {
  count: number;
  next?: FlowPageQuery["after"];
  plans: PlanSummary[];
  runs: RunSummary[];
  agents: AgentConfig[];
};
const approvals = z
  .array(
    z.strictObject({
      id: key,
      logs: z.boolean(),
      refresh: z.boolean().optional(),
    }),
  )
  .max(160);
const run = { id },
  step = { id, node: key };
export const lookupKinds = [
  "编排计划",
  "编排运行",
  "智能体",
  "技能",
  "子流程",
] as const;
export type FlowHit = {
  kind: (typeof lookupKinds)[number];
  id: string;
  version: number;
  name: string;
  hint: string;
};
/** 只返回当前可操作引用。历史运行与旧计划继续使用各自的技能快照。 */
export type UpgradeItem = {
  id: string;
  title: string;
  version: number;
  paths: string[];
  error?: string;
  requires: string[];
};
export type SkillImpact = {
  comparison:{
    before:string; after:string; textChanged:boolean; added:string[]; removed:string[];
    dependencies:string[]; addedNeeds:string[]; removedNeeds:string[]; errors:string[];
  };
  source: SkillRef;
  target: SkillRef;
  fingerprint: string;
  roles: UpgradeItem[];
  plans: UpgradeItem[];
  mentions: string[];
};
export const flowRequests = [
  z.strictObject({ op: z.literal("flowSkillImpact"), source: skillRef }),
  z.strictObject({
    op: z.literal("flowSkillUpgrade"),
    source: skillRef,
    fingerprint: z.string().length(64),
    roles: z.array(key).max(500),
    plans: z.array(id).max(500),
  }),
  z.strictObject({
    op: z.literal("flowSearch"),
    limit: z.number().int().min(1).max(10).optional(),
    query: z.string().trim().min(1).max(200),
    kind: z.enum(lookupKinds).optional(),
  }),
  z.strictObject({
    op: z.literal("flowAgentRead"),
    id: key,
    revision: version.optional(),
  }),
  z.strictObject({ op: z.literal("flowIndex"), page: flowPage.optional() }),
  z.strictObject({
    op: z.literal("flowSkillTrial"),
    task: z.enum(nodeTypes),
    sample: z.enum(["符合", "缺证", "阻塞"]),
  }),
  z.strictObject({ op: z.literal("flowSkills") }),
  z.strictObject({ op: z.literal("flowSkillSave"), data: skillSpec }),
  z.strictObject({
    op: z.literal("flowSkillToggle"),
    id: key,
    disabled: z.boolean(),
  }),
  z.strictObject({ op: z.literal("flowFeedback") }),
  z.strictObject({ op: z.literal("flowAgent"), agent: agentConfig }),
  z.strictObject({
    op: z.literal("flowTrial"),
    agent: agentConfig,
    task: z.enum(nodeTypes).optional(),
    sample: z.enum(["符合", "缺证", "阻塞"]).optional(),
    tool: z.enum(flowTools),
  }),
  z.strictObject({ op: z.literal("flowAgentRemove"), id: key }),
  z.strictObject({
    op: z.literal("flowPlan"),
    id,
    version: version.optional(),
  }),
  z.strictObject({ op: z.literal("flowSave"), plan: flowPlan }),
  z.strictObject({
    op: z.literal("flowPreview"),
    id,
    version,
    prior: id.optional(),
    baseline: id.optional(),
    branch: key.optional(),
    run: id.optional(),
  }),
  z.strictObject({ op: z.literal("flowStart"), token: id, grants: approvals }),
  z.strictObject({ op: z.literal("flowRead"), ...run }),
  z.strictObject({op:z.literal("flowResumeView"),...run}),
  z.strictObject({
    op: z.literal("flowControl"),
    fingerprint:z.string().regex(/^[a-f0-9]{64}$/).optional(),
    ...run,
    action: z.enum(["暂停", "继续", "取消", "归档", "取消归档"]),
  }),
  z.strictObject({
    op: z.literal("flowStep"),
    receipt:id.optional(),
    epoch: id,
    ...step,
    action: z.enum(["撤销", "重跑", "人工接管", "驳回"]),
    reason: note,
  }),
  z.strictObject({ op: z.literal("flowProof"), epoch: id, ...step, proof }),
  z.strictObject({
    op: z.literal("flowReview"),
    epoch: id,
    ...step,
    decision: z.enum(grades),
    adoption: z.enum(["采纳", "需补证"]).optional(),
    reason: note,
    reviewer: title,
  }),
  z.strictObject({ op: z.literal("flowModelPreview"), ...step }),
  z.strictObject({
    op: z.literal("flowModel"),
    ticket: id,
    ...step,
    choice: chatChoice,
    text: z.string().min(1).max(100000),
  }),
  z.strictObject({
    op: z.literal("flowSignView"),
    ...run,
    at: version,
  }),
  z.strictObject({
    op: z.literal("flowRecheck"),
    ...run,
    at: version,
    nodes: z.array(key).min(1).max(160),
    fingerprint: z.string().length(64),
  }),
  z.strictObject({
    op: z.literal("flowSign"),
    ...run,
    by: title,
    reason: note,
    at: version,
    exceptions: z.array(key).max(160),
    remarks: z
      .array(z.strictObject({ key: z.string().min(1).max(200), reason: note }))
      .max(640)
      .optional(),
  }),
] as const;
export type FlowRequest = z.infer<(typeof flowRequests)[number]>;
export type FlowReplies = {
  flowSkillImpact: SkillImpact;
  flowSkillUpgrade: { roles: number; plans: number };
  flowSearch: { hits: FlowHit[]; limited: boolean };
  flowAgentRead: AgentConfig;
  flowTrial: string;
  flowSkillTrial: {
    example: string;
    expected: Grade;
    required: string;
    result: Outcome;
  };
  flowSkills: FlowSkill[];
  flowSkillSave: FlowSkill;
  flowFeedback: SkillUsage[];
  flowIndex: FlowIndex;
  flowPlan: SavedPlan;
  flowSave: SavedPlan;
  flowPreview: Preview;
  flowStart: FlowRun;
  flowRead: FlowRun;
  flowResumeView:FlowResume;
  flowControl: FlowRun;
  flowStep: FlowRun;
  flowProof: FlowRun;
  flowReview: FlowRun;
  flowModelPreview: {
    ticket: string;
    choice: z.infer<typeof chatChoice>;
    text: string;
  };
  flowModel: FlowRun;
  flowSignView: SignView;
  flowRecheck: SignView;
  flowSign: FlowRun;
};
