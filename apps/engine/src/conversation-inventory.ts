import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import type {
  DataReplies,
  InventoryEntry,
  ChatThread,
  ChatTurn,
} from "../../../packages/protocol/src";

/** 只统计界面可识别且已闭合的 SVG 和 Mermaid 代码围栏。源文本占用包含在回复中，不重复计入总量。 */
function diagrams(text: string) {
  let fence = "",
    visual = false,
    size = 0,
    bytes = 0,
    count = 0;
  for (const line of text.split(/\r\n?|\n/)) {
    if (!fence) {
      const open = /^ {0,3}(\x60{3,}|~{3,})\s*([^\s,]*)/.exec(line);
      if (open) {
        fence = open[1];
        visual = /^(svg|mermaid)$/i.test(open[2]);
        size = 0;
      }
    } else {
      const close = /^ {0,3}(\x60{3,}|~{3,})\s*$/.exec(line);
      if (
        close &&
        close[1][0] === fence[0] &&
        close[1].length >= fence.length
      ) {
        if (visual && size) {
          count++;
          bytes += size - 1;
        }
        fence = "";
      } else if (visual) size += Buffer.byteLength(line) + 1;
    }
  }
  return { count, bytes };
}

/** 图片、引用附件和转录分开核算。主库采用序列化数据字节，磁盘采用最后一次成功发布清单。 */
function usage() {
  return {
    bytes: 0,
    attachments: 0,
    attachmentBytes: 0,
    turns: 0,
    sourceImageBytes: 0,
    generated: 0,
    previews: 0,
    diagrams: 0,
    diagramBytes: 0,
  };
}
/** 按消息顺序流式汇总，每轮摘要参与批处理授权，不把正文和数据 URL 送往界面。 */
function turnUsage(db: DatabaseSync) {
  const groups = new Map<
    string,
    { digest: ReturnType<typeof createHash>; stats: ReturnType<typeof usage> }
  >();
  for (const row of db
    .prepare("SELECT thread,data FROM chat_turns ORDER BY rowid")
    .iterate()) {
    const id = String(row.thread),
      raw = String(row.data);
    let group = groups.get(id);
    if (!group) {
      group = { digest: createHash("sha256"), stats: usage() };
      groups.set(id, group);
    }
    const { stats, digest } = group;
    digest.update(raw).update("\0");
    stats.bytes += Buffer.byteLength(raw);
    stats.turns++;
    // 纯文本、无附件的会话只需计量原始字节。其余记录每次只解码一条消息。
    if (
      !/generatedImages|activityImages|"files"\s*:\s*\[\s*\{|\x60{3}|~{3}/.test(
        raw,
      )
    )
      continue;
    const turn = JSON.parse(raw) as ChatTurn;
    for (const file of turn.input?.files ?? []) {
      stats.attachments++;
      stats.attachmentBytes += Buffer.byteLength(JSON.stringify(file));
    }
    for (const kind of ["generatedImages", "activityImages"] as const) {
      for (const url of turn[kind] ?? []) {
        if (
          typeof url !== "string" ||
          !/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(url)
        )
          continue;
        if (kind === "generatedImages") stats.generated++;
        else stats.previews++;
        stats.sourceImageBytes += Buffer.byteLength(url);
      }
    }
    if (turn.reply) {
      const data = diagrams(turn.reply);
      stats.diagrams += data.count;
      stats.diagramBytes += data.bytes;
    }
  }
  return groups;
}
/** 未发布新版本时只展示历史清单估计，不把上次发布的字节说成当前版本。 */
function published(raw: string | undefined, current: boolean) {
  const result: Pick<
    InventoryEntry,
    | "mirror"
    | "previousMirror"
    | "publication"
    | "images"
    | "visualBytes"
    | "attachmentMirror"
  > = {
    publication: current ? "清单异常" : "待首次发布",
    images: 0,
    visualBytes: 0,
    attachmentMirror: 0,
  };
  if (!raw) return result;
  try {
    const manifest = JSON.parse(raw);
    if (
      !manifest["metadata.json"] ||
      !(manifest["conversation.jsonl"] || manifest["conversation.jsonl.gz"])
    )
      throw new Error();
    let size = 0;
    for (const [name, stamp] of Object.entries(manifest)) {
      if (typeof stamp !== "string" || !/^(\d+\/){6}\d+$/.test(stamp))
        throw new Error();
      const bytes = Number(stamp.split("/")[4]);
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error();
      size += bytes;
      if (!current) continue;
      if (name.startsWith("images/")) {
        result.images++;
        result.visualBytes += bytes;
      }
      if (name.startsWith("attachments/")) result.attachmentMirror += bytes;
    }
    if (current) {
      result.publication = "已发布";
      result.mirror = size;
    } else {
      result.publication = "待更新";
      result.previousMirror = size;
    }
  } catch {
    result.publication = "清单异常";
    result.images = result.visualBytes = result.attachmentMirror = 0;
  }
  return result;
}
/** 子任务逐项归集各修订、尝试、事件、产物和调度载荷。无父级的主任务不纳入，也不把父级开销计到子项。 */
function childTasks(db: DatabaseSync): DataReplies["chatInventory"]["tasks"] {
  const query = db.prepare(String.raw`
  WITH children AS (
    SELECT id, json_extract(data,'$.parentId') parent FROM agent_tasks
    WHERE revision=1 AND json_extract(data,'$.parentId') IS NOT NULL
  ), runs AS (
    SELECT a.* FROM agent_attempts a JOIN children c ON c.id=a.task
  ), sizes AS (
    SELECT t.id id, length(CAST(t.data AS BLOB)) bytes FROM agent_tasks t JOIN children c ON t.id=c.id
    UNION ALL SELECT task,length(CAST(spec AS BLOB))+length(CAST(checkpoint AS BLOB)) FROM runs
    UNION ALL SELECT r.task,length(CAST(e.data AS BLOB)) FROM agent_events e JOIN runs r ON r.id=e.attempt
    UNION ALL SELECT r.task,length(CAST(p.data AS BLOB)) FROM agent_plans p JOIN runs r ON r.id=p.attempt
    UNION ALL SELECT r.task,length(CAST(a.data AS BLOB)) FROM agent_artifacts a JOIN runs r ON r.id=a.attempt
    UNION ALL SELECT r.task,length(CAST(d.action||coalesce(d.claims,'')||coalesce(d.receipt,'')||coalesce(d.resolution,'') AS BLOB)) FROM agent_dispatch d JOIN runs r ON r.id=d.attempt
    UNION ALL SELECT r.task,length(CAST(b.budget AS BLOB)) FROM agent_charges b JOIN agent_dispatch d ON d.id=b.job JOIN runs r ON r.id=d.attempt
  )
  SELECT c.id,c.parent,count(r.id) attempts,
   NOT EXISTS(SELECT 1 FROM agent_tasks p WHERE p.id=c.parent) missing,
   (SELECT sum(s.bytes) FROM sizes s WHERE s.id=c.id) bytes
  FROM children c LEFT JOIN runs r ON r.task=c.id GROUP BY c.id,c.parent ORDER BY c.id
  `);
  return query
    .all()
    .map((r) => ({
      id: String(r.id),
      parent: String(r.parent),
      missingParent: !!r.missing,
      attempts: Number(r.attempts),
      bytes: Number(r.bytes),
    }));
}
/** 一次查询分别计算逻辑数据和最近发布的受管副本，普通聊天分支与智能体关系始终分开。 */
export function conversationInventory(
  db: DatabaseSync,
): DataReplies["chatInventory"] {
  const groups = turnUsage(db);
  const steps = new Set(
    db
      .prepare(
        String.raw`
   SELECT json_extract(s.value,'$.thread') id FROM orbit_records r, json_each(r.data,'$.steps') s WHERE r.kind='flow'
   UNION SELECT json_extract(a.value,'$.thread') id FROM orbit_records r,json_each(r.data,'$.steps') s,json_each(s.value,'$.attempts') a WHERE r.kind='flow'
  `,
      )
      .all()
      .flatMap((r) => (typeof r.id === "string" && r.id ? [r.id] : [])),
  );
  const records = db
    .prepare(
      String.raw`
   SELECT h.id,h.data,f.dirty,m.files,d.id AS standalone FROM chat_threads h
   LEFT JOIN chat_session_files f ON f.id=h.id
   LEFT JOIN chat_session_manifest m ON m.id=h.id
   LEFT JOIN orbit_records d ON d.kind='standalone-session' AND d.id=h.id
  `,
    )
    .all()
    .map((r) => ({
      data: r.data,
      dirty: r.dirty,
      files: r.files,
      standalone: r.standalone,
      thread: JSON.parse(String(r.data)) as ChatThread,
    }));
  const owners = new Map<string, string[]>(),
    branches = new Map<string, string[]>();
  for (const { thread: t } of records) {
    const key = t.origin?.agentKey;
    if (key) owners.set(key, [...(owners.get(key) ?? []), t.id]);
    if (t.parentId)
      branches.set(t.parentId, [...(branches.get(t.parentId) ?? []), t.id]);
  }
  const children = new Map<string, string[]>();
  const items: InventoryEntry[] = records.map(
    ({ thread: t, data, dirty, files, standalone }) => {
      const summary = groups.get(t.id);
      const stats = summary?.stats ?? usage();
      groups.delete(t.id);
      const workflow = steps.delete(t.id);
      const parentKey = t.origin?.agentParent;
      const match = parentKey ? owners.get(parentKey) : undefined;
      const parent =
        match?.length === 1 && match[0] !== t.id ? match[0] : undefined;
      if (parent) children.set(parent, [...(children.get(parent) ?? []), t.id]);
      const digest = summary?.digest ?? createHash("sha256");
      return {
        id: t.id,
        title: t.title,
        updated: t.updated,
        archived: !!t.archived,
        ...stats,
        bytes: stats.bytes + Buffer.byteLength(String(data)),
        stamp: digest
          .update(String(data))
          .update("\0")
          .update(JSON.stringify(branches.get(t.id)?.sort() ?? []))
          .digest("hex"),
        ...published(
          typeof files === "string" ? files : undefined,
          dirty === 0,
        ),
        standalone: !!standalone,
        workflow,
        agent: !!parentKey || workflow,
        parent,
        parentMissing: !!parentKey && !parent,
        children: [],
      };
    },
  );
  for (const item of items) item.children = children.get(item.id) ?? [];
  const pending = db
    .prepare(
      "SELECT count(*) n FROM chat_session_files f WHERE NOT EXISTS (SELECT 1 FROM chat_threads h WHERE h.id=f.id)",
    )
    .get()!;
  const oldRoots = db
    .prepare("SELECT count(*) n FROM chat_storage_cleanup")
    .get()!;
  let unknown = 0,
    unknownBytes = 0;
  for (const { stats } of groups.values()) {
    unknown += stats.turns;
    unknownBytes += stats.bytes;
  }
  return {
    items,
    unknown,
    unknownBytes,
    pending: Number(pending.n),
    oldRoots: Number(oldRoots.n),
    missingSteps: steps.size,
    tasks: childTasks(db),
  };
}
