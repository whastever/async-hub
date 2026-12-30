import { constants, copyFileSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Problem } from "@orbit/protocol";
import { identity } from "../development/project-folders";
import {
  checkDevelopmentFile,
  verifyDevelopment,
  type DevelopmentProfile,
} from "@orbit/protocol/data/development-profile";

/** SQLite 的只读连接仍可能在原目录创建 WAL 和共享内存。正常退出后只检查不可变主文件。 */
function inspectDatabase(profile: DevelopmentProfile) {
  if (!lstatSync(profile.database, { throwIfNoEntry: false })) return;
  const wal = profile.database + "-wal";
  const pending = lstatSync(wal, { throwIfNoEntry: false })?.size;
  // 异常退出后 immutable 会遗漏 WAL 中的已提交变更。只在持有应用锁的恢复期核对独立快照。
  const temp = pending ? mkdtempSync(join(profile.temp, "sqlite-check-")) : undefined;
  try {
    let source = pathToFileURL(profile.database).href + "?immutable=1";
    if (temp) {
      source = join(temp, "hub.sqlite");
      copyFileSync(profile.database, source, constants.COPYFILE_FICLONE);
      copyFileSync(wal, source + "-wal", constants.COPYFILE_FICLONE);
    }
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      checkLocations(profile, db);
    } finally {
      db.close();
    }
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}

/** 先核对归属和重启后会自动使用的目录。Store 构造时就会迁移、补写和清理镜像。 */
function checkLocations(profile: DevelopmentProfile, db: DatabaseSync) {
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  );
  if (
    !tables.has("orbit_records") ||
    db.prepare("SELECT data FROM orbit_records WHERE kind='development' AND id='profile'").get()
      ?.data !== JSON.stringify(profile.id)
  )
    throw new Problem("当前数据库不属于这个开发目录，已停止打开");
  for (const table of ["chat_storage", "chat_storage_cleanup"]) {
    if (!tables.has(table)) continue;
    for (const row of db.prepare("SELECT DISTINCT path,stamp FROM " + table).iterate()) {
      const path = String(row.path);
      if (table !== "chat_storage_cleanup" || path !== profile.sessions)
        checkDevelopmentFile(profile, path);
      if (identity(path) !== row.stamp) throw new Problem("聊天副本目录已被替换");
    }
  }
  const locations = db.prepare(`
      SELECT DISTINCT json_extract(data,'$.path') AS path,
        json_extract(data, CASE WHEN kind='treePolicy' THEN '$.identity' ELSE '$.stamp' END) AS stamp
      FROM orbit_records
      WHERE kind IN ('standalone-root','standalone-session') OR (kind='treePolicy' AND id='home')
    `);
  for (const row of locations.iterate()) {
    const path = String(row.path);
    checkDevelopmentFile(profile, path);
    if (identity(path) !== row.stamp) throw new Problem("已授权目录的身份已改变");
  }
  // 旧的未绑定模型在 Chat 构造时就可能预热。开发版没有任何需要兼容的本机登录。
  if (
    (tables.has("codex_accounts") &&
      db
        .prepare(
          "SELECT 1 FROM codex_accounts WHERE json_extract(data,'$.source') IS NOT 'managed' LIMIT 1",
        )
        .get()) ||
    (tables.has("chat_providers") &&
      db
        .prepare(
          "SELECT 1 FROM chat_providers WHERE json_extract(data,'$.protocol')='codex' AND NOT coalesce(length(json_extract(data,'$.codexAuthId')),0) LIMIT 1",
        )
        .get())
  )
    throw new Problem("开发版只允许使用独立登录的 Codex");
}

/** 区分持久归属错误与偶发引擎故障，阻止主进程在相同路径上反复重试。 */
export class DevelopmentProfileError extends Error {}

/** 只接受主进程确认的根和代际编号，打开可写连接前重新推导并匹配库名。 */
export function checkDevelopmentStore(
  file: string,
  identity: Pick<DevelopmentProfile, "id" | "root">,
) {
  try {
    if (!identity.root || !identity.id) throw Error();
    const profile = verifyDevelopment(identity.root, identity.id);
    if (file !== profile.database) throw Error();
    inspectDatabase(profile);
    return profile;
  } catch {
    throw new DevelopmentProfileError("开发库、账号或自选目录与当前开发身份不符");
  }
}
