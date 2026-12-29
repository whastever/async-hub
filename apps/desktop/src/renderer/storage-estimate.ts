import type { DiskReport } from "../../../../packages/protocol/src";

/** 合并独立的逻辑字节，按路径跳过重复、嵌套目录和额外的备份回执。 */
export function storageEstimate(report: DiskReport) {
  const { sessions, database, protection, trees } = report;
  const roots: string[] = [];
  let bytes = 0;
  let partial = !!(
    report.incomplete ||
    protection.unknown ||
    database.bytes === undefined
  );
  /** 对不区分大小写的平台做保守去重，宁可标出下限也不重复相加。 */
  function key(path: string) {
    return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  }
  const sources = [sessions, ...(report.standalone ?? []), ...trees].sort(
    (a, b) => a.path.length - b.path.length,
  );
  for (const item of sources) {
    const path = key(item.path);
    if (!item.usage || item.usage.incomplete) partial = true;
    if (!item.usage) continue;
    if (
      !path ||
      roots.some((root) => root === path || path.startsWith(root + "/"))
    ) {
      partial = true;
      continue;
    }
    roots.push(path);
    bytes += item.usage.bytes;
  }
  const file = key(database.path);
  if (roots.some((root) => file === root || file.startsWith(root + "/")))
    partial = true;
  else {
    bytes += (database.bytes ?? 0) + protection.bytes;
    roots.push(file);
  }
  // 子目录或缺失目录已被排除，只扣掉实际纳入总量的重复文件。
  const included = new Set(roots);
  for (const link of report.sharedFiles ?? []) {
    const count = link.roots.filter((path) => included.has(key(path))).length;
    if (count > 1) bytes -= link.bytes * (count - 1);
  }
  return { bytes: Math.max(0, bytes), partial: partial || bytes < 0 };
}
