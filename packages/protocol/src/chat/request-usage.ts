import { z } from "zod";

export const usagePurposes = [
  "对话",
  "重试",
  "后台追问",
  "后台对话",
  "消息",
  "验证",
  "评审",
  "需求",
  "讨论",
  "智能体",
  "连接测试",
] as const;
export type UsagePurpose = (typeof usagePurposes)[number];
const id = z.uuid();
const filters = {
  model: z.string().min(1).max(256).optional(),
  purpose: z.enum(usagePurposes).optional(),
  project: z.string().min(1).max(256).optional(),
  offset: z.int().nonnegative().max(10000000).optional(),
};
export const usageRequests = [
  z.strictObject({
    op: z.literal("chatUsage"),
    ...filters,
    range: z.union([
      z.strictObject({ thread: id, turn: id }),
      z
        .strictObject({ from: z.int().nonnegative(), to: z.int().positive() })
        .refine((x) => x.to > x.from),
    ]),
  }),
  z.strictObject({ op: z.literal("chatQuota"), id }),
] as const;
export type UsageQuery = z.infer<(typeof usageRequests)[0]>;
export type RequestUnits = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  total?: number;
};
export type UsageEntry = RequestUnits & {
  id: string;
  provider: string;
  account?: string;
  purpose: UsagePurpose;
  attempt: string;
  project?: string;
  protocol: string;
  requested: string;
  reported?: string;
  selectedTier?: string;
  appliedTier?: string;
  tierNote?: string;
  remote?: string;
  start: number;
  duration?: number;
  timing?: "请求" | "轮次" | "回执";
  state: "请求中" | "已完成" | "失败" | "已停止" | "中断待核实";
  source: "HTTP" | "Codex" | "智能体回执";
  price?: { input: number; output: number; version: string; filled?: number };
  usd?: number;
  // 智能体预算与实际预估分别列出，不能把预留金额计入费用。
  budgetMicros?: number | null;
  settledMicros?: number;
  uncertain?: boolean;
};
export type UsageReport = {
  rows: UsageEntry[];
  count: number;
  unknown: number;
  unpriced: number;
  uncertain: number;
  input?: number;
  output?: number;
  total?: number;
  usd?: number;
  models: string[];
  projects: { id: string; name: string }[];
  providers: { id: string; name: string; quota: boolean }[];
  missed: boolean;
};
export type UsageQuota = {
  account?: string;
  time: number;
  windows: {
    kind: "主窗口" | "次窗口";
    minutes?: number;
    used: number;
    reset?: number;
  }[];
};
export type UsageReplies = { chatUsage: UsageReport; chatQuota: UsageQuota };
