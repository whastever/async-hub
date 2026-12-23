import { z } from "zod";

const id = z.uuid(),
  positive = z.int().positive(),
  text = z.string().trim().min(1).max(4000);
const role = z.strictObject({ id, version: positive });
const subset = z.array(z.int().nonnegative()).max(256);
const requirements = z.array(z.string().min(1).max(100)).min(1).max(256);
// 首次开放单层只读委派，使用现有三路调度上限，授权与实际选择分开提交。
export const teamPolicy = z.strictObject({
  roles: z.array(role).min(1),
  inputs: subset,
  depth: positive,
  parallel: positive,
  calls: positive,
});
const assignment = z.strictObject({
  id,
  parent: id,
  role,
  goal: text,
  inputs: subset,
  acceptance: requirements,
  delivery: text,
  required: z.boolean(),
});
const check = z.strictObject({
  child: id,
  version: positive,
  result: z.enum(["通过", "缺证", "不通过", "冲突"]),
  reason: text,
  proof: id.optional(),
  until: positive.optional(),
});
const scheduled = assignment.extend({
  manual: z.boolean().optional(),
  since: positive.optional(),
  action: id.optional(),
  slot: id.optional(),
});
export type ChildDelivery = {
  action: string;
  state: string;
  answer?: string;
  usage?: {
    input: number | null;
    output: number | null;
    costMicros: number | null;
  } | null;
};
export const teamMoves = [
  check.extend({ op: z.literal("复核子项") }),
  z.strictObject({
    op: z.literal("改派子项"),
    child: id,
    role: role.nullable(),
    reason: text,
  }),
  z.strictObject({ op: z.literal("派发协作"), ids: z.array(id).min(1).max(3) }),
  teamPolicy.extend({ op: z.literal("授权委派") }),
  z.strictObject({
    op: z.literal("委派清单"),
    children: z.array(assignment).min(1).max(3),
  }),
] as const;
export const team = teamPolicy.extend({
  attempt: id,
  node: id,
  revision: positive,
  retired: z.array(scheduled.extend({ reason: text })).optional(),
  checks: z.array(check.extend({ revision: positive })).optional(),
  children: z.array(scheduled),
});
export type Team = z.infer<typeof team>;
export type Assignment = z.infer<typeof assignment>;
