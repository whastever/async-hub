import { z } from "zod";
import type { ChatChoice } from "./chat";

const edit = {
  ticket: z.uuid(),
  picks: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(100000),
  text: z.string().max(100000),
};
/** 引擎只接受选择的稳定来源和本轮新提问，渲染层不能替换原文、授权或审批信息。 */
export function handoffRequests(choice: z.ZodType<ChatChoice>) {
  return [
    z.strictObject({
      op: z.literal("chatHandoffList"),
      id: z.uuid(),
      choice,
      version: z.uuid().optional(),
    }),
    z.strictObject({ op: z.literal("chatHandoffCheck"), ...edit }),
    z.strictObject({
      op: z.literal("chatHandoffSend"),
      ...edit,
      approval: z.uuid(),
    }),
    z.strictObject({ op: z.literal("chatHandoffCancel"), ticket: z.uuid() }),
  ] as const;
}
export type HandoffCandidate = {
  key: string;
  kind: "提问" | "回复" | "已确认决定" | "未决项";
  from: string;
  excerpt: string;
  chars: number;
};
export type HandoffList = {
  ticket: string;
  source: string;
  recipient: string;
  items: HandoffCandidate[];
  omissions: string[];
  priorWindow?: number;
};
export type HandoffReview = {
  body: string;
  tokens: number;
  approval: string;
  recipient: string;
};
export type HandoffReplies = {
  chatHandoffList: HandoffList;
  chatHandoffCheck: HandoffReview;
  chatHandoffSend: string;
  chatHandoffCancel: void;
};
