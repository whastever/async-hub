import {validField} from "./demand-values";
import {teamGaps} from "./demand-team";
import {
  Problem,
  deliveryLabel,projectedFields,adoptedOutput,
  type DemandBoard,
  type DemandNode,
  type DemandWork,
  type WorkView,
  type ResumeRow,type ChildDelivery,
  type WorkAttempt,
  type WorkMove,
  type DemandTurn,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import { coverageOf } from "./demand-coverage";
import { demandStates, transitionDemand, type NodeFacts } from "./demand-state";
import type { DemandDelivery } from "./demand-delivery";

/** 老画布没有正式执行记录，读取时不补造尝试。 */
export function emptyWork(): DemandWork {
  return {
    phase: "草稿",
    version: 1,
    confirmed: true,
    settings: [],
    attempts: [],
    outputs: [],
    checks: [],
    deferred: [],
    replaced: [],
    releases: [],
  };
}
/** 在同一画布修订上计算开始资格、验收和推荐。 */
export class DemandWorkService {
  readonly w: DemandWork;
  /** 每次预览、确认和读取重新绑定当前授权与时钟。 */
  constructor(
    private b: DemandBoard,
    private bridge: DemandDelivery,
    private now: number,
    private read: (id: string) => DemandTurn,
  ) {
    this.w = b.work ?? emptyWork();
  }
  /** 已失效的资料不能证明通过。 */
  private live(id: string) {
    try {
      const x = this.read(id);
      return x.question && !x.archived && !x.gap ? x : undefined;
    } catch {
      return;
    }
  }
  /** 排除旁支会话和别的需求。 */
  private node(id: string) {
    const n = this.b.nodes.find((x) => x.id === id);
    if (!n) throw new Problem("正式任务不存在");
    return n;
  }
  /** 只有最后一代可以写入新的当前事实。 */
  private latest(id: string) {
    return this.w.attempts.findLast((x) => x.node === id);
  }
  /** 草稿编号与采纳顺序可能不同。 */
  private adopted(id: string) {
    const a = this.latest(id);
    return a && adoptedOutput(this.w, a);
  }
  /** 只向当前节点投影明确选定且已放行的字段，普通讨论不默认搬运上游全文。 */
  discussionFields(n:DemandNode,states:WorkView["states"]){
    const fields=projectedFields(this.b,n,states);
    for(const input of n.inputs){
      if(!states.find(s=>s.id===input.from)?.passed)continue;
      const entry=fields.find(f=>f.from===input.from&&f.field===input.field);
      if(!validField(input.field,entry?.value))throw new Problem("缺少或无效交接字段 "+input.field);
    }
    return fields;
  }
  /** 按实际消费时相同顺序重建子任务投影。决定只可读取被明确引用的一侧。 */
  childInputs(a:WorkAttempt,indices:number[]){
    const node=this.node(a.node);
    if(node.inputs.some(i=>!validField(i.field,this.adopted(i.from)?.fields.find(x=>x.key===i.field)?.value)))throw new Problem("委派交接字段失效");
    const values:unknown[]=[];
    if(this.facts().get(a.node)?.result==="需重验"||fingerprint(this.inputs(this.node(a.node),values))!==fingerprint(a.inputs))throw new Problem("父级输入已变化");
    return indices.map(i=>{
      const row=a.inputs?.[i];
      if(!row)throw new Problem("委派输入失效");
      const mark=this.b.marks.find(x=>row.field==="标记"+x.id);
      if(!mark)return {field:row.field,value:values[i]};
      const source=this.live(mark.turn);
      if(!source||!this.validMark(mark.id))throw new Problem("原话失效");
      return {field:row.field,value:mark.part==="回复"?source.answer:source.question};
    });
  }
  /** 正式派发和内部委派共享祖先上限。改派、重试、取消不能抹去已确认的消耗。 */
  capacity(a:WorkAttempt,count:number,external=false){
    for(const k of a.ancestors){
      const limit=this.w.settings.find(x=>x.node===k)?.budget;
      if(!limit)continue;
      const owners=this.w.attempts.filter(x=>x.ancestors.includes(k));
      const sent=owners.filter(x=>(!external||x.id!==a.id)&&(x.sent||this.bridge.reserved(x,this.b)));
      const children=new Set(this.w.teams?.filter(t=>owners.some(x=>x.id===t.attempt)).flatMap(t=>[...t.children,...t.retired??[]].flatMap(c=>c.action?[c.action]:[])));
      if(sent.length+children.size+count>limit)throw new Problem(this.node(k).name+" · 已达派发额度");
    }
  }
  /** 输入按全文或指定字段追踪；只记录实际使用的标记与上级约束。 */
  private inputs(n: DemandNode,values?:unknown[]) {
    const entries: NonNullable<WorkAttempt["inputs"]> = [];
    /** 版本摘要不含正文。 */
    function add(node: string, field: string, value: unknown) {
      values?.push(value);
      entries.push({ node, field, hash: fingerprint(value ?? null) });
    }
    for (const id of n.deps) {
      const o = this.adopted(id),
        fields = n.inputs.filter((x) => x.from === id);
      if (!fields.length) add(id, "全文", o && [o.version, o.body, o.fields]);
      for (const x of fields)
        add(id, x.field, o?.fields.find((y) => y.key === x.field)?.value);
    }
    if (n.verify)
      add(n.verify.node, "待验版本", this.adopted(n.verify.node)?.version);
    for (const m of this.b.marks) {
      if (
        ((m.room !== n.id || m.name) && !m.recipients.includes(n.id)) ||
        this.w.replaced.some((x) => x.previous === m.id)
      )
        continue;
      add(m.room, "标记" + m.id, [m.id, m.revision]);
    }
    let p = n.parent;
    while (p) {
      const parent = this.node(p);
      if (parent.scope) add(p, "范围", parent.scope);
      p = parent.parent;
    }
    return entries;
  }
  /** 标记的原问题、答案及摘要的实际输入均须仍可核对。 */
  /** 核对原决定和证据的来源、有效路径及替代关系。 */
  validMark(id: string) {
    const m = this.b.marks.find((x) => x.id === id);
    return (
      !!m &&
      !this.w.replaced.some((x) => x.previous === m.id) &&
      !!this.live(m.turn) &&
      (!m.question || !!this.live(m.question)) &&
      (m.name ? this.bridge.currentArtifact(this.b,m.turn) : this.bridge.currentSource(this.b, m.turn))
    );
  }
  /** 绑定实际运行、目标、交接和规则。仅改展示名称不改变证据适用范围。 */
  private verificationKey(n:DemandNode,a:WorkAttempt,o:DemandWork["outputs"][number]){
    return fingerprint([a.id,a.run,a.receipt,a.seal,a.inputs,a.until,n.id,n.goal,n.scope,n.delivery,n.check,n.verify,n.tool,
      o.version,o.body,o.origin,o.handoff,o.fields.slice().sort((l,r)=>l.key.localeCompare(r.key))])
  }
  /** 读取不延长复核期限，过期时也不丢历史。 */
  facts() {
    const facts = new Map<string, NodeFacts>();
    for (const n of this.b.nodes) {
      const a = this.latest(n.id),
        f: NodeFacts = { revision: n.revision, accepted: true };
      facts.set(n.id, f);
      if (!a) continue;
      if (a.invalid) {
        if (a.sent && !a.settled) f.attempt = "待核实";
        continue;
      }
      f.attempt = a.state;
      const o = this.adopted(n.id);
      if (
        !a.inputs ||
        a.inputs.some(
          (x) =>
            x.field.startsWith("标记") && !this.validMark(x.field.slice(2)),
        ) ||
        (o?.origin && !this.validMark(o.origin)) ||
        (a.until !== undefined && a.until <= this.now) ||
        (a.receipt && !this.bridge.valid(a))
      ) {
        f.result = "需重验";
        continue;
      }
      if (!o || a.state !== "结束") continue;
      f.output = o.version;
      const check = this.w.checks.findLast(
        (x) =>
          x.node === n.id &&
          x.version === o.version &&
          x.revision >= Math.max(o.adopted!, a.recheck?.confirmed ?? 0),
      );
      if (!check) continue;
      const team=this.w.teams?.find(t=>t.attempt===a.id);
      if(check.result==="通过"&&team&&teamGaps(team,o.version,k=>this.live(k),this.now).length){
        f.result="需重验"; continue;
      }
      // 兼容历史记录。自动验证要求不能由原人工签收替代。
      if (
        check.result === "通过" &&
        this.w.settings.find((x) => x.node === n.id)?.automatic &&
        (a.verifiedObject!==this.verificationKey(n,a,o)||!this.bridge.automatic(a))
      ) {
        f.result = "需重验";
        continue;
      }
      f.verified = o.version;
      if (
        (check.until !== undefined && check.until <= this.now) ||
        (check.proof && !this.live(check.proof.turn))
      ) {
        f.result = "需重验";
        continue;
      }
      f.result = check.result;
      if (check.proof) f.evidence = [check.proof.turn];
      if (check.signed === this.w.version) f.signed = o.version;
    }
    return facts;
  }
  /** 需求恢复与固定流程均不产生派发。检查原尝试的字段摘要、准确子动作及人工验收版本。 */
  resumeRows(facts:Map<string,NodeFacts>,deliveries:ChildDelivery[]):ResumeRow[]{
    const states=demandStates(this.b,facts),w=this.w;
    const actions=new Map(deliveries.map(x=>[x.action,x.state]));
    const children:ResumeRow[]=[];
    const rows=this.b.nodes.map((n):ResumeRow=>{
      const a=this.latest(n.id),s=states.get(n.id)!,f=facts.get(n.id)!;
      const attempts=w.attempts.filter(x=>x.node===n.id);
      const base={node:n.id,title:n.name,attempts:attempts.length,
        evidence:f.output?"成果 v"+f.output+" · "+s.review:a?"第 "+a.generation+" 代 · "+a.mode:undefined};
      const pending=attempts.filter(x=>x.sent&&!x.settled);
      const teams=w.teams?.filter(t=>t.node===n.id)??[];
      const inputDrift=a&&(a.invalid||(!a.inputs||fingerprint(a.inputs)!==fingerprint(this.inputs(n))?"实际输入变化或缺失":""));
      const changed=inputDrift||(f.result==="需重验"?"来源、期限或证据变化":"");
      const waiting:string[]=[];
      for(const team of teams){
        // 改派后的旧请求只保留未决回执，不能给同名的新子项提供证据。
        for(const c of [...team.children,...team.retired??[]]){
          const state=c.action?(actions.get(c.action)??"未派发"):undefined;
          const unknown=!!state&&["待核实","派发中","未派发"].includes(state);
          if(unknown)waiting.push(c.goal+" · "+state);
          const active=team.attempt===a?.id&&team.children.includes(c);
          if(!active&&!unknown)continue;
          const v=active?this.adopted(n.id)?.version:undefined;
          const check=v&&team.checks?.findLast(r=>r.child===c.id&&r.version===v);
          const row:ResumeRow={node:n.id,child:c.id,title:n.name+" / "+c.goal,attempts:c.action?1:0,
            state:"待本人",reason:state??(c.manual?"已转本人":"尚未派发"),
            next:c.manual?"本人核对并举证":c.action?"按父级成果版本独立复核":"需要时单独确认派发"};
          if(unknown){
            row.state="核对回执";row.next="核实原动作，不重复派发";
          }else if(inputDrift||state==="来源已撤权"){
            row.state="需复核";row.reason=inputDrift||"来源已撤权";row.next="先检查授权与原始输入";
          }else if(check){
            row.evidence="父成果 v"+v+" · "+check.result;
            if(check.result==="通过"&&check.proof&&this.live(check.proof)&&(check.until===undefined||check.until>this.now)){
              row.state="可沿用";row.reason="本人已核实该版本";row.next="仍需父级独立验收";
            }else{
              row.state="需复核";row.reason="核实未通过或证据已失效";row.next="核对冲突或补证";
            }
          }else if(team.checks?.some(r=>r.child===c.id)){
            row.state="需复核";row.reason="父成果版本变化";row.next="按新版本逐项核实";
          }else if(state&&state!=="待复核"){
            row.state="需复核";row.next="查看未采纳或中止原因";
          }
          children.push(row);
        }
      }
      if(pending.length||waiting.length)return {...base,state:"核对回执",
        reason:[...pending.map(x=>"第 "+x.generation+" 代 · "+(x.run?"核对原运行":"尚无确认结果")),...waiting,changed].filter(Boolean).join("，"),
        next:"恢复后核实原尝试，不重复派发"};
      if(changed||s.stage==="需调整")return {...base,state:"需复核",reason:changed||s.review,next:"检查输入与验收依据"};
      if(s.passed&&f.output)return {...base,state:"可沿用",reason:"有效验收仍指向本版成果",next:"保留原期限"};
      if(s.blocked.length)return {...base,state:"等待前置",reason:s.blocked.join("，"),next:"先处理上游"};
      if(w.deferred.includes(n.id))return {...base,state:"待本人",reason:"已暂缓",next:"按需重新选择"};
      if(a?.state==="结束")return {...base,state:"待本人",reason:s.review,next:"核对成果、子项和签收"};
      if(a?.target&&!a.sent&&!this.bridge.reserved(a,this.b))return {...base,state:"需复核",reason:"未派发的目标失效",next:"取消后重新选择"};
      return {...base,state:a?"可继续":"待本人",reason:a?"原尝试仍在 · "+a.state:"尚未开始",next:a?.state==="暂停"?"明确恢复本项":"本人选择下一步"};
    });
    return [...rows,...children];
  }
  /** 推荐只提供位置和理由，选中和暂缓均不占队列。 */
  view(facts = this.facts(), includeTargets = true): WorkView {
    const w = this.w,
      b = this.b,
      s = demandStates(b, facts),
      active = ["推进中", "草稿"].includes(w.phase) && w.confirmed;
    const states = b.nodes.map((n) => {
      const row = s.get(n.id)!,
        f = facts.get(n.id)!;
      const gaps: string[] = [];
      if (!n.delivery.trim() || !n.check.trim()) gaps.push("待补交付和验收");
      if (n.binding) gaps.push("历史绑定待核实");
      const pending = this.latest(n.id);
      if (
        pending?.target &&
        !pending.invalid &&
        !pending.sent &&
        f.attempt &&
        !this.bridge.reserved(pending, b)
      )
        gaps.push("未派发的目标版本或前置失效，已释放预留，请取消后重新选择");
      if (
        n.inputs.some(
          (i) => !this.adopted(i.from)?.fields.some((x) => x.key === i.field&&validField(i.field,x.value)),
        )
      )
        gaps.push("缺少交接字段或值类型不正确");
      if (!active) gaps.push(w.confirmed ? w.phase : "后继版本待确认范围");
      if (f.result === "需重验")
        gaps.push("来源、有效期或执行依据变化，需复核");
      return {
        ...row,
        id: n.id,
        ready: row.ready && !gaps.length,
        blocked: [...row.blocked, ...gaps],
        attempt: f.attempt ? this.latest(n.id)?.id : undefined,
        output: f.output,
      };
    });
    const recent = w.checks.at(-1),
      parent = b.nodes.find((n) => n.id === recent?.node)?.parent;
    const candidates = states.filter(
      (x) =>
        x.ready &&
        !w.deferred.includes(x.id) &&
        (this.node(x.id).required || x.id === w.selected),
    );
    const review = states.find(
      (x) =>
        active && x.id === parent && x.output && !x.passed && !x.blocked.length,
    );
    const next =
      candidates.find((x) => x.id === w.selected) ??
      review ??
      candidates.find((x) => x.id === parent) ??
      candidates[0];
    const target = next && this.node(next.id);
    const basis =
      target?.deps.map((id) => {
        const fields = target.inputs
          .filter((x) => x.from === id)
          .map((x) => x.field);
        return (
          this.node(id).name +
          " v" +
          (facts.get(id)?.output ?? "待核实") +
          " · " +
          (fields.join("、") || "全文")
        );
      }) ?? [];
    if (target?.verify)
      basis.push(
        "待验 " +
          this.node(target.verify.node).name +
          " v" +
          target.verify.version,
      );
    const recommendation =
      next && !states[0].passed
        ? {
            node: next.id,
            revision: b.revision,
            reason: [
              next.id === w.selected
                ? "本人改选"
                : next.id === parent
                  ? "子项已齐，返回父级核对交付"
                  : "按确认顺序，前置已满足",
              ...basis,
              next.ready ? "等待本人开始" : "待复核",
            ].join(" · "),
          }
        : undefined;
    // 个人排期只需验收状态，跳过执行目标列表及其可用性检查。
    return { states, recommendation, targets: includeTargets ? this.bridge.targets(b) : [] };
  }
  /** 对照上次冻结记录，明确本次确认将复用和重新核查的内容。 */
  releaseDiff(previous: DemandBoard) {
    const prior = new Map(previous.nodes.map((n) => [n.id, n]));
    const states = demandStates(this.b, this.facts());
    const result = [
      "对照 " + deliveryLabel(previous.work!.version) + " · 仅确认后继范围",
    ];
    for (const n of this.b.nodes) {
      const state = states.get(n.id)!;
      const label = !prior.has(n.id)
        ? "新增"
        : state.passed
          ? "沿用原期限"
          : state.review === "待签收"
            ? "需重新签收"
            : "需重验";
      result.push(
        label +
          " · " +
          n.name +
          " · " +
          n.goal +
          " · " +
          (n.check || "待补验收"),
      );
      prior.delete(n.id);
    }
    for (const n of prior.values()) result.push("已移出 · " + n.name);
    return result;
  }
  /** 比较真实输入、条件和必需子项。无关排序、改名和浏览不撤签。 */
  impact(old: DemandBoard, summary: string[]) {
    const b = this.b,
      w = this.w;
    if (!b.work) return;
    // 拆并前只展示原账、验收与可选来源。正文、结论和权限均不随计划转移。
    for (const change of b.changes ?? []) {
      if (
        change.revision !== b.revision ||
        !["拆分", "合并"].includes(change.op)
      )
        continue;
      for (const id of change.from) {
        const n = old.nodes.find((x) => x.id === id);
        if (!n) continue;
        const titles =
          old.requirements
            ?.filter((x) => n.requirements?.includes(x.id))
            .map((x) => x.title) ?? [];
        summary.push(
          n.name +
            " · 原要求 " +
            (titles.join("、") || "尚未关联") +
            " · " +
            (n.check || "缺验收条件"),
        );
        for (const a of old.work?.attempts ?? [])
          if (a.node === id) {
            summary.push(
              "原尝试 · 第 " +
                a.generation +
                " 代 · " +
                a.state +
                (a.sent && !a.settled
                  ? " · 未结动作仍占原资源"
                  : a.calls === undefined
                    ? ""
                    : " · 调用 " + a.calls),
            );
          }
        for (const o of old.work?.outputs ?? [])
          if (o.node === id) {
            const check = old.work?.checks.findLast(
              (c) => c.node === id && c.version === o.version,
            );
            summary.push(
              "待选择转交 · " +
                o.name +
                " v" +
                o.version +
                " · " +
                (check?.result ?? (o.adopted ? "待验" : "草稿")) +
                (check?.proof ? " · 原证据 r" + check.revision : "") +
                " · 需独立验收",
            );
          }
      }
    }
    const dirty = new Set<string>();
    /** 历史尝试保留，未知动作继续占住原资源。 */
    const invalidate = (a: WorkAttempt, why: string) => {
      if (a.invalid) return;
      dirty.add(a.node);
      a.invalid = why;
      const original = old.nodes.find((x) => x.id === a.node);
      summary.push(
        "原范围 · " +
          (original?.scope || original?.goal || original?.name) +
          " · 验收 " +
          original?.check +
          " · 待逐项核对交接 " +
          w.outputs
            .filter((x) => x.attempt === a.id)
            .map((x) => x.name + " v" + x.version)
            .join("、"),
      );
      if (a.sent && !a.settled) a.state = "待核实";
      else if (a.state !== "结束") a.state = "取消";
      summary.push(
        why +
          " · " +
          (old.nodes.find((n) => n.id === a.node)?.name ?? a.node) +
          " · 第 " +
          a.generation +
          " 代 · " +
          a.state +
          " · 保留原成果及费用，撤销当前结论与签收",
      );
    };
    /** 只比较影响执行和验证的条件。 */
    function contract(board: DemandBoard, n: DemandNode) {
      const { revision, name, binding, ...rest } = n;
      return fingerprint([
        rest,
        !!board.work?.settings.find((x) => x.node === n.id)?.automatic,
        board.requirements?.filter((x) => n.requirements?.includes(x.id)) ?? [],
        board.nodes
          .filter((x) => x.parent === n.id && x.required && !x.verify)
          .map((x) => x.id)
          .sort(),
      ]);
    }
    for (const prev of old.nodes) {
      const a = this.latest(prev.id);
      if (!a || a.invalid || a.snapshot === b.revision) continue;
      const n = b.nodes.find((x) => x.id === prev.id);
      if (
        !n ||
        contract(old, prev) !== contract(b, n) ||
        !a.inputs ||
        a.inputs.some(
          (x) =>
            x.field.startsWith("标记") && !this.validMark(x.field.slice(2)),
        ) ||
        fingerprint(a.inputs) !== fingerprint(this.inputs(n)) ||
        (this.adopted(prev.id)?.origin &&
          !this.validMark(this.adopted(prev.id)!.origin!))
      )
        invalidate(a, "直接影响");
    }
    for (const n of b.nodes) {
      const oldCheck = old.work?.checks.findLast((x) => x.node === n.id);
      const changed = w.checks.findLast((x) => x.node === n.id);
      if (
        oldCheck?.result === "通过" &&
        changed?.revision !== oldCheck.revision &&
        changed?.result !== "通过"
      )
        dirty.add(n.id);
      // 各字段独立比较。换版时只额外撤销依赖整项结论的上级复核。
      if (
        this.adopted(n.id)?.adopted === b.revision &&
        n.required &&
        n.parent
      ) {
        const parent = this.latest(n.parent);
        if (
          parent &&
          !parent.invalid &&
          (!n.verify ||
            w.checks.some(
              (x) =>
                x.node === n.parent &&
                x.version === this.adopted(n.parent!)?.version,
            ))
        )
          invalidate(parent, "上级验收需复核");
      }
    }
    for (const id of dirty) {
      for (const n of b.nodes) {
        const a = this.latest(n.id);
        if (!a || a.invalid || a.snapshot === b.revision) continue;
        // 范围与指定消息单独比对。仅上级汇总失效不能反向撤销同范围的子项。
        if (
          a.inputs?.some(
            (x) =>
              x.node === id &&
              x.node !== n.id &&
              x.field !== "范围" &&
              !x.field.startsWith("标记"),
          ) ||
          b.nodes.some(
            (x) =>
              x.id === id &&
              x.parent === n.id &&
              x.required &&
              (!x.verify ||
                (this.adopted(n.id) &&
                  w.checks.some(
                    (c) =>
                      c.node === n.id &&
                      c.version === this.adopted(n.id)!.version,
                  ))),
          )
        )
          invalidate(a, "传递影响");
      }
    }
    if (dirty.size) {
      if (w.selected && dirty.has(w.selected)) w.selected = undefined;
      w.deferred = w.deferred.filter((x) => !dirty.has(x));
      const states = demandStates(b, this.facts());
      for (const n of b.nodes) {
        if (dirty.has(n.id) || !states.get(n.id)?.passed) continue;
        const check = w.checks.findLast(
          (x) => x.node === n.id && x.version === this.adopted(n.id)?.version,
        );
        if (check)
          summary.push(
            "保留 · " +
              n.name +
              " · 实际输入及验收条件未变 · 原验收 r" +
              check.revision +
              (check.until
                ? " · 原有效期至 " + new Date(check.until).toISOString()
                : ""),
          );
      }
    }
  }

  /** 在副本上执行用户选定的一个动作。派发仅登记占用，事务成功后再交付适配器。 */
  apply(id: string, m: WorkMove, request: string, summary: string[]) {
    const b = this.b,
      w = (b.work = this.w),
      n = this.node(id),
      a = this.latest(id),
      o = this.adopted(id),
      facts = this.facts(),
      states = demandStates(b, facts),
      row = states.get(id)!;
    summary.push(
      n.name + " · " + m.op + " · " + deliveryLabel(w.version),
      n.delivery,
      n.check,
    );
    if (w.phase === "归档" && !(m.op === "需求状态" && m.action === "恢复"))
      throw new Problem("已归档需求只读，请先恢复");
    if (m.op === "关联新需求") {
      summary.push(m.goal, "新身份，不复制资料、权限、执行或签收");
      return;
    }
    if (m.op === "核对回执") {
      const orig = w.attempts.find((x) => x.id === m.attempt && x.node === id);
      if (w.phase === "归档" || w.phase === "暂停" || orig?.state === "暂停")
        throw new Problem("请先恢复再核对回执");
      if (!orig?.sent || orig.settled) throw new Problem("没有待核实的原尝试");
      this.bridge.reconcile(orig);
      if (orig.recheck && orig === a && orig.state === "运行") {
        const pending = w.outputs.find(x => x.node === id && x.version === orig.recheck!.version);
        if (!pending?.adopted || fingerprint(pending) !== orig.recheck.digest ||
            (pending.origin && !this.validMark(pending.origin)) || !this.bridge.automatic(orig)) {
          orig.state = "失败";
          orig.invalid = "受验版本变化或缺少有效自动验证";
        } else {
          orig.recheck.confirmed = b.revision;
          orig.verifiedObject = this.verificationKey(n, orig, pending);
          orig.state = "结束";
          summary.push("重新验证 v" + pending.version + " · 仍需新增本人核实");
        }
      }
      summary.push(
        "仅核对第 " +
          orig.generation +
          " 代 · " +
          orig.state +
          " · " +
          (orig.invalid || "原运行") +
          " · 调用 " +
          orig.calls,
      );
      return;
    }
    if (m.op === "需求状态") {
      const coverage = coverageOf(b, facts);
      const unsettled = w.attempts.some(
        (x) =>
          (x.sent && !x.settled) ||
          (!x.invalid &&
            ["等待输入", "运行", "排队", "暂停"].includes(x.state)),
      );
      const eligible = coverage.releasable && w.confirmed && !unsettled;
      if (["准备交付", "交付"].includes(m.action) && !eligible)
        throw new Problem(
          [
            ...coverage.gaps,
            ...(!w.confirmed ? ["待确认范围"] : []),
            ...(unsettled ? ["仍有在途或待核实任务"] : []),
          ].join("、"),
        );
      const next = transitionDemand(w, m.action, eligible);
      w.phase = next.phase;
      w.resume = next.resume;
      w.version = next.version;
      if (m.action === "交付")
        w.releases.push({
          version: w.version,
          revision: b.revision,
          time: this.now,
        });
      if (m.action === "重新打开") {
        w.confirmed = false;
        w.deferred = [];
        w.selected = undefined;
      }
      if (m.action === "取消")
        for (const x of w.attempts)
          if (!x.invalid && x.state !== "结束") {
            x.invalid = "需求取消";
            x.state = x.sent && !x.settled ? "待核实" : "取消";
          }
      summary.push(
        m.action + " → " + w.phase + " " + deliveryLabel(w.version),
        ...coverage.rows.map((r) => r.title + " · " + r.state),
      );
      return;
    }
    if (!["草稿", "推进中"].includes(w.phase))
      throw new Problem("请恢复推进后再操作");
    if (m.op === "确认范围") {
      if (w.confirmed) throw new Problem("当前范围已确认");
      w.confirmed = true;
      summary.push(
        ...(b.requirements ?? []).map(
          (x) => x.title + (x.required ? " · 必需" : " · 选做"),
        ),
        "只沿用仍有效的独立证据，重新签收",
      );
      return;
    }
    if (m.op === "验收设置") {
      const { op, ...settings } = m;
      if (
        !m.automatic &&
        w.settings.find((x) => x.node === id)?.automatic &&
        a &&
        !a.invalid
      )
        throw new Problem("已开始的必需自动验证不可直接移除");
      if (m.verifier && (!n.parent || m.verifier !== n.parent || !n.required))
        throw new Problem("独立验证须是被验任务的必需子项");
      const parent = m.verifier && this.adopted(m.verifier);
      n.verify = m.verifier
        ? { node: m.verifier, version: parent ? parent.version : 1 }
        : undefined;
      if (n.verify) {
        const p = this.node(n.verify.node);
        n.requirements ??= p.requirements?.slice();
      }
      n.sign = m.sign;
      n.revision = b.revision;
      w.settings = w.settings.filter((x) => x.node !== id);
      w.settings.push({ ...settings, node: id });
      summary.push(JSON.stringify(settings));
      return;
    }
    if (!w.confirmed) throw new Problem("请先确认后继版本范围");
    if (m.op === "暂缓" || m.op === "改选") {
      if (!this.view(facts).states.find((x) => x.id === id)?.ready)
        throw new Problem("该任务尚不可开始");
      w.selected = m.op === "改选" ? id : undefined;
      w.deferred = w.deferred.filter((x) => x !== id);
      if (!w.selected) w.deferred.push(id);
      summary.push("只调整推荐，不启动");
      return;
    }
    if (m.op === "替代决定") {
      const pair = [m.previous, m.next].map((k) =>
        b.marks.find((x) => x.id === k && x.room === id && !x.name),
      );
      if (
        pair.some((x) => !x || !this.validMark(x.id)) ||
        m.previous === m.next
      )
        throw new Problem("请选择同一主线的两条有效决定");
      for (const x of pair)
        summary.push(
          this.read(x!.turn)[x!.part === "回复" ? "answer" : "question"],
        );
      w.replaced.push({
        previous: m.previous,
        next: m.next,
        revision: b.revision,
      });
      return;
    }
    if (
      m.op === "开始" ||
      m.op === "重试" ||
      m.op === "重新验证" ||
      m.op === "派发" ||
      m.op === "接管"
    ) {
      const dispatch = m.op === "派发",
        takeover = m.op === "接管";
      if (dispatch && (!a || a.invalid || a.state !== "排队" || a.sent))
        throw new Problem("没有待派发尝试");
      if (takeover && w.settings.some((x) => x.node === id && x.automatic))
        throw new Problem("人工接管不得代替必需自动验证");
      if (!dispatch && !!a !== (m.op !== "开始"))
        throw new Problem("请明确选择开始或重试");
      if (
        !dispatch &&
        a &&
        !a.invalid &&
        !["取消", "结束", "失败"].includes(a.state) &&
        !(takeover && !a.sent)
      )
        throw new Problem("上一代尚未结束");
      if (a?.sent && !a.settled) throw new Problem("原尝试待核实");
      facts.set(id, { accepted: true, revision: n.revision });
      const state = this.view(facts).states.find((x) => x.id === id)!;
      if (!state.ready)
        throw new Problem("不能开始 · " + state.blocked.join("、"));
      const inputs = this.inputs(n);
      if (
        inputs.some(
          (x) =>
            x.field.startsWith("标记") && !this.validMark(x.field.slice(2)),
        )
      )
        throw new Problem("实际输入来源不可用");
      const ancestors = [id];
      let parent = n.parent;
      while (parent) {
        ancestors.push(parent);
        parent = this.node(parent).parent;
      }
      const mode =
        takeover || ["人工", "审批"].includes(n.kind)
          ? "人工"
          : n.kind === "智能体"
            ? "智能体"
            : "固定工作流";
      const target = dispatch
        ? a!.target
        : "target" in m
          ? m.target
          : undefined;
      if (!!target !== (mode !== "人工"))
        throw new Problem("请按执行方式选择对应目标");
      const next: WorkAttempt = dispatch
        ? a!
        : {
            id: request,
            node: id,
            revision: n.revision,
            generation: (a?.generation ?? 0) + 1,
            snapshot: b.revision,
            mode,
            ancestors,
            target,
            inputs,
            state: target ? "排队" : "运行",
            sent: false,
            settled: false,
          };
      if (m.op === "重新验证") {
        if (mode !== "固定工作流" || !w.settings.some(x => x.node === id && x.automatic) ||
            !a || a.invalid || a.state !== "结束" || !o || o.version !== m.version ||
            w.checks.some(x => x.node === id && x.version === m.version && x.result === "不通过"))
          throw new Problem("请选择当前有效且未退回的受验版本");
        next.recheck = {version: o.version, digest: fingerprint(o)};
      }
      if (next.recheck) {
        const pending = w.outputs.find(x => x.node === id && x.version === next.recheck!.version);
        if (!pending?.adopted || fingerprint(pending) !== next.recheck.digest ||
            (pending.origin && !this.validMark(pending.origin))) throw new Problem("受验版本已变化");
        summary.push("重新验证 v" + pending.version, pending.body, JSON.stringify(pending.fields));
      }
      if (target) {
        // 现有适配器只有已保存的计划或评审绑定，不能把配置摘要冒充下游实收字段。
        if(n.inputs.length)throw new Problem("该执行方式尚不能映射选定交接字段，请先核对输入或改用人工任务");
        const meta = this.bridge.prepare(b, n, next, summary);
        if (
          dispatch &&
          (next.seal !== meta.seal ||
            fingerprint(inputs) !== fingerprint(next.inputs))
        )
          throw new Problem("派发依据已变化，请取消后重试");
        this.capacity(next,1,true);
        Object.assign(next, meta);
        if (dispatch) {
          next.sent = true;
          next.state = "等待输入";
          next.run = mode === "固定工作流" ? request : target.id;
        }
      }
      if (!dispatch) {
        if (a && takeover && !a.invalid && a.state !== "结束") a.state = "取消";
        w.attempts.push(next);
      }
      w.phase = "推进中";
      w.deferred = w.deferred.filter((x) => x !== id);
      w.selected = undefined;
      summary.push(
        next.mode +
          " · 第 " +
          next.generation +
          " 代 · " +
          (dispatch ? "仅派发所列内部动作" : next.state),
        ...inputs.map((x) => this.node(x.node).name + " · " + x.field),
      );
      return;
    }
    if (!a || a.invalid) throw new Problem("请先明确开始或重试当前任务");
    if (m.op === "暂停任务" || m.op === "恢复任务" || m.op === "取消任务") {
      if (["取消", "失败", "结束"].includes(a.state))
        throw new Problem("尝试已结束");
      if (m.op === "恢复任务") {
        if (
          a.state !== "暂停" ||
          row.blocked.length ||
          facts.get(id)?.result === "需重验"
        )
          throw new Problem("恢复条件不满足");
        if (
          a.target &&
          !a.sent &&
          this.bridge.prepare(b, n, a, summary).seal !== a.seal
        )
          throw new Problem("恢复依据已变化，请取消后重试");
        a.state = a.sent ? "等待输入" : a.target ? "排队" : "运行";
      } else if (m.op === "暂停任务") a.state = "暂停";
      else {
        a.invalid = "本人取消";
        a.state = a.sent && !a.settled ? "待核实" : "取消";
      }
      return;
    }
    if(m.op==="改派子项"||m.op==="复核子项"){
      const team=w.teams?.find(t=>t.attempt===a.id),child=team?.children.find(c=>c.id===m.child);
      if(!team||!child)throw new Problem("子项已失效");
      summary.push(child.goal,child.delivery,m.reason);
      if(m.op==="改派子项"){
        (team.retired??=[]).push({...child,reason:m.reason});
        const {action,...rest}=child;
        team.children[team.children.indexOf(child)]={...rest,id:request,role:m.role??child.role,manual:!m.role,since:b.revision};
        summary.push(m.role?"改派，需重新授权外发":"本人接管，需重新核实","保留原证据和调用消耗");
        return;
      }
      if(!o||m.version!==o.version||a.state!=="结束"||facts.get(id)?.output!==m.version)throw new Problem("请按父级当前采纳版本复核");
      if(m.until!==undefined&&m.until<=this.now)throw new Problem("子项证据过期");
      if(m.result==="通过"&&!m.proof)throw new Problem("缺少子项证据");
      if(m.proof){
        const msg=this.live(m.proof),last=team.checks?.findLast(x=>x.child===child.id);
        if(!msg||msg.room!==id||msg.source||msg.model||msg.revision<=Math.max(o.adopted!,child.since??team.revision,last?.revision??0)||team.checks?.some(x=>x.proof===m.proof))throw new Problem("请为本次子项单独新增人工核实记录");
        summary.push(msg.question,msg.answer);
      }
      const {op,...check}=m;
      (team.checks??=[]).push({...check,revision:b.revision});
      summary.push(m.result,...teamGaps(team,o.version,k=>this.live(k),this.now));
      return;
    }
    if (m.op === "转交成果") {
      if (!["运行", "结束"].includes(a.state) || (a.target && !a.settled))
        throw new Problem("请先明确开始并核实本项回执");
      const source = w.outputs.find(
        (x) => x.node === m.from && x.version === m.version,
      );
      const change = b.changes?.findLast(
        (x) =>
          ["拆分", "合并"].includes(x.op) &&
          x.from.includes(m.from) &&
          x.to.includes(id),
      );
      if (
        !change ||
        !source ||
        (source.origin && !this.validMark(source.origin))
      )
        throw new Problem("仅可交接本次拆分或合并的有效来源");
      if (
        w.outputs.some(
          (x) =>
            x.attempt === a.id &&
            x.handoff?.id === m.from &&
            x.handoff.version === m.version,
        )
      )
        throw new Problem("该版本已转交");
      const version =
        (w.outputs.findLast((x) => x.node === id)?.version ?? 0) + 1;
      w.outputs.push({
        node: id,
        version,
        attempt: a.id,
        name: source.name,
        body: source.body,
        fields: source.fields,
        origin: source.origin,
        by: "本人",
        handoff: { id: m.from, version: m.version },
      });
      summary.push(
        this.node(m.from).name +
          " v" +
          m.version +
          " → " +
          n.name +
          " v" +
          version,
        source.body,
        "只转交成果草稿，原结论、签收和权限均不继承",
      );
      return;
    }
    if (m.op === "保存成果") {
      if (!["运行", "结束"].includes(a.state) || (a.target && !a.settled))
        throw new Problem("请先完成执行并核实回执");
      if (new Set(m.fields.map((x) => x.key)).size !== m.fields.length)
        throw new Problem("交接字段重复");
      if (
        m.origin &&
        (!this.validMark(m.origin) ||
          !b.marks.some((x) => x.id === m.origin && x.room === id))
      )
        throw new Problem("成果原话不可用");
      const version =
        (w.outputs.findLast((x) => x.node === id)?.version ?? 0) + 1;
      const { op, ...draft } = m;
      w.outputs.push({
        ...draft,
        node: id,
        version,
        attempt: a.id,
        by: "本人",
      });
      summary.push(
        m.name + " v" + version,
        m.body,
        JSON.stringify(m.fields),
        m.fields.some(x=>!validField(x.key,x.value))?"交接字段类型不正确，仅保存草稿":"仅保存草稿",
      );
      return;
    }
    if (m.op === "采纳版本") {
      const draft = w.outputs.find(
        (x) => x.node === id && x.version === m.version && x.attempt === a.id,
      );
      if (
        !draft ||
        draft.adopted ||
        (draft.origin && !this.validMark(draft.origin)) ||
        !["运行", "结束"].includes(a.state)
      )
        throw new Problem("请选择本代未采纳的有效成果");
      if(draft.fields.some(x=>!validField(x.key,x.value)))throw new Problem("交接字段类型不正确，请修订后再采纳");
      if(!a.recheck&&w.settings.some(s=>s.node===id&&s.automatic)&&a.receipt&&!w.outputs.some(x=>x.attempt===a.id&&x.adopted)&&this.bridge.automatic(a))
        a.verifiedObject=this.verificationKey(n,a,draft);
      draft.adopted = b.revision;
      a.state = "结束";
      for (const sub of b.nodes)
        if (sub.verify?.node === id && sub.verify.version !== draft.version) {
          sub.verify.version = draft.version;
          sub.revision = b.revision;
        }
      summary.push(
        "原 · " + (o?.body ?? "无"),
        "采纳 v" + draft.version + " · " + draft.body,
        "需重新验收",
      );
      return;
    }
    if (!o || a.state !== "结束" || facts.get(id)?.output !== o.version)
      throw new Problem("无有效待验版本，请复核来源及执行结果");
    if (m.op === "验收") {
      if (m.version !== o.version) throw new Problem("待验版本已变化");
      if (m.until !== undefined && m.until <= this.now)
        throw new Problem("证据已过期");
      if (m.result === "通过") {
        const team=w.teams?.find(x=>x.attempt===a.id);
        if(team){
          const gaps=teamGaps(team,o.version,k=>this.live(k),this.now);
          if(gaps.length)throw new Problem(gaps.join("、"));
          if(m.proof&&(this.live(m.proof.turn)?.revision??0)<=(team.checks?.at(-1)?.revision??0))throw new Problem("父级须独立核实");
        }
        if (row.blocked.length || !n.check.trim())
          throw new Problem("待补必需子项或前置 · " + row.blocked.join("、"));
        if (!m.proof) throw new Problem("缺少本人核实的证据");
        if (
          w.settings.find((x) => x.node === id)?.automatic &&
          (a.verifiedObject!==this.verificationKey(n,a,o)||!this.bridge.automatic(a))
        )
          throw new Problem("缺少有效自动验证，人工不能覆盖硬性失败");
        if (
          w.checks.some(
            (x) =>
              x.node === id && x.version === m.version && x.result === "不通过",
          )
        )
          throw new Problem("该版本已退回，请修订为新版本");
      }
      if (m.proof) {
        const msg = this.live(m.proof.turn);
        if (
          !msg ||
          msg.model ||
          msg.source ||
          msg.room !== id ||
          !msg[m.proof.part === "提问" ? "question" : "answer"] ||
          msg.revision <= Math.max(o.adopted!,a.recheck?.confirmed??0)
        )
          throw new Problem("需本任务采纳后新增的人工核实记录");
        summary.push(msg[m.proof.part === "提问" ? "question" : "answer"]);
      }
      const { op, ...verdict } = m;
      w.checks.push({ ...verdict, node: id, revision: b.revision, by: "本人" });
      summary.push("v" + o.version + " · " + m.result, m.reason);
      return;
    }
    if (m.op === "签收") {
      if (!n.sign || row.review !== "待签收")
        throw new Problem("请先完成本版验收");
      w.checks.findLast((x) => x.node === id)!.signed = w.version;
      summary.push("本人签收 v" + o.version);
      return;
    }
    throw new Problem("未知任务动作");
  }
}
