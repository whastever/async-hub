import {
  lastCheck,
  ancestors,
  nodeGuides,
  sourceMR,
  type FlowNode,
  type FlowRun,
  type SavedPlan,
  type Preview,
  type DeliveryItem,
} from "@orbit/protocol";
import { scopeChanges } from "../workspace/delivery";
import { stamp, permission } from "./flow-read";

/** 版本指纹按影响分组比较。保留原来的严格比较，避免只按节点名称或单个提交号决定复用。 */
function inputs(plan: SavedPlan, n: FlowNode) {
  const role = plan.agents.find((a) => a.id === n.agent);
  const sub = plan.subjects.find((s) => s.id === n.subject);
  return {
    "目标版本、分支、环境或合并依据变化": [sub, sourceMR(plan, n.subject)],
    // 原始要求选「整体交付」时不能只比较空的 subject，任一目标变化都须复核。
    整体验收所含目标变化:
      !n.subject && plan.seedTrace?.items.some((x) => "proof." + x.id === n.id)
        ? plan.subjects
        : [],
    需求或账号范围变化: [
      plan.space,
      plan.spaceAuth,
      plan.product,
      plan.story,
      plan.free,
    ],
    "目标、范围、输入或约束变化": [
      plan.goal,
      plan.scope,
      plan.seedTrace?.constraints,
      plan.inputs,
    ],
    起点定义变化: [plan.nodes.find((x) => x.kind === "范围")],
    双端条件或字段清单变化: [plan.parity?.condition, plan.parity?.fields],
    验收条件或等价组变化: [
      plan.alternatives?.filter((g) => g.nodes.includes(n.id)),
      plan.criteria.filter((x) => n.criteria.includes(x.id)),
      n.kind === "审核" ? plan.requireDiscussion : undefined,
      n.kind === "缺陷" ? plan.block : undefined,
    ],
    "依赖、触发条件或交接字段变化": [
      n.deps,
      n.when,
      n.transfers,
      plan.fragments?.filter((x) => x.nodes.includes(n.id)),
    ],
    角色或接收模型变化: [n.agent, role && { ...role, skills: undefined }],
    技能选择或前置版本变化: [n.skills, nodeGuides(plan, n)],
    "工具、账号或绑定对象变化": [n.tool, n.auth, n.mr, n.build, n.logs],
    节点定义变化: [n],
  };
}
/** 新规划和原运行接续共用相同的输入比较，名称相同也要核对精确版本、交接与角色。 */
export function inputChange(before:SavedPlan,old:FlowNode,after:SavedPlan,next:FlowNode){
  const a=inputs(before,old),b=inputs(after,next);
  for(const k of Object.keys(a) as (keyof typeof a)[])
    if(stamp(a[k])!==stamp(b[k]))return k;
}
/** 仅当两版均有来源证明时缩小复核范围。按主体、共用构建和直接子仓划分，旧数据仍按原规则整体核对。 */
export function scopedChanges(
  before: DeliveryItem[] | undefined,
  after: DeliveryItem[] | undefined,
  plan: SavedPlan,
  n: FlowNode,
) {
  const mr = sourceMR(plan, n.subject);
  if (
    !mr ||
    !before ||
    !after ||
    !before.some((x) => x.edition?.mr === mr.identity) ||
    !after.some((x) => x.edition?.mr === mr.identity)
  )
    return scopeChanges(before, after);
  const selected = new Set([mr.identity]);
  if (n.kind === "构建")
    for (const subject of plan.subjects.filter(
      (s) => s.sharedBuild === n.subject,
    )) {
      const other = sourceMR(plan, subject.id);
      if (other) selected.add(other.identity);
    }
  const joined = [...before, ...after].filter(
    (x) => x.edition?.mr && selected.has(x.edition.mr),
  );
  const repos = new Set(
    joined.flatMap((x) => [x.id, ...(x.edition?.children ?? [])]),
  );
  const builds = new Set(
    [n.build, ...joined.map((x) => x.edition?.build)].filter(Boolean),
  );
  /** 清单版本号是整体签收边界，同仓证据指纹保持不变时允许沿用该节点。 */
  function relevant(items: DeliveryItem[]) {
    return items
      .filter((x) => {
        if (x.kind === "MR") return selected.has(x.id);
        if (x.kind === "仓库" || x.kind === "交付版本") return repos.has(x.id);
        if (x.kind === "构建") return builds.has(x.id);
        return true;
      })
      .map((x) => (x.edition ? { ...x, detail: "" } : x));
  }
  return scopeChanges(relevant(before), relevant(after));
}
/** 对比目标、单项凭证及上游状态。新范围始终重算，沿用证据的期限不会因再次规划延长。 */
export function reuseReview(
  plan: SavedPlan,
  nodes: FlowNode[],
  prior: FlowRun,
  now: number,
  access: ReturnType<typeof permission>[],
  delivery?: DeliveryItem[],
) {
  const reasons = new Map<string, string>(),
    dates = new Map<string, number>();
  /** 只取单个节点不满足复用的首要理由。审批失败等有明确业务结论的证据仍可保留。 */
  function explain(n: FlowNode, index: number) {
    if (n.tool === "本机规则") return "随本次范围和证据重新计算";
    if (prior.plan.id !== plan.id) return "跨计划不继承证据";
    if (prior.selected || prior.trial) return "试跑证据不可用于正式计划";
    if (prior.archived || prior.phase === "已取消") return "原运行已归档或取消";
    if (prior.deadline <= now || prior.phase === "已超期")
      return "原运行已超期";
    const old = prior.plan.nodes.find((x) => x.id === n.id),
      s = prior.steps.find((x) => x.id === n.id);
    if (!old || !s) return "新节点，没有原证据";
    if (s.state !== "已完成" || !s.current?.proof)
      return "原证据不可用 · " + s.state;
    const check = lastCheck(prior, n.id);
    if (check && check.status !== "一致")
      return "签收前复查" + check.status + "，需要重新取证";
    if (s.current.grade === "待验证" || s.current.adoption === "需补证")
      return "原证据尚需补充";
    if (!s.grant || s.grant.binding === "manual")
      return "原授权已撤销或由本人接管";
    const until = Math.min(
      s.reuseUntil ?? prior.deadline,
      prior.deadline,
      s.grant.expires,
    );
    if (!Number.isFinite(until) || until <= now) return "证据或原授权已过期";
    const change=inputChange(prior.plan,old,plan,n);
    if(change)return change;
    const scope = scopedChanges(prior.delivery, delivery, plan, n);
    if (scope.length) return "工作区交付范围变化 · " + scope[0];
    if (access[index].row.error) return access[index].row.error;
    if (s.grant.binding !== access[index].binding)
      return "账号、资源或读取权限变化";
    dates.set(n.id, until);
  }
  nodes.forEach((n, i) => {
    const why = explain(n, i);
    if (why) reasons.set(n.id, why);
  });
  const details: NonNullable<Preview["reuseDetails"]> = nodes.map((n) => {
    let reason = reasons.get(n.id);
    if (!reason) {
      const upstream = ancestors(plan, [n.id]).filter(
        (id) =>
          id !== n.id &&
          reasons.has(id) &&
          plan.nodes.find((x) => x.id === id)?.kind !== "范围",
      );
      if (upstream.length)
        reason =
          "上游需补验 · " +
          upstream
            .map((id) => plan.nodes.find((x) => x.id === id)?.name ?? id)
            .join("、");
    }
    const step = prior.steps.find((x) => x.id === n.id);
    return {
      node: n.id,
      reason:
        reason ??
        "原证据 v" + step?.current?.version + " · 范围、依赖与身份一致",
      logs: !!step?.grant?.logs,
      until: reason ? undefined : dates.get(n.id),
    };
  });
  return details;
}
