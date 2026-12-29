import { previewAddress } from "../extensions/connection-preview";

export type BrowseItem = {
  title: string;
  importedFrom?: string;
  origin: string;
  url?: string;
  time?: number;
  agent: boolean;
  permissions: string[];
};
export const categories = ["书签", "历史记录", "扩展程序", "下载记录"] as const;
export type BrowseCategory = (typeof categories)[number];
export type BrowseList = Record<BrowseCategory, BrowseItem[]>;
export const noItems: BrowseList = {
  书签: [],
  历史记录: [],
  扩展程序: [],
  下载记录: [],
};
// 仅处理用户选择的预览文件中的四种明文目录，永不枚举浏览器用户目录。
const fields = ["bookmarks", "history", "extensions", "downloads"] as const;

/** 对手选的 JSON 预览只提取可见标题与来源，默认剔除路径。仅在明选导入时保留路径，账号和查询始终拒绝。 */
export function parseBrowseList(value: unknown, importPaths = false) {
  if (
    !value ||
    typeof value !== "object" ||
    !fields.some((f) => Object.hasOwn(value, f))
  )
    throw Error("format");
  let skipped = 0,
    duplicate = 0;
  const result: BrowseList = { ...noItems };
  for (const [index, key] of fields.entries()) {
    const list = (value as Record<string, unknown>)[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 2000) throw Error("limit");
    const rows: BrowseItem[] = [],
      seen = new Set<string>();
    for (const row of list) {
      if (
        !row ||
        typeof row !== "object" ||
        typeof row.url !== "string" ||
        !previewAddress(row.url, true)
      ) {
        skipped++;
        continue;
      }
      const url = new URL(row.url);
      const title =
        typeof row.title === "string" ? row.title.trim().slice(0, 160) : "";
      const time =
        Number.isSafeInteger(row.time) && row.time > 0 && row.time <= Date.now()
          ? Number(row.time)
          : undefined;
      const id = JSON.stringify([url.href, title, time, row.agent === true]);
      if (seen.has(id)) {
        duplicate++;
        continue;
      }
      seen.add(id);
      const permissions = Array.isArray(row.permissions)
        ? row.permissions
            .filter((v: unknown) => typeof v === "string")
            .slice(0, 32)
            .map((v: string) => v.slice(0, 80))
        : [];
      rows.push({
        title: title || url.hostname,
        origin: url.origin,
        ...(importPaths ? { url: url.href } : {}),
        time,
        agent: row.agent === true,
        permissions,
      });
    }
    result[categories[index]] = rows;
  }
  return { result, skipped, duplicate };
}
