import { z } from "zod";
import { skillRef } from "../skills/skill-types";
const key = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[\w.-]+$/)
  .refine((v) => !Object.hasOwn(Object.prototype, v));
const title = z.string().trim().min(1).max(180);
const note = z.string().trim().min(1).max(2000);
export const recipeRef = z.strictObject({
  id: key,
  version: z.number().int().positive(),
});
export type RecipeRef = z.infer<typeof recipeRef>;
export const dimensions = [
  "字段顺序",
  "显隐",
  "默认值",
  "必填",
  "提交结果",
] as const;
export const fieldRecord = z.strictObject({
  name: title,
  visible: z.boolean(),
  required: z.boolean(),
  initial: z.string().max(300),
});
export type FieldRecord = z.infer<typeof fieldRecord>;
/** 允许差异按完整比较上下文与原始值匹配，报告仍保留双方实际值。 */
export const parityCase = z.strictObject({
  condition: z.string().trim().max(600),
  fields: z.array(title).max(60),
  exceptions: z
    .array(z.strictObject({ match: z.string().min(1).max(16000), basis: note }))
    .max(80),
});
export type ParityCase = z.infer<typeof parityCase>;
export const exchange = {
  grade: ["判断", "文字"],
  facts: ["事实摘要", "文字"],
  version: ["实际版本", "文字"],
  branch: ["分支", "文字"],
  approved: ["审核已批准", "是非"],
  open: ["未解决讨论数", "数量"],
  number: ["构建号", "文字"],
  environment: ["环境", "文字"],
  job: ["构建任务", "文字"],
  status: ["构建结果", "文字"],
  blockers: ["阻塞缺陷", "列表"],
  pending: ["待验证编号", "列表"],
  complete: ["范围完整", "是非"],
  submission: ["提交结果", "文字"],
  condition: ["场景条件", "文字"],
  fields: ["字段记录", "列表"],
} as const;
export type ExchangeKey = keyof typeof exchange;
export const transfer = z.strictObject({
  from: key,
  field: z.enum(Object.keys(exchange) as [ExchangeKey, ...ExchangeKey[]]),
  type: z.enum(["文字", "数量", "是非", "列表"]),
});
export type Transfer = z.infer<typeof transfer>;
export type Handoff = Transfer & { value: string; label: string };
export const alternative = z
  .strictObject({
    id: key,
    nodes: z.array(key).min(2).max(16),
    // 复制计划后需按新项目重新确认等价性，空依据仅可作为草稿保存。
    reason: z.string().trim().max(2000),
    pending: z.literal(true).optional(),
  })
  .refine((x) => (x.pending ? !x.reason : !!x.reason));
export type Alternative = z.infer<typeof alternative>;
export const grades = ["通过", "不通过", "待验证"] as const;
export const condition = z.strictObject({ from: key, grade: z.enum(grades) });
export const operation = z.strictObject({
  slot: key,
  kind: z.enum(["审核", "构建", "缺陷", "单端检查", "分析", "补充验证"]),
  tool: z.enum(["人工举证", "GitLab", "Jenkins", "禅道", "模型"]),
  check: note,
  required: z.boolean(),
  review: z.boolean(),
  logs: z.boolean(),
  deps: z.array(key).max(20),
  // 模板通过步骤编号引用同一模板内部的输出，实例化时再替换为独立节点编号。
  transfers: z.array(transfer).max(60).optional(),
  when: condition.optional(),
  skills: z.array(skillRef).max(24).optional(),
});
export type Operation = z.infer<typeof operation>;
export const recipe = z.strictObject({
  id: key,
  version: z.number().int().nonnegative(),
  title,
  domain: z.enum(["仓库", "单端", "通用"]),
  steps: z.array(operation).min(1).max(20),
  includes: z.array(recipeRef).max(10),
});
export type Recipe = z.infer<typeof recipe>;
