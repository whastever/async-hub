import type { DatabaseSync } from "node:sqlite";
import {
  Problem,
  discussionDraft,
  type DiscussionDraft,
  type DiscussionSummary,
} from "../../../packages/protocol/src";

// 与正式画布和通用备份隔离。来源丢失时同一事务清空含历史版本的派生正文。
export const discussionTables = [
  "discussion_drafts",
  "discussion_refs",
  "discussion_receipts",
];
export const discussionTriggers = ["discussion_delete", "discussion_update"];
export const discussionSchema =
  `
CREATE TABLE IF NOT EXISTS discussion_drafts(id TEXT PRIMARY KEY, thread TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT);
CREATE INDEX IF NOT EXISTS discussion_order ON discussion_drafts(thread,updated DESC,id);
CREATE TABLE IF NOT EXISTS discussion_refs(thread TEXT,turn TEXT,draft TEXT REFERENCES discussion_drafts(id) ON DELETE CASCADE, PRIMARY KEY(thread,turn,draft));
CREATE TABLE IF NOT EXISTS discussion_receipts(id TEXT PRIMARY KEY, digest TEXT NOT NULL,draft TEXT NOT NULL, revision INTEGER NOT NULL);
` +
  ["DELETE", "UPDATE OF data"]
    .map(
      (event, i) => `
CREATE TRIGGER IF NOT EXISTS ${discussionTriggers[i]} AFTER ${event} ON chat_turns ${i ? "WHEN old.data<>new.data" : ""} BEGIN
UPDATE discussion_drafts SET data=NULL WHERE id IN (SELECT draft FROM discussion_refs WHERE thread=old.thread AND turn=old.id);
END;`,
    )
    .join("");

/** 每一份草稿只属于一个原始会话，未知版本不得回写。 */
export class DiscussionStore {
  /** 使用引擎现有事务连接。 */
  constructor(private sql: DatabaseSync) {}
  /** 草稿来源失效后，正式快照不得作为已删除材料的备用副本。 */
  blocked(canvas: string) {
    return !!this.sql
      .prepare(
        `SELECT 1 FROM orbit_records b LEFT JOIN discussion_drafts d ON d.id=b.id
     WHERE b.kind='discussionBinding' AND json_extract(b.data,'$.canvas')=? AND
       (d.data IS NULL OR json_extract(d.data,'$.version')<>1 OR
       (EXISTS(SELECT 1 FROM discussion_refs WHERE draft=d.id) AND NOT EXISTS(
        SELECT 1 FROM chat_threads t WHERE t.id=d.thread AND coalesce(json_extract(t.data,'$.archived'),0)=0 AND json_extract(t.data,'$.projectId') IS json_extract(d.data,'$.originProject')
       )) OR EXISTS(SELECT 1 FROM json_each(b.data,'$.items') i,json_each(i.value,'$.refs') r JOIN demand_gaps g ON g.turn=r.value)) LIMIT 1`,
      )
      .get(canvas);
  }
  /** 列出带有受控讨论材料的画布，换机不得将其结构正文视作独立手写内容。 */
  controlled(canvas: string) {
    return !!this.sql
      .prepare(
        `SELECT 1 FROM orbit_records b JOIN discussion_refs r ON r.draft=b.id
     WHERE b.kind='discussionBinding' AND json_extract(b.data,'$.canvas')=? LIMIT 1`,
      )
      .get(canvas);
  }
  /** 只读摘要不向旧版客户端返回陌生结构或失效正文。 */
  index(thread: string, offset = 0): DiscussionSummary[] {
    return this.sql
      .prepare(
        `SELECT id,revision,updated,data IS NULL OR
        (EXISTS(SELECT 1 FROM discussion_refs r WHERE r.draft=d.id) AND NOT EXISTS(
        SELECT 1 FROM chat_threads t WHERE t.id=d.thread AND coalesce(json_extract(t.data,'$.archived'),0)=0 AND json_extract(t.data,'$.projectId') IS json_extract(d.data,'$.originProject')
        )) AS lost,json_extract(data,'$.version') AS version,json_extract(data,'$.status') AS status,json_extract(data,'$.items[0].text') AS title FROM discussion_drafts d WHERE thread=? ORDER BY updated DESC,id LIMIT 30 OFFSET ?`,
      )
      .all(thread, offset)
      .map((r) => {
        const status = r.lost
          ? "来源失效"
          : r.version !== 1
            ? "版本不兼容"
            : r.status;
        return {
          id: String(r.id),
          thread,
          revision: Number(r.revision),
          updated: Number(r.updated),
          status: status as DiscussionSummary["status"],
          title:
            status === "编辑中" || status === "已转正式" ? String(r.title) : "",
        };
      });
  }
  /** 失效和未知结构只允许在目录中查看元信息。 */
  read(thread: string, id: string) {
    const row = this.sql
      .prepare("SELECT data FROM discussion_drafts WHERE thread=? AND id=?")
      .get(thread, id);
    if (!row?.data) throw new Problem("草稿不存在或来源失效");
    const parsed = discussionDraft.safeParse(JSON.parse(String(row.data)));
    if (
      !parsed.success ||
      parsed.data.id !== id ||
      parsed.data.thread !== thread
    )
      throw new Problem("草稿版本不兼容，仅可查阅摘要");
    if (
      parsed.data.sources.length &&
      !this.sql
        .prepare(
          "SELECT 1 FROM chat_threads WHERE id=? AND coalesce(json_extract(data,'$.archived'),0)=0 AND json_extract(data,'$.projectId') IS ?",
        )
        .get(thread, parsed.data.originProject ?? null)
    )
      throw new Problem("来源项目已变化或聊天已归档，请重新核对");
    return parsed.data;
  }
  /** 在调用方事务内按期望修订写入，拒绝复活终态或已清理的草稿。 */
  save(input: DiscussionDraft, expected: number) {
    const d = discussionDraft.parse(input);
    if (
      d.revision !== expected + 1 ||
      d.sources.some((s) => s.thread !== d.thread)
    )
      throw new Problem("草稿修订或来源不一致");
    const result = this.sql
      .prepare(
        `INSERT INTO discussion_drafts SELECT ?,?,?,?,? WHERE ?=0 OR EXISTS(SELECT 1 FROM discussion_drafts WHERE id=?)
 ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,updated=excluded.updated,data=excluded.data
 WHERE thread=excluded.thread AND revision=? AND json_extract(data,'$.version')=1 AND json_extract(data,'$.status')='编辑中'`,
      )
      .run(
        d.id,
        d.thread,
        d.revision,
        d.updated,
        JSON.stringify(d),
        expected,
        d.id,
        expected,
      );
    if (!result.changes) throw new Problem("草稿已变化，请重新比较");
    const ref = this.sql.prepare(
      "INSERT OR IGNORE INTO discussion_refs VALUES(?,?,?)",
    );
    for (const s of d.sources) ref.run(d.thread, s.turn, d.id);
  }
  /** 一次操作只认相同内容的回执，旧请求不能回放正文。 */
  receipt(id: string, digest: string) {
    const row = this.sql
      .prepare("SELECT * FROM discussion_receipts WHERE id=?")
      .get(id);
    if (row && row.digest !== digest) throw new Problem("请求标识已使用");
    return row ? String(row.draft) : undefined;
  }
  /** 操作和回执由同一事务提交。 */
  record(id: string, digest: string, d: DiscussionDraft) {
    this.sql
      .prepare("INSERT INTO discussion_receipts VALUES(?,?,?,?)")
      .run(id, digest, d.id, d.revision);
  }
}
