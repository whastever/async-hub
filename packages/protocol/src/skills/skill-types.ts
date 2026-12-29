import { z } from "zod";

// 技能只能约束所选工具，没有新增外部动作、目录或凭据的入口。
export const skillTools = [
  "人工举证",
  "模型",
  "GitLab",
  "Jenkins",
  "禅道",
] as const;
const skillId = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[\w.-]+$/)
  .refine((x) => !Object.hasOwn(Object.prototype, x));
export const skillRef = z.strictObject({
  id: skillId,
  version: z.number().int().positive(),
});
export type SkillRef = z.infer<typeof skillRef>;
export const skillSpec = z.strictObject({
  id: skillId,
  version: z.number().int().nonnegative(),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(600),
  instructions: z.string().trim().min(1).max(16000),
  tools: z.array(z.enum(skillTools)).min(1).max(skillTools.length),
  needs: z.array(skillRef).max(24),
});
export type SkillSpec = z.infer<typeof skillSpec>;
// 停用作用于该技能的全部版本。已保存计划中的正文仍可回溯。
export type FlowSkill = SkillSpec & { disabled?: boolean };
export const canvasPoint = z.strictObject({
  id: skillId,
  x: z.number().finite().min(-1000000).max(1000000),
  y: z.number().finite().min(-1000000).max(1000000),
});
export type CanvasPoint = z.infer<typeof canvasPoint>;
