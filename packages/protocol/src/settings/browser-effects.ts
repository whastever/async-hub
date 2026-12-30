import { z } from "zod";

// 网站策略必须与外链可信名单、引擎工具授权分开校验。
export const agentActions = [
  "browse",
  "download",
  "upload",
  "webTools",
  "historyAccess",
] as const;
export type BrowserAgentAction = (typeof agentActions)[number];
export const siteCategories = [
  "摄像头",
  "麦克风",
  "位置",
  "剪贴板",
  "通知",
  "声音",
  "JavaScript",
  "图像",
  "第三方 Cookie",
  "自动下载",
  "后台同步",
  "嵌入内容",
  "弹出式窗口和重定向",
  "干扰性广告",
  "USB 设备",
  "受保护内容 ID",
  "协议处理程序",
] as const;
export type SiteCategory = (typeof siteCategories)[number];
const url = z
  .string()
  .max(8192)
  .refine((value) => {
    const u = URL.parse(value);
    return (
      !!u &&
      /^https?:\/\//i.test(value) &&
      !u.username &&
      !u.password &&
      !/[\s\\\x00-\x1f]/.test(value)
    );
  });
const origin = url.refine(
  (value) => new URL(value).origin === value && value.startsWith("https://"),
);
const rule = z.enum(["询问", "允许", "阻止", "静音"]);
export const siteRule = z
  .strictObject({
    base: rule,
    rules: z.record(origin, rule),
    labels: z.record(origin, z.string().max(80)),
  })
  .refine(
    (r) =>
      Object.keys(r.rules).length <= 120 &&
      Object.keys(r.labels).every((k) => k in r.rules),
  );
export const agentRules = z
  .record(
    origin,
    z.partialRecord(z.enum(agentActions), z.enum(["询问", "允许", "阻止"])),
  )
  .refine((r) => Object.keys(r).length <= 120);
export const browserRow = z
  .strictObject({
    title: z.string().min(1).max(160),
    importedFrom: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[^\p{Cc}\p{Cf}]+$/u)
      .optional(),
    origin: url.refine((value) => new URL(value).origin === value),
    url: url.refine((value) => !/[?#]/.test(value)).optional(),
    agent: z.boolean(),
    permissions: z.array(z.string().max(80)).max(32),
    time: z.number().int().positive().max(8640000000000000).optional(),
  })
  .refine((r) => !r.url || new URL(r.url).origin === r.origin);
const rows = z.array(browserRow).max(2000);
export const browserRecords = z.strictObject({
  书签: rows,
  历史记录: rows,
  扩展程序: rows,
  下载记录: rows,
});
export const extensionOptions = z.strictObject({
  enabled: z.boolean(),
  mode: z.enum(["阅读配色", "隐藏图片", "放大文字"]),
});
export const localBrowsing = z.strictObject({
  records: browserRecords,
  locations: z.partialRecord(z.enum(siteCategories), siteRule),
  agents: agentRules,
  extensions: z.record(origin, extensionOptions),
  downloads: z.string().max(4096).optional(),
});
export type ImportBrowser = Extract<
  BrowserCommand,
  { action: "import" }
>["source"];
export type BrowserRecords = z.infer<typeof browserRecords>;
export type BrowserRow = z.infer<typeof browserRow>;
export type LocalBrowsing = z.infer<typeof localBrowsing>;
const captureRect = z.strictObject({
  x:z.number().min(0).lt(1), y:z.number().min(0).lt(1),
  width:z.number().positive().max(1),height:z.number().positive().max(1),
}).refine(r=>r.x+r.width<=1.000001 && r.y+r.height<=1.000001);
export type CaptureRect=z.infer<typeof captureRect>;
// 页面只提供开发标记。此处绝不接受绝对路径、脚本、选择器或可打开的 URI。
export const browserSource=z.strictObject({
 file:z.string().max(240).regex(/^(?:[\p{L}\d_@-][\p{L}\d_@.-]*\/)*[\p{L}\d_@-][\p{L}\d_@.-]*\.(?:[cm]?[jt]sx?|html|vue|svelte|astro)$/u)
   .refine(s=>!s.split("/").some(x=>["node_modules","vendor","dist","build","out","target"].includes(x.toLowerCase()))),
 line:z.int().min(1).max(1000000),
 via:z.enum(["data-v-inspector","data-source-file"]),
});
export const browserElement=z.strictObject({
 role:z.enum(["button","link","heading","label","tab","menuitem","option","img","text"]),
 text:z.string().trim().max(80).regex(/^[^\p{Cc}\p{Cf}]*$/u),
 source:browserSource.optional(),
});
export const browserLocation=z.strictObject({
 origin:url.refine(s=>URL.parse(s)?.origin===s),
 rect:captureRect,
 page:z.enum(["可见区域","长页"]),
 captured:z.int().nonnegative(),
 target:browserElement.optional(),
}).refine(x=>(!x.target||x.page==="可见区域")&&(!x.target?.source||["localhost","127.0.0.1","[::1]"].includes(URL.parse(x.origin)?.hostname??"")));
export type BrowserLocation=z.infer<typeof browserLocation>;
export type BrowserNote = { note: string; png?: string; location?:BrowserLocation };
export type BrowserState = LocalBrowsing & {
  annotation?: BrowserNote;
  connected: boolean;
  folder: string;
  message?: string;
  target?: string;
  devices?: Record<string, string[]>;
  blockedMedia?: string[];
  // 由本机宿主计算，不允许从网页或配置文件导入权限结论。
  decisions?: Record<string, Partial<Record<BrowserAgentAction, string>>>;
  blockedOrigin?: string;
  mailHandler?: string;
};
export const browserControls = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.enum([
      "state",
      "inspectMail",
      "connect",
      "disconnect",
      "pickFolder",
      "resetFolder",
      "clearDownloads",
      "clearCookies",
    ]),
  }),
  z.strictObject({ action: z.literal("takeNote"), key: z.uuid() }),
  z.strictObject({
    action: z.literal("noteResult"),
    key: z.uuid(),
    result: z.enum(["added", "busy", "capacity", "error"]),
  }),
  z.strictObject({ action: z.literal("removeBookmark"), item: browserRow }),
  z.strictObject({
    action: z.literal("import"),
    records: browserRecords,
    source: z.enum(["Chrome", "Safari", "Edge", "Firefox", "其他"]),
    profile: z
      .string()
      .trim()
      .max(64)
      .regex(/^[^\p{Cc}\p{Cf}]*$/u),
  }),
  z.strictObject({
    action: z.literal("clearHistory"),
    period: z.number().int().min(0).max(4),
  }),
  z.strictObject({ action: z.literal("open"), url, agent: z.boolean() }),
  z.strictObject({
    action: z.literal("fill"),
    target: url,
    name: z.string().trim().min(1).max(80),
    address: z.string().trim().min(1).max(180),
  }),
  z.strictObject({
    action: z.literal("site"),
    category: z.enum(siteCategories),
    value: siteRule,
  }),
  z.strictObject({ action: z.literal("agents"), value: agentRules }),
  z.strictObject({
    action: z.literal("extension"),
    origin,
    value: extensionOptions,
  }),
  z.strictObject({
    action: z.literal("forgetUsb"),
    origin: url.refine((value) => new URL(value).origin === value),
  }),
]);
export const browserToolbar = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.enum([
      "state",
      "back",
      "forward",
      "reload",
      "bookmark",
      "capture",
      "longPage",
      "history",
      "read",
      "dismiss",
      "cancel",
      "close",
    ]),
  }),
  z.strictObject({ action: z.literal("open"), url }),
  z.strictObject({ action: z.literal("locate"), rect:captureRect }),
  z.strictObject({
    action: z.literal("annotate"),
    draft: z.boolean().optional(),
    note: z.string().trim().min(1).max(1200),
    rect: captureRect.optional(),
    toDemand:z.boolean().optional(),
  }),
]);
export const browserEffectsRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("browserControl"), data: browserControls }),
  z.strictObject({ op: z.literal("browserToolbar"), data: browserToolbar }),
]);
export type BrowserCommand = z.infer<typeof browserControls>;
export type ToolbarInput = z.infer<typeof browserToolbar>;
export type BrowserEffectsReplies = {
  browserControl: BrowserState;
  browserToolbar: {
    address: string;
    agent: boolean;
    detail?: string;
    png?: string;
    always?: boolean;
  };
};
