import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  Problem,
  type ChatReplies,
  type ChatRequest,
} from "@orbit/protocol";
import { identity } from "../development/project-folders";
import { contains } from "../development/project-snapshot";

// 只记录已由系统选择器确认的目录。上个目录的副本待新文件发布成功后再按编号清理。
export const storageSchema = `
  CREATE TABLE IF NOT EXISTS chat_storage(slot INTEGER PRIMARY KEY CHECK(slot=1),path TEXT NOT NULL,stamp TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chat_storage_cleanup(
    id TEXT NOT NULL,day TEXT NOT NULL,path TEXT NOT NULL,stamp TEXT NOT NULL,PRIMARY KEY(id,path)
  );
`;
type Root = { path: string; stamp: string };
type Action = Extract<ChatRequest, { op: "chatStorage" }>["action"];
const unavailable =
  "聊天副本目录已移动、被替换或不可写，请重新选择位置或恢复默认";

/** 复核目录身份，外置盘失联时不可在同名挂载点继续写入。 */
function checked(root: Root) {
  if (identity(root.path) !== root.stamp) throw new Problem(unavailable);
  accessSync(root.path, constants.W_OK);
  return root.path;
}

/** 本机配置与普通数据导出隔离，窗口只能发送操作名。 */
export class ChatStorage {
  private readonly profile: string;
  private readonly defaultPath: string;
  private custom?: Root;

  /** 默认路径保持与旧版 sessions 完全一致。 */
  constructor(
    private db: DatabaseSync,
    file: string,
  ) {
    this.profile = realpathSync.native(dirname(file));
    this.defaultPath = join(this.profile, "sessions");
    this.custom = db
      .prepare("SELECT path,stamp FROM chat_storage WHERE slot=1")
      .get() as Root | undefined;
  }

  /** 打开或写入时才创建默认目录，绝不自动重建授权丢失的外部目录。 */
  current(create = true) {
    if (this.custom) return checked(this.custom);
    const path = this.defaultPath;
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      if (!create) return path;
      mkdirSync(path, { mode: 0o700 });
    }
    return checked({ path, stamp: identity(path) });
  }

  /** 只使用单独的空子目录，避免覆盖现有资料或把副本嵌入登录和原生会话目录。 */
  private destination(selected?: string): Root {
    if (
      !selected ||
      !isAbsolute(selected) ||
      /[\p{Cc}\p{Cf}]/u.test(selected) ||
      !lstatSync(selected).isDirectory()
    )
      throw new Problem("请通过系统选择器选择本机文件夹");
    const parent = realpathSync.native(selected);
    const path = join(parent, "Orbit Sessions");
    const codex = process.env.CODEX_HOME || join(homedir(), ".codex");
    // 同一路径也可能换过磁盘。仅在用户重新选择时允许创建或接管空目录。
    const reselect = this.custom?.path === path;
    if (
      contains(this.profile, path) ||
      (this.custom && !reselect && contains(this.custom.path, path)) ||
      contains(codex, path) ||
      (lstatSync(codex, { throwIfNoEntry: false }) &&
        contains(realpathSync.native(codex), path)) ||
      parent
        .split(sep)
        .some((name) => /^(?:\.git|\.codex|\.aws|\.ssh|\.gnupg)$/i.test(name))
    )
      throw new Problem("请在应用数据、当前副本及凭据目录之外选择存储位置");
    if (!lstatSync(path, { throwIfNoEntry: false }))
      mkdirSync(path, { mode: 0o700 });
    const root = { path, stamp: identity(path) };
    if (this.custom && reselect && root.stamp === this.custom.stamp) {
      checked(this.custom);
      return this.custom;
    }
    if (readdirSync(checked(root)).length)
      throw new Problem("所选位置已有非空的 Orbit Sessions，请选择其他文件夹");
    return root;
  }

  /** 更新路径和重建队列共用事务，失败时继续使用原目录。 */
  private switchTo(next?: Root) {
    if (this.custom === next) return;
    let previous = this.custom;
    if (
      !previous &&
      lstatSync(this.defaultPath, { throwIfNoEntry: false })?.isDirectory()
    )
      previous = { path: this.defaultPath, stamp: identity(this.defaultPath) };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (previous)
        this.db
          .prepare(
            `INSERT OR REPLACE INTO chat_storage_cleanup(id,day,path,stamp)
        SELECT id,day,?,? FROM chat_session_files WHERE day IS NOT NULL AND id NOT IN (SELECT id FROM orbit_records WHERE kind=\'standalone-session\')`,
          )
          .run(previous.path, previous.stamp);
      this.db
        .prepare("DELETE FROM chat_storage_cleanup WHERE path=?")
        .run(next?.path ?? this.defaultPath);
      this.db.exec(
        "DELETE FROM chat_storage; UPDATE chat_session_files SET dirty=1",
      );
      if (next)
        this.db
          .prepare("INSERT INTO chat_storage(slot,path,stamp) VALUES(1,?,?)")
          .run(next.path, next.stamp);
      this.db.exec("COMMIT");
      this.custom = next;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 新位置完成单个会话后清理旧的受管副本，旧盘不可用不会阻止新位置继续使用。 */
  cleanup(id: string, prune: (path: string, day: string) => void) {
    const rows = this.db
      .prepare("SELECT path,stamp,day FROM chat_storage_cleanup WHERE id=?")
      .all(id);
    for (const row of rows) {
      const root = row as Root & { day: string };
      try {
        if (root.path === (this.custom?.path ?? this.defaultPath)) continue;
        prune(checked(root), root.day);
        this.db
          .prepare("DELETE FROM chat_storage_cleanup WHERE id=? AND path=?")
          .run(id, root.path);
      } catch {
        // 保留待办，目录不可用或已替换时不绕开身份检查。
      }
    }
  }

  /** 启动时对已经发布但没有清理成功的旧副本再核对一次。 */
  retryCleanup(prune: (path: string, day: string, id: string) => void) {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT c.id FROM chat_storage_cleanup c
      LEFT JOIN chat_session_files f ON f.id=c.id WHERE f.dirty=0 OR f.id IS NULL`,
      )
      .all();
    for (const row of rows)
      this.cleanup(String(row.id), (root, day) =>
        prune(root, day, String(row.id)),
      );
  }

  /** 设置页提供同一份真实路径与副本进度，无法访问时仍能恢复默认。 */
  handle(action: Action, selected?: string): ChatReplies["chatStorage"] {
    try {
      if (action === "pick") this.switchTo(this.destination(selected));
      if (action === "reset") {
        if (!lstatSync(this.defaultPath, { throwIfNoEntry: false }))
          mkdirSync(this.defaultPath, { mode: 0o700 });
        checked({ path: this.defaultPath, stamp: identity(this.defaultPath) });
        this.switchTo();
      }
      if (action === "open") this.current();
    } catch (error) {
      throw error instanceof Problem ? error : new Problem(unavailable);
    }
    let available = true;
    try {
      this.current(false);
    } catch {
      available = false;
    }
    const counts = this.db
      .prepare(
        `SELECT count(*) FILTER (WHERE dirty=1) pending,
      count(*) FILTER (WHERE dirty=-1) failed,
      (SELECT count(*) FROM chat_storage_cleanup) cleanup FROM chat_session_files`,
      )
      .get()!;
    return {
      path: this.custom?.path ?? this.defaultPath,
      defaultPath: this.defaultPath,
      custom: !!this.custom,
      available,
      pending: Number(counts.pending),
      failed: Number(counts.failed),
      cleanup: Number(counts.cleanup),
    };
  }
}
