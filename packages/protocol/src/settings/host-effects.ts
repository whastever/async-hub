import { z } from "zod";
import { draftChoices } from "./preference-drafts";
export const memoryPolicy = z.strictObject({
  use: z.boolean(),
  contribute: z.boolean(),
});
export const styleKeys = [
  "tone",
  "warmth",
  "enthusiasm",
  "emoji",
  "visuals",
  "format",
] as const;
export const styleValues = z.strictObject({
  tone: z.enum(draftChoices.tone),
  warmth: z.enum(draftChoices.warmth),
  enthusiasm: z.enum(draftChoices.enthusiasm),
  emoji: z.enum(draftChoices.emoji),
  visuals: z.enum(draftChoices.visuals),
  format: z.enum(draftChoices.format),
});
export type StyleValues = z.infer<typeof styleValues>;
export const hostChoice = z.union([z.uuid(), z.literal("local")]);
const change = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read") }),
  z.strictObject({
    kind: z.literal("apply"),
    revision: z.string(),
    enabled: z.boolean(),
    tools: z.boolean(),
    style: styleValues,
    instructions: z
      .string()
      .max(32768)
      .refine((s) => !s.includes("\0")),
    sendInstructions: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("clear"), revision: z.string() }),
  z.strictObject({
    kind: z.literal("policy"),
    revision: z.string(),
    id: z.uuid(),
    policy: memoryPolicy,
  }),
  z.strictObject({ kind: z.literal("source") }),
  z.strictObject({
    kind: z.literal("write"),
    revision: z.string(),
    text: z
      .string()
      .max(32768)
      .refine((s) => !s.includes("\0")),
  }),
]);
export const hostProfileRequest = z.strictObject({
  op: z.literal("hostProfile"),
  host: hostChoice,
  action: change,
});
export type HostProfileCommand = z.infer<typeof hostProfileRequest>;
export type HostProfile = {
  revision: string;
  enabled: boolean;
  tools: boolean;
  style: StyleValues;
  instructions: string;
  sendInstructions: boolean;
  entries: string[];
  chats: Record<string, z.infer<typeof memoryPolicy>>;
  source?: { path: string; revision: string; text: string; exists: boolean };
};
/** 将用户选择转成低优先级偏好，默认值不产生指令。 */
export function styleInstructions(style: StyleValues) {
  const labels = {
    tone: "基础风格和语气",
    warmth: "亲切程度",
    enthusiasm: "热情程度",
    emoji: "表情符号",
    visuals: "可视化回答（仅在支持时）",
    format: "标题和列表",
  };
  return styleKeys
    .filter((k) => style[k] !== "默认")
    .map((k) => labels[k] + " · " + style[k])
    .join("\n");
}
