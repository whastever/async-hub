import { z } from "zod";
import type { SourceRef } from "../brief/brief";
const id = z.string().uuid();
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const ruleKinds = [
  "新增审核",
  "审核超时",
  "P1 指派",
  "构建失败",
  "验收提醒",
  "日报草稿",
] as const;
export const relayFields = ["事件", "项目", "编号", "状态", "时间"] as const;
const relay = z.strictObject({
  bot: id,
  botId: z.number().int().positive(),
  owner: z.number().int().positive(),
  fields: z.array(z.enum(relayFields)).min(1).max(5),
});
export type RuleRelay = z.infer<typeof relay>;
export const ruleInput = z
  .strictObject({
    id,
    name: z.string().trim().min(1).max(100),
    kind: z.enum(ruleKinds),
    task: id.optional(),
    space: id.optional(),
    job: z.string().max(4096).optional(),
    hours: z.number().int().min(1).max(8760),
    at: time,
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    quietFrom: time,
    quietTo: time,
    notify: z.boolean(),
    logs: z.boolean(),
    relay: relay.optional(),
    draft:z.strictObject({pattern:id,version:z.int().positive(),canvas:id.optional(),until:z.int().positive().optional(),limit:z.int().positive()}).optional(),
  })
  .refine(
    (x) =>
      (!x.draft||!x.logs&&(!x.relay||!!x.draft.until)&&!x.notify&&(x.kind==="日报草稿"||!!x.task||!!x.job))&&
      (!x.logs || x.kind === "构建失败") &&
      (!x.relay || x.kind !== "日报草稿") &&
      (!x.relay || (x.kind === "构建失败" ? !!x.job : !!x.task)) &&
      (!x.logs || !!x.job) &&
      (x.kind !== "验收提醒" || (!!x.space && !!x.task)) &&
      (!x.job || x.kind === "构建失败") &&
      (!x.task || !["构建失败", "日报草稿"].includes(x.kind)),
  );
export type RuleInput = z.infer<typeof ruleInput>;
export type Rule = RuleInput & {
  enabled: boolean;
  since: number;
  revision: string;
};
export type RuleEvent = {
  id: string;
  kind: Rule["kind"];
  time: number;
  tag: string;
  project: string;
  code: string;
  status: string;
  where: SourceRef;
  task?: string;
  run?: string;
  range?: number;
  who?: string;
  job?: string;
  space?: string;
  since?: number;
  skip?: string;
  merged?: boolean;
  authId?: string;
  version?: string;
};
/** 冻结触发时的最小条件。去重键只保留摘要，不能用修改后的规则重算历史。 */
export type RuleOrigin={
  revision:string;
  kind:Rule["kind"];
  at:number;
  dedup?:string;
  run?:string;
  range?:number;
  basis:string;
  local:boolean;
  remote:boolean;
  draft:boolean;
  merged:boolean;
};
export type RuleLog = {
  origin?:RuleOrigin;
  id: string;
  rule: string;
  name: string;
  time: number;
  result:
    "已触发" | "已合并" | "已跳过" | "待提醒" | "已失效" | "未确认" | "失败";
  why: string;
  where?: SourceRef;
  event?: string;
  stage?: string;
};
export type NoticeTrace = {
  // 规则执行身份独立于上游监控检查。同一检查可以同时命中多条规则。
  execution?:string;
  id: string;
  time: number;
  channel: "基础通知" | "规则" | "到期提醒" | "私聊" | "规则通知";
  phase: string;
  reason: string;
  key?: string;
  rule?: string;
  revision?: string;
  event?: string;
  run?: string;
  range?: number;
  code?: string;
};
export type NoticeExecution = {
  id:string;
  rule?:string;
  revision?:string;
  event?:string;
  origin?:RuleOrigin;
  time:number;
  stage:"排队中"|"执行中"|"等待处理"|"已跳过"|"待核对"|"失败"|"完成"|"未采集";
  result:string;
  policy?:string;
  source?:{id:string;way:string;result:string;attempts:number;range:number;time:number};
  notes:string[];
  actions:{phase:string;channel:string;time:number;reason:string}[];
  artifacts:{title:string;detail:string;target?:"需求"|"固定工作流"|"智能体"|"草稿"|"构建"|"工作区"|"规则";id?:string;node?:string}[];
};
export type RuleReview = {
  approval?:string;
  event?: string;
  hit: boolean;
  why: string;
  time: number;
  where?: SourceRef;
};
const script = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9:_.-]*$/);
export const serviceSpec = z.strictObject({
  id,
  repo: id,
  manager: z.enum(["npm", "pnpm", "yarn"]),
  script,
  port: z.number().int().min(1).max(65535),
});
export type ServiceSpec = z.infer<typeof serviceSpec>;
export type ServiceStatus = {
  id: string;
  /** 每次确认后的新进程单独编号，不从可变的仓库名称推断日志归属。 */
  instance: string;
  directory: string;
  launch: ServiceSpec;
  /** 已输出的脱敏行数，滚动窗口淘汰旧行后仍能定位。 */
  total: number;
  state: "启动中" | "运行中" | "已停止" | "启动失败" | "停止中";
  lines: string[];
  time: number;
  detail?: string;
};
export const accelerator = z.enum([
  "关闭",
  ...["K", "P", "J", "U"].flatMap((key) => [
    "CommandOrControl+Shift+" + key,
    "CommandOrControl+Alt+" + key,
  ]),
]);
export const automationRequests = [
  z.strictObject({
    op: z.literal("noticeTrail"),
    by: z.enum(["rule", "event", "key", "run"]),
    id: z.string().min(1).max(4096),
  }),
  z.strictObject({op:z.literal("noticeExecution"),id,base:z.literal(true).optional()}),
  z.strictObject({ op: z.literal("ruleIndex") }),
  z.strictObject({
    op: z.literal("rulePreview"),
    data: ruleInput,
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
  }),
  z.strictObject({
    op: z.literal("ruleSave"),
    approval:id.optional(),
    data: ruleInput,
    enabled: z.boolean(),
  }),
  z.strictObject({ op: z.literal("ruleDisable"), id }),
  z.strictObject({ op: z.literal("ruleRemove"), id }),
  z.strictObject({ op: z.literal("shortcutGet") }),
  z.strictObject({ op: z.literal("shortcutSave"), key: accelerator }),
  z.strictObject({ op: z.literal("serviceScripts"), id }),
  z.strictObject({ op: z.literal("serviceSave"), data: serviceSpec }),
  z.strictObject({ op: z.literal("serviceRemove"), id }),
  z.strictObject({ op: z.literal("serviceStatus") }),
  z.strictObject({ op: z.literal("serviceInfo"), id }),
  z.strictObject({ op: z.literal("serviceStart"), id }),
  z.strictObject({ op: z.literal("serviceStop"), id }),
] as const;
export type AutomationRequest = z.infer<(typeof automationRequests)[number]>;
export type AutomationReplies = {
  noticeTrail: NoticeTrace[];
  noticeExecution:NoticeExecution;
  ruleIndex: { rules: Rule[]; logs: RuleLog[]; services: ServiceSpec[] };
  rulePreview: RuleReview[];
  shortcutGet: { key: string; error?: string };
  serviceScripts: { name: string; command: string }[];
  serviceStatus: ServiceStatus[];
  serviceInfo: { path: string; data: ServiceSpec };
};
/** 全部模板自带保守默认值。启用状态与草稿独立存储。 */
export function initialRule(kind: RuleInput["kind"], id: string): RuleInput {
  return {
    id,
    kind,
    name: kind,
    hours: 24,
    days: [1, 2, 3, 4, 5],
    at: "17:30",
    notify: true,
    quietFrom: "00:00",
    quietTo: "00:00",
    logs: false,
  };
}
/** 编辑开启状态时移除运行期字段，避免旧权限与新设置混用。 */
export function asInput(rule: Rule) {
  const { enabled: _, since: __, revision: ___, ...input } = rule;
  return input;
}
