import { z } from "zod";
// 与换机包和恢复预览共用分类。没有列在可选清单中的记录不隐式迁移。
export const categories = [
  "monitor",
  "work",
  "build",
  "automation",
  "people",
  "skills",
  "recipes",
  "plans",
  "drafts",
  "history",
  "evidence",
  "chat",
  "files",
] as const;
export type Category = (typeof categories)[number];
export const assetNames: Record<Category, string> = {
  monitor: "连接与监控",
  work: "需求与关联",
  build: "构建预设",
  automation: "自动化规则",
  people: "智能体与修订",
  skills: "技能版本",
  recipes: "子流程版本",
  plans: "计划版本",
  drafts: "草稿与跟进",
  history: "执行与报告",
  evidence: "编排证据",
  chat: "对话与消息",
  files: "对话附件",
};
export type AssetRef = {
  from: string;
  to: string;
  kind: "技能" | "子流程" | "需求" | "草稿" | "智能体";
  status: "可用" | "旧版" | "缺失" | "已停用" | "仅快照";
};
export type AssetList = {
  rows: {
    name: string;
    count: number;
    bytes: number;
    note: string;
    light: boolean;
    category?: Category;
  }[];
  refs: AssetRef[];
  migration: { time?: number; count: number; bytes: number; unknown?: boolean };
  portable?: { time: number; bytes: number; categories: Category[] };
};
export const assetRequests = [
  z.strictObject({ op: z.literal("assetList") }),
] as const;
export type AssetReplies = { assetList: AssetList };
/** 体积统一按二进制单位展示。 */
export function assetSize(bytes: number) {
  return bytes < 1024
    ? bytes + " B"
    : bytes < 1048576
      ? (bytes / 1024).toFixed(1) + " KiB"
      : (bytes / 1048576).toFixed(1) + " MiB";
}
