import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  Problem,
  incompatibleHistory,
  snapshotBytes,
  type ChatContentRef,
  type ChatTurn,
} from "@orbit/protocol";

// 大字段只存在于主记录。衍生摘要不持有额外的原件，更新与清理在同一事务撤销编号。
export const previewTrigger = "chat_preview_invalidate";
export const previewSchema = `
 CREATE TABLE IF NOT EXISTS chat_turn_previews(
   thread TEXT NOT NULL,turn TEXT NOT NULL,summary TEXT NOT NULL, PRIMARY KEY(thread,turn),
   FOREIGN KEY(thread,turn) REFERENCES chat_turns(thread,id) ON DELETE CASCADE
 );
 CREATE TRIGGER IF NOT EXISTS chat_preview_invalidate AFTER UPDATE OF data ON chat_turns
 WHEN old.data<>new.data BEGIN
   DELETE FROM chat_turn_previews WHERE thread=old.thread AND turn=old.id;
 END;`;
// Base64 通过两个隔离边界后也能无损拼接 UTF-8 中间字节。编码后每次至多 64 KiB。
const chunkSize = 48 * 1024;
export const inlineText = 12 * 1024;
const inlineProcess = 8 * 1024;

/** 摘要按 Unicode 字符截取，避免显示半个代理对。 */
export function excerpt(value: string, limit: number) {
  // Markdown 中嵌入的位图也不能在摘要中泄露 Base64 前缀。
  const sample = value.slice(0, limit).split(/data:image\//i, 1)[0];
  return (
    sample.replace(/[\uD800-\uDBFF]$/, "") +
    (sample.length < value.length ? "…" : "")
  );
}
/** 工具正文和对应错误一起还原，操作次序与图片索引仍由原轮次持有。 */
function processText(t: ChatTurn) {
  return JSON.stringify({ activity: t.activity, operations: t.operations });
}

/** 仅投影已经持久化的公开内容。文件引用保留显示标签，不能作为新请求的正文。 */
export function previewTurn(turn: ChatTurn) {
  if (turn.status === "生成中") return turn;
  const refs: ChatContentRef[] = [];
  /** 轮次重写后换新编号，两个分支即便内容相同也不能混用。 */
  function defer(kind: ChatContentRef["kind"], value: string, index?: number) {
    refs.push({
      key: randomUUID(),
      kind,
      bytes: Buffer.byteLength(value),
      index,
    });
  }
  const result = { ...turn, input: { ...turn.input } };
  if (
    Buffer.byteLength(turn.input.text) > inlineText ||
    /data:image\//i.test(turn.input.text)
  ) {
    defer("question", turn.input.text);
    result.input.text = excerpt(turn.input.text, 300);
  }
  if (
    Buffer.byteLength(turn.reply) > inlineText ||
    /data:image\//i.test(turn.reply)
  ) {
    defer("reply", turn.reply);
    result.reply = excerpt(turn.reply, 640);
  }
  if (turn.error && Buffer.byteLength(turn.error) > 4096) {
    defer("error", turn.error);
    result.error = excerpt(turn.error, 240);
  }
  const process = processText(turn);
  if (
    Buffer.byteLength(process) > inlineProcess ||
    /data:image\//i.test(process) ||
    turn.activity?.some(
      (line, i) =>
        (turn.operations?.[i]?.kind === "tool" ||
          turn.operations?.[i]?.kind === "command") &&
        (line.includes("\n") || line.length > 240),
    )
  ) {
    defer("process", process);
    result.activity = turn.activity?.map((line) =>
      excerpt(line.split("\n", 1)[0], 100),
    );
    if (turn.operations)
      result.operations = Object.fromEntries(
        Object.entries(turn.operations).map(([i, op]) => [
          i,
          op.error ? { ...op, error: excerpt(op.error, 120) } : op,
        ]),
      );
  }
  let fileBytes = 0;
  result.input.files = turn.input.files.map((file, index) => {
    fileBytes += Buffer.byteLength(file.data);
    if (file.type === "text" && fileBytes <= 4096) return file;
    defer("file", file.data, index);
    return { ...file, data: "" };
  });
  if (turn.generatedImages?.length) {
    turn.generatedImages.forEach((image, i) => defer("image", image, i));
    delete result.generatedImages;
    delete result.imageSlots;
  }
  if (turn.activityImages?.length) {
    turn.activityImages.forEach((image, i) => defer("preview", image, i));
    delete result.activityImages;
  }
  if (!refs.length) return turn;
  result.content = refs;
  if (incompatibleHistory([turn])) result.historyIncompatible = true;
  return result;
}

/** 按已验证的服务端编号选取公开字段，排除原生绑定、凭据和任何外部路径。 */
function valueOf(turn: ChatTurn, part: ChatContentRef) {
  const i = part.index ?? -1;
  switch (part.kind) {
    case "question":
      return turn.input.text;
    case "file":
      return turn.input.files[i]?.data;
    case "reply":
      return turn.reply;
    case "process":
      return processText(turn);
    case "image":
      return turn.generatedImages?.[i];
    case "preview":
      return turn.activityImages?.[i];
    case "error":
      return turn.error;
  }
}

/** 对话历史摘要和详情的专用读路径。所有查找均要求同一会话和轮次。 */
export class ChatContents {
  // 最多保留一次连续读取，避免大型附件每一片都反序列化整轮。完成或空闲即释放。
  private buffer?: {
    key: string;
    data: Buffer;
    next: number;
    timer: NodeJS.Timeout;
  };
  /** 使用引擎现有的数据库连接，外层持有其生命周期。 */
  constructor(private db: DatabaseSync) {}
  /** 释放本轮临时解码的内容，清理后读取仍需重新验证授权。 */
  clear() {
    if (this.buffer) clearTimeout(this.buffer.timer);
    this.buffer = undefined;
  }
  /** 已有摘要直接走小表，旧版仅首次访问该轮时建立受限编号。 */
  preview(thread: string, id: string) {
    const saved = this.db
      .prepare(
        "SELECT summary FROM chat_turn_previews WHERE thread=? AND turn=?",
      )
      .get(thread, id);
    if (saved) return JSON.parse(String(saved.summary)) as ChatTurn;
    const raw = this.db
      .prepare("SELECT data FROM chat_turns WHERE thread=? AND id=?")
      .get(thread, id);
    if (!raw) throw new Problem("历史内容已失效，请重新打开对话");
    return this.remember(thread, JSON.parse(String(raw.data)));
  }
  /** 与新轮次同事务写入投影。已存在相同记录时保持原编号，避免中断正在读取的用户。 */
  remember(thread: string, turn: ChatTurn) {
    const id = turn.id;
    const summary = previewTurn(turn);
    if (summary.content)
      this.db
        .prepare(
          "INSERT OR IGNORE INTO chat_turn_previews(thread,turn,summary) VALUES(?,?,?)",
        )
        .run(thread, id, JSON.stringify(summary));
    return summary;
  }
  /** 摘要侧栏仍可查看整段来源和计划，不为折叠的图片和工具取全文。 */
  overview(thread: string) {
    return this.db
      .prepare(
        "SELECT turn FROM chat_turn_index WHERE thread=? ORDER BY position",
      )
      .all(thread)
      .map((row) => this.preview(thread, String(row.turn)));
  }
  /** 每片都校验存活的编号。重试、清理、删除或跨分支复用均无法借用旧的解码结果。 */
  read(thread: string, turn: string, key: string, offset: number) {
    const saved = this.db
      .prepare(
        "SELECT summary FROM chat_turn_previews WHERE thread=? AND turn=?",
      )
      .get(thread, turn);
    const ref =
      saved &&
      (JSON.parse(String(saved.summary)) as ChatTurn).content?.find(
        (item) => item.key === key,
      );
    if (!ref)
      throw new Problem("这项内容已失效或不属于当前对话，请重新打开对话");
    checkOffset(offset,ref.bytes);
    let data =
      this.buffer?.key === key && this.buffer.next === offset
        ? this.buffer.data
        : undefined;
    this.clear();
    if (!data) {
      const row = this.db
        .prepare("SELECT data FROM chat_turns WHERE thread=? AND id=?")
        .get(thread, turn);
      const value = row && valueOf(JSON.parse(String(row.data)), ref);
      if (typeof value !== "string" || Buffer.byteLength(value) !== ref.bytes)
        throw new Problem("内容已变化，请重新打开对话");
      data = Buffer.from(value);
    }
    const next =
      offset + chunkSize < data.length ? offset + chunkSize : undefined;
    if (next && data.length <= snapshotBytes)
      this.buffer = {
        key,
        data,
        next,
        timer: setTimeout(() => this.clear(), 15000).unref(),
      };
    return contentChunk(data,offset);
  }
}

/** 普通历史与原生回执使用同一分片大小和边界校验。 */
export function checkOffset(offset: number, bytes: number) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= Math.max(1, bytes) ||
    offset % chunkSize !== 0
  )
    throw new Problem("内容读取位置无效");
}

/** 在引擎内切分 UTF-8，渲染进程收到最后一片后才整体展示。 */
export function contentChunk(data: Buffer, offset: number) {
  const next = offset + chunkSize < data.length ? offset + chunkSize : undefined;
  return {
    data: data.subarray(offset, offset + chunkSize).toString("base64"),
    bytes: data.length,
    next,
  };
}
