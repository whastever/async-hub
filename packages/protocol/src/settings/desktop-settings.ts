import { branchIssue, localTemplateRequests, type TemplateReplies } from "./local-templates";
export * from "./local-templates";
import {desktopEffectPreferences,desktopEffectRequests} from "./desktop-effects";
export * from "./desktop-effects";
import { z } from "zod";
import { preferenceDrafts } from "./preference-drafts";
export * from "./preference-drafts";
import { accelerator } from "../automation/automation";
import { interfacePreferences } from "./interface-theme";
export * from "./interface-theme";
import { localFontName } from "../chat/chat-appearance";

// 只配置窗口内的命令。系统级唤起继续走独立的原生注册与回退流程。
export const shortcutDefaults = {
  search: "Mod+K",
  settings: "Mod+,",
  newChat: "Mod+N",
  findChat: "Mod+F",
  snapshot: "Mod+Shift+S",
  dictation: "Mod+Shift+D",
  mini: "Mod+Shift+M",
} as const;
export type Shortcut = keyof typeof shortcutDefaults;
export const shortcutIds = Object.keys(shortcutDefaults) as Shortcut[];
export type Bindings = Record<Shortcut, string>;

/** 预留操作系统、编辑、原生菜单和全局唤起候选，避免局部改键抢占输入。 */
export function shortcutIssue(key: string) {
  if (!/^Mod\+(?:Shift\+)?(?:[A-Z0-9]|,)$/.test(key))
    return "请按 ⌘ 或 Ctrl 加字母、数字或逗号，可同时按 Shift";
  if (
    /^Mod\+(?:(?:Shift\+)?[ACVXZQW]|[HRYM]|Shift\+[OZ])$/.test(key) ||
    accelerator.safeParse(key.replace("Mod", "CommandOrControl")).success
  )
    return "该组合已为系统菜单、编辑或全局唤起保留";
  return "";
}
const bindings = z
  .strictObject({
    search: z.string(),
    settings: z.string(),
    newChat: z.string(),
    findChat: z.string(),
    snapshot: z.string(),
    dictation: z.string(),
    mini: z.string(),
  })
  .refine((value) => {
    // 空字符串是显式解绑，允许多项未绑定。缺少整份映射时才回退默认键。
    const values = Object.values(value).filter(Boolean);
    return !values.some(shortcutIssue) && new Set(values).size === values.length;
  });

// 每个开关单独更新。缺字段的旧库继续沿用原默认值，不触发升级写入。
export const desktopEvents = {
  approval: "对话等待审批",
  complete: "对话生成完成",
  failure: "对话生成失败",
  review: "只读评审完成",
  blocked: "评审等待人工确认",
  build: "Jenkins 构建失败",
} as const;
export type DesktopEvent = keyof typeof desktopEvents;
export type HookEntry = { event: DesktopEvent; time: number; action: "record" | "banner" };
const notification = z.enum(["never", "background", "always"]);
/** 只允许标准 HTTPS 站点，按规范化来源精确比较。通配符、路径和内嵌认证都不能扩大信任。 */
export function trustedOrigin(raw: string) {
  const input = raw.trim();
  if (!/^https:\/\/[^\s/?#@\\*%]+\/?$/i.test(input) || input.length > 300) return "";
  const url = URL.parse(input);
  return url && url.hostname && url.port !== "0" && !url.hostname.endsWith(".") ? url.origin : "";
}
const sites = z
  .array(
    z
      .string()
      .min(1)
      .max(300)
      .refine((s) => trustedOrigin(s) === s),
  )
  .max(50)
  .refine((a) => new Set(a).size === a.length);
// 环境操作只保存本机展示信息，不保存或执行任意命令。
export const actionIcons = ["run", "debug", "test", "tool", "build", "terminal"] as const;
export const environmentDetails = z.strictObject({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500),
  actions: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(60),
        icon: z.enum(actionIcons),
      }),
    )
    .max(32),
});
export type EnvironmentDetails = z.infer<typeof environmentDetails>;
export type LocalVoice = { id: string; name: string; lang: string };
export const soundChoices = [
  "system",
  "none",
  "classic",
  "basso",
  "glass",
  "ping",
  "pop",
  "purr",
  "tink",
] as const;
export type SoundChoice = (typeof soundChoices)[number];
export const desktopPreferences = {
  ...interfacePreferences,
  ...desktopEffectPreferences,
  preferenceDrafts: preferenceDrafts.optional(),
  // 只在用户重新选择后生效，旧版本保留的预览值不构成授权。
  appliedPreferences: preferenceDrafts.optional(),
  // 历史草稿仅用于回显。引擎只在用户本次明确保存前缀时启用它。
  branchPrefixActive: z.boolean().optional(),
  branchPrefixDraft: z
    .string()
    .max(100)
    .refine((s) => !branchIssue(s + "topic"))
    .optional(),
  // 展示设置只影响本机控件，绝不改变当前会话的升权、模型参数或系统缩放。
  contextUsage: z.boolean().optional(),
  contextByChat: z.record(z.uuid(), z.boolean().nullable()).optional(),
  showFullAccess: z.boolean().optional(),
  showCustomPermissions: z.record(z.union([z.literal("local"), z.uuid()]), z.boolean()).optional(),
  hiddenEfforts: z
    .array(z.string().regex(/^[a-z0-9_-]{1,40}$/i))
    .max(64)
    .refine((a) => new Set(a).size === a.length)
    .optional(),
  interfaceSize: z.number().int().min(12).max(18).optional(),
  // 生成指令与模板分开保存，不会自动加入对话、写仓库或提交远程请求。
  commitInstructions: z
    .string()
    .max(6000)
    .refine((s) => !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s))
    .optional(),
  prInstructions: z
    .string()
    .max(6000)
    .refine((s) => !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s))
    .optional(),
  plainText: z.boolean().optional(),
  editorTips: z.boolean().optional(),
  confetti: z.boolean().optional(),
  notificationSound: z.enum(soundChoices).optional(),
  snapshotSound: z.boolean().optional(),
  voiceName: z.string().max(512).optional(),
  miniPet: z.enum(["none", "sprout", "comet", "custom"]).optional(),
  petSize: z.number().int().min(32).max(96).optional(),
  collapseTestFiles: z.boolean().optional(),
  environmentDetails: environmentDetails.optional(),
  trustedSites: sites.optional(),
  browserMode: z.enum(["ask", "trusted", "copy"]).optional(),
  hooks: z
    .partialRecord(
      z.enum(Object.keys(desktopEvents) as [DesktopEvent, ...DesktopEvent[]]),
      z.enum(["off", "record", "banner"]),
    )
    .optional(),
  bindings: bindings.optional(),
  sendKey: z.enum(["enter", "multiline", "modified"]).optional(),
  followUpMode: z.enum(["queue", "steer"]).optional(),
  keepAwake: z.boolean().optional(),
  zoom: z.enum(["90", "95", "100", "105", "110", "115", "120"]).optional(),
  accent: z.enum(["blue", "green", "purple", "amber", "rose"]).optional(),
  density: z.enum(["compact", "regular", "roomy"]).optional(),
  codeFont: z.union([z.literal(""), localFontName]).optional(),
  chatComplete: notification.optional(),
  chatApproval: notification.optional(),
  chatFailure: notification.optional(),
  buildAlerts: z.boolean().optional(),
  messageAlerts: z.boolean().optional(),
  voiceInput: z.boolean().optional(),
  voiceLanguage: z.enum(["zh-CN", "en-US", "zh-TW", "ja-JP"]).optional(),
  snapshotEnabled: z.boolean().optional(),
  snapshotTarget: z.enum(["current", "new"]).optional(),
  miniPinned: z.boolean().optional(),
};

export type VoicePermission =
  "runtime" | "denied" | "ask" | "asking" | "ready" | "windows" | "unavailable";
export type VoiceResult = {
  state:
    "idle" | "listening" | "starting" | "finishing" | "done" | "empty" | "unavailable" | "device";
  text: string;
};
export type DesktopPulse = {
  pet?: { id: "sprout" | "comet" | "custom"; size: number; image?: string };
  snapshot?: boolean;
  running: number;
  waiting: number;
  failed: number;
  builds: number;
  checking: number;
  mode: number;
  pinned: boolean;
};
export const desktopRequests = [
  ...localTemplateRequests,
  ...desktopEffectRequests,
  z.strictObject({ op: z.literal("modelEvidence") }),
  z.strictObject({ op: z.literal("toolPermissions") }),
  z.strictObject({ op: z.literal("diskReport") }),
  z.strictObject({
    op: z.literal("treeCheck"),
    projectId: z.uuid(),
    folderId: z.uuid(),
    worktree: z.uuid(),
  }),
  z.strictObject({ op: z.literal("desktopPulse") }),
  z.strictObject({
    op: z.literal("miniWindow"),
    action: z.enum([
      "toggle",
      "snapshotReady",
      "snapshotDraft",
      "hide",
      "show",
      "status",
      "running",
      "waiting",
      "failed",
      "builds",
      "checking",
      "home",
    ]),
  }),
  z.strictObject({ op: z.literal("hookLog"), clear: z.boolean().optional() }),
  z.strictObject({ op: z.literal("localVoices") }),
  z.strictObject({ op: z.literal("voiceExample"), id: z.string().min(1).max(512) }),
  z.strictObject({ op: z.literal("voiceAccess"), action: z.enum(["status", "request"]) }),
  z.strictObject({
    op: z.literal("dictation"),
    id: z.uuid(),
    action: z.enum(["start", "stop", "read", "cancel"]),
  }),
  z.strictObject({ op: z.literal("captureOrbit") }),
  z.strictObject({ op: z.literal("noticeTest") }),
  z.strictObject({
    op: z.literal("previewFolder"),
    purpose: z.enum(["chat", "downloads", "worktrees", "mcp", "companions"]),
  }),
  z.strictObject({
    op: z.literal("showSystemSettings"),
    target: z.enum(["notifications", "microphone", "input"]),
  }),
] as const;
export type DesktopReplies = TemplateReplies & {
  modelEvidence: ModelEvidence[];
  voiceApp:string;
  waveLevel: number;
  keyStatus: { error: string; input: string; microphones:string[] };
  saveRecording: boolean;
  transcribeRecording: string;
  toolPermissions: ToolPermissions[];
  diskReport: DiskReport;
  treeCheck: { head: string; blocked?: string };
  desktopPulse: DesktopPulse;
  miniWindow: boolean;
  hookLog: HookEntry[];
  localVoices: LocalVoice[];
  voiceExample: string;
  voiceAccess: VoicePermission;
  dictation: VoiceResult;
  captureOrbit: string;
  noticeTest: string;
  previewFolder: string | null;
  showSystemSettings: boolean;
};

export type DirectoryUsage = { bytes: number; files: number; media: number; incomplete?: boolean };
export type ManagedTree = {
  id: string;
  path: string;
  base?: string;
  blocked?: string;
  target?: { projectId: string; folderId: string; project: string; source: string };
  chats: { id: string; title: string }[];
  usage?: DirectoryUsage;
};
export type DiskReport = {
  scannedAt: number;
  database: { path: string; bytes?: number };
  protection: { count: number; bytes: number; unknown?: boolean };
  sessions: { path: string; usage?: DirectoryUsage };
  standalone?: {path:string;usage?:DirectoryUsage}[];
  sharedFiles?:{bytes:number;roots:string[]}[];
  lastBackup?: { bytes: number; time: number };
  trees: ManagedTree[];
  incomplete?: boolean;
};

export type ToolPermissions = {
  source: string;
  probe?: { time: number; count: number; failed: boolean };
  sessions: { thread: string; tools: number }[];
};
export type ModelEvidence = {
  provider: string;
  model: string;
  protocol: string;
  host: string;
  account?: string;
  time: number;
  image: boolean;
  reasoning: boolean;
  tool: boolean;
  read: boolean;
  edit: boolean;
};
