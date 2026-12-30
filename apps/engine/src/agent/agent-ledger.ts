import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  agentAction,
  agentReceipt,
  Problem,
  type AgentArtifact,
  type AgentEvent,
  type AgentCheckpoint,
  type AgentAction,
  type AgentSpec,
  type AgentReceipt,
} from "@orbit/protocol";
import type { AgentHistory, HistoryUpdate } from "./agent-history";
import { checkAgentReceipt } from "./agent-boundary";
import {
  AgentAccess,
  fingerprint,
  type DispatchInput,
  type Priority,
  type fileClaim,
} from "./agent-access";

export const ledgerTables = ["agent_dispatch", "agent_charges"] as const;
// 已批准但未派发的记录只有摘要。预览、明文与有效授权从不落库。
export const ledgerSchema = `
 CREATE TABLE IF NOT EXISTS agent_dispatch(
  id TEXT PRIMARY KEY NOT NULL, attempt TEXT NOT NULL REFERENCES agent_attempts(id),
  round TEXT NOT NULL, request TEXT UNIQUE NOT NULL, grant_id TEXT UNIQUE NOT NULL, reservation TEXT UNIQUE NOT NULL,
  action TEXT NOT NULL, digest TEXT NOT NULL, priority TEXT NOT NULL, stage TEXT NOT NULL,
  stamp INTEGER NOT NULL, claims TEXT, receipt TEXT, resolution TEXT, UNIQUE(attempt,round));
 CREATE INDEX IF NOT EXISTS agent_pending ON agent_dispatch(stage,attempt);
 CREATE TABLE IF NOT EXISTS agent_charges(
  scope TEXT NOT NULL, job TEXT NOT NULL REFERENCES agent_dispatch(id), model INTEGER NOT NULL,
  cost INTEGER, budget TEXT NOT NULL, PRIMARY KEY(scope,job));
 CREATE INDEX IF NOT EXISTS agent_job_charge ON agent_charges(job);
`;
type Stage =
  | "queued"
  | "reserved"
  | "running"
  | "unknown"
  | "settled"
  | "cancelled"
  | "released"
  | "denied";
type Row = {
  id: string;
  stage: Stage;
  action: AgentAction;
  digest: string;
  priority: Priority;
  stamp: number;
  receipt: AgentReceipt | null;
  request: string;
};
type Snapshot = ReturnType<AgentHistory["read"]>;
type Budget = AgentSpec["budget"];
type Claims = { slots: string[]; paths: ReturnType<typeof fileClaim>[] };
export type Limits = {
  parallel: number;
  perProvider: number;
  perAccount: number;
  perTool: number;
  maxDepth: number;
  maxChildren: number;
};
export type Outcome = {
  receipt: AgentReceipt;
  artifacts: AgentArtifact[];
  /** 仅引擎提供，在受信回执被采纳时与检查点同事务保存业务投影。 */
  commit?: () => void;
};
type Phase = NonNullable<AgentEvent["phase"]>;
const open = ["queued", "reserved", "running", "unknown"];
const closed = ["已完成", "已取消", "已超期"];
const waiting = [
  "待授权",
  "待输入",
  "待子任务",
  "待确认计划",
  "待复核",
  "已暂停",
];
/** 本机资源争用可排队，预算不足或授权失效不能当作锁冲突重试。 */
export class AgentBusy extends Problem {
  constructor(readonly holder: string) {
    super("资源正在使用");
  }
}

/** 使用同一事务检查所有锁，申请失败不留部分锁；真实路径的祖先和别名统一比较。 */
function conflict(a: Claims, b: Claims) {
  return a.paths.some((x) =>
    b.paths.some(
      (y) =>
        (x.write || y.write) &&
        (x.chain.includes(y.chain[0]) || y.chain.includes(x.chain[0])),
    ),
  );
}

/** 动作账本只由引擎持有，受信执行器必须在事务提交后才可接收材料。 */
export class AgentLedger {
  private access = new AgentAccess();
  private stopped = false;
  // 此标志只用于同一引擎内的迟到回执，重启后的未知结果必须另行核实。
  private cancelled = new Set<string>();
  constructor(
    private db: DatabaseSync,
    private history: AgentHistory,
    private tx: <T>(work: () => T) => T,
    private apply: (u: HistoryUpdate) => void,
  ) {}

  /** 按动作查询脱敏回执及结算状态。 */
  get(id: string): Row {
    const r = this.db
      .prepare("SELECT * FROM agent_dispatch WHERE id=?")
      .get(id);
    if (!r) throw new Problem("动作不存在");
    const action = agentAction.parse(JSON.parse(String(r.action)));
    if (action.actionId !== id || action.attemptId !== r.attempt)
      throw new Problem("账本身份错误");
    return {
      id,
      stage: r.stage as Stage,
      action,
      digest: String(r.digest),
      priority: r.priority as Priority,
      stamp: Number(r.stamp),
      request: String(r.request),
      receipt: r.receipt
        ? agentReceipt.parse(JSON.parse(String(r.receipt)))
        : null,
    };
  }

  /** 未确认结果和在途预留均禁止普通进度覆盖。 */
  pending(attempt: string) {
    return this.db
      .prepare(
        "SELECT id FROM agent_dispatch WHERE attempt=? AND stage IN ('queued','reserved','running','unknown')",
      )
      .get(attempt)?.id as string | undefined;
  }

  /** 解析当前任务及祖先，禁止跨项目或过期版本派发。 */
  private chain(a: AgentAction) {
    const rows: Snapshot[] = [];
    let task: string | null = a.taskId;
    while (task) {
      const latest = this.db
        .prepare(
          "SELECT id,revision FROM agent_attempts WHERE task=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(task);
      if (
        !latest ||
        rows.some((x) => x.task.taskId === task) ||
        this.db
          .prepare("SELECT 1 FROM agent_tasks WHERE id=? AND revision>?")
          .get(task, latest.revision)
      )
        throw new Problem("父级或任务版本失效");
      const entry = this.history.read(String(latest.id)),
        state = entry.checkpoint.state;
      if (
        closed.includes(state) ||
        state === "结果待核实" ||
        state === "已阻塞" ||
        (waiting.includes(state) && !(rows.length && state === "待子任务"))
      )
        throw new Problem("任务已停止或正在等待");
      rows.push(entry);
      task = entry.task.parentId;
    }
    const base = rows[0];
    if (
      base.checkpoint.attemptId !== a.attemptId ||
      !base.plan.steps.some(
        (s) => s.id === a.stepId && ["可执行", "执行中"].includes(s.state),
      )
    )
      throw new Problem("当前步骤或尝试已变化");
    if (
      rows.some(
        (x) =>
          x.task.rootId !== base.task.rootId ||
          x.task.project !== base.task.project,
      )
    )
      throw new Problem("父级范围不符");
    if (rows.some((x) => x.task.source === "workflow" && !x.spec.workflow))
      throw new Problem("缺少工作流额度");
    return rows;
  }

  /** 只允许当前引擎内部申请临时预览。 */
  preview(input: DispatchInput, now: number) {
    if (this.stopped) throw new Problem("引擎正在退出");
    const a = input.action;
    if (this.pending(a.attemptId)) throw new Problem("已有在途动作");
    const base = this.chain(a)[0];
    return this.access.preview(base, input, now);
  }

  /** 将批准和排队事件一次提交；拒绝后同一动作永远不得重放。 */
  decide(id: string, raw: unknown, now: number) {
    if (this.stopped) throw new Problem("引擎正在退出");
    const { decision, action, priority, digest } = this.access.decide(
      id,
      raw,
      now,
    );
    try {
      return this.tx(() => {
        const base = this.chain(action)[0];
        if (this.pending(action.attemptId)) throw new Problem("已有在途动作");
        if (decision.approve) this.access.check(base, id, digest, now);
        if (action.retryOf) {
          const parent = this.get(action.retryOf);
          if (
            parent.action.taskId !== action.taskId ||
            parent.stage !== "settled" ||
            parent.receipt?.status !== "failure"
          )
            throw new Problem("不能重试此动作");
        }
        const stage = decision.approve ? "queued" : "denied";
        const prior = this.db
          .prepare("SELECT id FROM agent_dispatch WHERE id=?")
          .get(id);
        if (prior) {
          const old = this.get(id);
          if (
            old.stage !== "released" ||
            old.digest !== digest ||
            old.request === decision.requestId
          )
            throw new Problem("动作已处理");
          this.db
            .prepare(
              "UPDATE agent_dispatch SET request=?,stage=?,stamp=? WHERE id=?",
            )
            .run(decision.requestId, stage, now, id);
        } else {
          this.db
            .prepare(
              "INSERT INTO agent_dispatch(id,attempt,round,request,grant_id,reservation,action,digest,priority,stage,stamp) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            )
            .run(
              id,
              action.attemptId,
              action.roundId,
              decision.requestId,
              action.grantId,
              action.reservationId,
              JSON.stringify(action),
              digest,
              priority,
              stage,
              now,
            );
        }
        this.note(
          this.get(id),
          decision.approve ? "approved" : "denied",
          now,
          base.checkpoint.state,
          "queue",
        );
        return stage;
      });
    } catch (e) {
      this.access.forget(id);
      throw e;
    }
  }

  /** 计算任务、父级及所属工作流已承诺的上限，未知费用不折算成零。 */
  spent(scope: string) {
    const r = this.db
      .prepare(
        "SELECT count(*) n, COALESCE(sum(model),0) models, COALESCE(sum(cost),0) cost,count(*)-count(cost) unknown FROM agent_charges WHERE scope=?",
      )
      .get(scope)!;
    return {
      actions: Number(r.n),
      models: Number(r.models),
      tools: Number(r.n) - Number(r.models),
      costMicros: Number(r.cost),
      unknown: Number(r.unknown),
    };
  }

  /** 从可信快照生成锁与所有账本范围，争用时整笔事务回滚。 */
  reserve(id: string, limits: Limits, now: number) {
    if (this.stopped) throw new Problem("引擎正在退出");
    this.tx(() => {
      const r = this.get(id);
      if (r.stage !== "queued") throw new Problem("动作不在队列中");
      const rows = this.chain(r.action),
        base = rows[0];
      const { payload, paths, maxCost, bounded } = this.access.check(
        base,
        id,
        r.digest,
        now,
      );
      const model = payload.kind === "model";
      if (!rows.every((x) => x.task.scope.includes(payload.resource)))
        throw new Problem("资源超出父级范围");
      if (
        ![
          limits.parallel,
          limits.perProvider,
          limits.perTool,
          limits.perAccount,
          limits.maxDepth,
          limits.maxChildren,
        ].every((n) => Number.isSafeInteger(n) && n > 0) ||
        rows.length - 1 > limits.maxDepth
      )
        throw new Problem("调度配置或委派深度无效");
      const children = this.db
        .prepare(
          "SELECT count(*) n FROM agent_tasks WHERE revision=1 AND json_extract(data,'$.rootId')=? AND id<>?",
        )
        .get(base.task.rootId, base.task.rootId);
      if (Number(children?.n) > limits.maxChildren)
        throw new Problem("子任务数量超限");
      const scopes = new Map<string, Budget>();
      for (const { task, spec } of rows) {
        scopes.set(task.taskId, spec.budget);
        if (spec.workflow) {
          const scope = "workflow:" + spec.workflow.id;
          if (
            scopes.has(scope) &&
            !isDeepStrictEqual(scopes.get(scope), spec.workflow.budget)
          )
            throw new Problem("工作流额度不一致");
          scopes.set(scope, spec.workflow.budget);
        }
      }
      const slots = new Map<string, number>([
        ["global", limits.parallel],
        [
          model
            ? "model:" +
              fingerprint([base.spec.model.provider, payload.account])
            : "tool:" + fingerprint(payload.operation.id),
          model ? limits.perAccount : limits.perTool,
        ],
        [
          "resource:" +
            fingerprint([
              base.task.project,
              payload.resource,
              payload.operation.id,
            ]),
          model ? limits.perAccount : limits.perTool,
        ],
      ]);
      if (model)
        slots.set(
          "provider:" + fingerprint(base.spec.model.provider),
          limits.perProvider,
        );
      for (const [scope, b] of scopes) {
        // 跨分支工作流必须使用同一份额度快照，不能借新节点提高上限。
        if (scope.startsWith("workflow:")) {
          const prior = this.db
            .prepare("SELECT budget FROM agent_charges WHERE scope=? LIMIT 1")
            .get(scope);
          if (prior && prior.budget !== fingerprint(b))
            throw new Problem("工作流预算版本冲突");
        }
        const used = this.spent(scope);
        if (
          now >= b.deadline ||
          used.actions >= b.actions ||
          (model ? used.models >= b.models : used.tools >= b.tools) ||
          (b.costMicros !== null &&
            (!bounded ||
              maxCost === null ||
              used.unknown > 0 ||
              maxCost > b.costMicros - used.costMicros))
        )
          throw new Problem("预算、费用上限或截止时间不足");
        slots.set(scope, b.parallel);
      }
      const available = base.checkpoint.remaining;
      if (
        now >= available.deadline ||
        !available.actions ||
        !(model ? available.models : available.tools) ||
        (available.costMicros !== null &&
          (maxCost === null || maxCost > available.costMicros))
      )
        throw new Problem("剩余额度不足");
      const claims: Claims = { slots: [...slots.keys()].sort(), paths };
      const held = this.db
        .prepare(
          "SELECT id,claims FROM agent_dispatch WHERE claims IS NOT NULL",
        )
        .all()
        .map((row) => ({
          id: String(row.id),
          claims: JSON.parse(String(row.claims)) as Claims,
        }));
      for (const key of claims.slots) {
        const owners = held.filter((x) => x.claims.slots.includes(key));
        if (owners.length >= slots.get(key)!) throw new AgentBusy(owners[0].id);
      }
      for (const owner of held)
        if (conflict(claims, owner.claims)) throw new AgentBusy(owner.id);
      for (const [scope, b] of scopes)
        this.db
          .prepare("INSERT INTO agent_charges VALUES(?,?,?,?,?)")
          .run(scope, id, Number(model), maxCost, fingerprint(b));
      this.db
        .prepare(
          "UPDATE agent_dispatch SET stage='reserved',claims=?,stamp=? WHERE id=?",
        )
        .run(JSON.stringify(claims), now, id);
      this.note(r, "reserved", now, base.checkpoint.state, "queue");
    });
  }

  /** 父级和工作流的截止时间在等待与执行期间继续生效。 */
  deadline(id: string) {
    const rows = this.chain(this.get(id).action);
    return Math.min(
      ...rows.flatMap((x) => [
        x.checkpoint.remaining.deadline,
        x.spec.workflow?.budget.deadline ?? Infinity,
      ]),
    );
  }

  /** 发送前最后一次材料校验；先提交执行意图，调用方只能使用返回的投影。 */
  start(id: string, now: number) {
    if (this.stopped) throw new Problem("引擎正在退出");
    return this.tx(() => {
      const r = this.get(id);
      if (r.stage !== "reserved") throw new Problem("动作未预留");
      const rows = this.chain(r.action);
      if (
        rows.some(
          (x) =>
            now >= x.checkpoint.remaining.deadline ||
            now >= (x.spec.workflow?.budget.deadline ?? Infinity),
        )
      )
        throw new Problem("已超过截止时间");
      const { payload } = this.access.check(rows[0], id, r.digest, now);
      this.db
        .prepare("UPDATE agent_dispatch SET stage='running',stamp=? WHERE id=?")
        .run(now, id);
      this.note(
        r,
        "running",
        now,
        "执行中",
        payload.kind === "model" ? "model" : "tool",
      );
      return payload;
    });
  }

  /** 一笔事务写回回执、产物、扣费和进度。重复回执只读，不允许覆盖不同结果。 */
  settle(
    id: string,
    outcome: Outcome,
    now: number,
    verification?: { by: string; reference: string; notSent?: boolean },
  ) {
    const saved = this.tx(() => {
      const r = this.get(id);
      if (r.stage === "settled") {
        const prior = this.db
          .prepare("SELECT resolution FROM agent_dispatch WHERE id=?")
          .get(id);
        if (
          prior?.resolution !==
          fingerprint([
            agentReceipt.parse(outcome.receipt),
            verification ?? null,
          ])
        )
          throw new Problem("回执冲突");
        return r;
      }
      if (r.stage !== "running" && r.stage !== "unknown")
        throw new Problem("尚未派发");
      if ((r.stage === "unknown") !== !!verification)
        throw new Problem("需要独立核实");
      if (
        verification &&
        (!verification.by.trim() || !verification.reference.trim())
      )
        throw new Problem("缺少核实人或依据");
      const snapshot = this.history.read(r.action.attemptId);
      const { receipt, artifacts } = checkAgentReceipt(
        outcome.receipt,
        r.action,
        snapshot.task.project,
        (ref) => outcome.artifacts.find((a) => a.ref === ref),
        now,
      );
      if (
        receipt.status === "unknown" ||
        artifacts.length !== outcome.artifacts.length
      )
        throw new Problem("回执未确认");
      const charge = this.db
        .prepare("SELECT model,cost FROM agent_charges WHERE job=? LIMIT 1")
        .get(id);
      if (!charge) throw new Problem("缺少预算预留");
      const cost = receipt.usage?.costMicros ?? null;
      const notSent = verification?.notSent === true;
      if (notSent) {
        if (receipt.status !== "cancelled" || receipt.usage !== null)
          throw new Problem("未发送证明和回执不符");
        this.db.prepare("DELETE FROM agent_charges WHERE job=?").run(id);
      }
      if (cost !== null && charge.cost !== null && cost > Number(charge.cost))
        throw new Problem("实际费用超过承诺");
      // 未知费用继续占用已承诺上限，回执仍保存 null，阻止后续超额。
      if (cost !== null)
        this.db
          .prepare("UPDATE agent_charges SET cost=? WHERE job=?")
          .run(cost, id);
      let adopt = !verification;
      try {
        this.access.check(snapshot, id, r.digest, now);
        this.chain(r.action);
      } catch {
        adopt = false;
      }
      if (now >= snapshot.checkpoint.remaining.deadline) adopt = false;
      const retained = adopt ? artifacts : [];
      const recorded = adopt
        ? receipt
        : { ...receipt, results: [], coverage: "unavailable" as const };
      this.db
        .prepare(
          "UPDATE agent_dispatch SET stage='settled',claims=NULL,receipt=?,resolution=?,stamp=? WHERE id=?",
        )
        .run(
          JSON.stringify(recorded),
          fingerprint([receipt, verification ?? null]),
          now,
          id,
        );
      const remaining = { ...snapshot.checkpoint.remaining };
      if (!notSent) {
        remaining.actions--;
        if (charge.model) remaining.models--;
        else remaining.tools--;
        if (remaining.costMicros !== null)
          remaining.costMicros -= Number(cost ?? charge.cost);
      }
      const cancelled = this.cancelled.has(id);
      this.note(
        r,
        this.stopped
          ? "shutdown"
          : cancelled
            ? "cancelled"
            : verification
              ? "verified"
              : "settled",
        now,
        cancelled ? "已取消" : adopt ? "执行中" : "已暂停",
        this.stopped ? "close" : charge.model ? "model" : "tool",
        retained,
        remaining,
        receipt.usage,
      );
      if (adopt) outcome.commit?.();
      return this.get(id);
    });
    this.access.forget(id);
    this.cancelled.delete(id);
    return saved;
  }

  /** 未发送可释放额度，已可能发出则只撤销授权并保留占额。 */
  interrupt(
    id: string,
    now: number,
    reason: "cancelled" | "released" | "shutdown" = "cancelled",
  ) {
    this.tx(() => {
      const r = this.get(id);
      if (!open.includes(r.stage) || r.stage === "unknown") return;
      const unknown = r.stage === "running";
      if (!unknown)
        this.db.prepare("DELETE FROM agent_charges WHERE job=?").run(id);
      const stage = unknown
        ? "unknown"
        : reason === "cancelled"
          ? "cancelled"
          : "released";
      // 未核实的写锁保持到核实为止，避免覆盖可能仍在写入的副本。
      const prior = this.db
        .prepare("SELECT claims FROM agent_dispatch WHERE id=?")
        .get(id);
      const paths =
        unknown && prior?.claims
          ? (JSON.parse(String(prior.claims)) as Claims).paths.filter(
              (x) => x.write,
            )
          : [];
      this.db
        .prepare(
          "UPDATE agent_dispatch SET stage=?,claims=?,stamp=? WHERE id=?",
        )
        .run(
          stage,
          paths.length ? JSON.stringify({ slots: [], paths }) : null,
          now,
          id,
        );
      this.note(
        r,
        unknown ? "unknown" : reason,
        now,
        unknown ? "结果待核实" : reason === "cancelled" ? "已取消" : "已暂停",
        reason === "shutdown" ? "close" : "pause",
      );
    });
    this.access.forget(id);
    this.cancelled.delete(id);
  }

  /** 退出时清理已批准但尚未入队的请求，不恢复这些授权。 */
  releaseIdle(now: number) {
    for (const row of this.db
      .prepare(
        "SELECT id FROM agent_dispatch WHERE stage IN ('queued','reserved')",
      )
      .all())
      this.interrupt(String(row.id), now, "shutdown");
  }

  /** 仅在单实例引擎启动、上一个工作进程已退出后清点，不由普通开库触发。 */
  recover(now: number,observe?:(id:string,unknown:boolean)=>void) {
    for (const row of this.db
      .prepare(
        "SELECT id,stage FROM agent_dispatch WHERE stage IN ('queued','reserved','running')",
      )
      .all()){
      this.interrupt(String(row.id), now, "released");
      observe?.(String(row.id),row.stage==="running");
    }
    return this.unresolved();
  }

  /** 重连后只返回待核实动作标识，不触发重试。 */
  unresolved() {
    return this.db
      .prepare(
        "SELECT id FROM agent_dispatch WHERE stage='unknown' ORDER BY rowid",
      )
      .all()
      .map((r) => String(r.id));
  }

  /** 任务等待期间没有运行中的动作，保存进度后由下一次审批重新入队。 */
  wait(
    attempt: string,
    state: "待子任务" | "待输入" | "待授权" | "已暂停" | "待启动",
    now: number,
  ) {
    this.tx(() => {
      const c = this.history.read(attempt).checkpoint;
      if (
        this.pending(attempt) ||
        closed.includes(c.state) ||
        c.state === "结果待核实" ||
        (state === "待启动") !== waiting.includes(c.state)
      )
        throw new Problem("无法切换等待状态");
      const last = this.history.events(c.runId, c.sequence - 1)[0];
      const { v, taskId, runId, attemptId, generation } = c;
      const sequence = c.sequence + 1;
      this.apply({
        checkpoint: { ...c, sequence, state },
        event: {
          v,
          taskId,
          runId,
          attemptId,
          generation,
          sequence,
          state,
          time: now,
          category: "wait",
          phase: state === "待启动" ? "resumed" : "suspended",
          elapsedMs: Math.max(0, now - last.time),
        },
        artifacts: [],
      });
    });
  }

  /** 从父级向下枚举任务，取消的范围不能扩大到兄弟任务。 */
  descendants(task: string) {
    return this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (SELECT ? UNION SELECT t.id FROM agent_tasks t JOIN tree ON json_extract(t.data,'$.parentId')=tree.id WHERE t.revision=1) SELECT id FROM tree`,
      )
      .all(task)
      .map((r) => String(r.id));
  }

  /** 等待中的任务可以直接取消，运行中的动作由调度器先请求停止。 */
  cancelIdle(task: string, now: number) {
    this.tx(() => {
      const row = this.db
        .prepare(
          "SELECT id FROM agent_attempts WHERE task=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(task);
      if (!row) return;
      const c = this.history.read(String(row.id)).checkpoint;
      const pending = this.pending(c.attemptId);
      if (pending) {
        const r = this.get(pending);
        this.revoke(pending);
        if (r.stage === "running") this.cancelled.add(pending);
        if (r.stage === "queued" || r.stage === "reserved") {
          this.db.prepare("DELETE FROM agent_charges WHERE job=?").run(pending);
          this.db
            .prepare(
              "UPDATE agent_dispatch SET stage='cancelled',claims=NULL,stamp=? WHERE id=?",
            )
            .run(now, pending);
        } else return;
      }
      if (closed.includes(c.state) || c.state === "结果待核实") return;
      const { v, taskId, runId, attemptId, generation } = c;
      const sequence = c.sequence + 1,
        state = "已取消";
      this.apply({
        checkpoint: { ...c, sequence, state },
        event: {
          v,
          taskId,
          runId,
          attemptId,
          generation,
          sequence,
          state,
          time: now,
          category: "close",
          phase: "cancelled",
        },
        artifacts: [],
      });
    });
  }

  /** 撤销后即使执行器晚到也不能再采纳该次材料。 */
  revoke(id: string) {
    this.access.forget(id);
  }
  /** 先阻止新动作，再由调度器中止在途工作。 */
  stop() {
    this.stopped = true;
    this.access.clear();
  }
  /** 统一生成不包含原始输入的进度事件，调用方已持有 SQLite 写锁。 */
  private note(
    r: Row,
    phase: Phase,
    time: number,
    state: AgentCheckpoint["state"],
    category: AgentEvent["category"],
    artifacts: AgentArtifact[] = [],
    remaining?: Budget,
    usage?: AgentReceipt["usage"],
  ) {
    const { v, taskId, runId, attemptId, generation, actionId } = r.action;
    const c = this.history.read(attemptId).checkpoint;
    const sequence = c.sequence + 1;
    const refs = [...c.refs, ...artifacts.map((a) => a.ref)];
    this.apply({
      checkpoint: {
        ...c,
        sequence,
        state,
        refs,
        remaining: remaining ?? c.remaining,
      },
      event: {
        v,
        taskId,
        runId,
        attemptId,
        generation,
        sequence,
        state,
        category,
        actionId,
        time,
        phase,
        priority: r.priority,
        elapsedMs: Math.max(0, time - r.stamp),
        usage,
      },
      artifacts,
    });
  }
}
