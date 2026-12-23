import { AgentLedger, ledgerSchema, ledgerTables } from "./agent-ledger";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  agentTask,
  agentSpec,
  agentPlan,
  agentEvent,
  agentCheckpoint,
  agentArtifact,
  Problem,
  type AgentTask,
  type AgentSpec,
  type AgentPlan,
  type AgentEvent,
  type AgentCheckpoint,
  type AgentArtifact,
} from "../../../packages/protocol/src";

// 仅保存本机历史，不产生有效许可。沿用 Store 的 v3 保护副本和事务升级流程。
export const agentTables = [
  ...ledgerTables,
  "agent_tasks",
  "agent_attempts",
  "agent_events",
  "agent_artifacts",
  "agent_plans",
] as const;
export const agentSchema = `
 CREATE TABLE IF NOT EXISTS agent_tasks(
   id TEXT NOT NULL, revision INTEGER NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL,
   source_key TEXT NOT NULL, data TEXT NOT NULL,
   PRIMARY KEY(id,revision), UNIQUE(project,source,source_key,revision));
 CREATE TABLE IF NOT EXISTS agent_attempts(
   id TEXT PRIMARY KEY NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL,
   run TEXT NOT NULL, generation INTEGER NOT NULL, spec TEXT NOT NULL, checkpoint TEXT NOT NULL,
   UNIQUE(run,generation), FOREIGN KEY(task,revision) REFERENCES agent_tasks(id,revision));
 CREATE INDEX IF NOT EXISTS agent_task_history ON agent_attempts(task);
 CREATE TABLE IF NOT EXISTS agent_plans(
   attempt TEXT NOT NULL REFERENCES agent_attempts(id), revision INTEGER NOT NULL, data TEXT NOT NULL,
   PRIMARY KEY(attempt,revision));
 CREATE TABLE IF NOT EXISTS agent_events(
   run TEXT NOT NULL, sequence INTEGER NOT NULL, attempt TEXT NOT NULL REFERENCES agent_attempts(id),
   data TEXT NOT NULL, PRIMARY KEY(run,sequence));
 CREATE TABLE IF NOT EXISTS agent_artifacts(
   attempt TEXT NOT NULL REFERENCES agent_attempts(id), ref TEXT NOT NULL, data TEXT NOT NULL,
   PRIMARY KEY(attempt,ref));
 ${ledgerSchema}
`;
type Snapshot = {
  task: AgentTask;
  spec: AgentSpec;
  checkpoint: AgentCheckpoint;
  plan: AgentPlan;
};
export type HistoryUpdate = {
  checkpoint: AgentCheckpoint;
  event: AgentEvent;
  artifacts: AgentArtifact[];
  plan?: AgentPlan;
};
const terminal = new Set(["已取消", "已完成", "已超期"]);

/** 任何一个关联键不符都不能合并到当前尝试。 */
function belongs(
  c: AgentCheckpoint,
  x: AgentPlan | AgentEvent | AgentArtifact,
) {
  return (
    c.taskId === x.taskId &&
    c.runId === x.runId &&
    c.attemptId === x.attemptId &&
    c.generation === x.generation
  );
}

/** 持久化前后检查版本和剩余额度，授权、原始回复和运行时对象均不进入记录。 */
function validate(
  { task: t, spec: s, checkpoint: c, plan: p }: Snapshot,
  limit = s.budget,
) {
  if (
    t.taskId !== s.taskId ||
    t.taskId !== c.taskId ||
    t.revision !== s.revision ||
    t.project !== s.project ||
    !belongs(c, p) ||
    c.planRevision !== p.revision
  )
    throw new Problem("任务快照版本不一致");
  checkBudget(c, limit);
}

/** 额度来自已冻结的尝试，新检查点或重试都不能自行扩额。 */
function checkBudget(c: AgentCheckpoint, limit: AgentSpec["budget"]) {
  for (const k of Object.keys(limit) as (keyof typeof limit)[]) {
    const a = c.remaining[k],
      b = limit[k];
    if (b !== null && (a === null || a > b))
      throw new Problem("检查点额度越界");
  }
}

/** 仅供引擎内部使用。按运行追加事件，历史查询不会恢复执行或签发许可。 */
export class AgentHistory {
  readonly ledger: AgentLedger;
  /** 和已有引擎共用 SQLite 连接及 BEGIN IMMEDIATE 事务。 */
  constructor(
    private db: DatabaseSync,
    private tx: <T>(work: () => T) => T,
  ) {
    this.ledger = new AgentLedger(db, this, tx, (update) =>
      this.apply(update, true),
    );
  }

  /** 同一来源的重复初始请求返回旧任务，内容冲突不能覆盖。 */
  create(input: AgentTask) {
    const task = agentTask.parse(input);
    return this.tx(() => {
      const row = this.db
        .prepare(
          "SELECT data FROM agent_tasks WHERE project=? AND source=? AND source_key=? AND revision=?",
        )
        .get(task.project, task.source, task.sourceKey, task.revision);
      if (row) {
        const prior = agentTask.parse(JSON.parse(String(row.data)));
        const rootId = task.parentId === null ? prior.taskId : task.rootId;
        if (
          (task.revision > 1 && task.taskId !== prior.taskId) ||
          !isDeepStrictEqual(prior, { ...task, taskId: prior.taskId, rootId })
        )
          throw new Problem("任务来源冲突");
        return prior;
      }
      if (task.parentId !== null) {
        const parent = this.task(task.parentId, 1);
        if (parent.rootId !== task.rootId || parent.project !== task.project)
          throw new Problem("父任务范围不一致");
      }
      if (task.revision > 1) {
        const prev = this.task(task.taskId, task.revision - 1);
        if (
          prev.source !== task.source ||
          prev.sourceKey !== task.sourceKey ||
          prev.project !== task.project ||
          prev.parentId !== task.parentId ||
          prev.rootId !== task.rootId
        )
          throw new Problem("任务来源发生变化");
      }
      this.db
        .prepare("INSERT INTO agent_tasks VALUES(?,?,?,?,?,?)")
        .run(
          task.taskId,
          task.revision,
          task.project,
          task.source,
          task.sourceKey,
          JSON.stringify(task),
        );
      return task;
    });
  }

  /** 按版本读取任务，未知格式或丢失引用一律拒绝。 */
  task(id: string, revision: number) {
    const row = this.db
      .prepare("SELECT data FROM agent_tasks WHERE id=? AND revision=?")
      .get(id, revision);
    if (!row) throw new Problem("未找到任务版本");
    const t = agentTask.parse(JSON.parse(String(row.data)));
    if (t.taskId !== id || t.revision !== revision)
      throw new Problem("任务身份不一致");
    return t;
  }

  /** 原子写入首次检查点与事件。重试只能在旧尝试结束后按代次递增。 */
  begin(
    spec: AgentSpec,
    plan: AgentPlan,
    checkpoint: AgentCheckpoint,
    event: AgentEvent,
    commit?: () => void,
  ) {
    const s = agentSpec.parse(spec),
      p = agentPlan.parse(plan),
      c = agentCheckpoint.parse(checkpoint);
    return this.tx(() => {
      const task = this.task(s.taskId, s.revision);
      // 除运行代次外还要核对整个任务，不能换一个运行编号绕过未知结果。
      const last = this.db
        .prepare(
          "SELECT id FROM agent_attempts WHERE task=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(task.taskId);
      if (last && !terminal.has(this.read(String(last.id)).checkpoint.state))
        throw new Problem("该任务的上次尝试尚未结束");
      if (
        this.db
          .prepare("SELECT 1 FROM agent_tasks WHERE id=? AND revision>?")
          .get(task.taskId, task.revision)
      )
        throw new Problem("任务版本已更新");
      const prev = this.latest(c.runId);
      if (
        c.state !== "待启动" ||
        c.refs.length ||
        p.revision !== 1 ||
        c.generation !== (prev?.checkpoint.generation ?? 0) + 1 ||
        c.sequence !== (prev?.checkpoint.sequence ?? 0) + 1 ||
        (prev &&
          (prev.checkpoint.attemptId !== last?.id ||
            !terminal.has(prev.checkpoint.state) ||
            prev.checkpoint.taskId !== c.taskId))
      )
        throw new Problem("尝试起点无效");
      if (prev) checkBudget(c, prev.checkpoint.remaining);
      validate({ task, spec: s, checkpoint: c, plan: p });
      this.db
        .prepare("INSERT INTO agent_attempts VALUES(?,?,?,?,?,?,?)")
        .run(
          c.attemptId,
          c.taskId,
          s.revision,
          c.runId,
          c.generation,
          JSON.stringify(s),
          JSON.stringify(c),
        );
      this.savePlan(p);
      this.addEvent(c, event);
      commit?.();
    });
  }

  /** 当前代次和事件序号在写入锁内复核，过期回调不得推进历史。 */
  advance(update: HistoryUpdate) {
    this.tx(() => {
      if (this.ledger.pending(update.checkpoint.attemptId))
        throw new Problem("请先核对在途动作");
      this.apply(update, false);
    });
  }

  /** 账本结算和普通进度共用校验，只有账本可以解除结果待核实。 */
  private apply(update: HistoryUpdate, verified: boolean) {
    const c = agentCheckpoint.parse(update.checkpoint);
    const old = this.latest(c.runId);
    if (!old) throw new Problem("未找到运行");
    const prior = old.checkpoint;
    if (
      prior.attemptId !== c.attemptId ||
      prior.generation !== c.generation ||
      prior.sequence + 1 !== c.sequence ||
      terminal.has(prior.state)
    )
      throw new Problem("检查点已失效");

    const p = update.plan ? agentPlan.parse(update.plan) : old.plan;
    if (
      update.plan &&
      (p.planId !== old.plan.planId ||
        p.parent !== old.plan.revision ||
        p.goalFingerprint !== old.plan.goalFingerprint)
    )
      throw new Problem("计划修订冲突");
    if (!verified && prior.state === "结果待核实" && c.state !== "结果待核实")
      throw new Problem("未知结果须先核实");
    validate({ ...old, checkpoint: c, plan: p }, prior.remaining);
    for (const item of update.artifacts) {
      const a = agentArtifact.parse(item);
      if (
        !belongs(c, a) ||
        a.project !== old.task.project ||
        !c.refs.includes(a.ref) ||
        a.actionId !== update.event.actionId
      )
        throw new Problem("产物来源不一致");
      this.db
        .prepare("INSERT INTO agent_artifacts VALUES(?,?,?)")
        .run(c.attemptId, a.ref, JSON.stringify(a));
    }
    this.checkRefs(c, old.task.project);
    if (update.plan) this.savePlan(p);
    this.db
      .prepare("UPDATE agent_attempts SET checkpoint=? WHERE id=?")
      .run(JSON.stringify(c), c.attemptId);
    this.addEvent(c, update.event);
  }

  /** 只返回保存过的产物元数据，外发和实际内容读取仍需独立授权。 */
  artifact(attempt: string, ref: string) {
    const row = this.db
      .prepare("SELECT data FROM agent_artifacts WHERE attempt=? AND ref=?")
      .get(attempt, ref);
    if (!row) return;
    const a = agentArtifact.parse(JSON.parse(String(row.data)));
    if (a.attemptId !== attempt || a.ref !== ref)
      throw new Problem("产物身份不一致");
    return a;
  }

  /** 写入与恢复都检查引用，禁止部分恢复造成悬空证据。 */
  private checkRefs(c: AgentCheckpoint, project: string) {
    for (const ref of c.refs) {
      const a = this.artifact(c.attemptId, ref);
      if (!a || !belongs(c, a) || a.project !== project)
        throw new Problem("检查点引用无效");
    }
  }

  /** 从同一次尝试恢复不可执行的历史快照。 */
  read(attempt: string): Snapshot {
    const row = this.db
      .prepare("SELECT * FROM agent_attempts WHERE id=?")
      .get(attempt);
    if (!row) throw new Problem("未找到执行尝试");
    const checkpoint = agentCheckpoint.parse(
      JSON.parse(String(row.checkpoint)),
    );
    if (
      checkpoint.attemptId !== attempt ||
      checkpoint.runId !== row.run ||
      checkpoint.generation !== row.generation
    )
      throw new Problem("尝试身份不一致");
    const tail = this.db
      .prepare(
        "SELECT data FROM agent_events WHERE run=? AND sequence=? AND attempt=?",
      )
      .get(checkpoint.runId, checkpoint.sequence, attempt);
    if (!tail) throw new Problem("缺少检查点事件");
    const event = agentEvent.parse(JSON.parse(String(tail.data)));
    if (
      !belongs(checkpoint, event) ||
      checkpoint.sequence !== event.sequence ||
      checkpoint.state !== event.state
    )
      throw new Problem("检查点事件冲突");
    const snapshot = {
      task: this.task(String(row.task), Number(row.revision)),
      spec: agentSpec.parse(JSON.parse(String(row.spec))),
      plan: this.plan(attempt, checkpoint.planRevision),
      checkpoint,
    };
    validate(snapshot);
    this.checkRefs(checkpoint, snapshot.task.project);
    return snapshot;
  }

  /** 历史修订独立留存，计划调整不覆盖原证据。 */
  private savePlan(plan: AgentPlan) {
    this.db
      .prepare("INSERT INTO agent_plans VALUES(?,?,?)")
      .run(plan.attemptId, plan.revision, JSON.stringify(plan));
  }

  /** 读取指定内部计划版本，缺失时阻止恢复。 */
  plan(attempt: string, revision: number) {
    const row = this.db
      .prepare("SELECT data FROM agent_plans WHERE attempt=? AND revision=?")
      .get(attempt, revision);
    if (!row) throw new Problem("未找到计划版本");
    const plan = agentPlan.parse(JSON.parse(String(row.data)));
    if (plan.attemptId !== attempt || plan.revision !== revision)
      throw new Problem("计划版本不一致");
    return plan;
  }

  /** 从指定游标补读有界事件页，不返回上下文正文。 */
  events(run: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0)
      throw new Problem("事件游标无效");
    return this.db
      .prepare(
        "SELECT sequence,attempt,data FROM agent_events WHERE run=? AND sequence>? ORDER BY sequence LIMIT 100",
      )
      .all(run, after)
      .map((row) => {
        const e = agentEvent.parse(JSON.parse(String(row.data)));
        if (
          e.runId !== run ||
          e.sequence !== row.sequence ||
          e.attemptId !== row.attempt
        )
          throw new Problem("事件身份不一致");
        return e;
      });
  }

  /** 按当前运行的最后代次取得写入基准。 */
  private latest(run: string) {
    const row = this.db
      .prepare(
        "SELECT id FROM agent_attempts WHERE run=? ORDER BY generation DESC LIMIT 1",
      )
      .get(run);
    return row ? this.read(String(row.id)) : undefined;
  }

  /** 事件和检查点必须是同一次提交。 */
  private addEvent(c: AgentCheckpoint, input: AgentEvent) {
    const e = agentEvent.parse(input);
    if (!belongs(c, e) || e.sequence !== c.sequence || e.state !== c.state)
      throw new Problem("事件与检查点不一致");
    this.db
      .prepare("INSERT INTO agent_events VALUES(?,?,?,?)")
      .run(c.runId, c.sequence, c.attemptId, JSON.stringify(e));
  }
}
