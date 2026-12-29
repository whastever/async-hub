import { z } from "zod";

// 仅允许无敏感内容的离散预设。任何预设都不能直接作为执行配置、授权或远端状态。
const frequency = ["默认", "更多", "更少"];
const ask = ["询问", "允许", "阻止"];
const destination = ["跟随默认值", "内置浏览器", "系统默认浏览器"];
const notification = ["从不", "仅在后台", "始终"];
export const draftChoices = {
  language: [
    "跟随系统",
    "简体中文",
    "繁體中文",
    "English",
    "日本語",
    "한국어",
    "Deutsch",
    "Español",
    "Français",
    "Italiano",
    "Português",
    "Русский",
  ],
  launchView: ["工作台", "新聊天", "上次打开的项目", "智能伙伴"],
  openFile: ["系统默认应用", "Orbit", "VS Code", "Cursor", "WebStorm"],
  spaceFile: ["默认浏览器", "桌面应用", "Orbit"],
  runtime: ["Windows 原生", "WSL"],
  shell: ["系统默认", "zsh", "bash", "PowerShell", "命令提示符"],
  access: ["用户审批", "自动评审", "完全访问"],
  speed: ["默认", "标准", "快速"],
  archiveAfter: ["永不", "7 天", "14 天", "30 天", "60 天", "90 天"],
  reviewTarget: ["当前聊天内联", "独立审查聊天"],
  updateChannel: ["稳定版", "测试版"],
  icon: ["默认", "浅色", "深色"],
  answerNotice: notification,
  petNotice: notification,
  pendingNotice: notification,
  voiceDepth: ["自动", "低", "中", "高", "极高"],
  inAppKey: ["应用内快捷键", "使用全局快捷键", "禁用"],
  dictationMode: ["按住说话", "单击切换", "双击免手持"],
  verbosity: ["模型默认", "低", "中", "高"],
  summary: ["模型默认", "自动", "简洁", "详细", "关闭"],
  webSearch: ["禁用", "缓存", "实时"],
  tone: [
    "默认",
    "专业可靠",
    "友好亲切",
    "坦率直言",
    "古灵精怪",
    "简洁高效",
    "求知若渴",
    "愤世嫉俗",
  ],
  warmth: frequency,
  enthusiasm: frequency,
  emoji: frequency,
  visuals: ["默认", "简洁"],
  format: frequency,
  externalClick: ["未绑定", "⌘ / Ctrl + 单击", "⌥ / Alt + 单击", "⇧⌘ / Ctrl + Shift + 单击"],
  syncScope: ["全部及新增类别", "仅聊天", "自定义"],
  snapshotMode: ["自动", "自定义"],
  snapshotPet: ["应用", "菜单栏", "上次位置"],
  attachment: ["仅限拖拽选中区域", "始终包含"],
  localLink: destination,
  reviewLink: destination,
  pluginLink: destination,
  browse: ask,
  download: ask,
  upload: ask,
  webTools: ask,
  historyAccess: ask,
  reviewOpen: ["内置审查", "跟随浏览器偏好", "托管平台"],
  reviewCopy: ["托管平台原始链接", "可分享的审查链接"],
  merge: ["普通合并", "压缩合并"],
  createTree: ["需要时询问", "始终允许", "仅有本地改动时允许", "从不创建"],
} as const;

export const draftFlags = [
  "menuBar",
  "plugins",
  "predictions",
  "suggestions",
  "persistent",
  "compress",
  "installIdle",
  "questions",
  "smooth",
  "translucent",
  "spelling",
  "requestNotice",
  "appContext",
  "transcript",
  "duck",
  "pauseMedia",
  "audioCue",
  "sandboxNetwork",
  "localServer",
  "memory",
  "toolMemory",
  "sync",
  "mcpApps",
  "miniFirst",
  "includeText",
  "offscreenText",
  "embedded",
  "browserPlugin",
  "fullUrl",
  "globalPrivacy",
  "contacts",
  "allowHistory",
  "downloadPrompt",
  "navigation",
  "draftPr",
  "lease",
  "gitReview",
  "fetchTree",
  "cleanTree",
  "askDelete",
] as const;
export type DraftChoice = keyof typeof draftChoices;
export type DraftFlag = (typeof draftFlags)[number];

// 非白名单字段（例如文件路径、令牌、服务器配置）不得进入持久化预设。
const keys = z.enum([...draftFlags, ...(Object.keys(draftChoices) as DraftChoice[])]);
export const preferenceDrafts = z
  .partialRecord(keys, z.union([z.boolean(), z.string().max(80)]))
  .superRefine((values, ctx) => {
    for (const [key, value] of Object.entries(values)) {
      const ok = Object.hasOwn(draftChoices, key)
        ? typeof value === "string" &&
          (draftChoices[key as DraftChoice] as readonly string[]).includes(value)
        : typeof value === "boolean";
      if (!ok) ctx.addIssue({ code: "custom", path: [key], message: "预设值无效" });
    }
  });
