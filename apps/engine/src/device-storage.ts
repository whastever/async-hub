import { lstatSync } from "node:fs";
import type { DiskReport, DirectoryUsage } from "../../../packages/protocol/src";
import { directoryUsage } from "./directory-usage";
import { identity } from "./project-folders";
import type { Worktrees } from "./project-worktree";
import type { Store } from "./store";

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
  const disk = db.assets.disk();
  const last = db.record<{ bytes: number; time: number }>("backupMeta", "last");
  const sessions: { path: string; usage?: DirectoryUsage } = { path: location.path };
  const inventory = trees.inventory();
  if (location.available) {
    try {
      if (!location.custom && !lstatSync(location.path, { throwIfNoEntry: false }))
        sessions.usage = { files: 0, bytes: 0, media: 0 };
      else
        sessions.usage = await directoryUsage(location.path, identity(location.path), {
          left: 80000,
          until: Date.now() + 6000,
        });
      const current = db.chatStorage("read");
      if (!current.available || current.path !== location.path) delete sessions.usage;
    } catch {
      delete sessions.usage;
    }
  }
  return {
    ...disk,
    ...(await inventory),
    sessions,
    lastBackup: last && { bytes: last.bytes, time: last.time },
  };
}
