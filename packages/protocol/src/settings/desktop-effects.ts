import { z } from "zod";

export const systemActions = [
  "桌面全局唤起",
  "全局唤起语音聊天",
  "全局听写",
  "系统级捕获快捷键",
  "发送到当前聊天",
  "发送到新聊天",
  "发送到智能伙伴",
] as const;
export const browserCommands = {
  刷新网页: "reload",
  返回上一页: "back",
  前往下一页: "forward",
  关闭当前标签页: "close",
  聚焦地址栏: "address",
  收藏当前页: "bookmark",
} as const;
export type BrowserKey = (typeof browserCommands)[keyof typeof browserCommands];
const appActions = [
  ...Object.keys(browserCommands),
  "新建浏览器标签页",
  "打开项目",
  "在编辑器中打开",
  "切换终端",
  "打开代码审查",
  "新建文档",
  "查找并替换",
  "插入链接",
  "切换粗体",
  "切换斜体",
  "显示或隐藏智能伙伴",
  "与智能伙伴聊天",
  "发送消息",
  "插入换行",
  ...["侧栏聊天", "最近聊天", "标签页"].flatMap((name) =>
    Array.from({ length: name === "最近聊天" ? 6 : 9 }, (_, i) => name + " " + (i + 1)),
  ),
];
export type DesktopKeys = Record<string, string>;
/** 统一录入、窗口和浏览宿主的键名。在输入法组字及普通键输入时不接管按键。 */
export function desktopCombo(e: {
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}) {
  if (e.ctrlKey && e.metaKey) return "";
  const key =
    e.code === "Space" || e.code === "Enter"
      ? e.code
      : /^Key[A-Z]$/.test(e.code)
        ? e.code.slice(-1)
        : /^Digit\d$/.test(e.code)
          ? e.code.slice(-1)
          : "";
  const mods = [(e.metaKey || e.ctrlKey) && "Mod", e.altKey && "Alt", e.shiftKey && "Shift"].filter(
    Boolean,
  );
  return !key || (!mods.length && key !== "Enter") ? "" : [...mods, key].join("+");
}
/** 业务命令仅接收受限组合键，与搜索和窗口命令分开校验。 */
export function desktopKeyIssue(name: string, key: string) {
  if (!key) return "";
  if (name === "发送消息" || name === "插入换行")
    return /^(Mod\+)?(Shift\+)?Enter$/.test(key) ? "" : "请录入回车，也可组合主修饰键和 Shift。";
  if (/^左右 (Command|Option|Shift|Alt)$/.test(key))
    return systemActions.slice(3).includes(name as (typeof systemActions)[number])
      ? ""
      : "此命令不支持双修饰键";
  if (
    !/^(?:Mod\+(?:Alt\+)?|Alt\+)(?:Shift\+)?(?:[A-Z0-9]|Space)$/.test(key) ||
    /^Mod\+(?:Shift\+)?[ACVXZQW]$|^Mod\+(?:[HRYM]|Shift\+O)$/.test(key)
  )
    return "请避开系统、编辑与普通输入按键。";
  return "";
}
const keys = z.record(z.string(), z.string().max(30)).superRefine((rows, ctx) => {
  const taken = new Set<string>();
  for (const [name, key] of Object.entries(rows)) {
    const error = desktopKeyIssue(name, key);
    if (![...systemActions, ...appActions].includes(name) || error || (key && taken.has(key)))
      ctx.addIssue({ code: "custom", message: error || "命令无效或快捷键重复" });
    if (key) taken.add(key);
  }
});
const device = z
  .string()
  .max(1024)
  .regex(/^[^\x00-\x1f]*$/);
const sound = z.object({ id: z.uuid(), name: z.string().max(255) }).strict();
export const desktopEffectPreferences = {
  desktopKeys: keys.optional(),
  audioInput: device.optional(),
  audioOutput: device.optional(),
  audioInputLabel: device.optional(),
  noticeAudio: sound.nullable().optional(),
  useNoticeAudio: z.boolean().optional(),
  voiceWords: z
    .array(
      z.strictObject({
        text: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(/^[^\p{Cc}\p{Cf}\uFFFD]+$/u),
        source: z.string().min(1).max(255),
      }),
    )
    .max(500)
    .refine((a) => new Set(a.map((w) => w.text.normalize("NFKC").toLowerCase())).size === a.length)
    .optional(),
  customPet: z
    .string()
    .max(128000)
    .regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/)
    .optional(),
};
const media = z
  .instanceof(Uint8Array)
  .refine((data) => data.length > 0 && data.length <= 32 * 1024 * 1024);
export const desktopEffectRequests = [
  z.strictObject({
    op: z.literal("saveRecording"),
    bytes: media,
    format: z.enum(["wav", "mp3", "m4a", "ogg", "webm", "aac", "flac"]),
  }),
  z.strictObject({ op: z.literal("transcribeRecording"), bytes: media, id: z.uuid() }),
  z.strictObject({ op: z.literal("keyStatus"), inputs: z.boolean().optional() }),
  z.strictObject({ op: z.literal("voiceApp"), action: z.enum(["arm", "cancel"]), id: z.uuid() }),
  z.strictObject({ op: z.literal("waveLevel"), action: z.enum(["start", "read", "stop"]) }),
] as const;
