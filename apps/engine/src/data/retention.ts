import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  Problem,
  redact,
  type MaintenanceRequest,
  type CleanupKind,
  type CleanupPreview,
  type ChatTurn,
  type ChatThread,
  type FlowRun,
  type Change,
  type Run,
  type BuildRun,
} from "@orbit/protocol";
import type { Store } from "../store";
import type { StoredArchive } from "./restore";

type Proposal = Pick<
  CleanupPreview,
  "kind" | "days" | "cutoff" | "ticket" | "expires"
> & { signature: string };
type Selected = { id: string; thread?: string };
// 只有明确的历史记录进入候选。快照、凭据、任务、版本库、去重状态和消息队列不在此表。
const removal: Record<CleanupKind, string> = {
  checks: "DELETE FROM runs WHERE id=?",
  updates: "DELETE FROM changes WHERE id=?",
  ci: "DELETE FROM ci_runs WHERE id=?",
  trials:
    "DELETE FROM orbit_records WHERE id=? AND kind IN ('flow','flowSummary','flowUse','flowSources')",
  attachments:
    "UPDATE chat_turns SET data=json_set(data,'$.input.files',json('[]')) WHERE id=? AND thread=?",
  archive: "DELETE FROM orbit_records WHERE kind='archive' AND id=?",
};
const owners: Record<string, string> = {
  workspace: "工作区关联",
  plan: "计划或来源版本引用",
  flow: "编排证据或后续运行引用",
  brief: "简报来源",
  seed: "任务草稿来源",
  ruleQueue: "待处理规则",
  ruleLog: "规则引用",
  sample: "规则样例",
  follow: "跟进记录",
  reminder: "跟进提醒",
  digest: "等待汇总",
  batch: "通知批次",
  noticePending: "通知回执",
  noticeRoutes: "通知路径",
  activity: "日报来源",
  noticeTrail: "通知追踪",
};

/** 仅在清理时构造本机引用表。使用完整业务编号，不以名称、任务路径或摘要猜测归属。 */
function protection(sql: DatabaseSync, kind: CleanupKind) {
  const refs = new Map<string, string>();
  if (kind === "archive") return refs;
  /** 兼容旧记录中作为复合键保存的编号，保守保留匹配项。 */
  function collect(value: unknown, why: string, except?: string) {
    for (const match of String(value).matchAll(
      /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi,
    )) {
      const id = match[0];
      if (id !== except && !refs.has(id)) refs.set(id, why);
    }
  }
  for (const row of sql
    .prepare(
      "SELECT kind,id,data FROM orbit_records WHERE kind IN (SELECT value FROM json_each(?))",
    )
    .iterate(JSON.stringify(Object.keys(owners)))) {
    const type = String(row.kind);
    if (kind === "updates" && type === "follow")
      refs.set(String(row.id), "关联事项仍有跟进记录");
    if (kind === "updates" && type === "workspace") {
      const x = JSON.parse(String(row.data)) as { members?: string[] };
      for (const member of x.members ?? [])
        refs.set(member, "关联事项仍在工作区");
    }
    collect(
      row.data,
      owners[type],
      type === "flow" ? String(row.id) : undefined,
    );
  }
  if (kind === "checks") {
    for (const row of sql
      .prepare(
        "SELECT json_extract(data,'$.errorRun') id FROM tasks UNION SELECT json_extract(data,'$.retry') FROM runs UNION SELECT json_extract(data,'$.run') FROM changes",
      )
      .iterate()) {
      if (row.id) refs.set(String(row.id), "错误、重试或变化仍引用本次执行");
    }
    for (const row of sql
      .prepare(
        "SELECT id FROM runs WHERE rowid IN (SELECT max(rowid) FROM runs GROUP BY json_extract(data,'$.task'))",
      )
      .iterate())
      refs.set(String(row.id), "任务最近一次执行");
  }
  if (kind === "ci") {
    for (const row of sql
      .prepare(
        "SELECT id FROM ci_runs WHERE rowid IN (SELECT max(rowid) FROM ci_runs WHERE json_extract(data,'$.presetId') IN (SELECT id FROM ci_presets) GROUP BY json_extract(data,'$.presetId'))",
      )
      .iterate())
      refs.set(String(row.id), "预设最近一次构建");
  }
  if (kind === "attachments") {
    // 同一轮次 ID 可被分支复用。需求引用必须同时核对会话和轮次，不能按裸 ID 清理。
    for (const row of sql.prepare("SELECT DISTINCT source FROM demand_links WHERE source LIKE 'chat:%'").iterate())
      refs.set(String(row.source), "需求讨论仍引用本轮附件");
    for (const row of sql
      .prepare(
        "SELECT thread FROM telegram_chats UNION SELECT json_extract(data,'$.parentId') FROM chat_threads UNION SELECT thread FROM chat_turns WHERE json_extract(data,'$.status')='生成中'",
      )
      .iterate()) {
      if (row.thread)
        refs.set(String(row.thread), "会话分支、机器人或生成中消息");
    }
  }
  return refs;
}

/** 预览与应用共用一套规则。票据不含 SQL、原始行或允许页面指定的删除编号。 */
export class Retention {
  private pending?: Proposal;
  /** 使用引擎当前数据库，不在渲染进程创建连接。 */
  constructor(private sql: DatabaseSync) {}
  /** 计算候选条数、时间跨度、可回收的记录字节以及保护原因。 */
  private plan(db: Store, params: Omit<Proposal, "signature">) {
    const selected: Selected[] = [],
      kept = new Map<string, number>(),
      hash = createHash("sha256");
    const { cutoff, kind } = params,
      refs = protection(this.sql, kind);
    const preview: CleanupPreview = {
      ...params,
      kept: [],
      sample: [],
      bytes: 0,
      count: 0,
    };
    /** 统计只包含保留期以外的行。签名覆盖候选的全部内容，避免误清理后来更改的记录。 */
    function visit(
      row: { id: string },
      time: number,
      name: string,
      reason?: string,
      thread?: string,
      bytes?: number,
    ) {
      if (!time || time >= cutoff) return;
      if (reason) {
        kept.set(reason, (kept.get(reason) ?? 0) + 1);
        return;
      }
      const data = JSON.stringify(row);
      hash.update(JSON.stringify([thread, row.id])).update(data);
      selected.push({ id: row.id, thread });
      preview.count++;
      preview.bytes += bytes ?? Buffer.byteLength(data);
      preview.from = Math.min(preview.from ?? time, time);
      preview.to = Math.max(preview.to ?? time, time);
      if (preview.sample.length < 30)
        preview.sample.push({ name: redact(name).slice(0, 150), time });
    }
    switch (kind) {
      case "checks":
        for (const r of db.archiveRows("runs"))
          visit(
            r,
            r.end ?? r.time,
            r.name + " · " + r.result,
            checkGuard(r) ?? refs.get(r.id),
          );
        break;
      case "updates":
        for (const x of db.archiveRows("changes"))
          visit(
            x,
            x.time,
            x.repo + " · " + x.code,
            changeGuard(x) ?? refs.get(x.id) ?? refs.get(x.identity ?? ""),
          );
        break;
      case "ci":
        for (const x of db.archiveRows("ci_runs"))
          visit(
            x,
            x.time,
            x.job.join("/") + " · " + x.status,
            buildGuard(x) ?? refs.get(x.id),
          );
        break;
      case "trials":
        for (const x of db.archiveRows("flow"))
          if (x.trial || x.selected)
            visit(
              x,
              x.updated,
              x.plan.name + " · " + x.phase,
              flowGuard(x) ?? refs.get(x.id),
            );
        break;
      case "attachments": {
        const threads = new Map(db.chatThreads().map((x) => [x.id, x]));
        for (const x of db.archiveRows("turns")) {
          if (!x.input.files.length) continue;
          const th = threads.get(x.thread);
          visit(
            x,
            x.time,
            (th?.title ?? "会话") + " · " + x.input.files.length + " 份附件",
            fileGuard(x, th) ?? refs.get("chat:"+x.thread+":"+x.id) ?? refs.get(x.thread) ?? refs.get(x.id),
            x.thread,
            Buffer.byteLength(JSON.stringify(x.input.files)) - 2,
          );
        }
        break;
      }
      case "archive": {
        for (const row of this.sql
          .prepare("SELECT data FROM orbit_records WHERE kind='archive'")
          .iterate()) {
          const x = JSON.parse(String(row.data)) as StoredArchive;
          visit(x, x.item.time, x.item.title);
        }
        break;
      }
    }
    preview.kept = Array.from(kept, ([reason, count]) => ({ reason, count }));
    return { preview, selected, signature: hash.digest("hex") };
  }
  /** 十分钟内按相同截止时刻二次核对。创建保护副本后整批事务执行，不在此处清空副本。 */
  handle(m: MaintenanceRequest, db: Store, now: number) {
    if (m.op === "cleanupInspect") {
      const params = {
        kind: m.kind,
        days: m.days,
        ticket: randomUUID(),
        expires: now + 600000,
        cutoff: now - m.days * 86400000,
      };
      const { preview, signature } = this.plan(db, params);
      this.pending = { ...params, signature };
      return preview;
    }
    const current = this.pending;
    if (m.op === "cleanupCancel") {
      if (current?.ticket === m.ticket) this.pending = undefined;
      return;
    }
    if (!current || current.ticket !== m.ticket)
      throw new Problem("清理预览已失效");
    this.pending = undefined;
    if (current.expires <= now) throw new Problem("清理预览已过期");
    const { signature, ...params } = current;
    const fresh = this.plan(db, params);
    if (signature !== fresh.signature)
      throw new Problem("候选或关联已变化，请重新预览");
    if (!fresh.selected.length) throw new Problem("当前没有可以清理的记录");
    const protectedAt = db.protect(),
      statement = this.sql.prepare(removal[current.kind]);
    db.tx(() => {
      for (const x of fresh.selected) {
        const result = x.thread
          ? statement.run(x.id, x.thread)
          : statement.run(x.id);
        if (!result.changes)
          throw new Problem("清理目标已变化，本次操作已回滚");
      }
    });
    return { count: fresh.selected.length, protectedAt };
  }
}

/** 保留未完成、待处理或回执未知的监控执行。 */
function checkGuard(x: Run) {
  if (!x.end || x.result === "排队中" || x.result === "执行中")
    return "任务尚未结束";
  if (
    x.delivery &&
    ["待投递", "待汇总", "投递失败", "结果未知"].includes(x.delivery)
  )
    return "尚待处理的通知";
}
/** 未读变化始终保留。 */
function changeGuard(x: Change) {
  if (!x.read) return "未读变化";
}
/** 未确认、失败、不稳定及仍在进行的构建保留待办依据。 */
function buildGuard(x: BuildRun) {
  if (
    !["成功", "已终止", "已取消", "未构建", "已拒绝", "停止跟踪"].includes(
      x.status,
    )
  )
    return "跟踪中、未确认或待处理的构建";
}
/** 只回收已终结的独立试跑，不动正式运行与任何签收。 */
function flowGuard(x: FlowRun) {
  if (x.signed || !["已结束", "已取消"].includes(x.phase))
    return "仍在处理或已签收";
}
/** 仅移除明确归档且保留问题文字的轮次附件。 */
function fileGuard(turn: ChatTurn, thread?: ChatThread) {
  if (!thread?.archived || thread.pinned) return "未归档或置顶的会话";
  if (turn.status === "生成中" || !turn.input.text.trim())
    return "生成中或消息仅有附件";
}
