import { lstatSync } from "node:fs";
import type {
  DiskReport,
  DirectoryUsage,
} from "@orbit/protocol";
import { directoryUsage } from "./directory-usage";
import { identity } from "../development/project-folders";
import type { Worktrees } from "../development/project-worktree";
import type { Store } from "../store";

// 同一次统计有多个入口，复用未完成的只读扫描，避免反复点击堆积磁盘访问。
const scanning = new WeakMap<Store, Promise<DiskReport>>();
/** 主库、保护副本和聊天副本分列，最后换机包只用成功回执，不探测用户的备份位置。 */
export function deviceStorage(db: Store, trees: Worktrees) {
  const running = scanning.get(db);
  if (running) return running;
  const report = scan(db, trees).finally(() => scanning.delete(db));
  scanning.set(db, report);
  return report;
}

/** 本机默认目录尚未创建时显示空目录；外部目录不可读或身份失效时保留未知。 */
async function scan(db: Store, trees: Worktrees): Promise<DiskReport> {
  const location = db.chatStorage("read");
  // 文件身份只在单次扫描内使用。前端按最终纳入的目录交集扣除硬链接。
  const links = new Map<string, { bytes: number; roots: string[] }>();
  let changed = false;
  /** 多次观测同一文件时保留逻辑字节下限，变化中的统计标为不完整。 */
  function linked(root: string, key: string, bytes: number) {
    const row = links.get(key) ?? { roots: [], bytes };
    if (row.bytes !== bytes) changed = true;
    row.bytes = Math.max(row.bytes, bytes);
    row.roots.push(root);
    links.set(key, row);
  }
  const disk = db.assets.disk(linked);
  const last = db.record<{ bytes: number; time: number }>("backupMeta", "last");
  const sessions: { path: string; usage?: DirectoryUsage } = {
    path: location.path,
  };
  const inventory = trees.inventory(linked);
  const budget = { left: 80000, until: Date.now() + 6000, linked };
  if (location.available) {
    try {
      if (
        !location.custom &&
        !lstatSync(location.path, { throwIfNoEntry: false })
      )
        sessions.usage = { files: 0, bytes: 0, media: 0 };
      else
        sessions.usage = await directoryUsage(
          location.path,
          identity(location.path),
          budget,
        );
      const current = db.chatStorage("read");
      if (!current.available || current.path !== location.path)
        delete sessions.usage;
    } catch {
      delete sessions.usage;
    }
  }
  // 独立聊天可能继续使用以前的受管目录。只接受仍有会话绑定且原生许可和目录身份均未变化的位置。
  const standalone: NonNullable<DiskReport["standalone"]> = [];
  const used = new Map<string, string>();
  for (const entry of db.records<{ path: string; stamp: string }>(
    "standalone-session",
  )) {
    if (used.has(entry.path) && used.get(entry.path) !== entry.stamp)
      changed = true;
    used.set(entry.path, entry.stamp);
  }
  for (const [path, stamp] of used) {
    if (!path || path === location.path) continue;
    const root: DiskReport["sessions"] = { path };
    standalone.push(root);
    if (!stamp || db.record<string>("standalone-allowed", path) !== stamp)
      continue;
    root.usage = await directoryUsage(path, stamp, budget);
    if (db.record<string>("standalone-allowed", path) !== stamp)
      delete root.usage;
  }
  const result = await inventory;
  const sharedFiles = [...links.values()]
    .map((item) => {
      const roots = item.roots.filter((path, i, a) =>
        path === disk.database.path
          ? disk.database.bytes !== undefined
          : a.indexOf(path) === i,
      );
      return { bytes: item.bytes, roots };
    })
    .filter((item) => item.roots.length > 1);
  return {
    ...disk,
    ...result,
    ...(changed ? { incomplete: true } : {}),
    ...(standalone.length ? { standalone } : {}),
    ...(sharedFiles.length ? { sharedFiles } : {}),
    scannedAt: Date.now(),
    sessions,
    lastBackup: last && { bytes: last.bytes, time: last.time },
  };
}
