import type { ChatSnapshot } from "../../../../packages/protocol/src";

// 权限面板、输入框与历史共用名称。工作树只改变直接开发的位置。
export const accessLabels = {
  direct: "直接开发",
  read: "项目只读",
  develop: "副本开发",
  review: "副本只读",
} as const;
export type AccessMode = keyof typeof accessLabels;

/** 将已授权或历史快照映射到工作方式，临时验证属于副本开发。 */
export function accessMode(snapshot: ChatSnapshot): AccessMode {
  if (snapshot.direct) return "direct";
  if (!snapshot.development) return "read";
  return snapshot.development.kind === "review" ? "review" : "develop";
}
