import { randomUUID } from "node:crypto";
import {
  Problem,
  lastCheck,
  stepOf,
  redact,
  type FlowRun,
  type SignCheck,
  type SignView,
  type Proof,
  type FlowRequest,
  type FlowNode,
} from "../../../packages/protocol/src";
import { collectProof, permission, stamp } from "./flow-read";
import type { Store } from "./store";
import type { WorkspaceService } from "./workspace";

/** 仅对照业务所需字段。未获授的讨论与失败日志不读，未返回的字段不能被视为零或通过。 */
function compare(
  n: FlowNode,
  before: Proof,
  now: Proof,
  discussion: boolean,
): Pick<SignCheck, "details" | "status"> {
  const fields: [keyof Proof, string][] =
    n.tool === "GitLab"
      ? [
          ["version", "提交"],
          ["branch", "目标分支"],
          ["approved", "已批准"],
        ]
      : [
          ["job", "构建任务"],
          ["number", "构建号"],
          ["status", "结果"],
          ["environment", "环境"],
          ["version", "提交"],
        ];
  if (n.tool === "GitLab" && discussion) fields.push(["open", "未解决讨论"]);
  const show = (v: Proof[keyof Proof]) =>
    v === true
      ? "是"
      : v === false
        ? "否"
        : v === undefined || v === ""
          ? "未知"
          : redact(String(v)).slice(0, 300);
  const changes: string[] = [],
    missing: string[] = [];
  for (const [key, title] of fields) {
    const a = before[key],
      b = now[key];
    if (b === undefined || b === "" || b === "未知")
      missing.push(title + "未能核实");
    else if (a !== b) changes.push(title + " " + show(a) + " → " + show(b));
  }
  if (changes.length || missing.length)
    return {
      status: changes.length ? "已变化" : "未知",
      details: [...changes, ...missing],
    };
  return {
    status: "一致",
    details: fields.map(([key, title]) => title + " " + show(now[key])),
  };
}
type Request = Extract<FlowRequest, { op: "flowRecheck" }>;
type Context = {
  db: Store;
  workspace: WorkspaceService;
  now: () => number;
  current: (id: string, at: number) => FlowRun;
  drift: (r: FlowRun) => string[];
  commit: (r: FlowRun, note: string) => void;
  available: () => boolean;
  drain: () => void;
};
/** 复查只接受原证据同一服务、账号、资源与节点。预览不上网，逐项发起读取前后都重验。 */
export class SignChecks {
  private active = new Map<string, AbortController>();
  /** 由编排引擎提供统一的时钟、并发预算、持久化和运行状态判定。 */
  constructor(private ctx: Context) {}
  /** 和正常取证共用三个并行位置，同次复查串行按选中顺序核对。 */
  get size() {
    return this.active.size;
  }
  /** 确认过程中不能抢先完成签收。 */
  busy(id: string) {
    return this.active.has(id);
  }
  /** 节点失效或退出时终止读取。结束回调不得回写旧对象。 */
  abort(id?: string) {
    if (id) this.active.get(id)?.abort();
    else for (const c of this.active.values()) c.abort();
  }
  /** 清单仅包含原来由服务读取的证据。人工举证、人工接管和模型均不提升为服务读取。 */
  view(r: FlowRun): SignView {
    const rows: SignView["rows"] = [];
    for (const n of r.plan.nodes) {
      if (!["GitLab", "Jenkins"].includes(n.tool)) continue;
      const s = stepOf(r, n.id),
        g = s.grant;
      if (
        !g ||
        g.binding === "manual" ||
        !s.current?.proof ||
        s.state !== "已完成"
      )
        continue;
      const a = permission(this.ctx.db, r.plan, n);
      const error =
        a.row.error ??
        (g.binding !== a.binding ||
        g.run !== r.id ||
        g.expires <= this.ctx.now()
          ? "账号、对象或授权已变化，请重新取证"
          : undefined);
      rows.push({
        node: n.id,
        title: n.name,
        identity: g.identity,
        scope: g.scope,
        fields:
          n.tool === "GitLab"
            ? [
                "提交",
                "目标分支",
                "审批",
                ...(r.plan.requireDiscussion ? ["未解决讨论数量"] : []),
              ]
            : ["编号", "构建结果", "提交", "环境"],
        time: s.current.time,
        latest: lastCheck(r, n.id),
        error,
      });
    }
    const drift = this.ctx.drift(r);
    return {
      rows,
      drift,
      fingerprint: stamp([r.id, r.plan.version, r.report?.time, rows, drift]),
    };
  }
  /** 请求前先记录本次状态未知。应用退出或读取被中断时，既不会误签也不会在重启时重发。 */
  async collect(m: Request) {
    const { current, commit, now, db, workspace } = this.ctx;
    if (this.busy(m.id)) throw new Problem("已有签收复查进行中");
    if (!this.ctx.available())
      throw new Problem("当前检查队列已满，请稍后再试");
    const run = current(m.id, m.at),
      view = this.view(run);
    if (view.drift.length || m.fingerprint !== view.fingerprint)
      throw new Problem("复查范围或授权已变化，请重新核对");
    const rows = view.rows.filter((x) => m.nodes.includes(x.node));
    if (
      !rows.length ||
      rows.length !== m.nodes.length ||
      rows.some((x) => x.error)
    )
      throw new Problem("请只选择本次已授权的审核或构建证据");
    const controller = new AbortController(),
      key = randomUUID();
    this.active.set(m.id, controller);
    try {
      const batch = rows.map((x) => ({
        batch: key,
        node: x.node,
        epoch: stepOf(run, x.node).epoch,
        identity: x.identity,
        scope: x.scope,
        report: m.at,
        version: run.plan.version,
        time: now(),
        status: "未知" as const,
        details: ["复查已申请，尚无完整结果"],
      }));
      (run.checks ??= []).push(...batch);
      commit(run, "申请只读复查 " + m.nodes.join("、"));
      const results: SignCheck[] = [];
      for (const item of batch) {
        controller.signal.throwIfAborted();
        const live = current(m.id, m.at);
        if (this.ctx.drift(live).length)
          throw new Problem("交付范围已变化，请重新规划");
        const n = live.plan.nodes.find((x) => x.id === item.node)!,
          s = stepOf(live, item.node),
          access = permission(db, live.plan, n);
        let detail: Pick<SignCheck, "status" | "details"> = {
          status: "未知",
          details: ["读取失败、授权变化或返回信息不完整，请重新核实"],
        };
        if (
          !access.row.error &&
          access.binding === s.grant?.binding &&
          s.epoch === item.epoch &&
          s.grant.expires > now()
        ) {
          try {
            const read = await collectProof(
              db,
              workspace,
              live.plan,
              n,
              access,
              false,
              controller.signal,
            );
            controller.signal.throwIfAborted();
            if (access.binding === permission(db, live.plan, n).binding)
              detail = compare(
                n,
                s.current!.proof!,
                read.proof,
                live.plan.requireDiscussion,
              );
          } catch {
            /* 不记录底层错误、原始响应及请求参数。 */
          }
        }
        results.push({ ...item, ...detail, time: now() });
      }
      if (controller.signal.aborted)
        throw new Problem("复查已中止，原记录保留");
      const latest = current(m.id, m.at);
      if (this.ctx.drift(latest).length)
        throw new Problem("交付范围已变化，请重新规划");
      const updates = new Map(results.map((x) => [x.node, x]));
      latest.checks = latest.checks?.map((x) =>
        x.batch === key ? (updates.get(x.node) ?? x) : x,
      );
      commit(latest, results.map((x) => x.node + " " + x.status).join("、"));
      return this.view(latest);
    } catch (e) {
      if (controller.signal.aborted) throw new Problem("运行已变化，复查中止");
      throw e;
    } finally {
      this.active.delete(m.id);
      this.ctx.drain();
    }
  }
}
