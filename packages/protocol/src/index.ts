import {serverCommand,nativeMcpCommand,type NativeMcpResult,type ServerResult} from "./extensions/server-settings";
import {workspaceRuntime,type RuntimeResult,hostSettingsRequest,type HostOverview} from "./settings/host-settings";
export * from "./settings/host-settings";
import {hostProfileRequest,type HostProfile} from "./settings/host-effects";
export * from "./settings/host-effects";
import {orbitMarketRequest,type MarketView} from "./extensions/orbit-market";
export * from "./extensions/orbit-market";
import {nativeProviderRequest, type NativeProviderView} from "./codex/native-provider";
export * from "./codex/native-provider";
import {browserEffectsRequest, type BrowserEffectsReplies} from "./settings/browser-effects";
export * from "./settings/browser-effects";
import {proxyHealthRequest, type ProxyReading} from "./chat/proxy-health";
export * from "./chat/proxy-health";
import { updateRequests, type UpdateReplies } from "./settings/updates";
import { desktopPreferences, desktopRequests, type DesktopReplies } from "./settings/desktop-settings";
export * from "./settings/desktop-settings";
import { chatAppearance, type LocalFont } from "./chat/chat-appearance";
export * from "./chat/chat-appearance";
export * from "./settings/updates";
import { diagnosticRequests, type DiagnosticReplies } from "./data/diagnostic";
export * from "./data/diagnostic";
export * from "./settings/engine-host";
import { maintenanceRequests, type MaintenanceReplies } from "./data/maintenance";
export * from "./data/maintenance";
import { assetRequests, type AssetReplies } from "./data/assets";
export * from "./data/assets";
import { migrationRequests, type MigrationReplies } from "./data/migration";
export * from "./data/migration";
import { templatesRequests, type TemplatesReplies } from "./flow/templates";
export * from "./flow/templates";
export * from "./flow/planning";
export * from "./flow/proposals";
export * from "./review/mr-scope";
export * from "./flow/flow-status";
export * from "./flow/trace";
export * from "./workspace/actions";
export * from "./agent/agent";
export * from "./review/review";
export * from "./review/review-effects";
export * from "./development/git-preparation";
import {gitPreparation,type GitPreparationView} from "./development/git-preparation";
import { reviewEffects, type ReviewEffectReplies } from "./review/review-effects";
export * from "./discussion/discussion";
import { discussionRequests,type DiscussionReplies } from "./discussion/discussion";
export * from "./demand/demand";
import { demandRequests, type DemandReplies } from "./demand/demand";
export * from "./development/development";
import { developmentRequests, type DevelopmentReplies } from "./development/development";
export * from "./skills/knowledge";
import { knowledgeRequests, type KnowledgeReplies } from "./skills/knowledge";
export * from "./skills/capabilities";
import { capabilityRequests, type CapabilityReplies } from "./skills/capabilities";
import { reviewRequests, type ReviewReplies } from "./review/review";
import { flowRequests, type FlowReplies } from "./flow/flow";
export * from "./flow/flow";
export * from "./skills/skill-types";
export * from "./skills/skills";
export * from "./flow/canvas";
import { automationRequests, type AutomationReplies } from "./automation/automation";
export * from "./automation/automation";
import { briefRequests, type BriefReplies } from "./brief/brief";
export * from "./brief/brief";
import { workspaceRequests, type WorkspaceReplies } from "./workspace/workspace";
export * from "./workspace/workspace";
import {
  deskRequests,
  type DeskReplies,
  type DeskSummary,
  type Follow,
  type Policy,
} from "./workspace/desk";
export * from "./workspace/desk";
import { z } from "zod";
import { endpoint } from "./connections/address";
import { codexAccountRequests, type CodexAccountReplies } from "./codex/codex-accounts";
export * from "./codex/codex-accounts";
import {
  chatChoice,
  chatRequests,
  type ChatChoice,
  type ChatReplies,
} from "./chat/chat";
import { Cron } from "croner";
import {
  buildRequests,
  type EnvironmentMapping,
  type BuildPreset,
  type BuildTarget,
  type BuildRun,
  type BuildReplies,
} from "./builds/build";
export * from "./builds/build";
export * from "./connections/address";
export * from "./chat/chat";
export * from "./chat/capabilities";
export * from "./chat/chat-followup";

// 引擎用专用退出码通知主进程停止重试，避免把数据库版本不兼容误报为进程崩溃。
export const newerDatabaseExit = 78;
// 升级失败时停止自动重启，区分尚无保护副本和已有副本两种恢复途径。
export const backupFailedExit = 79;
export const migrationFailedExit = 80;
export const providers = ["GitLab", "禅道"] as const;
// 独立服务只在认证管理提供，不作为查询任务的来源。
export const serviceNames = [
  ...providers,
  "本机 DWS",
  "Jenkins",
  "Telegram Bot",
  "Codex · ChatGPT",
] as const;
export const jenkins = 3;
export const telegram = 4;
export const codexService = 5;
export const scopes = [
  ["指定我审核", "指派给我", "项目", "群组"],
  ["指派给我", "指定需求"],
];
export const frequencies = ["固定间隔", "每日定时", "每周定时", "仅手动"];
export const week = ["一", "二", "三", "四", "五", "六", "日"];
const source = z.union([z.literal(0), z.literal(1)]);
const name = z.string().trim().min(1).max(64);
const stamp = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const id = z.string().uuid();

export const address = z
  .string()
  .trim()
  .max(512)
  .transform((v, ctx) => {
    try {
      return endpoint(v);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "请使用无账号密码和参数的 HTTPS 或内网 IP HTTP 根地址",
      });
      return z.NEVER;
    }
  });
export const connection = z.object({ name, s: source, host: address });
export const credential = connection.extend({
  id: id.optional(),
  token: z
    .string()
    .trim()
    .regex(/^[!-~]{1,4096}$/),
});
// Basic 认证以冒号分隔用户名和令牌，拒绝歧义用户名及控制字符。
export const serviceCredential = z.discriminatedUnion("s", [
  credential,
  credential
    .extend({
      s: z.literal(jenkins),
      user: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .regex(/^[^:\x00-\x1f\x7f]+$/),
    })
    .strict(),
]);
export type Credentials = z.infer<typeof serviceCredential>;
/** 认证只公开已核验的身份信息，令牌和密文都不回传。 */
export type Authentication = Pick<Credentials, "name" | "host" | "s"> & {
  id: string;
  user: string;
  uid: string;
  tested: number;
};
/** 连接只保存引用。空引用用于从备份导入后待用户选择的连接。 */
export type Binding = z.infer<typeof connection> & {
  id: string;
  authId: string;
};
export const binding = z
  .object({ id: id.optional(), name, s: source, authId: id })
  .strict();
export type Connection = Binding &
  Pick<Authentication, "user" | "uid" | "tested"> & {
    active: boolean;
  };
const scopeId = z.number().int().min(0).max(3);
const target = z.string().trim().max(1200, "查询目标不能超过 1200 个字符");
// 单选沿用旧任务和备份的数字编号，多选时每项独立保存目标，避免混用项目和群组路径。
const queryFields = z.object({
  s: source,
  scope: z.union([
    scopeId,
    z
      .array(z.object({ kind: scopeId, target }))
      .min(1, "请至少选择一个关注范围")
      .max(4),
  ]),
  target,
});
type QueryFields = z.infer<typeof queryFields>;
/** 按向导顺序展开新旧配置，勾选顺序不影响摘要和执行。 */
export function selectedScopes(d: QueryFields) {
  return Array.isArray(d.scope)
    ? d.scope.toSorted((a, b) => a.kind - b.kind)
    : [{ kind: d.scope, target: d.target }];
}
/** 同一类目标只查询一次，项目和群组即使同名也各自读取。 */
export function gitQueries(d: QueryFields) {
  return selectedScopes(d).flatMap(({ kind, target }) => {
    const paths = kind < 2 ? [""] : target.split(/[,，]/).map((v) => v.trim());
    return [...new Set(paths)].sort().map((path) => ({ kind, path }));
  });
}
/** 试查确认、任务详情和历史记录使用同一份范围说明。 */
export function scopeSummary(d: QueryFields) {
  return selectedScopes(d)
    .map(
      ({ kind, target }) => scopes[d.s][kind] + (target ? " · " + target : ""),
    )
    .join("、");
}
/** 向导、试查、保存和备份导入共用同一组目标校验。 */
export const queryRange = queryFields.superRefine((d, c) => {
  /** 给用户指出需要补充或修正的范围。 */
  function fail(message: string) {
    c.addIssue({ code: "custom", message });
  }
  if (d.s) {
    if (d.scope !== 0 && d.scope !== 1) fail("请选择禅道查询范围");
    if (d.scope === 1 && !/^[1-9]\d*$/.test(d.target))
      fail("请填写有效需求编号");
    return;
  }
  const list = selectedScopes(d);
  if (Array.isArray(d.scope) && d.target) fail("请分别填写项目和群组目标");
  if (new Set(list.map((x) => x.kind)).size !== list.length)
    fail("关注范围不能重复");
  for (const { kind, target } of list) {
    if (kind < 2) {
      if (Array.isArray(d.scope) && target) fail("个人范围无需填写查询目标");
      continue;
    }
    if (
      target.split(/[,，]/).some(
        (path) =>
          !path
            .trim()
            .split("/")
            .every((v) => /^[\p{L}\d_-][\p{L}\d_.-]*$/u.test(v)),
      )
    )
      fail(`请填写有效的${scopes[0][kind]}路径或 ID，多个用逗号分隔`);
  }
});
export const draft = queryRange
  .safeExtend({
    name,
    conn: z.union([id, z.literal("")]),
    days: z.array(z.number().int().min(0).max(6)).max(7),
    slots: z
      .array(z.tuple([stamp, stamp]))
      .min(1)
      .max(24),
    freq: z.number().int().min(0).max(3),
    gap: z.number().int().min(1).max(1440),
    at: stamp,
    notify: z.boolean(),
    priority: z.enum(["全部优先级", "P1", "P2", "P3", "P4"]),
    status: z.enum(["未关闭", "激活", "已解决", "已关闭", "全部状态"]),
    on: z.boolean(),
    star: z.boolean(),
  })
  .superRefine((d, c) => {
    /** 给导入与创建流程提供相同的校验提示。 */
    function fail(message: string) {
      c.addIssue({ code: "custom", message });
    }
    if ((d.freq === 0 || d.freq === 2) && !d.days.length)
      fail("请至少选择一天");
    if (
      d.freq === 0 &&
      d.slots.some(
        ([a, b], i) =>
          a >= b || d.slots.some(([x, y], j) => i !== j && a < y && x < b),
      )
    )
      fail("请检查时间顺序，多个时段不能重叠");
  });
export type Draft = z.infer<typeof draft>;
export const defaults: Draft = {
  name: "",
  s: 0,
  conn: "",
  scope: 0,
  target: "",
  days: [0, 1, 2, 3, 4],
  slots: [
    ["09:00", "12:00"],
    ["13:30", "18:00"],
  ],
  freq: 0,
  gap: 10,
  at: "16:00",
  notify: true,
  priority: "全部优先级",
  status: "未关闭",
  on: true,
  star: false,
};
export type Task = Draft & {
  id: string;
  arch: boolean;
  zone?: string;
  version: number;
  range: number;
  due: number | null;
  last?: number;
  count?: number;
  error?: string;
  errorRun?: string;
};
export type Entry = {
  key: string;
  s: 0 | 1;
  code: string;
  title: string;
  repo: string;
  who: string;
  url: string;
  updated: string;
  status: string;
  sha?: string;
  draft?: boolean;
  // 同一 MR 也可能命中项目或群组，保留审核来源才能准确标记新增审核。
  reviewRequested?: boolean;
  assigned?: boolean;
  // 首次读到范围标识时只补基准，避免升级集中误报。
  matches?: string[];
  discovered?: number;
  reviewSince?: number;
  productId?: string;
  deadline?: string;
  from?: string;
  to?: string;
  priority?: string;
  story?: string;
  activations?: number;
};
export type Change = Entry & {
  identity?: string;
  id: string;
  task: string;
  run: string;
  time: number;
  type: string;
  read: boolean;
};
export type PendingItem = Pick<
  Entry,
  "key" | "s" | "code" | "title" | "repo" | "status"
> &
  Partial<Omit<Entry, "url">> & {
    task: string;
    identity: string;
    sources: string[];
    account: string;
    follow?: Follow;
  };
export type Origin = "手动" | "定时" | "补查" | "重试" | "事件" | "Cron" | "AI";
export type Run = {
  id: string;
  task: string;
  name: string;
  s: 0 | 1;
  version: number;
  range: number;
  scope: string;
  way: Origin;
  time: number;
  plan?: number;
  started?: number;
  end?: number;
  retry?: string;
  result: "排队中" | "执行中" | "成功" | "失败" | "已跳过" | "已中断";
  note: string;
  pages: number;
  tries: number;
  n: number;
  count?: number;
  delivery?:
    | "待投递"
    | "已提交"
    | "投递失败"
    | "静音"
    | "已合并"
    | "待汇总"
    | "结果未知";
  summary?: string;
};
export const preferences = z.object({
  ...desktopPreferences,
  chatAppearance: chatAppearance.optional(),
  // 工具权限按来源和工具名的摘要保存，更新版本后仍保留用户的禁用决定。
  codexToolRules: z
    .record(
      z.string().regex(/^[a-f0-9]{64}$/),
      z.record(
        z.string().regex(/^[a-f0-9]{64}$/),
        z.enum(["deny", "ask", "default"]),
      ),
    )
    .optional(),
  // 单个来源可额外限制为只读。开启来源不授予免确认权限。
  codexReadOnly: z
    .record(z.string().regex(/^[a-f0-9]{64}$/), z.boolean())
    .optional(),
  // 仅存本机目录的不透明标识和 Orbit 偏好，不复制服务地址或凭据。
  codexItems: z
    .record(
      z.string().regex(/^[a-f0-9]{64}$/),
      z.enum(["on", "off", "removed"]),
    )
    .optional(),
  mode: z.number().int().min(0).max(2),
  pause: z.boolean(),
  alerts: z.boolean(),
  auto: z.boolean(),
  hint: z.boolean(),
});
export type Prefs = z.infer<typeof preferences>;
export const prefs: Prefs = {
  mode: 0,
  pause: false,
  alerts: true,
  auto: false,
  hint: false,
};
// 本机 DWS 的组织与用户共同标识一个登录槽，禁止多账号选择符。
export const dwsProfile = z
  .string()
  .max(512)
  .regex(/^[^,:\s\x00-\x1f]+:[^,:\s\x00-\x1f]+$/);
export type DwsAccount = { profile: string; org: string; user: string };
/** 按本机账号保存接收范围，系统提醒独立于工作台是否展示。 */
export const dwsOptions = z
  .object({
    direct: z.boolean(),
    mention: z.boolean(),
    notify: z.boolean(),
  })
  .strict();
export type DwsOptions = z.infer<typeof dwsOptions>;
// 按绑定实例隔离授权，换绑后不能沿用上个私聊的转发范围。
export const relayOptions = z
  .object({
    bot: id,
    direct: z.boolean(),
    mention: z.boolean(),
    reply: z.boolean(),
  })
  .strict();
export type RelayOptions = z.infer<typeof relayOptions>;
export const botToken = z
  .string()
  .trim()
  .regex(/^[1-9]\d{4,19}:[A-Za-z0-9_-]{30,100}$/);
// 开启和直接切换均只允许普通文本对话，不能通过私聊开启计划模式或指定推理强度。
const telegramChoice = chatChoice.refine(
  (c) => c.mode === "chat" && c.effort === "auto",
);
export type TelegramState = {
  id: string;
  // 本机服务名称独立于 Telegram 返回的用户名，未设置时沿用默认显示。
  name?: string;
  botId?: number;
  chatEnabled?: boolean;
  username?: string;
  owner?: number;
  status: "连接中" | "在线" | "重连中" | "已停止";
  error?: string;
  deliveryError?: string;
};
/** 手动历史查询只在本次监听里显示结果，日常未读游标与回执另行维护。 */
export type DwsHistory = {
  start:number; end:number; added:number;
  state:"补查中"|"已查完"|"存在缺口"|"待授权"|"暂时失败";
  reason?:string;
};
export type DwsMessage = {
  // 展示名称与临时预览一起释放，不把原始会话标识交给页面。
  conversationLabel?:string;
  truncated?:boolean;
  nonText?:boolean;
  historical?:boolean;
  unverified?:boolean;
  id: string;
  authId: string;
  kind: "direct" | "mention";
  sender: string;
  source: string;
  time: number;
  preview: string;
  read: boolean;
};
export type DwsStatus = "连接中" | "监听中" | "等待重连" | "连接失败";
/** DWS 持有令牌，应用只保存身份引用和上一次本地检查结果。 */
export type DwsAuth = DwsAccount & {
  inbox?: DwsOptions;
  relays?: RelayOptions[];
  id: string;
  name: string;
  tested: number;
  expires: number;
  refreshUntil: number;
  authenticated: boolean;
  refreshable: boolean;
  // CLI 仍报告可续期但本次检查未取得有效令牌时，保留失败结论直至再次检查。
  renewalFailed?: boolean;
};
/** 访问令牌过期但仍可续期时，不能把本地登录态当成有效访问权限。 */
export function dwsState(a: DwsAuth, now = Date.now()) {
  if (a.renewalFailed) return "需重新登录";
  if (a.authenticated && a.expires > now) return "已认证";
  if (a.refreshable && a.refreshUntil > now) return "待续期";
  return "需重新登录";
}
/** 主进程只在内存中保留近期操作摘要。跳转时由页面重新检查目标是否存在。 */
export type RecentAction = {
  op: Request["op"];
  key: string;
  time: number;
  title: string;
  target:
    | "build"
    | "task"
    | "tasks"
    | "log"
    | "service"
    | "messages"
    | "settings"
    | "pending"
    | "change"
    | "flow"
    | "plan"
    | "agent"
    | "skill"
    | "recipe";
  id?: string;
  outcome: "完成" | "已提交" | "失败";
};
export type Snapshot = {
  codexAccounts?: import("./codex/codex-accounts").CodexAccount[];
  buildPresets: BuildPreset[];
  buildMappings?: EnvironmentMapping[];
  buildFavorites: BuildTarget[];
  builds: BuildRun[];
  // 供需求和跟进详情定位，构建历史和参数保留窗口仍按原规则计算。
  followedBuilds?: BuildRun[];
  daily?: import("./workspace/actions").ActionHome;
  flowHome?: {
    total: number;
    waiting: number;
    nodes: number;
    rows: import("./flow/flow").RunSummary[];
  };
  recent?: RecentAction[];
  telegramBots: TelegramState[];
  dwsMessages: DwsMessage[];
  dwsStatus: Record<string, DwsStatus>;
  dwsReadFailures: string[];
  dwsHistory?:Record<string,DwsHistory>;
  tasks: Task[];
  conns: Connection[];
  auths: Authentication[];
  dwsAuths: DwsAuth[];
  items: Change[];
  pendingItems: PendingItem[];
  logs: Run[];
  prefs: Prefs;
  summary?: DeskSummary;
  policy?: Policy;
  checklist?: PendingItem[];
};
export const backup = z
  .object({
    version: z.literal(1),
    connections: z.array(connection.extend({ id })).max(200),
    tasks: z.array(draft).max(2000),
    alerts: z.boolean(),
  })
  .superRefine(({ connections, tasks }, ctx) => {
    // 文件中的编号只在本次备份内有效，禁止借用目标机器上的同名连接或凭据。
    const providersById = new Map<string, Connection["s"]>();
    for (const c of connections) {
      if (providersById.has(c.id)) {
        ctx.addIssue({ code: "custom", message: "备份中的连接编号重复" });
        return;
      }
      providersById.set(c.id, c.s);
    }
    for (const task of tasks) {
      if (task.conn && providersById.get(task.conn) !== task.s) {
        ctx.addIssue({
          code: "custom",
          message: "任务引用的连接不存在或服务类型不匹配",
        });
        return;
      }
    }
  });
export type Backup = z.infer<typeof backup>;
/** 预览和提交返回同样的清单，便于提示各类冲突而不返回本机连接标识。 */
export type ImportPlan = {
  names: string[];
  skip: number;
  connections: string[];
  skippedTasks: string[];
  skippedConnections: string[];
  unbound: string[];
};
export const request = z.discriminatedUnion("op", [
  z.strictObject({op:z.literal("engineStatus")}),
  ...browserEffectsRequest.options,
  orbitMarketRequest,
  nativeProviderRequest,
  ...desktopRequests,
  ...workspaceRequests,
  ...briefRequests,
  ...assetRequests,
  ...migrationRequests,
  ...maintenanceRequests,
  ...diagnosticRequests,
  ...updateRequests,
  ...automationRequests,
  ...discussionRequests,
  ...demandRequests,
  ...developmentRequests,
  ...knowledgeRequests,
  ...capabilityRequests,
  ...reviewRequests,
  ...reviewEffects,
  gitPreparation,
  ...flowRequests,
  ...templatesRequests,
  ...deskRequests,
  ...buildRequests,
  z.strictObject({op:z.literal("standaloneChat"),action:z.enum(["read","apply","reset"])}),
  serverCommand,
  nativeMcpCommand,
  z.strictObject({op:z.literal("terminalRun"),command:z.string().trim().min(1).max(1000).regex(/^[^\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/u),repo:z.string().min(1).max(128).optional()}),
  z.strictObject({op:z.literal("replyOpen"),repo:z.string().min(1).max(128),file:z.string().min(1).max(4096)}),
  workspaceRuntime,
  hostSettingsRequest,
  hostProfileRequest,
  proxyHealthRequest,
  ...chatRequests,
  ...codexAccountRequests,
  z.strictObject({
    op: z.literal("replyBrowse"),
    external: z.literal(true).optional(),
    url: z.string().min(1).max(8192),
  }),
  z.strictObject({
    op: z.literal("replyReveal"),
    repo: z.string().min(1).max(128),
    file: z.string().min(1).max(4096),
  }),
  z.strictObject({
    op: z.literal("replySave"),
    format: z.enum(["txt", "csv", "png"]),
    open: z.literal(true).optional(),
    content: z.string().min(1).max(16 * 1024 * 1024),
  }).refine(cmd => !cmd.open || cmd.format === "png"),
  z.object({ op: z.literal("state") }),
  z.object({ op: z.literal("save"), id: id.optional(), data: draft }),
  z.object({ op: z.literal("archive"), id, value: z.boolean() }),
  z.object({ op: z.literal("run"), id, retry: id.optional() }),
  z.object({ op: z.literal("all") }),
  z.object({ op: z.literal("read"), id: id.optional(), value: z.boolean() }),
  z.object({ op: z.literal("list"), id }),
  z.object({ op: z.literal("test"), id }),
  z.object({ op: z.literal("remove"), id }),
  z.object({ op: z.literal("pref"), data: preferences.partial() }),
  z.object({
    op: z.literal("authenticate"),
    data: serviceCredential,
    save: z.boolean(),
  }),
  z.object({ op: z.literal("telegramPrepare"), token: botToken }).strict(),
  z
    .object({
      op: z.literal("telegramBind"),
      token: botToken,
      code: z.string().regex(/^[0-9a-f]{16}$/),
      name: name.optional(),
    })
    .strict(),
  // 只有显式传入 null 才清除自定义名称，避免缺少字段时误清空。
  z
    .object({ op: z.literal("telegramRename"), id, name: name.nullable() })
    .strict(),
  z.object({ op: z.literal("telegramRemove"), id }).strict(),
  z.strictObject({
    op: z.literal("telegramChat"),
    id,
    choice: telegramChoice.nullable(),
  }),
  z.strictObject({ op: z.literal("telegramChatChoice"), id }),
  z.strictObject({
    op: z.literal("telegramSwitchModel"),
    id,
    choice: telegramChoice,
  }),
  z.object({ op: z.literal("telegramTest"), id }).strict(),
  z.object({ op: z.literal("telegramRoute"), id, data: relayOptions }).strict(),
  z.object({ op: z.literal("dwsAccounts") }).strict(),
  z
    .object({
      op: z.literal("addService"),
      data: credential.omit({ id: true }).strict(),
    })
    .strict(),
  z.object({ op: z.literal("dwsOptions"), id, data: dwsOptions }).strict(),
  z
    .object({
      op: z.literal("readDws"),
      id: id.optional(),
      ids: z.array(id).max(100).optional(),
    })
    .strict(),
  z.strictObject({op:z.literal("dwsHistory"),id,end:z.int().positive().optional()}),
  z.object({ op: z.literal("dwsNoticeTest") }).strict(),
  z.object({ op: z.literal("bindDws"), profile: dwsProfile, name }).strict(),
  z.object({ op: z.literal("testDws"), id }).strict(),
  z.object({ op: z.literal("testAuth"), id }),
  z.object({ op: z.literal("removeAuth"), id }),
  z.object({ op: z.literal("connect"), data: binding }),
  z.object({ op: z.literal("preview"), data: draft }),
  z.object({ op: z.literal("export") }),
  z.object({ op: z.literal("import"), data: backup, commit: z.boolean() }),
  z.object({ op: z.literal("retryNotice"), id }),
  z.object({
    op: z.literal("open"),
    id,
    key: z.string().max(200),
    change: z.boolean(),
  }),
  z.strictObject({ op: z.literal("scheduleMenu") }),
  z.object({ op: z.literal("tray") }),
  z.strictObject({ op: z.literal("localFonts"), styles: z.literal(true).optional() }),
  z.object({ op: z.literal("permission") }),
]);
export type Request = z.infer<typeof request>;
export type Replies = DesktopReplies &
  BrowserEffectsReplies &
  {orbitMarket:MarketView} &
  {nativeProvider:NativeProviderView} &
  AssetReplies &
  UpdateReplies &
  DiagnosticReplies &
  MaintenanceReplies &
  MigrationReplies &
  TemplatesReplies &
  DiscussionReplies &
  DemandReplies &
  DevelopmentReplies &
  KnowledgeReplies &
  CapabilityReplies &
  ReviewReplies &
  ReviewEffectReplies &
  {gitPreparation:GitPreparationView} &
  FlowReplies &
  AutomationReplies &
  BriefReplies &
  WorkspaceReplies &
  BuildReplies &
  ChatReplies &
  CodexAccountReplies &
  DeskReplies & {
    standaloneChat:string;
    localMcp:ServerResult;
    nativeMcp: NativeMcpResult;
    workspaceRuntime:RuntimeResult;
    hostSettings:HostOverview;
    hostProfile:HostProfile;
    replySave: boolean;
    terminalRun:string;
    replyOpen:{text?:string};
    replyBrowse: boolean;
    modelProxyHealth:ProxyReading[];
    engineStatus:import("./settings/engine-host").EngineStatus;
    state: Snapshot;
    save: string;
    run: string;
    all: number;
    list: Entry[];
    test: string;
    authenticate: Authentication;
    addService: Connection;
    dwsNoticeTest: string;
    telegramPrepare: { username: string; code: string };
    telegramBind: { id: string };
    telegramChatChoice: ChatChoice | null;
    dwsHistory: DwsHistory;
    dwsAccounts: DwsAccount[];
    bindDws: DwsAuth;
    testDws: DwsAuth;
    testAuth: string;
    connect: Connection;
    preview: Entry[];
    export: Backup;
    import: ImportPlan;
    localFonts: LocalFont[];
    permission: {
      system: boolean;
      permission: string;
      encrypted: boolean;
      boot: boolean;
    };
  };
export type Result<T extends Request> = T["op"] extends keyof Replies
  ? Replies[T["op"]]
  : void;
export interface Bridge {
  call<T extends Request>(cmd: T): Promise<Result<T>>;
  listen(
    cb: (event: {
      kind: "updateStatus" | "engineHealth" | "tone" | "refresh" | "navigate" | "offline" | "online" | "chat" | "chatProgress" | "hook";
      id?: string;
    }) => void,
  ): () => void;
}
declare global {
  interface Window {
    hub: Bridge;
  }
}
/** 生成本地时间短标签。 */
export function clock(ts: number) {
  return new Date(ts).toTimeString().slice(0, 5);
}
/** 同一格式用于下次预览、运行列表及错误恢复时间。 */
export function label(ts?: number | null, now = Date.now()) {
  if (!ts) return "—";
  const d = new Date(ts);
  return (
    (d.toDateString() === new Date(now).toDateString()
      ? ""
      : d.getMonth() + 1 + "/" + d.getDate() + " ") + clock(ts)
  );
}
/** 时间选择器的值映射到当天分钟数。 */
function minutes(t: string) {
  return +t.slice(0, 2) * 60 + +t.slice(-2);
}
/** 本机时区，工作时段左闭右开。定点任务允许在同一天补跑。 */
export function allowed(d: Draft, ts: number) {
  const t = new Date(ts);
  if (d.freq === 3 || !d.on) return false;
  if (d.freq === 1) return true;
  if (!d.days.includes((t.getDay() + 6) % 7)) return false;
  return (
    d.freq === 2 || d.slots.some(([a, b]) => a <= clock(ts) && clock(ts) < b)
  );
}
/** 定点计划用 Croner 计算；间隔计划每天以各时段起点重新对齐。 */
export function next(d: Draft, after = Date.now()): number | null {
  if (!d.on || d.freq === 3) return null;
  if (d.freq === 1 || d.freq === 2) {
    if (
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(d.at) ||
      (d.freq === 2 && !d.days.length)
    )
      return null;
    const days = d.freq === 1 ? "*" : d.days.map((i) => (i + 1) % 7).join(",");
    return (
      new Cron(d.at.slice(3) + " " + d.at.slice(0, 2) + " * * " + days, {
        paused: true,
      })
        .nextRun(new Date(after))
        ?.getTime() ?? null
    );
  }
  if (!Number.isInteger(d.gap) || d.gap < 1) return null;
  for (let i = 0; i <= 7; i++) {
    const date = new Date(after);
    date.setDate(date.getDate() + i);
    if (!d.days.includes((date.getDay() + 6) % 7)) continue;
    const start = i ? 0 : date.getHours() * 60 + date.getMinutes() + 1;
    let earliest = Infinity;
    for (const [a, b] of d.slots) {
      const m =
        minutes(a) +
        Math.max(0, Math.ceil((start - minutes(a)) / d.gap)) * d.gap;
      if (m >= minutes(b)) continue;
      const when = new Date(date);
      when.setHours(0, m, 0, 0);
      if (when.getTime() > after && allowed(d, when.getTime()))
        earliest = Math.min(earliest, when.getTime());
    }
    if (Number.isFinite(earliest)) return earliest;
  }
  return null;
}
/** 只有身份或过滤范围变化时需要重建比较基准。 */
export function rangeKey(d: Draft) {
  return JSON.stringify([
    d.s,
    d.conn,
    d.s ? [d.scope, d.target] : gitQueries(d),
    d.s ? d.status : "",
    d.s ? d.priority : "",
  ]);
}
/** 计划单独比较，改通知偏好不影响错过的执行。 */
export function planKey(d: Draft) {
  return JSON.stringify([d.on, d.freq, d.days, d.at, d.slots, d.gap]);
}
/** 跨层只传递已知业务错误，原始异常中可能包含密钥和请求 URL。 */
export class Problem extends Error {}
/** 删去未知错误细节，避免写入日志。 */
export function message(e: unknown) {
  return e instanceof Problem
    ? e.message
    : e instanceof z.ZodError
      ? "参数无效，请核对名称、服务地址和执行计划"
      : "操作失败，请检查本地存储及引擎状态";
}
