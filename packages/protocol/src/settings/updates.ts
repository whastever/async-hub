import { z } from "zod";
// 固定发布来源，安装包地址由主进程核对，渲染层没有传入远端地址的接口。
export const updateRepo = "whastever/async-hub";
export const releasePage = "https://github.com/" + updateRepo + "/releases";
const ticket = z.string().uuid();
export const updateRequests = [
  z.strictObject({
    op: z.literal("updateSchedule"),
    enabled: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal("updateCheck") }),
  z.strictObject({ op: z.literal("updatePage") }),
  z.strictObject({ op: z.literal("updateDownload"), ticket }),
  z.strictObject({ op: z.literal("updateVerify"), ticket }),
  z.strictObject({ op: z.literal("upgradeStatus") }),
] as const;
export type PlatformAsset = { name: string; size: number; digest?: string };
export type ReleaseInfo = {
  ticket: string;
  version: string;
  newer: boolean;
  notes: string;
  asset?: PlatformAsset;
  blocked?: string;
};
export type UpgradeStatus = {
  database: number;
  quick: boolean;
  active: number;
  checks: number;
  flows: number;
  messages: number;
  builds: number;
  unconfirmed: number;
  services: number;
  backup?: number;
};
export type CheckResult = {
  complete: boolean;
  signature: "通过" | "未通过" | "无法确认" | "未检查";
  publisher: "与本机一致" | "与本机不符" | "无法确认" | "未检查";
  reason?: string;
};
/** 只保留可公开展示的检查摘要，不持久化临时下载票据、网址或发行说明。 */
export type UpdateRecord = {
  at: number;
  automatic: boolean;
  version?: string;
  newer?: boolean;
  issue?: string;
};
export type UpdateSchedule = {
  enabled: boolean;
  running: boolean;
  next?: number;
  last?: UpdateRecord;
  unavailable?: string;
  waiting?: string;
};
export type UpdateReplies = {
  updateSchedule: UpdateSchedule;
  updateCheck: ReleaseInfo;
  updateVerify: CheckResult | null;
  upgradeStatus: UpgradeStatus;
};
