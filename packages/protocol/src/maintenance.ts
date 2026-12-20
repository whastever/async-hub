import { z } from "zod";
export const cleanupKinds = [
  "checks",
  "updates",
  "ci",
  "trials",
  "attachments",
  "archive",
] as const;
export type CleanupKind = (typeof cleanupKinds)[number];
export const cleanupNames: Record<CleanupKind, string> = {
  checks: "监控执行历史",
  updates: "已读变化",
  ci: "已结束构建",
  trials: "已结束试跑",
  attachments: "已归档对话的附件",
  archive: "换机只读资料",
};
export type CleanupPreview = {
  ticket: string;
  expires: number;
  kind: CleanupKind;
  days: number;
  cutoff: number;
  count: number;
  bytes: number;
  from?: number;
  to?: number;
  kept: { reason: string; count: number }[];
  sample: { name: string; time: number }[];
};
export const maintenanceRequests = [
  z.strictObject({
    op: z.literal("cleanupInspect"),
    kind: z.enum(cleanupKinds),
    days: z.number().int().min(1).max(36500),
  }),
  z.strictObject({ op: z.literal("cleanupCancel"), ticket: z.string().uuid() }),
  z.strictObject({ op: z.literal("cleanupApply"), ticket: z.string().uuid() }),
] as const;
export type MaintenanceRequest = z.infer<(typeof maintenanceRequests)[number]>;
export type MaintenanceReplies = {
  cleanupInspect: CleanupPreview;
  cleanupApply: { count: number; protectedAt?: number };
};
