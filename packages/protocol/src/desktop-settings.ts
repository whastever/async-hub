import { localTemplateRequests, type TemplateReplies } from "./local-templates";
export * from "./local-templates";
import { z } from "zod";
import { accelerator } from "./automation";
import { localFontName } from "./chat-appearance";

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
    const values = Object.values(value);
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
export const desktopPreferences = {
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
  z.strictObject({ op: z.literal("voiceAccess"), action: z.enum(["status", "request"]) }),
  z.strictObject({
    op: z.literal("dictation"),
    id: z.uuid(),
    action: z.enum(["start", "stop", "read", "cancel"]),
  }),
  z.strictObject({ op: z.literal("captureOrbit") }),
  z.strictObject({ op: z.literal("noticeTest") }),
] as const;
export type DesktopReplies = TemplateReplies & {
  modelEvidence: ModelEvidence[];
  toolPermissions: ToolPermissions[];
  diskReport: DiskReport;
  treeCheck: { head: string; blocked?: string };
  desktopPulse: DesktopPulse;
  miniWindow: boolean;
  hookLog: HookEntry[];
  voiceAccess: VoicePermission;
  dictation: VoiceResult;
  captureOrbit: string;
  noticeTest: string;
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
  database: { path: string; bytes?: number };
  protection: { count: number; bytes: number; unknown?: boolean };
  sessions: { path: string; usage?: DirectoryUsage };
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
