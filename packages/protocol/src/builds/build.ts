import { z } from "zod";

const id = z.string().uuid();
const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x1f\x7f]+$/);
// Jenkins 路径按原始名称分段编码。拒绝路径穿越、二次解码和用户提供的 URL。
export const jobName = z
  .string()
  .min(1)
  .max(512)
  .regex(/^(?!\.{1,2}$)[^\\/%?#\x00-\x1f\x7f]+$/);
const folder = z.array(jobName).max(32);
const job = folder.min(1);
const auth = { authId: id, user: z.string().min(1).max(256) };
const target = { ...auth, job };
const form = {
  ...target,
  values: z.record(
    z.string().min(1).max(256),
    z
      .string()
      .max(2048)
      .regex(/^[^\x00-\x1f\x7f]*$/),
  ),
};
const preset = z.object({ ...form, name: label, group: label }).strict();
export type BuildTarget = Pick<
  z.infer<typeof preset>,
  "authId" | "user" | "job"
>;
// 换机仅恢复预设名称。显式补齐参数并通过服务校验后才可按预设构建。
export type BuildPreset = z.infer<typeof preset> & {
  id: string;
  needsSetup?: boolean;
};
export const environments = [
  "PROD",
  "TEST",
  "SIT",
  "UAT",
  "DEV",
  "其他",
] as const;
const environment = z.enum(environments);
const mapping = z.strictObject({
  ...target,
  defaultEnv: environment,
  params: z
    .array(z.strictObject({ name: label, value: label, env: environment }))
    .max(60),
});
export type EnvironmentMapping = z.infer<typeof mapping>;
export const buildRequests = [
  z.strictObject({
    op: z.literal("ciMapping"),
    data: mapping,
    remove: z.boolean(),
  }),
  z.object({ op: z.literal("ciCatalog"), ...auth, folder }).strict(),
  z.object({ op: z.literal("ciDetails"), ...target }).strict(),
  z.object({ op: z.literal("ciHistory"), ...target }).strict(),
  z.object({ op: z.literal("ciRunInputs"), id }).strict(),
  z.object({ op: z.literal("ciRunFeedback"), id }).strict(),
  z
    .object({ op: z.literal("ciFavorite"), ...target, value: z.boolean() })
    .strict(),
  z
    .object({
      op: z.literal("ciOpen"),
      ...target,
      number: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({ op: z.literal("ciSave"), id: id.optional(), data: preset })
    .strict(),
  z.object({ op: z.literal("ciRemove"), id }).strict(),
  z.object({ op: z.literal("ciStopTracking"), id }).strict(),
  z.object({ op: z.literal("ciRename"), group: label, name: label }).strict(),
  z
    .object({
      op: z.literal("ciSubmit"),
      ...form,
      id,
      presetId: id.optional(),
      // 仅手动从当前清单发起时携带，实际仓库与预设由引擎重新核对。
      delivery: z.strictObject({
        space: id, version: z.int().positive(), repo: id,
        key: z.string().regex(/^[a-f0-9]{64}$/),
      }).optional(),
      production: z.boolean(),
    })
    .strict(),
] as const;
export type BuildRequest = z.infer<(typeof buildRequests)[number]>;
export type BuildFeedback = {
  time: number;
  actor?: string;
  description?: string;
  displayName?: string;
};
export type BuildInputs = {
  source: "本机提交" | "Jenkins 回填";
  values: Record<string, string>;
};
export type RemoteBuild = BuildFeedback & {
  number: number;
  duration: number;
  status: string;
};
export type JobSummary = {
  name: string;
  folder: boolean;
  buildable: boolean;
  queued: boolean;
  last?: RemoteBuild;
};
/** 保留 Jenkins 视图及成员顺序，null 仅表示当前目录中未归入视图的任务。 */
export type JobView = {
  name: string | null;
  all: boolean;
  jobs: JobSummary[];
};
export type BuildField = {
  name: string;
  kind: "Git" | "选项" | "布尔" | "文本" | "多选";
  options: string[];
};
/** 预设沿用字符串格式。多选按候选顺序保存，拒绝缺项、重复或已失效的选项。 */
export function validBuildValue(field: BuildField, value: string | undefined) {
  if (!value?.trim()) return false;
  if (field.kind === "多选") {
    const selected = value.split(",");
    return (
      field.options.filter((o) => selected.includes(o)).join(",") === value
    );
  }
  return !field.options.length || field.options.includes(value);
}
export type JobDetails = {
  fields: BuildField[];
  blocked?: string;
  usesDefaultPassword?: boolean;
};
export type BuildRun = BuildTarget & {
  // 仅保存服务在指定编号下报告的 SCM 事实，不从表单的分支参数反推版本。
  revision?: {
    binding: string;
    sha?: string;
    reason?: "未返回提交" | "多个版本" | "格式未知" | "队列未核实" | "结果不符";
  };
  environment?: string;
  environmentReason?: string;
  id: string;
  // 只关联原样执行的预设，临时改参的结果不影响预设卡片。
  presetId?: string;
  time: number;
  status:
    | "提交中"
    | "排队中"
    | "构建中"
    | "成功"
    | "失败"
    | "已终止"
    | "不稳定"
    | "未构建"
    | "提交未确认"
    | "已取消"
    | "停止跟踪"
    | "已拒绝";
  queue?: number;
  number?: number;
  duration?: number;
  warning?: string;
  feedback?: BuildFeedback;
};
export type BuildReplies = {
  ciCatalog: JobView[];
  ciDetails: JobDetails;
  ciHistory: RemoteBuild[];
  ciRunInputs: BuildInputs | null;
  ciSubmit: BuildRun | null;
  ciSave: BuildPreset;
};
/** 同一实例与登录账号下按完整目录定位，环境规则不能跨实例继承。 */
export function mappingKey(t: BuildTarget) {
  return JSON.stringify([t.authId, t.user, t.job]);
}
/** 名称使用边界判断，避免 product 被误识别。已识别的生产参数不允许被默认环境降级。 */
export function detectEnvironment(
  job: string[],
  values: Record<string, string>,
  mapping?: EnvironmentMapping,
) {
  const names = job.join("/");
  const production =
    /(?:prod(?!uct(?:s)?(?:$|[^a-z]))|(?:^|[^a-z])prd(?:$|[^a-z])|(?:^|[^a-z])live(?:$|[^a-z])|生产|线上|正式环境)/i;
  const hint = production.test(names)
    ? "PROD"
    : (names
        .match(/(?:^|[^a-z])(TEST|DEV|SIT|UAT)(?:$|[^a-z])/i)?.[1]
        .toUpperCase() ?? "其他");
  const base = mapping?.defaultEnv ?? hint;
  const reasons: string[] = [(mapping ? "任务映射 " : "名称推断 ") + base];
  const selected = new Set<string>();
  for (const [key, value] of Object.entries(values)) {
    const env = mapping?.params.find(
      (p) => p.name === key && p.value === value,
    )?.env;
    const result = production.test(value) ? "PROD" : env;
    if (result) {
      selected.add(result);
      reasons.push("参数 " + key + " → " + result);
    }
  }
  const prod = base === "PROD" || hint === "PROD" || selected.has("PROD");
  const conflict =
    selected.size > 1 ||
    ([...selected].some((v) => v !== base) && base !== "其他") ||
    (hint === "PROD" && base !== "PROD");
  const name = prod
    ? "PROD"
    : selected.size > 1
      ? "其他"
      : ([...selected][0] ?? base);
  if (conflict) reasons.push("环境冲突，请核实目标");
  if (name === "其他") reasons.push("环境未知，请核实目标");
  return { name, prod, reason: reasons.join(" · ") };
}
/** 未配置映射的调用方使用同一环境判断。 */
export function isProduction(job: string[], values: Record<string, string>) {
  return detectEnvironment(job, values).prod;
}
/** 仅对已确认有队列标识或构建编号的记录继续查询，永远不重发构建请求。 */
export function watching(r: BuildRun) {
  return r.status === "排队中" || r.status === "构建中";
}
