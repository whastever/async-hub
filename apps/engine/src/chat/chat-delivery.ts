import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import {
  Problem,
  desktopChatChoice,
  promptInput,
  type EngineTask,
  type ChatRequest,
  type ChatTurn,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";

type Send = Extract<ChatRequest, { op: "chatSend" }>;
export type QueueItem = {
  id: string;
  target: string;
  account?: string;
  send: Send;
  // 只有当前进程可持有授权。重启只记得消息需要重新授权。
  project?: Extract<ChatRequest, { op: "chatProjectSend" }>;
  restricted?: boolean;
  verify?: boolean;
  remaining?: number;
  fileHash?: string;
  // 重启只加载附件引用。重排时不能拿空的占位值重建已丢失的原件。
  filesReferenced?: true;
};
export type Queue = {
  version: number;
  items: QueueItem[];
  restored?: boolean;
  revoked?: boolean;
  paused?: string;
  pending?: string;
};
export type Receipt = "writing" | "accepted" | "rejected";
type Attempt = {
  id: string;
  target: string;
  thread: string;
  turn: string;
  submission: string;
  kind: "send" | "retry" | "queue" | "steer";
};
export const deliveryTables = [
  "chat_outbox",
  "chat_outbox_files",
  "chat_delivery",
];
// 尝试不外键关联轮次。用户手动重试会替换旧气泡，但不能删除旧尝试。
export const deliverySchema = `
 CREATE TABLE IF NOT EXISTS chat_outbox(thread TEXT PRIMARY KEY REFERENCES chat_threads(id) ON DELETE CASCADE,
   version INTEGER NOT NULL, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_outbox_files(thread TEXT NOT NULL REFERENCES chat_outbox(thread) ON DELETE CASCADE,
   item TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread,item));
 CREATE TABLE IF NOT EXISTS chat_delivery(id TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
   turn TEXT NOT NULL, submission TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
   stage TEXT NOT NULL, stamp INTEGER NOT NULL, closed INTEGER, partial TEXT, checkpoint TEXT);
 CREATE INDEX IF NOT EXISTS chat_delivery_turn ON chat_delivery(thread,turn);
 CREATE INDEX IF NOT EXISTS chat_delivery_open ON chat_delivery(thread) WHERE closed IS NULL;
`;

// 重启时只读取已有的公开投递字段。异常 JSON 不能把状态、权限或整份输入带进轮次补丁。
const receiptProgress = z.strictObject({
  progress: z
    .strictObject({
      stage: z.enum([
        "连接服务",
        "准备上下文",
        "等待响应",
        "推理中",
        "联网搜索",
        "运行命令",
        "生成图片",
        "生成回复",
      ]),
      completed: z
        .array(z.enum(["连接服务", "准备上下文", "等待响应"]))
        .max(3)
        .optional(),
      since: z.number().nonnegative(),
      reasoningMs: z.number().nonnegative(),
      firstTextMs: z.number().nonnegative().optional(),
    })
    .optional(),
  plan: z
    .array(
      z.strictObject({
        step: z.string().max(2000),
        status: z.enum(["pending", "inProgress", "completed"]),
      }),
    )
    .max(100)
    .optional(),
  replyPhase: z.enum(["draft", "final"]).optional(),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const claimedInfo = z.strictObject({
  account: digest.optional(),
  suggest: z.boolean().optional(),
});
// 排队附件只在领取或取回时读原件。元数据中不接受内嵌正文，避免把损坏的引用重新保存。
const outboxItem = z.strictObject({
  id: z.uuid(),
  target: digest,
  account: digest.optional(),
  fileHash: digest.optional(),
  restricted: z.boolean().optional(),
  verify: z.boolean().optional(),
  send: z.strictObject({
    choice: desktopChatChoice,
    suggest: z.boolean().optional(),
    input: z.strictObject({
      ...promptInput.shape,
      files: z.array(
        z.strictObject({
          ...promptInput.shape.files.element.shape,
          data: z.literal(""),
        }),
      ),
    }),
  }),
});

/** 仅隔离单条不可解析的本地值，SQLite 读取与写入故障仍交给原事务处理。 */
function decode(value: unknown) {
  if (typeof value !== "string") return;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** 校验队列归属、顺序和附件引用，重建受限的原会话命令。损坏的队尾不能和领出的队首合并。 */
function readQueue(thread: string, value: unknown): QueueItem[] | undefined {
  const parsed = z.array(outboxItem).min(1).safeParse(decode(value));
  if (!parsed.success) return;
  const ids = new Set<string>();
  const items: QueueItem[] = [];
  for (const row of parsed.data) {
    if (
      ids.has(row.id) ||
      Boolean(row.fileHash) !== Boolean(row.send.input.files.length)
    )
      return;
    ids.add(row.id);
    delete row.send.input.continuePlan;
    items.push({
      ...row,
      filesReferenced: true,
      send: { ...row.send, op: "chatSend", id: thread },
    });
  }
  return items;
}

/** 每个队列改动先持久化再换内存视图，派发写出与受理只认本次请求的证据。 */
export class ChatDelivery {
  /** 复用引擎 SQLite 和外部事务，不另开连接或在事务里等待网络。 */
  constructor(private db: DatabaseSync) {}

  /** 重开时统一暂停。存储只包含已提交输入和快照引用，绝不恢复授权或自动续跑额度。 */
  restore() {
    const queues = new Map<string, Queue>();
    for (const row of this.db
      .prepare("SELECT thread,version,data FROM chat_outbox")
      .all()) {
      const id = String(row.thread);
      const items = readQueue(id, row.data);
      if (!items) {
        // 保留原记录以便从本机备份核对，单个损坏的待发箱不能使其余会话无法打开。
        queues.set(id, {
          version: Number(row.version),
          items: [],
          revoked: true,
          paused: "待发内容不可读，已禁止发送。请核对本机保护副本。",
        });
        continue;
      }
      const revoked = items.some((item) => item.restricted);
      const unsure = this.db
        .prepare(
          "SELECT submission FROM chat_delivery WHERE thread=? AND kind='steer' AND stage='unknown'",
        )
        .all(id);
      const paused = revoked
        ? "项目授权已撤销，请取回或移除原消息"
        : unsure.some((a) => items.some((item) => item.id === a.submission))
          ? "引导结果待核对，确认未送达后再继续"
          : "重启后已暂停，待发消息未自动发送，请核对接收方和内容";
      queues.set(id, {
        version: Number(row.version),
        items,
        paused,
        revoked,
        restored: true,
      });
    }
    return queues;
  }

  /** 附件字节只在提交时保存一次。编辑、排序和重启只处理小型引用，正文仅由原会话解析。 */
  save(thread: string, queue: Queue) {
    const next = queue.version + 1;
    const items = queue.items.filter((item) => item.remaining === undefined);
    const data = JSON.stringify(
      items.map(
        ({
          id,
          send,
          account,
          target,
          project,
          restricted,
          verify,
          fileHash,
        }) => ({
          id,
          account,
          target,
          restricted: restricted || !!project,
          verify: verify || project?.verify,
          fileHash,
          send: {
            choice: send.choice,
            suggest: send.suggest,
            input: {
              ...send.input,
              continuePlan: undefined,
              files: send.input.files.map((file) => ({ ...file, data: "" })),
            },
          },
        }),
      ),
    );
    if (!items.length && !queue.version) return 0;
    const result = !items.length
      ? this.db
          .prepare("DELETE FROM chat_outbox WHERE thread=? AND version=?")
          .run(thread, queue.version)
      : queue.version
        ? this.db
            .prepare(
              "UPDATE chat_outbox SET version=?,data=? WHERE thread=? AND version=?",
            )
            .run(next, data, thread, queue.version)
        : this.db
            .prepare(
              "INSERT OR IGNORE INTO chat_outbox(thread,version,data) VALUES(?,?,?)",
            )
            .run(thread, next, data);
    if (!result.changes) throw new Problem("队列状态已变化，请重新打开对话");
    if (!items.length) return next;
    const live = JSON.stringify(items.map((i) => i.id));
    this.db
      .prepare(
        "DELETE FROM chat_outbox_files WHERE thread=? AND item NOT IN (SELECT value FROM json_each(?))",
      )
      .run(thread, live);
    for (const item of items) {
      if (
        !item.fileHash ||
        item.filesReferenced ||
        this.db
          .prepare("SELECT 1 FROM chat_outbox_files WHERE thread=? AND item=?")
          .get(thread, item.id)
      )
        continue;
      if (fingerprint(item.send.input.files) !== item.fileHash)
        throw new Problem("排队附件已失效，请重新选择");
      this.db
        .prepare(
          "INSERT INTO chat_outbox_files(thread,item,data) VALUES(?,?,?)",
        )
        .run(thread, item.id, JSON.stringify(item.send.input.files));
    }
    return next;
  }

  /** 发送、编辑或取回时重验附件内容、引用标记和输入约束，损坏时禁止静默丢失附件。 */
  resolve(thread: string, item: QueueItem): Send {
    let files = item.send.input.files;
    if (item.fileHash) {
      const row = this.db
        .prepare("SELECT data FROM chat_outbox_files WHERE thread=? AND item=?")
        .get(thread, item.id);
      if (!row) throw new Problem("排队附件已失效，请重新选择");
      const data = decode(row.data);
      if (!Array.isArray(data)) throw new Problem("排队附件不可读，请重新选择");
      files = data;
      if (fingerprint(files) !== item.fileHash)
        throw new Problem("排队附件已变化，请重新选择");
    } else if (files.length) throw new Problem("排队附件缺少校验信息");
    const parsed = promptInput.safeParse({ ...item.send.input, files });
    if (!parsed.success) throw new Problem("排队消息已失效，请核对原输入");
    return { ...item.send, id: thread, input: parsed.data };
  }

  /** 用同一提交串起显式重试。派发标识永不使用进度序号、请求参数或正文。 */
  start(
    thread: string,
    turn: string,
    target: string,
    kind: Attempt["kind"],
    submission?: string,
    retry?: string,
    claimed?: QueueItem,
  ): Attempt {
    const previous = retry
      ? this.db
          .prepare(
            "SELECT submission FROM chat_delivery WHERE thread=? AND turn=? AND kind!='steer'",
          )
          .get(thread, retry)
      : undefined;
    const id = randomUUID();
    const key = previous
      ? String(previous.submission)
      : (submission ?? randomUUID());
    this.db
      .prepare(
        "INSERT INTO chat_delivery(id,thread,turn,submission,kind,target,stage,stamp) VALUES(?,?,?,?,?,?,'prepared',?)",
      )
      .run(id, thread, turn, key, kind, target, Date.now());
    if (kind === "queue" && claimed)
      this.db.prepare("UPDATE chat_delivery SET checkpoint=? WHERE id=?").run(
        JSON.stringify({
          account: claimed.account,
          suggest: claimed.send.suggest,
        }),
        id,
      );
    return { id, target, thread, turn, submission: key, kind };
  }

  /** 写出必须从已领取状态单向前进；拒绝错轮、旧尝试及重复回执，等待网络前已提交。 */
  record(attempt: Attempt, stage: Receipt) {
    const result = this.db
      .prepare(
        "UPDATE chat_delivery SET stage=?,stamp=? WHERE id=? AND thread=? AND turn=? AND submission=? AND stage=? AND closed IS NULL",
      )
      .run(
        stage,
        Date.now(),
        attempt.id,
        attempt.thread,
        attempt.turn,
        attempt.submission,
        stage === "writing" ? "prepared" : "writing",
      );
    if (!result.changes && stage === "writing")
      throw new Problem("本次派发已失效，请核对接收状态");
    return !!result.changes;
  }

  /** 仅缓存有限的公开文本与最近阶段。跳过审批、临时票据、图片、路径和工具输出。 */
  checkpoint(attempt: Attempt, turn: ChatTurn) {
    if (attempt.turn !== turn.id) return;
    // 长计划不截成看似完整的清单，超限时至少保留真实阶段。
    const phase={progress:turn.progress,replyPhase:turn.replyPhase};
    const checkpoint=JSON.stringify({...phase,plan:turn.plan});
    return !!this.db
      .prepare(
        "UPDATE chat_delivery SET partial=?,checkpoint=? WHERE id=? AND turn=? AND closed IS NULL AND stage IN ('writing','accepted')",
      )
      .run(
        turn.reply.slice(0, 32768),
        checkpoint.length <= 16384 ? checkpoint : JSON.stringify(phase),
        attempt.id,
        turn.id,
      ).changes;
  }

  /** 完整终态与本地气泡同批落库，未收到接收证据的写出始终保留未知。 */
  finish(attempt: Attempt, complete: boolean) {
    this.db
      .prepare(
        `UPDATE chat_delivery SET closed=?,partial=NULL,checkpoint=NULL,
      stage=CASE WHEN ?=1 AND stage='accepted' THEN 'complete' WHEN stage='prepared' THEN 'not_sent'
      WHEN stage='writing' THEN 'unknown' ELSE stage END
      WHERE id=? AND thread=? AND turn=? AND closed IS NULL`,
      )
      .run(
        Date.now(),
        Number(complete),
        attempt.id,
        attempt.thread,
        attempt.turn,
      );
  }

  /** 启动恢复与原有中断标记同事务执行。没有确切接收证据时，部分正文也不能证明已受理。 */
  interrupt() {
    const open = this.db
      .prepare(
        `SELECT d.id,d.thread,d.turn,d.kind,d.stage,d.partial,d.checkpoint,d.submission,d.target,
          json_extract(t.data,'$.privateChannel') AS privateChannel
          FROM chat_delivery d LEFT JOIN chat_turns t ON t.id=d.turn AND t.thread=d.thread WHERE d.closed IS NULL`,
      )
      .all();
    // 只有已经安全放回待发箱的提交才可以显示「已退回队列」。
    const returned = new Set<string>();
    for (const row of open) {
      if (row.stage === "prepared" && row.kind === "queue") {
        // 领取后、实际写出前崩溃。将确定未发的原提交放回队首，不产生可重复重试的第二个气泡。
        const thread = String(row.thread);
        const saved = this.db
          .prepare(
            "SELECT data FROM chat_turns WHERE thread=? AND id=? AND json_extract(data,'$.status')='生成中'",
          )
          .get(thread, row.turn);
        const info = claimedInfo.safeParse(decode(row.checkpoint));
        const remaining = this.db
          .prepare("SELECT version,data FROM chat_outbox WHERE thread=?")
          .get(thread);
        const items = remaining ? readQueue(thread, remaining.data) : [];
        // 队尾或检查点损坏时保留原气泡和附件，按未发送结束，不覆盖损坏的记录。
        if (
          saved &&
          info.success &&
          items &&
          !items.some((item) => item.id === row.submission)
        ) {
          const turn = JSON.parse(String(saved.data)) as ChatTurn;
          const { account, suggest } = info.data;
          items.unshift({
            id: String(row.submission),
            target: String(row.target),
            account,
            restricted: !!turn.snapshot,
            verify: turn.snapshot?.development?.kind === "verify",
            fileHash: turn.input.files.length
              ? fingerprint(turn.input.files)
              : undefined,
            send: {
              op: "chatSend",
              id: thread,
              choice: turn.choice,
              input: turn.input,
              suggest,
            },
          });
          this.save(thread, {
            version: Number(remaining?.version ?? 0),
            items,
          });
          this.db
            .prepare("DELETE FROM chat_turns WHERE thread=? AND id=?")
            .run(thread, row.turn);
          returned.add(String(row.id));
        }
      } else if (row.kind !== "steer" && typeof row.partial === "string") {
        const checkpoint = receiptProgress.safeParse(decode(row.checkpoint));
        this.db
          .prepare(
            `UPDATE chat_turns SET data=json_patch(data,?) WHERE thread=? AND id=? AND json_extract(data,'$.status')='生成中'`,
          )
          .run(
            JSON.stringify({
              ...(checkpoint.success ? checkpoint.data : {}),
              reply: row.partial.slice(0, 32768),
            }),
            row.thread,
            row.turn,
          );
      }
      this.db
        .prepare(
          `UPDATE chat_delivery SET closed=?,partial=NULL,checkpoint=NULL,
        stage=CASE stage WHEN 'prepared' THEN 'not_sent' WHEN 'writing' THEN 'unknown' ELSE stage END WHERE id=?`,
        )
        .run(Date.now(), row.id);
    }
    this.db.exec("UPDATE chat_outbox SET version=version+1");
    // 取自刚恢复的原回执，不能用部分正文或最后一次心跳推断远端状态。
    return open.map((row): EngineTask => ({
      kind: row.kind === "steer" ? "引导" : "对话",
      id: String(row.kind === "steer" ? row.id : row.turn),
      target: row.privateChannel ? undefined : String(row.thread),
      stage:
        row.stage === "prepared"
          ? returned.has(String(row.id))
            ? "未发送，已退回队列"
            : "未发送"
          : row.stage === "accepted"
            ? row.kind === "steer"
              ? "引导已受理"
              : "已送达，答复未完整"
            : row.stage === "rejected"
              ? "已拒绝"
              : "结果待核对",
    }));
  }

  /** 仅为当前读取范围的非成功轮补出结果提示，不将台账、指纹或运行权限放入聊天历史。 */
  annotate(thread: string, turns: ChatTurn[]) {
    const read = this.db.prepare(
      "SELECT stage FROM chat_delivery WHERE thread=? AND turn=? AND kind!='steer' AND closed IS NOT NULL ORDER BY rowid DESC LIMIT 1",
    );
    for (const t of turns) {
      if (t.status !== "已停止" && t.status !== "失败") continue;
      const stage = read.get(thread, t.id)?.stage;
      if (stage === "unknown") t.delivery = "结果待核对";
      if (stage === "accepted") t.delivery = "已送达，答复未完整";
      if (stage === "rejected") t.delivery = "服务拒绝";
      if (stage === "not_sent") t.delivery = "未发送";
    }
  }
}
