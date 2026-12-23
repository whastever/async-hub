import {adoptedOutput} from "../../../packages/protocol/src/demand-work";
import type {
  DemandReceipt,
  DemandMetric,
  DemandBoard,
  DemandEvent,
  ReviewSession,
  FlowRun,
  AgentEvent,
  ChildDelivery,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
import type { DemandWorkService } from "./demand-work";
type Activity = DemandEvent & { operation?: string };
/** 以实发动作号核算。没有价格的模型动作计入未知，等待与运行分开。 */
export function reviewNumbers(events: AgentEvent[]) {
  const actions = new Map<string, number | null>();
  let ms = 0,
    wait = 0;
  for (const [i, e] of events.entries()) {
    if (i) {
      const prev = events[i - 1],
        delta = Math.max(0, e.time - prev.time);
      if (prev.phase === "running") ms += delta;
      else wait += delta;
    }
    if (
      e.actionId &&
      e.category === "model" &&
      ["running", "settled", "unknown", "verified"].includes(e.phase ?? "")
    )
      actions.set(
        e.actionId,
        e.usage?.costMicros ?? actions.get(e.actionId) ?? null,
      );
  }
  const values = [...actions.values()];
  return {
    actions: values.length,
    cost: values.reduce<number>((s, c) => s + (c ?? 0), 0),
    unknown: values.filter((x) => x === null).length,
    ms,
    wait,
  };
}
/** 指标只返回定位、版本、分类和数字，不将正文、目录或用户核实说明搬入统计。 */
export function metrics(
  db: Store,
  service: (b: DemandBoard) => DemandWorkService,
  result: (key: string) => ChildDelivery,
) {
  const rows = new Map<string, DemandMetric>();
  /** 同一事实可能经画布、工作流与运行记录多次看到，动作和样本分别去重。 */
  function put(row: DemandMetric) {
    rows.set(row.group + ":" + row.id, row);
  }
  for (const s of db.records<ReviewSession>("reviewTask")) {
    if (!s.attempt) continue;
    const events: AgentEvent[] = [];
    for (;;) {
      const next = db.agentHistory.events(
        s.attempt.runId,
        events.at(-1)?.sequence ?? 0,
      );
      events.push(...next);
      if (next.length < 100) break;
    }
    const trial = s.draft.offline || "sample" in s.draft.target;
    put({
      id: s.id,
      kind: "评审 · " + s.draft.source,
      group: trial ? "试跑" : "正式",
      role: s.role.id + " v" + s.role.version,
      skills: s.selection?.loaded.map((x) => x.id + " v" + x.version),
      model: s.draft.offline ? "替身" : s.role.choice?.model,
      status: s.status,
      decision: s.decision,
      takeover: s.notes.some((x) => x.startsWith("本人接管 ·")),
      proofs: s.proofs.reduce((n, x) => n + x.items.length, 0),
      ...reviewNumbers(events),
    });
  }
  for (const flow of db.records<FlowRun>("flow")) {
    put({
      id: flow.id,
      kind: "工作流",
      group: flow.trial ? "试跑" : "正式",
      status: flow.phase,
      ms: Math.max(0, flow.updated - flow.started),
      passed: flow.report ? flow.report.grade === "通过" : undefined,
      actions: flow.calls,
      unknown: flow.calls,
    });
    for (const s of flow.steps) {
      const n = flow.plan.nodes.find((x) => x.id === s.id),
        role = flow.plan.agents.find((x) => x.id === n?.agent);
      const group = s.reused ? "复用" : flow.trial ? "试跑" : "正式";
      for (const proof of [...s.attempts, ...(s.current ? [s.current] : [])])
        put({
          id: proof.id,
          kind: "工作流证据",
          group,
          status: proof.grade,
          role: role
            ? role.id + (role.revision ? " v" + role.revision : "")
            : undefined,
          model: n?.tool === "模型" ? role?.choice?.model : undefined,
          skills: n?.skills?.map((x) => x.id + " v" + x.version),
          proofs: 1,
          decision: proof.adoption === "需补证" ? "退回" : proof.adoption,
          ms: Math.max(0, proof.time - proof.start),
        });
      if (s.reused && !s.current)
        put({
          id: s.epoch,
          kind: "工作流证据",
          group: "复用",
          status: s.state,
        });
    }
  }
  for (const b of db.records<DemandBoard>("demand")) {
    if(db.discussions.blocked(b.id))continue;
    const work=service(b),facts = work.facts(),
      w = b.work,
      canvas = b.id;
    const events = new Map<number, Activity>();
    for (let i = 1; i <= b.revision; i++) {
      const e = db.record<Activity>("demandEvent", canvas + ":" + i);
      if (!e) continue;
      events.set(i, e);
      const kind = e.operation ?? e.kind;
      if (
        [
          "拆解",
          "改计划",
          "套用路径",
          "子流程",
          "探索",
          "采纳",
          "恢复主线",
          "接管",
          "改派子项",
          "重试",
          "转交成果",
        ].includes(kind)
      ) {
        const branch = ["探索", "采纳", "恢复主线"].includes(kind);
        put({
          id: e.requestId,
          group: branch ? "探索" : "调整",
          kind,
          status: "已确认",
          takeover: kind === "接管",
          canvas,
          node: e.room,
          turn: e.turn,
          revision: i,
        });
      }
    }
    if (!w) continue;
    const states=new Map(work.view(facts).states.map(s=>[s.id,s]));
    for (const a of w.attempts) {
      const latest = w.attempts.findLast((x) => x.node === a.node)?.id === a.id;
      const fact = latest ? facts.get(a.node) : undefined;
      const state=latest?states.get(a.node):undefined;
      const o = adoptedOutput(w, a);
      const check = w.checks.findLast(
        (x) => x.node === a.node && x.version === o?.version && x.revision >= (a.recheck?.confirmed ?? 0) && x.revision < (w.attempts.find(y=>y.node===a.node && y.generation>a.generation)?.snapshot ?? Infinity),
      );
      const from = events.get(a.snapshot),
        to = check && events.get(check.revision);
      put({
        id: a.id,
        canvas,
        node: a.node,
        revision: a.snapshot,
        turn: check?.proof?.turn,
        kind: "画布 · " + a.mode,
        group: "正式",
        status: a.invalid
          ? "已失效"
          : latest
            ? (state?.passed?"通过":state?.review==="待签收"||fact?.result==="通过"?state?.review??"待验":fact?.result??a.state)
            : "历史代次",
        passed:
          state?.passed
            ? true
            : fact?.result === "不通过"
              ? false
              : undefined,
        ms: from && to ? Math.max(0, to.time - from.time) : undefined,
        proofs: check?.proof ? 1 : 0,
      });
    }
    for (const check of w.checks) {
      const repeated = w.checks.some(
        (x) => x.node === check.node && x.revision < check.revision,
      );
      if (repeated || check.result !== "通过")
        put({
          id: canvas + "." + check.revision,
          group: "调整",
          kind: repeated ? "补验" : "退回或缺证",
          status: check.result,
          canvas,
          node: check.node,
          revision: check.revision,
          turn: check.proof?.turn,
        });
    }
    for (const t of w.teams ?? [])
      for (const c of [...t.children, ...(t.retired ?? [])]) {
        if (!c.action && !c.manual) continue;
        const r = c.action ? result(c.action) : undefined,
          check = t.checks?.findLast((x) => x.child === c.id);
        const sent = r && r.state !== "未派发" && r.state !== "已中止";
        put({
          id: c.action ?? c.id,
          group: "委派",
          kind: c.manual ? "本人接管" : "只读协作",
          canvas,
          node: t.node,
          turn: check?.proof,
          revision: c.since,
          role: c.role.id + " v" + c.role.version,
          takeover: c.manual,
          status: check?.result ?? r?.state ?? "待复核",
          proofs: check?.proof ? 1 : 0,
          actions: sent ? 1 : 0,
          cost: r?.usage?.costMicros ?? undefined,
          unknown: sent && r?.usage?.costMicros == null ? 1 : 0,
        });
      }
  }
  // 拒绝不产生画布修订。以同一请求号补齐明确反馈，旧回执缺少类别时保留未评价。
  for (const r of db.records<DemandReceipt>("demandReceipt")) {
    const c = r.card;
    if (
      !c ||
      !["拆解", "改计划", "套用路径", "子流程", "采纳"].includes(c.kind) ||
      !["已采纳", "已拒绝"].includes(r.status)
    )
      continue;
    const group = c.kind === "采纳" ? "探索" : "调整";
    const existing = rows.get(group + ":" + c.id);
    if (!existing && !db.record<DemandBoard>("demand", r.canvas)) continue;
    put({
      canvas: r.canvas,
      node: r.room,
      revision: r.revision,
      ...existing,
      id: c.id,
      group,
      kind: c.kind,
      status: r.status,
      feedback:r.status==="已采纳"?c.feedback:undefined,
      decision: r.status === "已采纳" ? "采纳" : "退回",
    });
  }
  for (const x of db.records<{
    id: string;
    canvas: string;
    revision: number;
    failed: boolean;
    steps: number;
  }>("demandTrialStats"))
    put({
      ...x,
      group: "试跑",
      kind: "画布试跑",
      status: (x.failed ? "有缺口" : "模拟") + " · " + x.steps + " 步",
    });
  for (const u of db.records<{
    requestId: string;
    model?: string;
    canvas: string;
    node: string;
    status: string;
    purpose: string;
    usage?: { costMicros: number | null };
  }>("demandUsage")) {
    put({
      id: u.requestId,
      canvas: u.canvas,
      node: u.node,
      group: "讨论",
      kind: u.purpose,
      status: u.status,
      model: u.model,
      actions: 1,
      cost: u.usage?.costMicros ?? undefined,
      unknown: u.usage?.costMicros == null ? 1 : 0,
    });
  }
  for(const u of db.records<{requestId:string;model:string;status:string;usage?:{costMicros:number|null}}>("discussionUsage")){
    if(u.requestId)put({id:u.requestId,model:u.model,status:u.status,kind:"需求草稿",group:"讨论",actions:1,cost:u.usage?.costMicros??undefined,unknown:u.usage?.costMicros==null?1:0})
  }
  return [...rows.values()];
}
