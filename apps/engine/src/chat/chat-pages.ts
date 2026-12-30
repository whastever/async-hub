import type { ChatContents } from "./chat-content";
import type { DatabaseSync } from "node:sqlite";
import {
  Problem,
  mentionTag,
  type ChatCursor,
  type ChatPageInfo,
  type ChatTurn,
} from "@orbit/protocol";

// 12 轮可容纳基线短会话。再用原始字节限制图片与大代码密集的历史页。
const closedLimit = 12;
const pageBudget = 512 * 1024;
export const pageTriggers = ["chat_page_add", "chat_page_edit"];
// SQLite 的隐式 rowid 在整理数据库时可能改变。独立主键保持旧版三列写入兼容。
const columns = "thread,turn,bytes,attachments,status,segment,source";
const fields = `length(CAST(data AS BLOB)),coalesce(json_array_length(data,'$.input.files'),0),
  json_extract(data,'$.status'),json_extract(data,'$.segment'),
  coalesce(json_extract(data,'$.status')='已完成' AND length(trim(json_extract(data,'$.input.text'),char(9,10,11,12,13,32,160,12288)))>0,0)`;
const current = fields.replace(/\bdata\b/g, "NEW.data");
export const pageSchema = `
 CREATE TABLE IF NOT EXISTS chat_turn_index(
   position INTEGER PRIMARY KEY AUTOINCREMENT,thread TEXT NOT NULL,turn TEXT NOT NULL,
   bytes INTEGER NOT NULL, attachments INTEGER NOT NULL,status TEXT,segment TEXT,source INTEGER NOT NULL,
   UNIQUE(thread,turn), FOREIGN KEY(thread,turn) REFERENCES chat_turns(thread,id) ON DELETE CASCADE
 );
 CREATE INDEX IF NOT EXISTS chat_page_thread ON chat_turn_index(thread,position);
 CREATE TRIGGER IF NOT EXISTS chat_page_add AFTER INSERT ON chat_turns BEGIN
    INSERT INTO chat_turn_index(${columns}) VALUES(NEW.thread,NEW.id,${current});
 END;
 CREATE TRIGGER IF NOT EXISTS chat_page_edit AFTER UPDATE OF data ON chat_turns BEGIN
    UPDATE chat_turn_index SET (bytes,attachments,status,segment,source)=(${current}) WHERE thread=NEW.thread AND turn=NEW.id;
 END;`;
/** 首次启用时按旧表写入顺序登记索引，修复旧版缺失的触发器时保留仍有效的游标。 */
export function migrateChatPages(db: DatabaseSync) {
  db.exec(`DELETE FROM chat_turn_index WHERE NOT EXISTS(SELECT 1 FROM chat_turns WHERE thread=chat_turn_index.thread AND id=chat_turn_index.turn);
 INSERT INTO chat_turn_index(${columns}) SELECT thread,id,${fields} FROM chat_turns WHERE 1 ORDER BY rowid
 ON CONFLICT(thread,turn) DO UPDATE SET bytes=excluded.bytes,attachments=excluded.attachments,status=excluded.status,segment=excluded.segment,source=excluded.source;`);
}

/** 先在小索引中选择有界区间，再按会话与轮次取正文。活动轮始终由引擎独立提供。 */
export function chatPage(
  db: DatabaseSync,
  contents: ChatContents,
  thread: string,
  before?: ChatCursor,
  pending?: string,
) {
  if (
    before &&
    !db
      .prepare(
        "SELECT 1 FROM chat_turn_index WHERE thread=? AND position=? AND turn=?",
      )
      .get(thread, before.position, before.turn)
  )
    throw new Problem("历史位置已失效，请重新打开对话");
  const rows = db
    .prepare(
      `SELECT turn,position,bytes FROM chat_turn_index WHERE thread=? AND position<? AND turn IS NOT ?
   ORDER BY position DESC LIMIT ?`,
    )
    .all(
      thread,
      before?.position ?? Number.MAX_SAFE_INTEGER,
      pending ?? null,
      closedLimit + 1,
    );
  const totals = db
    .prepare(
      "SELECT count(*) completed, coalesce(sum(source),0) sources FROM chat_turn_index WHERE thread=? AND status='已完成'",
    )
    .get(thread)!;
  const page: ChatPageInfo = {
    completed: Number(totals.completed),
    sources: Math.min(256, Number(totals.sources)),
  };
  const turns: ChatTurn[] = [];
  let bytes = 0;
  for (const row of rows) {
    const turn =
      turns.length < closedLimit
        ? contents.preview(thread, String(row.turn))
        : undefined;
    const size = turn?.content
      ? Buffer.byteLength(JSON.stringify(turn))
      : Number(row.bytes);
    if (!turn || (turns.length && bytes + size > pageBudget)) {
      const last = rows[turns.length - 1];
      page.before = {
        turn: String(last.turn),
        position: Number(last.position),
      };
      break;
    }
    bytes += size;
    turns.push(turn);
  }
  return { turns: turns.reverse(), page };
}

/** 输入框跨页回填只取同权限段的提问文字，既不发送也不把历史附件返回给页面。 */
export function recallTurn(
  db: DatabaseSync,
  thread: string,
  turn: string,
  older: boolean,
) {
  const origin = db
    .prepare(
      "SELECT position,segment FROM chat_turn_index WHERE thread=? AND turn=?",
    )
    .get(thread, turn);
  if (!origin) throw new Problem("提问已失效，请重新打开对话");
  const candidates =
    db.prepare(`SELECT turn FROM chat_turn_index WHERE thread=? AND segment IS ?
 AND position${older ? "<" : ">"}? ORDER BY position ${older ? "DESC" : "ASC"}`);
  const input = db.prepare(
    "SELECT json_extract(data,'$.input') value FROM chat_turns WHERE thread=? AND id=?",
  );
  for (const row of candidates.iterate(
    thread,
    origin.segment,
    origin.position,
  )) {
    const data: ChatTurn["input"] = JSON.parse(
      String(input.get(thread, row.turn)!.value),
    );
    let text = data.text;
    for (const file of data.files)
      if (file.slot && !file.chip) text = text.replaceAll(mentionTag(file), "");
    if (text.trim()) return { turn: String(row.turn), text };
  }
  return null;
}
