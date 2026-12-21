import {
  exchange,
  type ExchangeKey,
  type Handoff,
  type Transfer,
  type FieldRecord,
  type dimensions,
} from "./blocks";
import type {
  FlowPlan,
  FlowNode,
  FlowRun,
  FlowIssue,
  Proof,
  Step,
} from "./flow";
/** 节点只公开可解释的结构化字段。凭据、账号、原响应和授权对象均不可交接。 */
export function outputs(kind: FlowNode["kind"]): ExchangeKey[] {
  const detail: Record<FlowNode["kind"], ExchangeKey[]> = {
    范围: [],
    审核: ["version", "branch", "approved", "open"],
    构建: ["version", "job", "number", "environment", "status"],
    缺陷: ["blockers", "pending", "complete"],
    单端检查: ["version", "environment", "condition", "fields", "submission"],
    补充验证: ["version"],
    分析: [],
    组合验收: [],
    报告: [],
  };
  return [
    "grade",
    ...(["范围", "组合验收", "报告"].includes(kind) ? [] : ["facts" as const]),
    ...detail[kind],
  ];
}
/** 只接受已声明的直接依赖，主体和需求范围不得通过同名字段跨越。 */
export function handoffIssue(plan: FlowPlan, target: FlowNode, map: Transfer) {
  const source = plan.nodes.find((n) => n.id === map.from);
  if (!source || !target.deps.includes(source.id))
    return "交接来源必须是直接依赖";
  if (!["补充验证", "分析"].includes(target.kind))
    return "该节点不接收自定义字段";
  if (!outputs(source.kind).includes(map.field)) return "来源没有声明该输出";
  if (exchange[map.field][1] !== map.type) return "输入输出类型不匹配";
  if (target.subject && source.subject && target.subject !== source.subject)
    return "不同目标之间不能直接交接字段";
  if (["审核", "构建", "单端检查"].includes(source.kind) && !source.subject)
    return "缺少来源主体";
}
/** 交接前再核对本次有效证据，未选字段不会进入接收者的输入。 */
export function readHandoff(run: FlowRun, node: FlowNode) {
  const received: Handoff[] = [];
  for (const map of node.transfers ?? []) {
    const error = handoffIssue(run.plan, node, map);
    if (error) return { error, received: [] };
    const step = run.steps.find((s) => s.id === map.from),
      out = step?.current,
      source = run.plan.nodes.find((n) => n.id === map.from)!;
    if (!out || step?.state !== "已完成")
      return { error: "尚无有效的上游证据 · " + source.name, received: [] };
    const proof = out.proof,
      subject = run.plan.subjects.find((s) => s.id === source.subject);
    if (
      subject &&
      ["审核", "构建", "单端检查", "补充验证"].includes(source.kind)
    ) {
      const expected =
        source.kind === "构建" ? subject.mergeSha || subject.sha : subject.sha;
      if (
        proof?.version !== expected ||
        (["单端检查", "构建"].includes(source.kind) &&
          proof.environment !== subject.environment) ||
        (source.kind === "构建" && proof.job !== subject.job) ||
        (source.kind === "审核" && proof.branch !== subject.branch) ||
        (source.kind === "单端检查" &&
          (proof.component !== subject.name ||
            proof.condition !== run.plan.parity?.condition))
      )
        return {
          error: "交接被拦截，来源主体、版本或环境与计划不符 · " + source.name,
          received: [],
        };
    }
    if (
      source.kind === "缺陷" &&
      (proof?.product !== run.plan.product || proof?.story !== run.plan.story)
    )
      return { error: "缺陷范围与当前需求不符", received: [] };
    const value = map.field === "grade" ? out.grade : proof?.[map.field];
    if (value === undefined || value === null)
      return {
        error: source.name + " 缺少交接字段 " + exchange[map.field][0],
        received: [],
      };
    const type = Array.isArray(value)
      ? "列表"
      : typeof value === "number"
        ? "数量"
        : typeof value === "boolean"
          ? "是非"
          : "文字";
    if (type !== map.type) return { error: "实际交接值类型不符", received: [] };
    received.push({
      ...map,
      label: source.name + " · " + exchange[map.field][0],
      value: Array.isArray(value) ? JSON.stringify(value) : String(value),
    });
  }
  return { received };
}
/** 等价备选只允许同一范围、相同条件的人工证据。仓库、单端和版本核对始终必需。 */
export function routingIssues(
  plan: FlowPlan,
  active: string[],
  branch?: string,
) {
  const issues: FlowIssue[] = [],
    seen = new Set<string>();
  for (const group of plan.alternatives ?? []) {
    if (branch && !group.nodes.some((id) => active.includes(id))) continue;
    const members = group.nodes.map((id) =>
      plan.nodes.find((x) => x.id === id),
    );
    const first = members[0];
    if (
      group.pending ||
      !group.reason.trim() ||
      members.length < 2 ||
      !first ||
      members.some(
        (n) =>
          !n ||
          n.kind !== "补充验证" ||
          !n.required ||
          n.subject !== first.subject ||
          n.criteria.slice().sort().join(",") !==
            first.criteria.slice().sort().join(",") ||
          n.deps.some((x) => group.nodes.includes(x)),
      )
    )
      issues.push({
        reason: "任选其一需要相同目标、相同条件和明确等价依据的独立人工检查",
      });
    for (const id of group.nodes) {
      if (seen.has(id))
        issues.push({ node: id, reason: "同一节点不能重复加入备选组" });
      seen.add(id);
    }
  }
  for (const n of plan.nodes.filter((x) => active.includes(x.id))) {
    const fail = (reason: string) =>
      issues.push({ reason: n.name + " · " + reason, node: n.id });
    if (n.when) {
      if (
        !["补充验证", "分析"].includes(n.kind) ||
        !n.deps.includes(n.when.from)
      )
        fail("条件必须来自直接依赖且不能替代基础检查");
      if (n.required && !seen.has(n.id))
        fail("必需项不能被条件跳过，请改成参考项或先配置等价备选");
    }
    const fields = new Set<string>();
    for (const map of n.transfers ?? []) {
      const key = map.from + "." + map.field;
      if (fields.has(key)) fail("交接字段重复");
      fields.add(key);
      const err = handoffIssue(plan, n, map);
      if (err) fail(err);
    }
  }
  return issues;
}
/** 对照每个字段的实际值，例外必须与两端版本、业务条件及原始差值全部吻合。 */
export type Difference = {
  dimension: (typeof dimensions)[number];
  field: string;
  left: string;
  right: string;
  match: string;
  requirements?: string[];
  basis?: string;
};
/** 比对同一场景、环境和两端版本的可用证据，缺失的信息留给单项检查。 */
export function differences(plan: FlowPlan, steps: Step[]) {
  const [a, b] = plan.subjects;
  if (!plan.parity || !a || !b) return [];
  const result: Difference[] = [];
  const evidence = (subject: string) => {
    const id = plan.nodes.find(
      (x) => x.subject === subject && x.kind === "单端检查" && x.required,
    )?.id;
    return steps.find((s) => s.id === id && s.state === "已完成")?.current
      ?.proof;
  };
  const left = evidence(a.id),
    right = evidence(b.id);
  if (
    !left?.fields ||
    !right?.fields ||
    left.condition !== plan.parity.condition ||
    right.condition !== plan.parity.condition ||
    left.component !== a.name ||
    right.component !== b.name ||
    left.version !== a.sha ||
    right.version !== b.sha ||
    left.environment !== a.environment ||
    right.environment !== b.environment ||
    a.environment !== b.environment
  )
    return result;
  const order = (p: Proof) => p.fields!.map((x) => x.name);
  const add = (
    dimension: Difference["dimension"],
    field: string,
    l: string,
    r: string,
  ) => {
    if (l === r || l.includes("已隐藏") || r.includes("已隐藏")) return;
    // 仅给有明确字段关系的差异附上要求编号。整体顺序与提交结果仍单独判断。
    const requirements =
      dimension === "字段顺序" || dimension === "提交结果"
        ? []
        : plan.criteria
            .filter((c) => c.required && c.fields?.includes(field))
            .map((c) => c.id)
            .sort();
    const match = JSON.stringify([
      plan.id,
      plan.space,
      plan.spaceAuth,
      plan.product,
      plan.story,
      plan.parity!.condition,
      a.name,
      a.sha,
      a.environment,
      b.name,
      b.sha,
      b.environment,
      dimension,
      field,
      l,
      r,
      ...(requirements.length ? [requirements] : []),
    ]);
    result.push({
      dimension,
      field,
      left: l,
      right: r,
      match,
      ...(requirements.length ? { requirements } : {}),
      basis: plan.parity!.exceptions.find((x) => x.match === match)?.basis,
    });
  };
  // 一端未记录字段时，没有证据说明实际界面缺少该字段，仍可比较双方均有记录的项目。
  const full = (p: Proof) =>
    !!p.complete &&
    new Set(order(p)).size === order(p).length &&
    plan.parity!.fields.every((name) => order(p).includes(name));
  const both = full(left) && full(right);
  if (both)
    add(
      "字段顺序",
      "全部",
      JSON.stringify(order(left)),
      JSON.stringify(order(right)),
    );
  const leftMap = new Map(left.fields.map((x) => [x.name, x])),
    rightMap = new Map(right.fields.map((x) => [x.name, x]));
  const describe = (
    field: FieldRecord | undefined,
    key: "visible" | "initial" | "required",
  ) =>
    field
      ? key === "initial"
        ? JSON.stringify(field.initial)
        : field[key]
          ? "是"
          : "否"
      : "未记录";
  for (const name of new Set([...order(left), ...order(right)])) {
    if (!both && (!leftMap.has(name) || !rightMap.has(name))) continue;
    for (const [dimension, k] of [
      ["显隐", "visible"],
      ["默认值", "initial"],
      ["必填", "required"],
    ] as const)
      add(
        dimension,
        name,
        describe(leftMap.get(name), k),
        describe(rightMap.get(name), k),
      );
  }
  if (left.submission && right.submission)
    add("提交结果", "提交", left.submission, right.submission);
  return result;
}
