import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Problem, type Prefs } from "../../../../packages/protocol/src";

/** 系统浏览器只接收无凭据的规范网页地址，确认框和实际打开共用同一串地址。 */
export function replyWebUrl(raw: string) {
  const url = URL.parse(raw);
  if (
    !/^https?:\/\//i.test(raw) ||
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    /[\x00-\x20\x7f\\]/.test(raw)
  )
    throw new Problem("仅支持不含账号密码的 HTTP 或 HTTPS 地址");
  return url.href;
}

/** 网页显示和操作共用规范目标。可信名单只收窄入口，任何站点仍需本人确认。 */
export function browserAction(raw: string, prefs: Pick<Prefs, "trustedSites" | "browserMode">) {
  const href = replyWebUrl(raw),
    url = new URL(href);
  const trusted = url.protocol === "https:" && !!prefs.trustedSites?.includes(url.origin);
  if (prefs.browserMode === "trusted" && !trusted)
    throw new Problem("已拦截未登记的站点 " + url.origin + "，可在设置的「浏览器」中管理");
  const copy = prefs.browserMode === "copy";
  return {
    href,
    copy,
    title: (copy ? "复制网页地址？" : "在系统浏览器中打开？") + " · " + url.host,
    detail:
      (trusted
        ? "已登记可信站点"
        : url.protocol === "http:"
          ? "未加密的 HTTP 站点"
          : "未登记的站点") +
      "\n" +
      url.origin +
      "\n\n" +
      href,
  };
}

/** 从引擎重新核准的仓库根目录逐段检查，拒绝跳出目录、网络共享及符号链接。 */
export async function replyFile(root: string, raw: string) {
  const invalid = new Problem("请选择已授权仓库中的普通文件");
  const pathPart =
    process.platform === "win32" ? raw.replace(/^[a-z]:[\\/]/i, "") : raw;
  if (
    /^[\\/]{2}|[\x00-\x1f\x7f]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw) ||
    pathPart.includes(":")
  )
    throw invalid;
  const file = resolve(root, raw);
  const path = relative(root, file);
  if (!path || isAbsolute(path) || path.split(sep)[0] === "..") throw invalid;
  let current = root;
  try {
    for (const segment of path.split(sep)) {
      current = resolve(current, segment);
      const entry = await lstat(current);
      if (
        entry.isSymbolicLink() ||
        (current === file ? !entry.isFile() : !entry.isDirectory())
      )
        throw invalid;
    }
    if ((await realpath(file)) !== file) throw invalid;
    return file;
  } catch {
    throw invalid;
  }
}
