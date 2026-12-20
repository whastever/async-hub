import { z } from "zod";
// 固定发布来源，安装包地址由主进程核对，渲染层没有传入远端地址的接口。
export const updateRepo = "whastever/async-hub";
export const releasePage = "https://github.com/" + updateRepo + "/releases";
const ticket = z.string().uuid();
export const updateRequests = [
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
};
export type UpdateReplies = {
  updateCheck: ReleaseInfo;
  updateVerify: CheckResult | null;
  upgradeStatus: UpgradeStatus;
};
