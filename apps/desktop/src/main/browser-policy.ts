import {
  agentActions,
  type BrowserAgentAction,
  type LocalBrowsing,
  type BrowserRecords,
  type SiteCategory,
  type Prefs,
  Problem,
} from "../../../../packages/protocol/src";
import { replyWebUrl, browserAction } from "./reply-actions";

// 仅把本次版本经过确认的开关用于浏览主机，旧版演示选择不产生授权。
export type BrowserPrefs = Pick<
  Prefs,
  "browserMode" | "trustedSites" | "appliedPreferences"
>;
export const blockedAdDomains = [
  "doubleclick.net",
  "googlesyndication.com",
  "adservice.google.com",
];
const defaults: Record<SiteCategory, string> = {
  摄像头: "询问",
  麦克风: "询问",
  位置: "询问",
  剪贴板: "询问",
  通知: "询问",
  声音: "允许",
  JavaScript: "允许",
  图像: "允许",
  "第三方 Cookie": "阻止",
  自动下载: "询问",
  后台同步: "阻止",
  嵌入内容: "询问",
  弹出式窗口和重定向: "阻止",
  干扰性广告: "阻止",
  "USB 设备": "询问",
  "受保护内容 ID": "阻止",
  协议处理程序: "询问",
};
/** 确认目标优先级。插件只接管内置阅读器支持的格式，不接受第三方的任意重定向。 */
export function routeWeb(
  raw: string,
  prefs: BrowserPrefs,
  connected: boolean,
  external = false,
) {
  const action = browserAction(raw, prefs),
    u = new URL(action.href),
    d = prefs.appliedPreferences;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  const review = /\/(?:pull|merge_requests)\/\d+(?:\/|$)/i.test(u.pathname);
  const plugin =
    d?.browserPlugin === true &&
    /\.(?:png|jpe?g|webp|gif|txt|md)$/i.test(u.pathname);
  const match = local
    ? d?.localLink
    : review
      ? d?.reviewLink
      : plugin
        ? d?.pluginLink
        : undefined;
  if (
    !external &&
    !action.copy &&
    match === "内置浏览器" &&
    (!connected || !d?.embedded)
  )
    throw new Problem("请先在设置中连接内置浏览器，或将此类链接改为系统浏览器");
  const embedded =
    !external &&
    !action.copy &&
    connected &&
    d?.embedded === true &&
    match !== "系统默认浏览器";
  return {
    ...action,
    embedded,
    title: embedded ? "在 Orbit 内置浏览器中打开？ · " + u.host : action.title,
  };
}
/** 解释当前请求的有效权限。来源由宿主计算，不能把配置中的「允许」直接当成授权。 */
export function agentDecision(
  data: LocalBrowsing,
  prefs: BrowserPrefs,
  raw: string,
  action: BrowserAgentAction,
) {
  const d = prefs.appliedPreferences;
  const block = (reason: string) => ({ value: "阻止", reason });
  if (!d?.embedded) return block("未启用内置浏览器");
  if (!d.browserPlugin) return block("未启用浏览插件");
  if (action === "historyAccess" && !d.allowHistory)
    return block("未允许访问浏览历史");
  try {
    const location = browserAction(raw, prefs);
    if (location.copy) return block("外链只允许复制");
    const origin = new URL(location.href).origin,
      override = data.agents[origin]?.[action];
    const value = override ?? d[action] ?? "询问";
    if (typeof value !== "string" || !["允许", "阻止", "询问"].includes(value))
      return block("无法识别该权限");
    return { value, reason: override ? "站点例外" : "继承全局默认" };
  } catch {
    return block(
      prefs.browserMode === "trusted" ? "不在可信来源内" : "地址无效",
    );
  }
}
/** 每种动作独立授予；工具页本身需额外通过浏览许可。 */
export function agentPolicy(
  data: LocalBrowsing,
  prefs: BrowserPrefs,
  raw: string,
  action: BrowserAgentAction,
) {
  return agentDecision(data, prefs, raw, action).value;
}
/** 同时显示单项规则和其他必需条件，不把上层限制写回用户的站点例外。 */
export function agentSummaries(
  data: LocalBrowsing,
  prefs: BrowserPrefs,
  origin: string,
) {
  const browse = agentDecision(data, prefs, origin, "browse");
  return Object.fromEntries(
    agentActions.map((action) => {
      const { value, reason } = agentDecision(data, prefs, origin, action);
      const note =
        value === "阻止"
          ? ""
          : browse.value === "阻止"
            ? " · 当前浏览已阻止"
            : action === "download" &&
                sitePolicy(data, origin, "自动下载") === "阻止"
              ? " · 网站自动下载已阻止"
              : action === "upload"
                ? " · 文件仍需逐次确认"
                : "";
      return [action, value + " · " + reason + note];
    }),
  );
}
/** 仅识别宿主明确报告的管理员拦截。返回来源用于本页提示，不凭单次失败推断整站禁用。 */
export function administratorBlock(
  expected: string,
  url: string,
  description: string,
  main: boolean,
) {
  return (
    main &&
    URL.parse(url)?.origin === expected &&
    /^(?:net::)?ERR_BLOCKED_BY_ADMINISTRATOR$/.test(description)
  );
}
/** 仅匹配规范的精确来源。任一未知值保守拒绝。 */
export function sitePolicy(
  data: LocalBrowsing,
  raw: string,
  name: SiteCategory,
): string {
  const target = URL.parse(raw);
  if (!target || !["http:", "https:"].includes(target.protocol)) return "阻止";
  const entry = data.locations[name];
  return entry?.rules[target.origin] ?? entry?.base ?? defaults[name];
}
/** 网络层按主文档来源限制图像、子框架、常见广告资源和脚本。 */
export function resourcePolicy(
  data: LocalBrowsing,
  page: string,
  raw: string,
  kind: string,
) {
  const target = URL.parse(raw),
    top = URL.parse(page);
  if (!target || !top) return "阻止";
  const policy = (name: SiteCategory) => sitePolicy(data, page, name);
  if (kind === "image" && policy("图像") !== "允许") return "阻止";
  if (kind === "script" && policy("JavaScript") !== "允许") return "阻止";
  if (
    kind !== "mainFrame" &&
    policy("干扰性广告") === "阻止" &&
    blockedAdDomains.some(
      (h) => target.hostname === h || target.hostname.endsWith("." + h),
    )
  )
    return "阻止";
  if (kind === "subFrame" && target.origin !== top.origin)
    return sitePolicy(data, target.origin, "嵌入内容");
  return "允许";
}
/** 第三方请求按完整来源区分，范围比只比较可注册域更严格。 */
export function stripThirdParty(
  data: LocalBrowsing,
  main: string,
  target: string,
  kind: string,
) {
  return (
    kind !== "mainFrame" &&
    URL.parse(main)?.origin !== URL.parse(target)?.origin &&
    sitePolicy(data, main, "第三方 Cookie") !== "允许"
  );
}
/** 消除请求头大小写差异，不允许站点覆写隐私控制。 */
export function stripHeaders<T extends string | string[]>(
  values: Record<string, T>,
  keys: string[],
) {
  return Object.fromEntries(
    Object.entries(values).filter(([k]) => !keys.includes(k.toLowerCase())),
  );
}
/** 只有能归属于某项设置的授权才交给宿主批准。 */
export function mediaPolicies(
  permission: string,
  media?: string[],
): SiteCategory[] {
  if (permission === "media") {
    if (!media?.length || media.some((m) => m !== "audio" && m !== "video"))
      return [];
    return media.map((m) => (m === "audio" ? "麦克风" : "摄像头"));
  }
  const map: Record<string, SiteCategory> = {
    geolocation: "位置",
    "geolocation-approximate": "位置",
    notifications: "通知",
    "clipboard-read": "剪贴板",
    "clipboard-sanitized-write": "剪贴板",
    "deprecated-sync-clipboard-read": "剪贴板",
    "background-sync": "后台同步",
    "periodic-background-sync": "后台同步",
    mediaKeySystem: "受保护内容 ID",
    usb: "USB 设备",
  };
  return Object.hasOwn(map, permission) ? [map[permission]] : [];
}
/** 只接收手选导出文件的清单。普通导入不允许携带认证信息或自动启用扩展。 */
export function mergeBrowserRecords(
  existing: BrowserRecords,
  incoming: BrowserRecords,
) {
  let added = 0,
    duplicates = 0;
  const next = structuredClone(existing);
  for (const key of ["书签", "历史记录", "下载记录", "扩展程序"] as const) {
    const rows = next[key];
    const identity = (item: (typeof rows)[number]) =>
      JSON.stringify([
        key === "扩展程序" ? item.origin : (item.url ?? item.origin),
        key === "历史记录" ? [item.time, item.title, item.agent] : null,
      ]);
    const known = new Set(rows.map(identity));
    for (const item of incoming[key]) {
      const raw = replyWebUrl(item.url ?? item.origin),
        u = new URL(raw);
      if (
        (u.protocol !== "https:" &&
          !["localhost", "[::1]", "127.0.0.1"].includes(u.hostname)) ||
        (item.time && item.time > Date.now())
      )
        throw new Problem("导入仅支持 HTTPS 或本机网址与有效历史时间");
      if (key === "扩展程序" && u.protocol !== "https:")
        throw new Problem("扩展仅支持 HTTPS 来源");
      const id = identity(item);
      if (known.has(id)) {
        duplicates++;
        continue;
      }
      known.add(id);
      rows.push(item);
      added++;
    }
    if (rows.length > 2000) throw new Problem(key + "超出本机配置容量，未写入");
    if (key === "历史记录" || key === "下载记录")
      rows.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  }
  return { next, added, duplicates };
}
/** 从已审核的内置样式中选择，禁止加载导入文件中的脚本、样式和扩展包。 */
export function pageExtension(data: LocalBrowsing, raw: string) {
  const origin = URL.parse(raw)?.origin,
    extension = origin ? data.extensions[origin] : undefined;
  if (!extension?.enabled) return "";
  switch (extension.mode) {
    case "放大文字":
      return "html { font-size:125% !important }";
    case "隐藏图片":
      return "img,picture,svg { visibility:hidden !important }";
    case "阅读配色":
      return "body,main,article,p,section { background:#fff9e8 !important; color:#282219 !important; }";
  }
}

/** 后台同步还需当前可信的 HTTPS 来源与脚本许可。单次浏览工具和普通未授权网页始终拒绝。 */
export function canSynchronize(
  data: LocalBrowsing,
  prefs: BrowserPrefs,
  origin: string,
  agent: boolean,
) {
  return (
    !agent &&
    origin.startsWith("https://") &&
    !!prefs.appliedPreferences?.embedded &&
    prefs.browserMode !== "copy" &&
    !!prefs.trustedSites?.includes(origin) &&
    sitePolicy(data, origin, "JavaScript") === "允许" &&
    sitePolicy(data, origin, "后台同步") === "允许"
  );
}
