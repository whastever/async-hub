import {usageRequests,type UsageReplies} from "./request-usage";
export * from "./request-usage";
export * from "./materials";
import {handoffRequests} from "./handoff";
export * from "./handoff";
import {sourceRequests,type SourceReplies} from "../development/project-source";
export * from "../development/project-source";
import { memoryPolicy } from "../settings/host-effects";
import { z } from "zod";
import { fileRef } from "../development/file-ref";
import {dataRequests,type DataReplies} from "../data/data-effects";
export * from "../data/data-effects";

const id = z.uuid();
const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x1f\x7f]+$/);
export const modelId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\s\x00-\x1f\x7f]+$/);
export const chatProtocols = {
  chat: "OpenAI · Chat Completions",
  responses: "OpenAI · Responses",
  messages: "Anthropic · Messages",
};
const protocol = z.enum(["chat", "responses", "messages"]);
// 本机连接仅用于标识会话接收方，不能被解析为 HTTP 地址或可执行文件路径。
export const codexHost = "codex://local";
const auth = z.enum(["bearer", "x-api-key", "none"]);
// 目录只能追加在已确认的 API 根地址下，拒绝绝对地址、转义和上级路径。
export const catalogPath = z
  .string()
  .trim()
  .max(256)
  .regex(/^\/(?:[\w~-][\w.~-]*\/)*[\w~-][\w.~-]*\/?$/);
const price = z.number().finite().nonnegative();
const modelOption = z.strictObject({
  id: modelId,
  name: name.optional(),
  disabled: z.boolean().optional(),
  useProxy: z.boolean().optional(),
  protocol: protocol.optional(),
  auth: auth.optional(),
  inputPrice: price.optional(),
  outputPrice: price.optional(),
});
export type ModelOption = z.infer<typeof modelOption>;
export type ModelPrice = Required<
  Pick<ModelOption, "id" | "inputPrice" | "outputPrice">
>;
/** 模型网关和价格源允许任意 HTTP(S) 站点，独立于内置连接器的内网限制。 */
export const modelHost = z
  .string()
  .trim()
  .max(512)
  .transform((raw, ctx) => {
    try {
      if (!/^https?:\/\/[^/]/i.test(raw) || /[?#\\\s\x00-\x1f\x7f]/.test(raw))
        throw Error();
      const u = new URL(raw);
      if (u.username || u.password) throw Error();
      // 保持原有本机地址的规范形式，避免旧密钥绑定和历史会话失效。
      if (u.hostname === "localhost" && u.protocol === "http:")
        u.hostname = "127.0.0.1";
      return u.origin + u.pathname.replace(/\/+$/, "");
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "请填写 HTTP 或 HTTPS 地址，不含账号、参数和锚点",
      });
      return z.NEVER;
    }
  });
const destination = {
  // 显式认证只引用认证管理的编号，旧版本地供应商没有此字段。
  codexAuthId: id.optional(),
  host: z.union([z.literal(codexHost), modelHost]),
  protocol: z.enum([...protocol.options, "codex"]),
};
/** 本地入口与普通供应商双向隔离，禁止把外部地址交给 Codex 或向网关转交本机身份。 */
function validDestination(data: { host: string; protocol: string; codexAuthId?: string }) {
  return (data.protocol === "codex") === (data.host === codexHost) &&
    (data.protocol === "codex" || !data.codexAuthId);
}
/** 在确认框和配置页明确标出云端接收方，避免将本机调用误认为离线推理。 */
export function modelDestination(host: string) {
  return host === codexHost ? "本地 Codex · ChatGPT" : host;
}
// 只保存不含认证、路径及参数的 HTTP 代理。空串清除本机设置。
export const modelProxyAddress = z.string().trim().max(512).transform((value, ctx) => {
  if (!value) return "";
  const raw = /^http:\/\//i.test(value) ? value : "http://" + value;
  if (/^http:\/\/(?:[a-z0-9._-]+|\[[a-f0-9:]+\]):[0-9]{1,5}\/?$/i.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.port !== "0") return url.origin + (url.port ? "" : ":80");
    } catch {
      // 无效端口、IPv4 或 IPv6 地址使用同一提示。
    }
  }
  ctx.addIssue({ code: "custom", message: "请填写 HTTP 代理地址和端口，不含账号、路径或参数" });
  return z.NEVER;
});

/** 供应商默认走模型代理，单个模型可以退出。旧记录无需写回默认值。 */
export function usesModelProxy(provider: {useProxy?: boolean; modelOptions?: ModelOption[]}, model?: string) {
  return provider.useProxy !== false && (!model || provider.modelOptions?.find(o => o.id === model)?.useProxy !== false);
}

const access = z
  .strictObject({
    id: id.optional(),
    ...destination,
    useProxy: z.boolean().optional(),
    catalogPath: catalogPath.optional(),
    // 省略保留同一端点的旧凭据，空串明确清除凭据。
    token: z
      .string()
      .trim()
      .regex(/^[!-~]{0,4096}$/)
      .optional(),
  })
  .refine(validDestination)
  .refine(
    (a) =>
      a.protocol !== "codex" ||
      (a.token === undefined && a.catalogPath === undefined),
  );
// 目录和提交共用标识格式，允许 CLI 增加新档位，发送前再按模型验证归属。
export const effortId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i);
export const providerInput = access
  .safeExtend({
    name,
    enabled: z.boolean(),
    allowProjects: z.boolean().optional(),
    // 省略表示跟随本机 Codex，供应商偏好不写回用户的 config.toml。
    codexEffort: effortId.refine((v) => v !== "auto").optional(),
    icon: z
      .string()
      .max(32768)
      .regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/)
      .optional(),
    pricingUrl: modelHost.optional(),
    // 保留原模型编号列表和顺序，旧供应商没有覆盖项时继续使用原协议及默认认证。
    modelOptions: z.array(modelOption).max(500).optional(),
    models: z
      .array(modelId)
      .min(1)
      .max(500)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .refine((p) => p.protocol === "codex" || p.codexEffort === undefined)
  .refine(({ protocol, pricingUrl, models, modelOptions = [] }) => {
    if (
      protocol === "codex" &&
      (pricingUrl ||
        modelOptions.some(
          (o) =>
            o.protocol ||
            o.auth ||
            o.inputPrice !== undefined ||
            o.outputPrice !== undefined,
        ))
    )
      return false;
    const ids = new Set(models);
    return modelOptions.every((o) => ids.delete(o.id));
  });
export type ModelAccess = z.infer<typeof access>;
export type ProviderInput = z.infer<typeof providerInput>;
export type ModelProvider = Omit<ProviderInput, "id" | "token"> & {
  /** 展示时按认证编号解析，修改备注不会改变模型接收方。 */
  codexAuthName?: string;
  id: string;
  hasKey: boolean;
  preferred?: string;
};
/** 列表、默认模型和引擎共用启停规则。供应商开关不改变逐模型的选择。 */
export function enabledModels(
  provider: Pick<ProviderInput, "models" | "modelOptions">,
) {
  const disabled = new Set(
    provider.modelOptions?.filter((o) => o.disabled).map((o) => o.id),
  );
  return provider.models.filter((id) => !disabled.has(id));
}
/** 协议和认证按模型解析。默认认证随最终协议调整，模型不能指定新的请求地址。 */
export function modelRoute(
  provider: Pick<ProviderInput, "protocol" | "modelOptions">,
  id: string,
) {
  const option = provider.modelOptions?.find((o) => o.id === id);
  if (provider.protocol === "codex")
    return {
      protocol: "codex" as const,
      auth: "none" as const,
      name: option?.name ?? id,
    };
  const protocol = option?.protocol ?? provider.protocol;
  const auth =
    option?.auth ?? (protocol === "messages" ? "x-api-key" : "bearer");
  return { protocol, auth, name: option?.name ?? id };
}
// HTTP 兼容接口保留原有范围。本机 Codex 的可用值由当前模型目录决定。
export const httpEfforts = {
  auto: "自动",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
};
// 仅供供应商偏好和中文显示使用，对话可选项始终来自当前模型目录。
export const codexEffortLabels = new Map(
  Object.entries({
    none: "无",
    minimal: "最低",
    ...httpEfforts,
    persistent: "持续",
    max: "Max",
    ultra: "Ultra",
  }),
);
export type CodexModel = {
  /** 仅在调用方请求能力时投影当前握手，不传登录目录或账号标识。 */
  runtime?: {
    version?: string;
    managed: boolean;
    identified: boolean;
    projectReady: boolean;
    image?: boolean;
  };
  model: string;
  efforts: string[];
  defaultEffort?: string;
  // 只暴露当前目录明确支持的 Fast 标识，旧客户端没有此项。
  fastTier?: "priority" | "fast";
  // 仅供面板显示登录目录的默认速率，未手动选择时不随请求发送。
  defaultSpeed?: "standard" | "fast";
};
// 本机技能按目录标识绑定，窗口不能提供文件路径。
export const codexSkillRef = z.strictObject({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  name: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\s$\/\\\x00-\x1f]+$/u),
});
export type CodexSkill = z.infer<typeof codexSkillRef> & {
  description: string;
  scope: string;
};
export type CodexEntry = {
  key: string;
  kind: "插件" | "技能" | "应用" | "MCP";
  name: string;
  description: string;
  source: string;
  available: boolean;
  parent?: string;
};
export type CodexPolicy = Record<string, "on" | "off" | "removed">;

/** 本机停用优先于 Orbit 偏好，应用与 MCP 的调用入口需要用户主动添加。 */
export function codexEnabled(entry: CodexEntry, policy: CodexPolicy = {}) {
  return (
    entry.available &&
    (!entry.parent || !["off", "removed"].includes(policy[entry.parent])) &&
    (policy[entry.key]
      ? policy[entry.key] === "on"
      : entry.kind === "插件" || entry.kind === "技能")
  );
}
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const codexToolRef = z.strictObject({
  source: digest,
  key: digest,
  name: z.string().min(1),
  label: z.string().min(1),
});
export type CodexToolRef = z.infer<typeof codexToolRef>;
export type CodexTool = CodexToolRef & {
  ruleKey: string;
  description: string;
  schema: string;
  readOnly: boolean;
  reusable: boolean;
};
export type ToolReview = {
  nonce: string;
  turnId: string;
  tool: CodexToolRef;
  arguments: string;
  readOnly: boolean;
  reusable: boolean;
};
export type CodexMode = { name: string; mode: string };

/** 只保留正文中独立出现的技能引用，编辑或删除标记后不再调用。 */
export function mentionsSkill(text: string, name: string) {
  return text.split(/\s+/u).includes("$" + name);
}
export const chatChoice = z
  .strictObject({
    providerId: id,
    model: modelId,
    mode: z.enum(["chat", "plan"]),
    effort: effortId,
    // 发送时核对用户看到的实际目标，防止旧选择静默改投新地址。
    ...destination,
  })
  .refine(validDestination)
  .refine(
    (c) => c.protocol === "codex" || Object.hasOwn(httpEfforts, c.effort),
  );
// 只有桌面对话可以逐轮选速。省略时沿用原生线程配置，不改变后台任务契约。
export const desktopChatChoice = chatChoice.safeExtend({
  speed: z.enum(["standard", "fast"]).optional(),
}).refine(c => c.speed === undefined || c.protocol === "codex");
export type ChatChoice = z.infer<typeof desktopChatChoice>;
/** 同名模型可能位于不同账号或网关。接收方变化时须再次确认携带上下文。 */
export function sameDestination(a: ChatChoice, b: ChatChoice) {
  return (
    a.codexAuthId === b.codexAuthId &&
    a.providerId === b.providerId &&
    a.host === b.host &&
    a.protocol === b.protocol
  );
}
/** 只有相同接收方和授权范围内的 Codex 能优先沿用原生线程切换模型。 */
export function requiresHandoff(previous:ChatChoice,next:ChatChoice) {
  return !sameDestination(previous,next) || previous.protocol!=="codex"&&previous.model!==next.model;
}
// HTTP 兼容接口直接内嵌材料。技能说明与业务资料各自沿用原有读取预算。
export const attachmentLimit = 5 * 1024 * 1024;
export const httpAttachmentCount = 8;
// 本机快照仍须整轮跨进程传输并写入 SQLite，沿用本机备份的单包内存预算。
export const snapshotBytes = 64 * 1024 * 1024;
export const snapshotExceeded = "本轮附件编码后合计超过 64 MiB，请拆分发送";
// 使用来源标识重新解析内容，复制显示名称无法授权读取。文件片段沿用知识目录的校验规则。
const mentionSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("对话"), thread: id, turn: id }),
  z.strictObject({ kind: z.literal("知识"), ref: fileRef }),
  z.strictObject({ kind: z.literal("记忆"), id }),
  z.strictObject({ kind: z.literal("项目指令"), id }),
  z.strictObject({ kind: z.literal("画布"), id }),
  z.strictObject({ kind: z.literal("子任务"), id, node: id }),
  z.strictObject({ kind: z.literal("需求"), id }),
  z.strictObject({
    kind: z.literal("任务"),
    id,
    task: z.string().min(1).max(80),
  }),
  z.strictObject({ kind: z.literal("Bug"), key: digest }),
]);
export const mentionCategories=["对话","画布","任务","Bug","需求","知识","记忆","项目指令"] as const;
export type MentionCategory=typeof mentionCategories[number];
export type MentionSource = z.infer<typeof mentionSource>;
export type MentionHit = { source: MentionSource; title: string; hint: string };
const mention = z.strictObject({
  source: mentionSource,
  version: digest,
  start: z.int().nonnegative(),
  end: z.int().positive(),
});
const file = z
  .strictObject({
    name: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^/\\\x00-\x1f]+$/),
    type: z.enum([
      "text",
      "file",
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/gif",
    ]),
    // 通用文件使用选中时的字节副本，既不接受路径也不持有原文件的持续访问权。
    data: z.string().max(snapshotBytes),
    mention: mention.optional(),
    // 已确认的项目文件只保留绑定编号和副本，随本轮引用校验所属项目。
    folderId: id.optional(),
    // 从直接开发的真实树选择的片段只能交给当时的权限段，不能随换树或撤权转交。
    sourceSegment: id.optional(),
    // 独立标签与旧版正文引用共用本轮序号。旧版必须继续校验原标记。
    chip: z.literal(true).optional(),
    slot: z.int().positive().optional(),
  })
  .refine((f)=>!f.sourceSegment||!!f.folderId&&f.type==="text")
  .refine((f) => !f.folderId || (!!f.slot && !f.mention))
  .refine((f) => !f.chip || !!f.slot)
  .refine((f) =>
    f.type === "text"
      ? !!f.data && !f.data.includes("\0")
      : !f.mention &&
        ((f.type === "file" && !f.data) ||
          (f.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(f.data))),
  );
export type ChatFile = z.infer<typeof file>;
/** 文字按 UTF-8 计量，位图与通用文件在本机存储的是 Base64。 */
export function snapshotSize(file: ChatFile) {
  return file.type === "text"
    ? new TextEncoder().encode(file.data).length
    : file.data.length;
}
/** 让草稿、切换接收方和引擎在交付前采用相同的附件规则。 */
export function attachmentIssue(files: ChatFile[], local: boolean) {
  if (local)
    return files.reduce((n, f) => n + snapshotSize(f), 0) > snapshotBytes
      ? snapshotExceeded
      : undefined;
  if (files.some((f) => f.type === "file"))
    return "当前接口仅支持文本和常用图片，请切换到本地 Codex 或移除文件";
  if (
    files.length > httpAttachmentCount ||
    files.reduce((n, f) => n + f.data.length, 0) > attachmentLimit
  )
    return "当前接口的附件和引用合计最多 8 项、5 MiB，请拆分发送或使用本地 Codex";
}
/** 切换供应商时避免把历史文件误发为图片，引用只在原轮可用。 */
export function incompatibleHistory(history: ChatTurn[]) {
  return history.some(
    (t) =>
      t.status === "已完成" &&
      (t.historyIncompatible || attachmentIssue(t.input.files.filter((f) => !f.slot && !f.mention), false)),
  )
    ? "历史附件超出当前接口的支持范围，请使用本地 Codex 或新建对话"
    : undefined;
}
/** 生成供模型区分资料的名称，同时兼容历史内联标记。 */
export function mentionTag(file: ChatFile) {
  return file.slot
    ? "@【" + (file.mention?.source.kind ?? "文件") + file.slot + "】"
    : "";
}
export const promptInput = z
  .strictObject({
    // 保留粘贴代码的首行缩进，空白判断不改动原始输入。
    text: z.string().max(100000),
    files: z.array(file),
    skills: z.array(codexSkillRef).optional(),
    codexMode: effortId.optional(),
    // 本轮仅使用手动输入，队列、编辑和重试保留此次选择。
    skipPreference: z.literal(true).optional(),
    memory:memoryPolicy.optional(),
    reverseQueue:z.literal(true).optional(),
    // true 兼容已有的单轮授权。额外额度只随用户本次明确提交的选择进入队列。
    continuePlan: z.union([z.literal(true), z.literal(3), z.literal(5)]).optional(),
    tool: codexToolRef.optional(),
  })
  .refine((v) => {
    const slots = v.files.flatMap((f) => f.slot ? [f.slot] : []);
    return (
      !!(v.text.trim() || v.files.length) &&
      new Set(slots).size === slots.length &&
      v.files.every((f) => !f.slot || f.chip || v.text.includes(mentionTag(f))) &&
      (!v.skills ||
        (new Set(v.skills.map((s) => s.name)).size === v.skills.length &&
          v.skills.every((s) => mentionsSkill(v.text, s.name)))) &&
      !attachmentIssue(v.files, true)
    );
  });
export type PromptInput = z.infer<typeof promptInput>;

/** 输入框和队列共用内容兼容性判断，运行状态与项目授权在引擎内另行复查。 */
export function compatibleSteer(turn: ChatTurn, choice: ChatChoice, input: PromptInput) {
  const current = turn.choice;
  return (
    choice.mode === "chat" &&
    sameDestination(current, choice) &&
    current.model === choice.model &&
    current.effort === choice.effort &&
    current.speed === choice.speed &&
    !input.files.length &&
    !input.skills?.length &&
    !input.codexMode &&
    !input.memory && !input.continuePlan && input.skipPreference === turn.input.skipPreference &&
    !input.tool &&
    turn.input.text.length + input.text.length + 2 <= 100000
  );
}
export type ChatProject = { id: string; name: string; pinned: boolean };
// 绝对路径仅在用户管理本机目录时展示，普通对话列表只返回项目摘要。
export type ChatFolder = { id: string; name: string; path: string; available: boolean };
export type FolderProject = ChatProject & { folders: ChatFolder[]; primaryFolderId: string | null };
// 指令只保存在本机项目，版本用于使旧的显式引用失效。
export type ProjectInstructions = { text: string; revision: number };
export type ChatProjectDetail = {
  project: FolderProject;
  instructions: ProjectInstructions;
  scope: string;
  knowledgeCount: number;
  memoryCount: number;
  threadCount: number;
  archivedCount: number;
  pinnedCount: number;
  archiveStamp: string;
  removeStamp: string;
};
export type ChatThreadMeta = {
  id: string;
  turns: number;
  attachments: number;
  status?: ChatTurn["status"];
  queued: number;
};
// 已发送副本仍保留。状态只描述能否在当前权限下再次选择或发送。
export type ChatResourceReference = {
  thread: string;
  title: string;
  project?: string;
  kind: string;
  name: string;
  uses: number;
  status: "可重新选择" | "发送前校验" | "需重新选择";
  reason: string;
};
export type ChatResources = {
  references: ChatResourceReference[];
  providers: { id: string; name: string; allowed: boolean; reason: string }[];
};
export type FolderHit = { ticket: string; title: string; hint: string };
/** 当前工作区的审批方式与旧副本权限独立。 */
export const directApproval = z.enum(["auto_review", "user", "full"]);
export type DirectApproval = z.infer<typeof directApproval>;
export const approvalLabels = {
  auto_review: "帮我审批",
  user: "请求批准",
  full: "完全访问权限",
} as const;
/** direct 仅标记上次工作位置与审批方式，不自动授予新窗口写权限。 */
export type ChatSnapshot = {
  worktree?: string;
  direct?: DirectApproval;
  // 缺省沿用 M1。版本号是用户可见的本地成果标识，不能用于重新授权。
  development?: { revision: number; kind: "edit" | "verify" | "review" };
  folderId: string;
  name: string;
  captured: number;
  files: number;
  excluded: number;
};
/** 工作树只通过登记编号操作。路径仅用于核对，不接受渲染层回传。 */
export type ChatWorktree = {
  id: string;
  path: string;
  base: string;
  head?: string;
  changes?: string[];
  error?: string;
};
/** 当前窗口的临时授权，草稿在第一次发送时绑定真实会话。 */
export type ChatReadAccess = ChatSnapshot & {
  /** 当前项目授权可选择跨窗口保留本地文本，随原轮次删除。 */
  keepChanges?: true;
  toolchain?: string;
  dependencies?: boolean;
  version: string;
  projectId: string;
  id?: string;
  providerId: string;
  account: string;
  path: string;
  segment: string;
};
/** 差异只投影已保存的文件，序号仅在同一份审阅清单中有效。 */
export type DevelopmentChange = {
  index: number;
  path: string;
  kind: "新增" | "修改" | "删除";
  state: "待审阅" | "已一致" | "冲突" | "待核实";
  // 只有两端内容相同且唯一时才提示可能改名，保留各自的原件核对结果。
  peer?: number;
  blocked?: string;
  issue?: string;
};
export type DevelopmentFile = {
  size: number;
  text?: string;
  reason?: string;
};
/** 本机中断摘要不携带正文、账号、授权或私有日志位置。 */
export type RecoveryView = {
  batch: string;
  root?: string;
  count: number;
  revision?: number;
  status: "待恢复" | "待清理" | "待核实" | "保留临时文件";
  note?: string;
  items?: {path: string; state: string}[];
};
export type DevelopmentList = {
  kind: "list";
  scan: string;
  checked: number;
  changes: DevelopmentChange[];
  writable?: boolean;
  interrupted?: boolean;
  recovery?: {
    batch: string;
    finish?: "continue" | "restore";
    localOnly?: boolean;
    items: { path: string; state: "未写入" | "已准备" | "已写入" | "外部变更" | "待核实" }[];
  };
};
export type DevelopmentDetail = {
  kind: "detail";
  baseline?: DevelopmentFile;
  original?: DevelopmentFile;
  saved?: DevelopmentFile;
  issue?: string;
};
export type ChatThread = {
  // 仅用于导入历史的归类和来源展示，不含凭据、会话恢复标识或授权。
  origin?: {
    source: string;
    project?: string;
    scheduled?: boolean;
    // 按导入档案隔离的本机摘要，仅供归档筛选和关联，不携带外部身份、任务编号或凭据。
    sourceKey?: string;
    taskKey?: string;
    agentKey?: string;
    agentParent?: string;
  };
  // 用户主动选普通对话后，后续发送不再自动切入当前工作区。
  plainChat?: true;
  segment?: string;
  snapshot?: ChatSnapshot;
  id: string;
  title: string;
  projectId?: string | null;
  pinned: boolean;
  archived: boolean;
  // 独立记录本次创建或分支的时刻，旧记录缺失时不按归档或更新时间推算。
  createdAt?: number;
  // 旧记录没有归档时间，筛选时回退到最后更新。
  archivedAt?: number;
  updated: number;
  parentId?: string;
  choice: ChatChoice;
};
/** 仅保留本轮观测值。缺失用量、请求次数或工具起止时间时不推算。 */
export type ChatStats = {
  inputTokens?: number;
  outputTokens?: number;
  // 最后一次请求的上下文快照，与本轮所有请求的累计用量分开。
  contextTokens?: number;
  contextWindow?: number;
  requests?: number;
  // Codex 首段公开消息可以是进度说明，也可以直接是正文。
  firstMessageMs?: number;
  firstTextMs?: number;
  // 新轮次按实际阶段边界计时。旧记录和未进入的阶段保持缺失。
  connectionMs?: number;
  contextPrepMs?: number;
  toolCalls: number;
  toolMs?: number;
};

// 引擎保存可供旧版本读取的单行文案，界面复用同一套状态词。
export const operationLabels = {
  search: { title: "网页搜索", running: "正在搜索网页", done: "已搜索网页", failed: "网页搜索失败" },
  command: { title: "命令执行", running: "正在运行", done: "已运行", failed: "运行失败" },
  read: { title: "读取文件", running: "正在读取文件", done: "已读取文件", failed: "读取文件失败" },
  fileSearch: { title: "文件搜索", running: "正在搜索文件", done: "已搜索文件", failed: "搜索文件失败" },
  view: { title: "查看图像", running: "正在查看图像", done: "已查看图像", failed: "查看图像失败" },
  draw: { title: "生成图片", running: "正在生成图片", done: "已生成图片", failed: "生成图片失败" },
  edit: { title: "修改文件", running: "正在修改文件", done: "已修改文件", failed: "修改文件失败" },
  code: { title: "代码执行", running: "正在执行代码", done: "已执行代码", failed: "执行代码失败" },
  tool: { title: "工具调用", running: "正在调用工具", done: "已调用工具", failed: "调用工具失败" },
};

/** 只标记服务实际返回的事件。公开说明不计入工具调用次数。 */
export type ChatOperation = {
  // 与本次操作绑定的脱敏详情，折叠时只显示易读的错误说明。
  error?: string;
  kind: keyof typeof operationLabels | "note";
  // 命令解析出的子操作只参与分组摘要，不重复计入工具调用。
  actions?: { read: number; search: number; other: number };
  // 仅指向本轮上传的图片副本，不能用服务端路径加载预览。
  imageIndex?: number;
  // 指向当前轮的过程图片，与用户附件、模型成图区分存放。
  previewIndexes?: number[];
  state: "running" | "done" | "failed";
};

/** 仅保留可公开的审批结果。RPC 标识、目录和参数不进入历史。 */
export type NativeDecision = {
  time: number;
  kind: "命令提权" | "网络访问" | "文件写入" | "附加权限";
  decision:
    | "已允许本次"
    | "已允许本轮"
    | "自动批准"
    | "自动拒绝"
    | "评审未完成"
    | "已拦截"
    | "已拒绝"
    | "已允许本轮只读"
    | "已失效";
  resolved: boolean;
};
export type NativeReview = {
  direct?: boolean;
  nonce: string;
  turnId: string;
  files: string[];
  deadline: number;
  checking: boolean;
};
// 仅用于估计等待进度。计时来自每张图片的首次事件，非服务端的进度回执。
export type ChatImageTiming = { since: number; estimateMs: number; historical: boolean };
/** 原生请求编号、选项映射和通信通道只留在引擎。问题仅在当前轮有效。 */
export type ChatQuestion = {
  nonce: string;
  turnId: string;
  blocking: boolean;
  // 已明确提交、尚未得到本轮回执。切回会话也不能再次发送。
  sending?: boolean;
  questions: {
    header: string;
    question: string;
    options: { label: string; description: string }[];
  }[];
};
/** 只翻译明确的推荐标记，回答时仍按序号交回原文，保留命令、名称和选项正文。 */
export function questionLabel(label: string) {
  return label.replace(/\s*[(（]\s*recommended\s*[)）]/gi, "（推荐）");
}

/** 下一轮只代填选择意向。选项说明可能是模型自己的承诺，不能整段变成用户发言。 */
export function questionChoiceText(options: ChatQuestion["questions"][number]["options"], index: number) {
  const keys = options.map(o => /^([A-Z])(?=$|[\s.、。:：)）(（])/u.exec(o.label.trim())?.[1]);
  const key = keys[index];
  return key && keys.filter(k => k === key).length === 1
    ? "我选 " + key + "。"
    : "我选第 " + (index + 1) + " 项。";
}

/** 只忽略 Markdown 装饰和空白，保持姓名、数字、选项顺序和大小写原义。 */
function questionTextKey(value: string) {
  return questionLabel(value).replace(/[\\`*_\s]/g, "");
}

/** 单独的字母或序号须独立出现，不能把称呼、版本号中的字符当成已列出的选项。 */
function includesChoice(text: string, label: string) {
  const key = questionTextKey(label);
  if (!key) return false;
  if (/^[a-z0-9]$/i.test(key))
    return new RegExp("(?<![a-zA-Z0-9])" + key + "(?![a-zA-Z0-9])").test(text);
  return text.includes(key);
}

/** 正文已列出每个选项即可默认收起。复制和朗读仍应保留选项的完整说明。 */
export function listsAllChoices(reply: string, groups: ChatQuestion["questions"][]) {
  const text = questionTextKey(reply);
  return groups.every(group => group.every(q => q.options.length
    ? q.options.every(o => includesChoice(text, o.label))
    : text.includes(questionTextKey(q.question))));
}

/** 将未在正文列全的公开问题补给复制、朗读和历史重建。只读取完成轮次，绝不拼入窗口草稿。 */
export function publicChatReply(turn: Pick<ChatTurn, "status" | "reply" | "awaitingReply">) {
  const { reply, awaitingReply } = turn;
  if (turn.status !== "已完成" || !awaitingReply?.length) return reply;
  const text = questionTextKey(reply);
  const extra: string[] = [];
  const questions = awaitingReply.flat();
  for (const [i, q] of questions.entries()) {
    const title = questionTextKey(q.question);
    const options = q.options.filter(o => !includesChoice(text, o.label) ||
      (!!o.description && !text.includes(questionTextKey(o.description))));
    if (q.options.length && !options.length) continue;
    const lines: string[] = [];
    if (!title || !text.includes(title))
      lines.push((questions.length > 1 ? i + 1 + ". " : "") + q.question);
    for (const option of options)
      lines.push("- " + questionLabel(option.label) +
        (option.description ? "　" + questionLabel(option.description) : ""));
    if (lines.length) extra.push(lines.join("\n"));
  }
  return [reply, ...extra].filter(Boolean).join("\n\n");
}

/** 仅当题面、原文选项及顺序一致时复用草稿。后到的请求可能补有独立标题和选项说明。 */
export function sameQuestions(a: ChatQuestion["questions"], b: ChatQuestion["questions"]) {
  return a.length === b.length && a.every((q, i) =>
    q.question === b[i].question &&
    q.options.length === b[i].options.length &&
    q.options.every((o, j) => o.label === b[i].options[j].label),
  );
}
/** 连续的文件操作合用一行，分类只影响展示，不影响调用次数。 */
export function operationCategory(kind: ChatOperation["kind"]) {
  return kind === "read" || kind === "fileSearch" ? "command" : kind;
}

/** 仅供本轮公开过程排序和展开定位。序号不携带供应商标识，也不能作为派发凭据。 */
export type ChatActivityEntry = {
  order: number;
  section: number;
  // 同一连续操作组的首次序号。窗口淘汰首行时仍保留，不引用外部操作编号。
  group?: number;
  kind: "operation" | "message" | "summary" | "plan" | "question" | "answer" | "guide";
  step?: number;
  returned?: boolean;
};

/** 历史游标同时校验持久顺序和轮次，分支中沿用的消息 ID 不能跨会话翻页。 */
export type ChatCursor = { position: number; turn: string };
export type ChatPageInfo = { before?: ChatCursor; completed: number; sources: number };

/** 只读内容编号由引擎生成，详情接口不接受文件路径、字段名或数组位置。 */
export type ChatContentRef = {
  key: string;
  kind: "question" | "reply" | "receipt" | "process" | "image" | "preview" | "file" | "error";
  index?: number;
  bytes: number;
};

/** 轮次默认只携带数量。文件名、工作目录和前后像不进入历史、导出或重放。 */
export type TurnDiffFile={
 path:string;to?:string;kind:"修改"|"新增"|"删除"|"改名"|"待核实";
 evidence:"本轮改动"|"期间观察到"|"不完整";source:"文件事件"|"轮次摘要"|"前后对比";
 issue?:string;staged?:string;working?:string;indexChanged?:boolean;
};
export type TurnDifference=
 | {kind:"list";attempt:string;files:TurnDiffFile[];copy:boolean;kept:boolean;git:boolean}
 | {kind:"detail";before?:DevelopmentFile;after?:DevelopmentFile;issue?:string;restore?:"undo"|"redo";blocked?:string};
export type TurnChangeSummary = {
  confirmed:number; observed:number; incomplete:number; limited?:boolean; interrupted?:boolean;
};
export type ChatTurn = {
  // 只标记历史边界与已核对条数，不复制旧段身份和私聊绑定。
  handoff?:number;
  privateChannel?:true;
  changes?:TurnChangeSummary;
  /** 仅用于历史展示，重试、分支和复制前须取得所需原文。 */
  content?: ChatContentRef[];
  /** 仅对正在观看的本轮返回一次完整定稿。后续同版本页面刷新无需折叠或重传。 */
  openedKeys?: string[];
  historyIncompatible?: boolean;
  // 计划来自本轮公开通知，旧轮次可能没有步骤。
  plan?: { step: string; status: "pending" | "inProgress" | "completed" }[];
  nativeDecisions?: NativeDecision[];
  segment?: string;
  snapshot?: ChatSnapshot;
  id: string;
  time: number;
  input: PromptInput;
  choice: ChatChoice;
  providerName: string;
  reply: string;
  // 服务已结束本轮但仍有选择未决。下一轮由用户发起，不把队列或预测当作回答。
  awaitingReply?: ChatQuestion["questions"][];
  // 仅在收到本轮真实生图开始事件后标记绘制中。
  imageGeneration?: boolean;
  // 单次生图的脱敏错误独立于整轮状态，模型仍可继续回答或返回其他图片。
  imageError?: string;
  // 仅生成期间使用。按开画顺序排列，数字索引指向成图，字符串是真实预览帧，空位表示等待。
  imageSlots?: (number | string | null)[];
  // 和 imageSlots 同版本同下标，已完成的位置为空，不随对话存档。
  imageTimings?: (ChatImageTiming | null)[];
  imageRevision?: number;
  // 本轮工具返回的位图，随操作索引保存在本机，仅供回看。
  activityImages?: string[];
  // 仅对实际收到的公开事件计时，阶段和正文使用同一个时间起点。
  progress?: {
    stage: "连接服务" | "准备上下文" | "等待响应" | "推理中" | "联网搜索" | "运行命令" | "生成图片" | "生成回复";
    // 按实际顺序记录一次性步骤，旧记录缺失时不从耗时或最终状态倒推。
    completed?: ("连接服务" | "准备上下文" | "等待响应")[];
    since: number;
    reasoningMs: number;
    firstTextMs?: number;
  };
  // 仅已确认由原生线程持有的引用会在本对话中复用。
  retainedReferences?: boolean;
  generatedImages?: string[];
  // 用户可见的过程摘要和续问预测独立于回答，不随历史重放给模型。
  activity?: string[];
  // 位置与 activity 一一对应。超出显示预算的操作仅保留分类计数。
  activityEntries?: ChatActivityEntry[];
  /** 本机派发证据，只在读取需要核对的历史轮次时附加。 */
  delivery?: "未发送" | "服务拒绝" | "结果待核对" | "已送达，答复未完整";
  /** 仅在本机复核原生终态时可见，不参与历史重放或迁移。 */
  receiptReply?: string;
  omittedActivity?: { running: number; done: number; failed: number; lines: number };
  // 未标注的 Codex 增量可能随后改为公开说明。只有正式正文才自动收起过程。
  replyPhase?: "draft" | "final";
  recovering?: boolean;
  truncated?: boolean;
  // 下标对应本次快照的可见行，不保存供应商的工具标识。
  operations?: Record<number, ChatOperation>;
  // 只标记引擎实际执行的工具行，不根据模型输出的文字猜测工具状态。
  toolActivity?: number;
  // 终态记录整轮耗时，旧对话没有计时时不推算。
  elapsedMs?: number;
  stats?: ChatStats;
  prediction?: string;
  status: "生成中" | "已完成" | "已停止" | "失败";
  error?: string;
};

/** 占位和 Tab 填入必须逐字一致，拒绝多行、隐藏控制符和可触发本地命令的前缀。 */
export function chatSuggestion(value: unknown) {
  if (typeof value !== "string") return;
  const text = value.trim();
  if (
    text &&
    text.length <= 200 &&
    !/^[/$]|[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(text)
  )
    return text;
}

/** 由一次运行签发。重试即使沿用轮次编号，也不会沿用上次的增量基准。 */
export type ChatSyncCursor = { turnId: string; epoch:string; revision:number };
// 同轮内摘要可以替换为更短的定稿，不能用文本长度判断快照先后。
export type ChatProgress = Pick<
  ChatTurn,
  | "id"
  | "reply"
  | "activity"
  | "activityEntries"
  | "omittedActivity"
  | "replyPhase"
  | "recovering"
  | "plan"
  | "operations"
  | "toolActivity"
  | "imageGeneration"
  | "imageError"
  | "imageSlots"
  | "imageTimings"
  | "imageRevision"
  | "generatedImages"
  | "activityImages"
  | "progress"
> & {
  revision: number;
  sync?: {
    thread: string;
    epoch: string;
    base: number;
    kind:"append"|"replace"|"end"|"refresh";
    sameProcess?: boolean;
    expired?: boolean;
  };
};
export const chatRequests = [
  ...sourceRequests,
  ...usageRequests,
  ...dataRequests,
  z.strictObject({ op: z.literal("chatProxy"), address: modelProxyAddress.optional(), expected: modelProxyAddress.optional() }),
  z.strictObject({ op: z.literal("chatProviders") }),
  z.strictObject({ op: z.literal("chatModels"), data: access }),
  z.strictObject({ op: z.literal("chatCodexEfforts"), id, details:z.strictObject({account:id.nullable()}).optional() }),
  z.strictObject({ op: z.literal("chatCodexSkills"), id }),
  z.strictObject({ op: z.literal("chatCodexDirectory") }),
  z.strictObject({
    op: z.literal("chatCodexTools"),
    source: digest,
    manage: z.boolean().optional(),
  }),
  z.strictObject({
    op: z.literal("chatToolDecision"),
    id,
    turnId: id,
    nonce: id,
    decision: z.enum(["once", "session", "deny"]),
  }),
  z.strictObject({ op: z.literal("chatToolRevoke"), source: digest }),
  z.strictObject({
    op: z.literal("chatToolManual"),
    tool: codexToolRef,
    arguments: z.string().max(100000),
    confirmed: z.literal(true),
  }),
  z.strictObject({ op: z.literal("chatCodexShortcuts"), id }),
  z.strictObject({ op: z.literal("chatCodexModes"), id }),
  z
    .strictObject({
      op: z.literal("chatTest"),
      data: access,
      model: modelId,
      modelProtocol: protocol.optional(),
      auth: auth.optional(),
    })
    .refine(
      (m) => m.data.protocol !== "codex" || (!m.modelProtocol && !m.auth),
    ),
  z.strictObject({ op: z.literal("chatPrices"), useProxy: z.boolean().optional(), url: modelHost }),
  z.strictObject({ op: z.literal("chatSaveProvider"), data: providerInput }),
  z.strictObject({ op: z.literal("chatRemoveProvider"), id }),
  z.strictObject({ op: z.literal("chatDefault"), id, model: modelId }),
  z.strictObject({
    op: z.literal("chatMentions"),
    category: z.enum(mentionCategories),
    hybrid: z.literal(true).optional(),
    projectId: id.optional(),
    query: z.string().max(160),
  }),
  z.strictObject({
    op: z.literal("chatMentionRead"),
    projectId: id.optional(),
    source: mentionSource,
  }),
  z.strictObject({ op: z.literal("chatList") }),
  z.strictObject({
    op: z.literal("chatSearch"),
    limit: z.number().int().min(1).max(10).optional(),
    query: z.string().trim().min(1).max(200),
    projectId: id.optional(),
  }),
  z.strictObject({ op: z.literal("chatProjectDetail"), id }),
  z.strictObject({ op: z.literal("chatSaveProjectInstructions"), id, revision: z.int().nonnegative(), text: z.string().max(20000).refine(t => !t.includes("\u0000")) }),
  z.strictObject({ op: z.literal("chatResourceIndex") }),
  z.strictObject({
    op: z.literal("chatRead"), id, overview:z.literal(true).optional(),
    // 未指定 page 的调用方明确消费整段会话，例如复制、整理和分支。
    page: z.strictObject({ finishing:id.optional(), before: z.strictObject({ position: z.int().positive(), turn: id }).optional() }).optional(),
  }),
  z.strictObject({ op: z.literal("chatRecall"), id, turn:id, older:z.boolean() }),
  z.strictObject({ op:z.literal("chatContent"), id, turn:id, key:id, offset:z.int().nonnegative() }),
  z.strictObject({
    op: z.literal("chatRecoverWrite"),
    batch: z.uuid(),
    action: z.enum(["restore", "cleanup", "archive"]),
  }),
  z.strictObject({op:z.literal("chatRecoveryList")}),
  z.strictObject({op:z.literal("chatRecoveryStop"),batch:z.uuid()}),
  z.strictObject({
    op: z.literal("chatDevelopmentPublish"),
    id, projectId: id, version: id, revision: z.int().nonnegative(), scan: id,
    action: z.union([
      z.strictObject({ kind: z.literal("apply"), indices: z.array(z.int().nonnegative()).min(1).max(24).refine(a => new Set(a).size === a.length) }),
      z.strictObject({ kind: z.enum(["continue", "restore"]), batch: id }),
    ]),
  }),
  z.strictObject({
    op: z.literal("chatDevelopmentDiff"),
    id,
    projectId: id,
    version: id,
    revision: z.int().nonnegative(),
    detail: z.strictObject({ scan: id, index: z.int().nonnegative() }).optional(),
  }),
  z.strictObject({op:z.literal("chatTurnApply"),id,projectId:id,version:id,turn:id,attempt:z.uuid(),
    index:z.int().nonnegative().max(127),direction:z.enum(["undo","redo"])}),
  z.strictObject({op:z.literal("chatTurnDiff"),id,projectId:id,version:id,turn:id,
    detail:z.strictObject({attempt:z.uuid(),index:z.int().nonnegative().max(127),pair:z.enum(["turn","staged","existing"])}).optional()}),
  z.strictObject({ op: z.literal("chatGitSummary"), id, projectId: id, version: id, review:z.strictObject({file:z.string().min(1).max(4096).optional()}).optional() }),
  z.strictObject({ op: z.literal("chatWorktrees"), projectId: id, folderId: id }),
  z.strictObject({ op: z.literal("chatWorktreeOpen"), projectId: id, folderId: id, worktree: id }),
  z.strictObject({
    op: z.literal("chatWorktree"),
    projectId: id,
    folderId: id,
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("create"), branch: z.string().min(1).max(512).optional(),suffix:z.string().trim().min(1).max(150).optional(),restore:id.optional() }),
      z.strictObject({kind:z.literal("run"),worktree:id,action:z.string().min(1).max(60)}),
      z.strictObject({ kind: z.literal("remove"), worktree: id, excess:z.literal(true).optional() }),
    ]),
  }),
  z.strictObject({
    op: z.literal("chatAccessSet"),
    keepChanges: z.literal(true).optional(),
    primaryOnly: z.literal(true).optional(),
    requestId: id.optional(),
    worktree: id.optional(),
    setup: z.string().trim().min(1).max(400).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).optional(),
    mode: z.enum(["develop", "review", "direct"]).optional(),
    approval: directApproval.optional(),
    dependencies: z.boolean().optional(),
    id: id.optional(),
    projectId: id,
    folderId: id,
    choice: desktopChatChoice,
    version: id.optional(),
  }),
  z.strictObject({
    op: z.literal("chatAccessCancel"),
    id: id.optional(),
    projectId: id,
    requestId: id,
  }),
  z.strictObject({
    op: z.literal("chatAccessRevoke"),
    id: id.optional(),
    projectId: id,
    version: id.optional(),
  }),
  z
    .strictObject({
      op: z.literal("chatProjectSend"),
      materials:id.optional(),
      requestId: id.optional(),
      verify: z.boolean().optional(),
      id: id.optional(),
      projectId: id,
      version: id,
      choice: desktopChatChoice,
      input: promptInput,
      retry: id.optional(),
      queueAfter: id.optional(),
    })
    .refine(
      (m) =>
        m.choice.protocol === "codex" &&
        !m.input.tool &&
        !m.input.skills?.length &&
        (!m.input.codexMode || (m.input.codexMode === "plan" && m.choice.mode === "plan")),
    ),
  ...handoffRequests(desktopChatChoice),
  z.strictObject({
    op:z.literal("chatMaterials"),
    id:id.optional(),projectId:id.optional(),version:id.optional(),verify:z.boolean().optional(),
    choice:desktopChatChoice,input:promptInput,
  }),
  z.strictObject({ op: z.literal("chatHistoryStats"), id, turns:z.array(id).min(1).max(128).optional() }),
  z.strictObject({
    op: z.literal("chatProgress"), id,
    since:z.strictObject({turnId:id,epoch:id,revision:z.int().nonnegative()}).optional(),
    // 只有同轮且版本相同才省略图片，切换会话后第一次读取仍可获得完整快照。
    knownImages: z.strictObject({ turnId: id, revision: z.int().nonnegative() }).optional(),
  }),
  z.strictObject({
    op: z.literal("chatStorage"),
    action: z.enum(["read", "open", "pick", "reset", "retry"]),
  }),
  z.strictObject({ op: z.literal("chatFolderReveal"), projectId: id, folderId: id }),
  z.strictObject({ op: z.literal("chatFolders"), projectId: id.optional() }),
  z.strictObject({
    op: z.literal("chatFolderPick"), draft: id, projectId: id.optional(),
    single: z.boolean(),
  }),
  z.strictObject({ op: z.literal("chatFolderDiscard"), draft: id }),
  z.strictObject({
    op: z.literal("chatFolderFiles"), projectId: id, query: z.string().max(160),
  }),
  z.strictObject({ op: z.literal("chatFolderRead"), projectId: id, ticket: id }),
  z.strictObject({
    op: z.literal("chatProject"),
    id: id.optional(),
    name,
    pinned: z.boolean(),
    // 旧客户端和置顶、改名操作省略此项，保持现有目录不变。
    folders: z.strictObject({
      draft: id, previous: z.array(id), selected: z.array(id),
      primary: id.nullable().optional(), previousPrimary: id.nullable().optional(),
    }).optional(),
  }),
  z.strictObject({ op: z.literal("chatRemoveProject"), id, stamp:digest.optional() }),
  z.strictObject({ op: z.literal("chatArchiveProject"), id, stamp:digest.optional() }),
  z.strictObject({
    op: z.literal("chatUpdate"),
    id,
    data: z.strictObject({
      title: name.optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      projectId: id.nullable().optional(),
    }),
  }),
  z.strictObject({ op: z.literal("chatDelete"), id,
    expected:z.strictObject({title:name,turns:z.int().nonnegative(),attachments:z.int().nonnegative(),branches:z.int().nonnegative()}).optional(),
  }),
  z.strictObject({
    op: z.literal("chatFork"),
    id,
    turnId: id,
    before: z.boolean(),
  }),
  z.strictObject({
    // 只能把模型确认页中预览的纯文本作为独立首轮，不能附加工具或旧会话。
    op: z.literal("chatSendPreview"), choice: desktopChatChoice, text: promptInput.shape.text,
  }),
  z.strictObject({
    op: z.literal("chatSend"),
    materials:id.optional(),
    plainChat: z.literal(true).optional(),
    // 只有桌面对话显式请求时才允许额外调用模型，后台消息沿用原请求次数。
    suggest: z.boolean().optional(),
    id: id.optional(),
    projectId: id.optional(),
    choice: desktopChatChoice,
    input: promptInput,
    retry: id.optional(),
    queueAfter: id.optional(),
    confirmHistory: z.boolean().optional(),
  }).refine(
    (m) => m.choice.protocol === "codex" || !attachmentIssue(m.input.files, false),
  ),
  z.strictObject({
    op: z.literal("chatQueue"), id, item: id, version: z.int().positive(),
    action: z.enum(["remove", "up", "down", "edit", "pause", "resume", "steer"]),
    text: z.string().max(100000).optional(), turnId: id.optional(),
  }),
  z.strictObject({ op: z.literal("chatQueueTake"), id, item: id, version: z.int().positive() }),
  z.strictObject({
    op: z.literal("chatNativeDecision"), id, turnId: id, nonce: id,
    // 不传文件序号即拒绝。正向答复必须经主进程另行核对。
    file: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    op: z.literal("chatAnswer"), id, turnId: id, nonce: id,
    // 整组跳过是空数组。选项只提交序号，自填答案不能夹带权限决定。
    answers: z.array(z.union([
      z.strictObject({ option: z.int().nonnegative() }),
      z.strictObject({ text: z.string().trim().min(1).max(8000) }),
    ])).max(32),
  }),
  z.strictObject({ op: z.literal("chatStop"), id, turnId: id }),
] as const;
export type ChatRequest = z.infer<(typeof chatRequests)[number]>;
export type ChatReplies = DataReplies & SourceReplies & UsageReplies & {
  chatMentions: { items: MentionHit[]; note?: string };
  chatMentionRead: ChatFile;
  chatProxy: string;
  chatProviders: ModelProvider[];
  chatModels: string[];
  chatCodexEfforts: CodexModel[];
  chatCodexSkills: { skills: CodexSkill[]; incomplete: boolean };
  chatCodexModes: CodexMode[];
  chatCodexShortcuts: CodexEntry[];
  chatCodexDirectory: { entries: CodexEntry[]; warnings: string[] };
  chatTest: { streaming: boolean };
  chatPrices: ModelPrice[];
  chatList: {
    readAccess?: ChatReadAccess[];
    threads: ChatThread[];
    projects: (ChatProject & { primaryFolderId?: string })[];
    pendingApprovals?: Record<string, number>;
    pendingQuestions?: Record<string, number>;
    recoveryCount?: number;
    reminderCount?: number;
    running: string[];
    meta: ChatThreadMeta[];
  };
  chatProjectDetail: ChatProjectDetail;
  chatSaveProjectInstructions: ProjectInstructions;
  chatResourceIndex: ChatResources;
  chatSearch: string[];
  chatContent: { data:string; bytes:number; next?:number };
  chatRecall: { turn:string; text:string } | null;
  chatRead: {
    page?: ChatPageInfo;
    epoch?: string;
    thread: ChatThread;
    turns: ChatTurn[];
    // 仅表示当前轮已开放引导，不代替发送时的授权和消息校验。
    steerReady?: boolean;
    queue?: {
      version: number;
      restored?: boolean;
      revoked?: boolean;
      paused?: string;
      pending?: string;
      items: { id: string; text: string; files: string[]; model: string; verify?: boolean; steerable: boolean }[];
    };
    questions?: ChatQuestion[];
    nativeReviews?: NativeReview[];
    review?: ToolReview;
    revision?: number;
  };
  chatCodexTools: CodexTool[];
  chatToolManual: string;
  chatHandoffList:import("./handoff").HandoffList;
  chatHandoffCheck:import("./handoff").HandoffReview;
  chatHandoffSend:string;
  chatHandoffCancel:void;
  chatMaterials:import("./materials").ChatMaterials;
  chatHistoryStats: { id: string; stats: ChatStats }[];
  chatProgress: ChatProgress | null;
  chatSend: string;
  chatSendPreview: string;
  chatTurnApply:{message:string};
  chatTurnDiff:TurnDifference;
  chatGitSummary: { branch: string; total: number; files: { path: string; status: string; staged?:string; unstaged?:string }[];
    comparison?: {file:string;head:string;before:DevelopmentFile;index:DevelopmentFile;after:DevelopmentFile}
  } | null;
  chatWorktrees: { head: string; branches: string[]; items: ChatWorktree[]; rule?:string; dirty?:boolean;prefix?:string };
  chatWorktree: string | null;
  chatWorktreeOpen: string;
  chatAccessSet: ChatReadAccess | null;
  chatAccessCancel: void;
  chatAccessRevoke: void;
  chatRecoveryList: RecoveryView[];
  chatRecoveryStop: void;
  chatRecoverWrite: { message: string };
  chatDevelopmentDiff: DevelopmentList | DevelopmentDetail;
  chatDevelopmentPublish: { message: string };
  chatProjectSend: string;
  chatQueue: { version: number };
  chatQueueTake: { queueVersion: number; choice: ChatChoice; input: PromptInput };
  chatFork: string;
  chatStorage: {
    path: string;
    defaultPath: string;
    custom: boolean;
    available: boolean;
    pending: number;
    failed: number;
    cleanup: number;
  };
  chatFolders: FolderProject[];
  chatFolderPick: ChatFolder[];
  chatFolderDiscard: void;
  chatFolderFiles: { items: FolderHit[]; note?: string };
  chatFolderRead: { name: string; folderId: string; bytes: Uint8Array<ArrayBuffer> };
  chatProject: string;
  chatSaveProvider: string;
};
