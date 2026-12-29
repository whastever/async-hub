import {adoptedOutput} from "@orbit/protocol/demand/demand-work";
import {
  Problem,
  type DemandBoard,
  type DemandNode,
  type WorkAttempt,
  type ReviewSession,
  type PlanSummary,
  type DemandTurn,
  type FlowRun,
} from "@orbit/protocol";
import type { Knowledge } from "../skills/knowledge";
import type { Store } from "../store";
import type { Flows } from "../flow/flows";
import type { Reviews } from "../review/reviews";
import { fingerprint } from "../agent/agent-access";

/** 正式任务只可引用原服务保存且可复核的版本，拒绝客户端给出的审批、成本或结果。 */
export class DemandDelivery {
  // 运行已占号但仍在获取身份时不能提前断言未派发。
  private starting = new Set<string>();
  /** 复用工作流权限、单次评审授权和内部动作账本。 */
  constructor(
    private db: Store,
    private flows: Flows,
    private reviews: Reviews,
    private now: () => number,
    private knowledge: Knowledge,
    private prerequisites: (b: DemandBoard, node: string) => boolean,
  ) {}
  /** 仅列可供明确选择的本地目标，不下发原草稿或凭据。 */
  targets(b: DemandBoard) {
    return [
      ...this.db
        .records<PlanSummary>("planSummary")
        .map(({ id, version, name }) => ({
          id,
          version,
          name,
          mode: "固定工作流",
        })),
      ...this.db
        .records<ReviewSession>("reviewTask")
        .filter(
          (x) =>
            !x.attempt &&
            x.draft.mode !== "咨询" &&
            x.draft.library?.project === b.project,
        )
        .map((x) => ({
          id: x.id,
          version: x.revision,
          name: x.role.name + " · " + x.draft.goal,
          mode: "智能体",
        })),
    ];
  }
  /** 恢复只改变有效路径。允许历史查阅，禁止把路径外的成果重新作为正式材料。 */
  currentArtifact(b:DemandBoard,turn:string){
    const msg=this.db.record<DemandTurn>("demandTurn",turn);
    if(!msg)return false;
    const room=b.rooms.find(r=>r.id===msg.room);
    return !!room&&(!room.path||room.path.active.includes(turn))&&this.currentSource(b,turn);
  }
  /** 检查实际模型输入中的来源，含未引用的消息及摘要上游。 */
  currentSource(
    b: DemandBoard,
    turn: string,
    seen = new Set<string>(),
  ): boolean {
    if (seen.has(turn)) return true;
    seen.add(turn);
    const msg = this.db.record<
      DemandTurn & {
        proof?: {
          sources: string[];
          consumed?: string[];
          transfers?:{from:string;field:string;hash:string}[];
          output?: { node: string; version: number };
        };
      }
    >("demandTurn", turn);
    if (!msg || this.db.demandSources.denied(turn)) return false;
    // 正式决定仍可独立沿用。生成内容引用的每一层原始输入都要复核。
    const path=b.rooms.find(r=>r.id===msg.room)?.path;
    if(seen.size>1&&path&&!path.active.includes(turn))return false;
    if (!msg.model) return true;
    if (!msg.proof?.consumed) return false;
    const { output, sources: inputs } = msg.proof;
    for(const transfer of msg.proof.transfers??[]){
      const latest=b.work?.attempts.findLast(a=>a.node===transfer.from);
      if(!latest||latest.invalid||latest.state!=="结束"||(latest.until!==undefined&&latest.until<=this.now()))return false;
      const o=b.work && adoptedOutput(b.work, latest);
      const value=o?.fields.find(x=>x.key===transfer.field)?.value;
      const check=b.work?.checks.findLast(x=>x.node===transfer.from&&x.version===o?.version);
      if(value===undefined||fingerprint(value)!==transfer.hash||!check||check.result!=="通过"||(check.until!==undefined&&check.until<=this.now())||(b.nodes.find(n=>n.id===transfer.from)?.sign&&check.signed!==b.work?.version))return false;
    }
    if (output) {
      const a = b.work?.attempts.findLast((x) => x.node === output.node);
      if (
        !a ||
        a.invalid ||
        (b.work && adoptedOutput(b.work, a))?.version !==
          output.version
      )
        return false;
    }
    return (
      !b.work?.replaced.some((x) =>
        inputs.includes(b.marks.find((y) => y.id === x.previous)?.turn ?? ""),
      ) && inputs.every((id) => this.currentSource(b, id, seen))
    );
  }
  /** 启动和派发分别重取依赖版本。使用业务资源而非新节点 ID 做互斥。 */
  prepare(b: DemandBoard, n: DemandNode, a: WorkAttempt, summary: string[]) {
    const { id, version } = a.target!;
    let resource: string, seal: string;
    // 同一真实对象可以出现在不同计划中，逐项比较而不是只看计划编号。
    const resources: string[] = [];
    if (a.mode === "固定工作流") {
      const p = this.flows.preview({ op: "flowPreview", id, version });
      if (p.issues.length) throw new Problem(p.issues[0].reason);
      if (
        p.plan.space &&
        (b.project
          ? this.knowledge.files.project(b.project).space
          : undefined) !== p.plan.space
      )
        throw new Problem("工作流与当前项目不一致");
      if (
        n.tool &&
        n.tool !== "本机规则" &&
        !p.plan.nodes.some((x) => x.tool === n.tool)
      )
        throw new Problem("流程不含指定工具");
      for(const ref of n.skills??[]){
        if(!p.plan.nodes.some(x=>(!n.tool||x.tool===n.tool)&&x.skills?.some(y=>y.id===ref.id&&y.version===ref.version)))
          throw new Problem("未绑定模板所需技能 "+ref.id+" v"+ref.version);
        summary.push("模板技能 "+ref.id+" v"+ref.version);
      }
      resource = fingerprint(["flow", p.plan.space ?? p.plan.id]);
      for (const x of p.plan.nodes) {
        if (x.mr) resources.push(fingerprint(["mr", x.mr]));
        if (x.build) resources.push(fingerprint(["build", x.build]));
      }
      for (const x of p.plan.subjects)
        if (x.job) resources.push(fingerprint(["job", x.job, x.environment]));
      seal = fingerprint([p.plan, p.permissions, p.delivery ?? null]);
      summary.push(
        p.plan.name +
          " v" +
          version +
          " · 仅批准本机规则，其他动作在运行详情单独授权",
        ...p.plan.nodes.map((x) => "内部 · " + x.name + " · " + x.tool),
      );
    } else {
      const s = this.db.record<ReviewSession>("reviewTask", id);
      if (
        !s ||
        s.revision !== version ||
        s.attempt ||
        s.draft.mode === "咨询" ||
        s.draft.library?.project !== b.project ||
        s.draft.goal !== (n.goal || n.name) ||
        (n.agent && ![s.role.id, s.role.name].includes(n.agent))
      )
        throw new Problem("评审目标、项目、角色或草稿修订不匹配");
      for(const ref of n.skills??[]){
        if(s.draft.ban?.includes(ref.id)||!s.draft.allow?.some(x=>x.id===ref.id&&x.version===ref.version))
          throw new Problem("请重新核对模板技能 "+ref.id+" v"+ref.version);
      }
      seal = this.reviews.demandSeal(id, version);
      resource = fingerprint(["review", s.target.host, s.target.key]);
      resources.push(fingerprint(["mr", s.target.identity]));
      summary.push(
        s.role.name +
          " v" +
          s.role.version +
          " · " +
          s.target.repo +
          " · " +
          s.target.sha,
        s.draft.goal,
        s.draft.offline
          ? "仅合成样本，不作为正式验证"
          : "仅建执行快照，外发和读取逐次审批",
      );
    }
    this.checkReservation(b.id, a.id, resource, resources);
    return { resource, resources, seal };
  }
  /** 未发的旧目标版本失效后不继续占额度。已发未核实的动作不受此豁免。 */
  reserved(a: WorkAttempt, board?: DemandBoard) {
    if (a.sent) return !a.settled;
    if (a.invalid || !a.target || !["排队", "暂停"].includes(a.state))
      return false;
    if (board && !this.prerequisites(board, a.node)) return false;
    if (a.mode === "固定工作流")
      return (
        this.db.record<PlanSummary>("planSummary", a.target.id)?.version ===
        a.target.version
      );
    const session = this.db.record<ReviewSession>("reviewTask", a.target.id);
    return (
      !!session && !session.attempt && session.revision === a.target.version
    );
  }
  /** 预览时提示冲突，获取写锁后再核对一次，跨画布也不能复用未核实的资源。 */
  checkReservation(
    canvas: string,
    attempt: string,
    resource: string,
    resources: string[] = [],
  ) {
    const occupied = this.db
      .records<DemandBoard>("demand")
      .some((other) =>
        other.work?.attempts.some(
          (a) =>
            (other.id !== canvas || a.id !== attempt) &&
            (a.resource === resource ||
              a.resources?.some((key) => resources.includes(key))) &&
            this.reserved(a, other),
        ),
      );
    if (occupied) throw new Problem("相同资源仍有排队或待核实的尝试");
  }
  /** 运行 ID 在派发前已落库。崩溃后只按此 ID 查账，不从恢复流程重新调用。 */
  async dispatch(a: WorkAttempt) {
    this.starting.add(a.id);
    try {
      const { id, version } = a.target!;
      if (a.mode === "固定工作流") {
        const p = this.flows.preview({ op: "flowPreview", id, version });
        if (a.seal !== fingerprint([p.plan, p.permissions, p.delivery ?? null]))
          throw new Problem("派发依据变化");
        this.flows.startDemand(p, a.run!);
      } else
        await this.reviews.handle({
          op: "reviewControl",
          id,
          revision: version,
          action: "start",
          text: "",
        });
    } finally {
      this.starting.delete(a.id);
    }
  }
  /** 只核实原运行。过期、未签、演练及失败报告不产生可采纳成果。 */
  private result(a: WorkAttempt) {
    if (a.mode === "固定工作流") {
      const r = this.db.record<FlowRun>("flow", a.run!);
      if (
        !r ||
        r.plan.id !== a.target?.id ||
        r.plan.version !== a.target.version ||
        r.trial ||
        r.parent
      )
        throw new Problem("运行身份待核实");
      if (
        ["运行中", "已暂停"].includes(r.phase) ||
        (r.phase === "待确认" && !a.invalid)
      )
        throw new Problem("工作流尚未结束，请先在运行详情处理");
      return {
        ok:
          r.phase === "已结束" &&
          r.report?.grade === "通过" &&
          !r.stale &&
          !r.archived &&
          (!r.plan.requireSignature || !!r.signed) &&
          r.deadline > this.now() &&
          this.flows.demandValid(r),
        until: r.deadline,
        calls: r.calls,
        hash: fingerprint([
          r.id,
          r.report ?? null,
          r.signed ?? null,
          r.updated,
        ]),
      };
    }
    const s = this.db.record<ReviewSession>("reviewTask", a.run!);
    if (
      !s ||
      s.id !== a.target?.id ||
      s.active ||
      !["已完成", "已取消", "已超期"].includes(s.status)
    )
      throw new Problem("评审未终结，请在原任务核实或取消");
    return {
      ok:
        s.status === "已完成" &&
        s.decision === "采纳" &&
        !s.draft.offline &&
        !("sample" in s.draft.target) &&
        this.reviews.demandValid(s.id),
      until: undefined,
      calls: s.trace.length,
      hash: fingerprint([s.id, s.revision, s.attempt ?? null]),
    };
  }
  /** 结算按原运行去重。失效的结果只能入旧账。 */
  reconcile(a: WorkAttempt) {
    if (a.settled) throw new Problem("原尝试已核账");
    if (this.starting.has(a.id))
      throw new Problem("正在获取执行身份，稍后再核实");
    // 两个适配器均先持久化独立运行，再派发内部动作。只有能证明从未建立运行才释放预留。
    const review =
      a.mode === "智能体" &&
      this.db.record<ReviewSession>("reviewTask", a.run!);
    const absent =
      a.mode === "固定工作流"
        ? !this.db.record("flow", a.run!)
        : review && !review.attempt && review.revision === a.target?.version;
    if (absent) {
      a.sent = false;
      a.settled = true;
      a.calls = 0;
      a.state = "失败";
      a.invalid = "未建立内部运行，未派发";
      return;
    }
    const r = this.result(a);
    a.settled = true;
    a.calls = r.calls;
    a.until = r.until;
    a.receipt = r.hash;
    a.state = a.invalid ? "取消" : r.ok ? "运行" : "失败";
  }
  /** 仅接受原运行实采的必需检查。本机汇总、模型判断及人工举证均不能证明自动验证发生过。 */
  automatic(a: WorkAttempt) {
    if (!a.receipt || a.mode !== "固定工作流" || !this.valid(a)) return false;
    const r = this.db.record<FlowRun>("flow", a.run!)!;
    return r.plan.nodes.some((n) => {
      if (!n.required || !["GitLab", "Jenkins", "禅道"].includes(n.tool))
        return false;
      const s = r.steps.find((x) => x.id === n.id);
      return (
        s?.state === "已完成" &&
        s.grant?.run === r.id &&
        s.grant.tool === n.tool &&
        s.grant.binding !== "manual" &&
        !s.reused &&
        !!s.current?.proof &&
        s.current.grade === "通过"
      );
    });
  }
  /** 签收前重新检查来源状态。 */
  valid(a: WorkAttempt) {
    try {
      const r = this.result(a);
      return r.ok && r.hash === a.receipt;
    } catch {
      return false;
    }
  }
}
