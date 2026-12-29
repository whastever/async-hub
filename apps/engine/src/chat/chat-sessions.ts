import {gzipSync} from "node:zlib";
import {identity} from "../development/project-folders";
import { ChatStorage, storageSchema } from "./chat-storage";
import { stamp } from "../development/project-snapshot";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ChatThread, ChatTurn } from "@orbit/protocol";

// 和原记录共用事务，覆盖分支、换机导入、附件清理及旧版本写入。删除后保留定位直到副本清理成功。
const changes = [
  ["chat_threads", "INSERT", "new.id"],
  ["chat_threads", "UPDATE", "new.id"],
  ["chat_threads", "DELETE", "old.id"],
  ["chat_turns", "INSERT", "new.thread"],
  ["chat_turns", "UPDATE", "new.thread"],
  ["chat_turns", "DELETE", "old.thread"],
];
export const sessionTriggers = changes.map(
  ([table, event]) => "mirror_" + table + "_" + event,
);
export const sessionSchema = `
  ${storageSchema}
  CREATE TABLE IF NOT EXISTS chat_session_files(id TEXT PRIMARY KEY, day TEXT, dirty INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS chat_session_manifest(id TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE, files TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS chat_session_dirty ON chat_session_files(dirty) WHERE dirty=1;
  INSERT OR IGNORE INTO chat_session_files(id,dirty) SELECT id,1 FROM chat_threads;
  ${changes
    .map(
      ([table, event, key], i) => `
    CREATE TRIGGER IF NOT EXISTS ${sessionTriggers[i]} AFTER ${event} ON ${table} BEGIN
      INSERT INTO chat_session_files(id,dirty) VALUES(${key},1) ON CONFLICT(id) DO UPDATE SET dirty=1;
    END;`,
    )
    .join("")}
`;

/** 逐层检查目录，拒绝通过符号链接把副本写到用户选择范围之外。 */
function directory(parent: string, name: string, create = true) {
  const path = join(parent, name);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info && create) mkdirSync(path, { mode: 0o700 });
  else if (info && !info.isDirectory()) throw new Error("对话副本目录异常");
  return path;
}

/** 同目录临时文件独占写入，异常不截断上一次成功的文件。 */
function replace(file: string, write: (fd: number) => void) {
  const temp = join(dirname(file), ".orbit-" + randomUUID() + ".tmp");
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      write(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

/** 老编号可能来自导入。只将 UUID 原样用作目录名，其余编号使用确定性的摘要。 */
function folder(id: string) {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
    ? id
    : createHash("sha256").update(id).digest("hex");
}

/** 只比较文件身份和修改时间等属性，不在启动时读取整份聊天或附件内容。 */
function fileStamp(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return info?.isFile() && info.nlink === 1n ? stamp(info) : undefined;
}

/** 文件使用内容摘要命名，原始名称只保存在记录中。仅清理本模块拥有的文件。 */
class SessionFiles {
  // 与上次发布的清单分开，已移除的资源不再进入新清单。
  private keep: Record<string, string> = {};
  /** 清单只从本机数据库读取，外部目录的文件不能指定读取路径。 */
  constructor(
    private root: string,
    private previous: Record<string, string> = {},
    private compressed=false,
  ) {}

  /** 元数据与文件名一并标明编码；不把压缩字节伪装成文本。 */
  get transcript(){return this.compressed?"conversation.jsonl.gz":"conversation.jsonl"}
  /** 主文件及独立资源都要核对。旧版本没有清单时重新发布一次。 */
  intact() {
    if (!this.previous["metadata.json"] || !this.previous[this.transcript])
      return false;
    return Object.entries(this.previous).every(([key, value]) => {
      if (key === "metadata.json" || key === this.transcript)
        return fileStamp(join(this.root, key)) === value;
      const match =
        /^(attachments|images)\/([a-f0-9]{64}\.(?:txt|bin|png|jpeg|webp|gif))$/.exec(
          key,
        );
      return (
        !!match &&
        fileStamp(join(directory(this.root, match[1], false), match[2])) ===
          value
      );
    });
  }

  /** 在原子替换完成后记录最终文件身份，发布失败不向数据库确认。 */
  private record(key: string, file: string) {
    const current = fileStamp(file);
    if (!current) throw new Error("对话副本文件异常");
    this.keep[key] = current;
  }

  /** 主文件每次都会重新生成，资源文件在保存时记录。 */
  manifest() {
    for (const key of ["metadata.json", this.transcript])
      this.record(key, join(this.root, key));
    return JSON.stringify(this.keep);
  }

  /** 不从原路径重新取文件，不打开外部网址。 */
  private save(group: string, bytes: Buffer, suffix: string) {
    const name =
      createHash("sha256").update(bytes).digest("hex") + "." + suffix;
    const key = group + "/" + name;
    if (this.keep[key]) return key;
    const file = join(directory(this.root, group), name);
    const current = fileStamp(file);
    if (current && current === this.previous[key]) this.keep[key] = current;
    else {
      replace(file, (fd) => writeFileSync(fd, bytes));
      this.record(key, file);
    }
    return key;
  }

  /** 仅保存最终位图和已记录的工具预览，不保存流式预览帧。 */
  private image(url: string) {
    const match = /^data:image\/(png|jpeg|webp|gif);base64,/i.exec(url);
    if (match)
      return this.save(
        "images",
        Buffer.from(url.slice(match[0].length), "base64"),
        match[1].toLowerCase(),
      );
  }

  /** 每条消息独占一行。工具只记录公开的操作摘要和状态，不合成供应商调用编号或原始返回。 */
  append(fd: number, turn: ChatTurn) {
    const { id, time, segment, status, choice, providerName, input, reply } =
      turn;
    const common = {
      turnId: id,
      time,
      segment,
      status,
      provider: providerName,
      model: choice.model,
      protocol: choice.protocol,
    };
    const attachments = input.files.map(({ name, type, data, slot }) => ({
      name,
      type,
      slot,
      path: this.save(
        "attachments",
        Buffer.from(data, type === "text" ? "utf8" : "base64"),
        type === "text" ? "txt" : "bin",
      ),
    }));
    // 时间和模型均取自所属轮次，不推算单个操作时间。
    const line = (message: object) => {
      const data=JSON.stringify({ ...common, ...message }) + "\n";
      writeFileSync(fd,this.compressed?gzipSync(data):data);
    };
    line({
      role: "user",
      content: input.text,
      attachments,
      mode: choice.mode,
      snapshot: turn.snapshot,
    });
    const previews = turn.activityImages?.map((url) => this.image(url));
    for (const [index, operation] of Object.entries(turn.operations ?? {})) {
      line({
        role: "tool",
        content: turn.activity?.[Number(index)] ?? "",
        operation,
        images: operation.previewIndexes?.map((i) => previews?.[i]),
      });
    }
    line({
      role: "assistant",
      content: reply,
      usage: turn.stats,
      elapsedMs: turn.elapsedMs,
      images: turn.generatedImages?.map((url) => this.image(url)),
      activity: turn.activity,
      decisions: turn.nativeDecisions,
      plan: turn.plan,
      error: turn.error,
      imageError: turn.imageError,
    });
  }

  /** 删除和保留期清理都只移除受管文件，跳过用户放入的其他文件。 */
  prune(deleted: boolean) {
    for (const group of ["attachments", "images", ""]) {
      const path = group ? directory(this.root, group, false) : this.root;
      if (!lstatSync(path, { throwIfNoEntry: false })) continue;
      for (const name of readdirSync(path)) {
        const file = join(path, name);
        if (group && this.keep[group + "/" + name]) continue;
        if (
          /^\.orbit-[a-f0-9-]{36}\.tmp$/.test(name) ||
          (group
            ? /^[a-f0-9]{64}\.(txt|bin|png|jpeg|webp|gif)$/.test(name)
            : (deleted && ["conversation.jsonl", "conversation.jsonl.gz", "metadata.json"].includes(name))||
              (!deleted && name!==this.transcript && ["conversation.jsonl","conversation.jsonl.gz"].includes(name)&& !!this.previous[name]&&this.previous[name]===fileStamp(file)))
        )
          unlinkSync(file);
      }
      if ((group || deleted) && !readdirSync(path).length) rmdirSync(path);
    }
  }
}

/** SQLite 始终是唯一读取来源。分会话补写，磁盘错误保留待办，不打断已成功的发送。 */
export class ChatSessions {
  private scheduled?: NodeJS.Immediate;
  private retry?: NodeJS.Timeout;
  private readonly locationSettings: ChatStorage;
  private readonly compressed:boolean;
  // 只核对文件属性，缺失时逐个从库内回填，不在启动时载入附件。
  private readonly check: { id: string; day: string }[];
  /** 首次启动或异常退出后继续未完成工作。 */
  constructor(
    private db: DatabaseSync,
    path: string,
  ) {
    this.locationSettings = new ChatStorage(db, path);
    this.compressed=this.db.prepare("SELECT json_extract(data,'$.appliedPreferences.compress') AS value FROM prefs WHERE id=1").get()?.value===1;
    this.locationSettings.retryCleanup((root, day, id) =>
      this.prunePrevious(root, day, id),
    );
    this.db.exec("UPDATE chat_session_files SET dirty=1 WHERE dirty=-1");
    this.check = this.db
      .prepare("SELECT id, day FROM chat_session_files WHERE dirty=0")
      .all() as { id: string; day: string }[];
    this.schedule();
  }

  /** 只在路径切换完成后启动分批重建，不阻塞设置页和正常对话。 */
  storage(...args: Parameters<ChatStorage["handle"]>) {
    if (args[0] === "retry") {
      this.db.exec("UPDATE chat_session_files SET dirty=1 WHERE dirty=-1");
      this.locationSettings.retryCleanup((root, day, id) =>
        this.prunePrevious(root, day, id),
      );
    }
    const info = this.locationSettings.handle(...args);
    if (args[0] === "pick" || args[0] === "reset" || args[0] === "retry")
      this.schedule();
    return info;
  }

  /** 清理已复制会话以及空的年月日目录，始终保留所选目录和其他文件。 */
  private prunePrevious(root: string, day: string, id: string) {
    const path = this.location(id, day, false, root);
    new SessionFiles(path).prune(true);
    this.pruneDate(path);
  }

  /** 清理最后一个会话后允许再次选择该空目录。 */
  private pruneDate(path: string) {
    let parent = dirname(path);
    for (let depth = 0; depth < 3; depth++) {
      if (
        lstatSync(parent, { throwIfNoEntry: false }) &&
        !readdirSync(parent).length
      )
        rmdirSync(parent);
      parent = dirname(parent);
    }
  }

  /** 同一轮事务的多次写入合并为一次，退出或回滚时没有未提交的文件。 */
  schedule() {
    if (this.scheduled) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      try {
        if (this.flush()) this.schedule();
      } catch {
        // SQLite 忙或磁盘已满时，保留事务内的待办供下次写入或重启继续。
        console.warn("Orbit 暂时无法更新对话副本队列，已保留待办");
      }
    }).unref();
  }

  /** 按会话读取清单，避免启动时把全部文件信息载入内存。 */
  private files(id: string, root: string) {
    const row = this.db
      .prepare("SELECT files FROM chat_session_manifest WHERE id=?")
      .get(id);
    return new SessionFiles(root, row && JSON.parse(String(row.files)),this.compressed);
  }

  /** 检测用户清空缓存或迁移数据库后缺少的副本。检查不跟随目录链接。 */
  private missing() {
    const row = this.check.pop();
    if (!row) return;
    try {
      const root = this.location(row.id, row.day, false);
      if (this.files(row.id, root).intact()) return;
    } catch {
      // 由统一发布流程复核错误并延后重试。
    }
    this.db
      .prepare("UPDATE chat_session_files SET dirty=1 WHERE id=? AND dirty=0")
      .run(row.id);
  }

  /** 项目外新聊天在首发时锁定目录。移动磁盘后必须复核，禁止意外改写同名路径。 */
  private target(id:string,create:boolean){
    const row=this.db.prepare("SELECT data FROM orbit_records WHERE kind='standalone-session' AND id=?").get(id);
    if(!row)return this.locationSettings.current(create);
    const {path,stamp}=JSON.parse(String(row.data));
    if(identity(path)!==stamp)throw Error("独立目录身份已变更");
    return path as string;
  }
  /** 目录只取自内部标识和已校验日期，不采用用户标题、附件名或外部路径。 */
  private location(
    id: string,
    day: string,
    create: boolean,
    root = this.target(id,create),
  ) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("对话日期异常");
    return [...day.split("-"), folder(id)].reduce(
      (base, part) => directory(base, part, create),
      root,
    );
  }

  /** 每次最多处理一个会话，旧库补写期间让其他引擎请求继续执行。 */
  private flush() {
    const job = this.db
      .prepare("SELECT id,day FROM chat_session_files WHERE dirty=1 LIMIT 1")
      .get();
    if (!job) {
      if (!this.check.length) return false;
      this.missing();
      return true;
    }
    const id = String(job.id);
    try {
      this.publish(id, job.day as string | null);
    } catch {
      this.db
        .prepare("UPDATE chat_session_files SET dirty=-1 WHERE id=?")
        .run(id);
      if (!this.retry) {
        console.warn(
          "Orbit 对话副本写入失败，将自动重试，请检查磁盘空间和目录权限",
        );
        this.retry = setTimeout(() => {
          this.retry = undefined;
          try {
            this.db.exec(
              "UPDATE chat_session_files SET dirty=1 WHERE dirty=-1",
            );
            this.schedule();
          } catch {
            console.warn("Orbit 对话副本将在下次启动时重试");
          }
        }, 60000).unref();
      }
    }
    return true;
  }

  /** 首次以首轮 UTC 日期固定目录，重命名、移动、重试和后续跨日发送都沿用原位置。 */
  private publish(id: string, day: string | null) {
    const row = this.db
      .prepare("SELECT data FROM chat_threads WHERE id=?")
      .get(id);
    const thread: ChatThread | undefined = row && JSON.parse(String(row.data));
    if (!day && thread) {
      const first = this.db
        .prepare(
          "SELECT json_extract(data,'$.time') AS time FROM chat_turns WHERE thread=? ORDER BY rowid LIMIT 1",
        )
        .get(id);
      day = new Date(Number(first?.time ?? thread.updated))
        .toISOString()
        .slice(0, 10);
      this.db
        .prepare("UPDATE chat_session_files SET day=? WHERE id=?")
        .run(day, id);
    }
    if (day) {
      const path = this.location(id, day, !!thread);
      const files = this.files(id, path);
      if (thread) {
        const {
          title,
          projectId,
          parentId,
          updated,
          archived,
          pinned,
          segment,
        } = thread;
        const meta = {
          format: "orbit.chat",
          ...(this.compressed?{compression:"gzip"}:{}),
          version: 1,
          id,
          title,
          projectId,
          parentId,
          updated,
          archived,
          pinned,
          segment,
        };
        replace(join(path, files.transcript), (fd) => {
          for (const turn of this.db
            .prepare(
              "SELECT data FROM chat_turns WHERE thread=? ORDER BY rowid",
            )
            .iterate(id))
            files.append(fd, JSON.parse(String(turn.data)));
        });
        replace(join(path, "metadata.json"), (fd) =>
          writeFileSync(fd, JSON.stringify(meta, null, 2) + "\n"),
        );
      }
      files.prune(!thread);
      if (thread)
        this.db
          .prepare(
            "INSERT OR REPLACE INTO chat_session_manifest(id,files) VALUES(?,?)",
          )
          .run(id, files.manifest());
      if (!thread){this.pruneDate(path);this.db.prepare("DELETE FROM orbit_records WHERE kind=\'standalone-session\' AND id=?").run(id)}
      this.locationSettings.cleanup(id, (root, oldDay) =>
        this.prunePrevious(root, oldDay, id),
      );
    }
    this.db
      .prepare(
        thread
          ? "UPDATE chat_session_files SET dirty=0 WHERE id=?"
          : "DELETE FROM chat_session_files WHERE id=?",
      )
      .run(id);
  }

  /** 大批存量待办交给下次启动，退出路径不等待全库导出。 */
  close() {
    if (this.scheduled) clearImmediate(this.scheduled);
    if (this.retry) clearTimeout(this.retry);
  }
}
