import { z } from "zod";

const id = z.uuid();
const serial = z.int().positive();
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// 界面只能提交已登记的标识和明确的比较端点，不接受仓库路径、任意 Git 表达式或自报的 HEAD。
const choice = z.strictObject({
  repo: id,
  target: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  base: sha.optional(),
  build: id.optional(),
  mr: z.string().min(1).max(2048).optional(),
  thread: id.optional(),
  demand: z.strictObject({ canvas: id, node: id, revision: serial }).optional(),
});
export type DeliveryChoice = z.infer<typeof choice>;
const selection = { id, choices: z.array(choice).min(1).max(200) };
export const editionRequests = [
  z.strictObject({ op: z.literal("deliveryBuilds"), id }),
  z.strictObject({ op: z.literal("deliveryCheck"), id, version: serial }),
  z.strictObject({
    op: z.literal("deliveryNodes"),
    canvas: id,
    revision: serial,
  }),
  z.strictObject({
    op: z.literal("deliveryRead"),
    id,
    version: serial.optional(),
  }),
  z.strictObject({ op: z.literal("deliveryPreview"), ...selection }),
  z.strictObject({
    op: z.literal("deliveryFreeze"),
    ...selection,
    key: digest,
  }),
] as const;
export type DeliveryTree = {
  id: string;
  name: string;
  // 公共对象库和当前检出分别比对，一个仓库可以对应不止一份工作树。
  common: string;
  tree: string;
  branch: string;
  head: string;
  target: string;
  base?: string;
  baseSource: "指定提交" | "本地目标分支" | "本轮起点" | "缺少基线";
  targetLocal?: string;
  dirty: { path: string; staged: string; working: string }[];
  count: number;
  conflicts: boolean;
  changes: string;
  links: {
    path: string;
    head?: string;
    index?: string;
    conflict?: boolean;
    child?: string;
  }[];
  build?: DeliveryBuild;
  mr?: {
    identity: string;
    repo: string;
    code: string;
    sha?: string;
    target?: string;
    draft: boolean;
  };
  chat?: {
    thread: string;
    turn: string;
    worktree?: string;
    base: string;
    confirmed: number;
  };
  demand?: {
    canvas: string;
    node: string;
    revision: number;
    nodeRevision: number;
    stamp: string;
  };
};
export type DeliveryEdition = {
  space: string;
  version: number;
  time: number;
  key: string;
  story: {
    number: string;
    product: string;
    revision: string;
    updated: number;
    identity?: string;
  };
  // 固定时快照只带缺陷标识与状态，旧版没有此字段时不采用今天的清单补写历史。
  bugs?: { id: string; title: string; status: string; unknown?: boolean }[];
  trees: DeliveryTree[];
};
export type DeliveryBuild = {
  id: string;
  job: string;
  queue?: number;
  number?: number;
  status: string;
  environment?: string;
  sha?: string;
  // 构建编号后补时，仍须确认是原服务、账号、Job 和本机提交。
  target: string;
};
export type DeliveryFinding = {
  name: string;
  state: "一致" | "已变化" | "缺少证据" | "冲突";
  detail: string;
  next?: string;
};
export type DeliverySummary = {
  bugs?: NonNullable<DeliveryEdition["bugs"]>;
  run?: {
    name: string;
    plan: number;
    phase: string;
    grade?: string;
    signed?: number;
    by?: string;
  };
  exceptions: string[];
  gaps: string[];
  evidence: string[];
};
export type DeliveryCheck = {
  summary?: DeliverySummary;
  // 仅为仍可操作的当前版提供手动入口，不在读清单时调用 Jenkins。
  presets?: string[];
  version: number;
  time: number;
  rows: {
    id: string;
    name: string;
    state: DeliveryFinding["state"];
    checks: DeliveryFinding[];
    tracking?: string;
    build?: DeliveryBuild;
    query?: import("../builds/build").BuildTarget;
    canBuild?: boolean;
  }[];
};
export type EditionReplies = {
  deliveryBuilds: DeliveryBuild[];
  deliveryCheck: DeliveryCheck;
  deliveryNodes: { id: string; name: string }[];
  deliveryRead: DeliveryEdition | null;
  deliveryPreview: DeliveryEdition;
  deliveryFreeze: DeliveryEdition;
};
