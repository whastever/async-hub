import { z } from "zod";

// 本机账号只允许被识别和解除关联，登录动作不接受任何外部路径或地址。
const name = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const codexAccountRequests = [
  z.strictObject({
    op: z.literal("codexAccounts"),
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("list") }),
      z.strictObject({ kind: z.literal("link"), name }),
      z.strictObject({ kind: z.literal("rename"), id: z.uuid(), name }),
      z.strictObject({
        kind: z.enum(["refresh", "logout", "remove"]),
        id: z.uuid(),
      }),
      z.strictObject({ kind: z.enum(["wait", "cancel"]), ticket: z.uuid() }),
    ]),
  }),
  z.strictObject({
    op: z.literal("codexLogin"),
    target: z.union([
      z.strictObject({ name }),
      z.strictObject({ id: z.uuid() }),
    ]),
    method: z.enum(["browser", "device"]),
    ticket: z.uuid(),
  }),
] as const;
export type CodexAccountRequest = z.infer<
  (typeof codexAccountRequests)[number]
>;
export type CodexAccount = {
  /** 关联供应商只展示名称，移除前需先解除引用。 */
  providers?: string[];
  id: string;
  source: "local" | "managed";
  name: string;
  status: "已登录" | "未登录" | "身份变化" | "身份待核实" | "检查失败";
  displayEmail: string;
  plan: string;
  checkedAt: number;
};
export type CodexAccountReplies = {
  codexAccounts: CodexAccount[];
  codexLogin: { code?: string };
};
