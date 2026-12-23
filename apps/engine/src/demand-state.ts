import {
  Problem,
  type DemandBoard,
  type DemandNode,
} from "../../../packages/protocol/src";

/** 只接收由引擎核实的本修订事实，界面请求不能直接提交这些状态。 */
export type NodeFacts = {
  revision: number;
  accepted?: boolean;
  attempt?:
    "排队" | "运行" | "等待输入" | "暂停" | "结束" | "失败" | "取消" | "待核实";
  output?: number;
  result?: "缺证" | "不通过" | "通过" | "需重验";
  verified?: number;
  evidence?: string[];
  signed?: number;
  cancelled?: boolean;
  skipped?: boolean;
};
type Point = "开始" | "产出" | "判定" | "通过" | "签收";
type Edge = {
  node: DemandNode;
  point: Point;
  reason: string;
  version?: number;
};
type Stage =
  | "草稿"
  | "待开始"
  | "进行中"
  | "等待子任务"
  | "待验收"
  | "已通过"
  | "需调整"
  | "已取消";
type State = {
  stage: Stage;
  blocked: string[];
  ready: boolean;
  passed: boolean;
  review: string;
};
const sequence: Point[] = ["开始", "产出", "判定", "通过", "签收"];

/** 用相同的事件依赖推算阻塞和通过。验证只依赖产出，父级则等待子项通过或签收。 */
export function demandStates(
  b: DemandBoard,
  facts: ReadonlyMap<string, NodeFacts> = new Map(),
) {
  const nodes = new Map(b.nodes.map((n) => [n.id, n])),
    edges = new Map<string, Edge[]>(),
    conditions = new Map<string, boolean | undefined>();
  /** 区分同节点不同事件，避免合法的独立验证被当成回边。 */
  function key(n: DemandNode, point: Point) {
    return n.id + ":" + point;
  }
  /** 修订变化后仅保留冻结在原尝试中的历史事实。 */
  function current(n: DemandNode) {
    const f = facts.get(n.id);
    return f?.revision === n.revision ? f : undefined;
  }
  /** 判定必须属于当前产出，未知回执或取消不能释放依赖。 */
  function grade(n: DemandNode) {
    const f = current(n);
    if (
      !f?.accepted ||
      f.cancelled ||
      f.skipped ||
      f.attempt !== "结束" ||
      !f.output ||
      f.output !== f.verified
    )
      return;
    if (f.result === "通过" || f.result === "不通过") return f.result;
    if (f.result === "缺证") return "待验证";
  }
  /** 指定事件必须等待另一事件满足。 */
  function wait(
    n: DemandNode,
    p: Point,
    other: string,
    q: Point,
    reason: string,
    version?: number,
  ) {
    const node = nodes.get(other);
    if (!node) throw new Problem(n.name + " · " + reason + "对象不存在");
    const k = key(n, p),
      list = edges.get(k) ?? [];
    list.push({ node, point: q, reason, version });
    edges.set(k, list);
  }
  for (const n of b.nodes) {
    if (n.when) {
      const src = nodes.get(n.when.from);
      if (!src) throw new Problem("条件来源不存在");
      const g = grade(src);
      conditions.set(n.id, g === undefined ? undefined : g === n.when.grade);
    }
    for (let i = 1; i < sequence.length; i++)
      wait(n, sequence[i], n.id, sequence[i - 1], "本项");
    for (const d of n.deps) {
      const src = nodes.get(d);
      wait(
        n,
        "开始",
        d,
        n.when?.from === d && n.when.grade !== "通过"
          ? "判定"
          : src?.sign
            ? "签收"
            : "通过",
        "前置",
      );
    }
    if (n.verify)
      wait(n, "开始", n.verify.node, "产出", "待验成果", n.verify.version);
    if (n.required && n.parent) {
      const parent = nodes.get(n.parent);
      if (!parent) throw new Problem("上级不存在");
      wait(parent, "通过", n.id, n.sign ? "签收" : "通过", "必需子项");
    }
  }
  const done = new Map<string, boolean>(),
    stack = new Map<string, number>(),
    path: string[] = [];
  /** 仅遍历当前可能生效的路径。未决条件不能放行，条件变化后重新推算。 */
  function satisfied(n: DemandNode, p: Point, reason = "") {
    const k = key(n, p);
    if (done.has(k)) return done.get(k)!;
    if (n.when && conditions.get(n.id) !== true) return false;
    const label = reason + " " + n.name + "[" + n.id + "]·" + p;
    if (stack.has(k))
      throw new Problem(
        "依赖环 · " + [...path.slice(stack.get(k)), label].join(" → "),
      );
    stack.set(k, path.length);
    path.push(label);
    const f = current(n);
    let ok = !!(
      f?.accepted &&
      !f.cancelled &&
      !f.skipped &&
      f.attempt &&
      !["失败", "取消", "待核实"].includes(f.attempt)
    );
    for (const e of edges.get(k) ?? []) {
      const valid = satisfied(e.node, e.point, e.reason);
      if (
        !valid ||
        (e.version !== undefined && current(e.node)?.output !== e.version)
      )
        ok = false;
    }
    if (p === "产出") ok = ok && !!f?.output && f.attempt === "结束";
    if (p === "判定") ok = ok && grade(n) !== undefined;
    if (p === "通过") ok = ok && grade(n) === "通过";
    if (p === "签收") ok = ok && f?.signed === f?.output;
    path.pop();
    stack.delete(k);
    done.set(k, ok);
    return ok;
  }
  const result = new Map<string, State>();
  for (const n of b.nodes) {
    const f = current(n),
      blocked: string[] = [];
    const passed = satisfied(n, n.sign ? "签收" : "通过");
    if (n.when && conditions.get(n.id) !== true)
      blocked.push(conditions.get(n.id) === false ? "条件不适用" : "条件待定");
    for (const e of edges.get(key(n, "开始")) ?? []) {
      if (
        !satisfied(e.node, e.point) ||
        (e.version !== undefined && current(e.node)?.output !== e.version)
      )
        blocked.push(
          e.reason +
            " · " +
            e.node.name +
            " · " +
            e.point +
            (e.version ? " v" + e.version : ""),
        );
    }
    const waiting = (edges.get(key(n, "通过")) ?? []).filter(
      (e) => e.reason === "必需子项" && !satisfied(e.node, e.point),
    );
    const stage: Stage = f?.cancelled
      ? "已取消"
      : !f?.accepted
        ? "草稿"
        : f.skipped ||
            f.attempt === "失败" ||
            f.attempt === "取消" ||
            f.result === "不通过" ||
            f.result === "需重验"
          ? "需调整"
          : waiting.length
            ? "等待子任务"
            : !f.attempt
              ? "待开始"
              : passed
                ? "已通过"
                : f.attempt === "结束"
                  ? "待验收"
                  : "进行中";
    if (f?.attempt === "待核实") blocked.push("原尝试待核实");
    if (f?.skipped && n.required) blocked.push("必需项跳过后仍缺覆盖");
    const review =
      n.sign && satisfied(n, "通过")
        ? passed
          ? "已签收"
          : "待签收"
        : f?.verified !== undefined && f.verified !== f.output
          ? "需重验"
          : f?.result === "通过" && !passed
            ? "待验"
            : (f?.result ?? "待验");
    // 待验版本必须由用户明确启动产出，父级等待子项时不能阻止这一步。
    const needsOutput = waiting.some((e) => e.node.verify?.node === n.id);
    const ready =
      (stage === "待开始" || (stage === "等待子任务" && needsOutput)) &&
      !f?.attempt &&
      !blocked.length;
    result.set(n.id, {
      stage,
      ready,
      passed,
      review,
      blocked: [
        ...blocked,
        ...waiting.map((e) => e.node.name + " · 待" + e.point),
      ],
    });
  }
  return result;
}

/** 执行事实以账本为准。未知结果只能核账终结，重试需在外层重新取得开始资格。 */
export function advanceAttempt(
  state: NodeFacts["attempt"],
  next: NonNullable<NodeFacts["attempt"]>,
  reconciled = false,
) {
  const transitions: Record<
    NonNullable<NodeFacts["attempt"]> | "未开始",
    NonNullable<NodeFacts["attempt"]>[]
  > = {
    未开始: ["排队"],
    排队: ["运行", "取消", "失败", "暂停"],
    运行: ["等待输入", "暂停", "结束", "失败", "取消", "待核实"],
    等待输入: ["运行", "取消", "失败", "暂停", "待核实"],
    暂停: ["排队", "运行", "取消", "失败", "待核实"],
    待核实: reconciled ? ["结束", "失败", "取消"] : [],
    结束: [],
    失败: [],
    取消: [],
  };
  if (!transitions[state ?? "未开始"].includes(next))
    throw new Problem("执行状态不允许从" + (state ?? "未开始") + "转到" + next);
  return next;
}

/** 当前成果独立于历史已验版本，任何回执都需指向采纳的同一版本。 */
export function artifactState(version: number, f: NodeFacts) {
  if (f.output !== version || !f.accepted) return "草稿";
  if (
    f.result === "需重验" ||
    (f.result === "不通过" && f.verified === version)
  )
    return "已失效";
  if (
    f.attempt === "结束" &&
    f.verified === version &&
    f.result === "通过" &&
    !f.cancelled &&
    !f.skipped
  )
    return "已验证";
  return f.result ? "待验证" : "已采纳";
}

type Phase =
  "草稿" | "推进中" | "待交付" | "已交付" | "暂停" | "归档" | "已取消";
type Lifecycle = { phase: Phase; version: number; resume?: Phase };
/** 暂停与归档保留来处，恢复不自动重新签收，下一版只允许从已交付版本产生。 */
export function transitionDemand(
  current: Lifecycle,
  action:
    | "推进"
    | "准备交付"
    | "交付"
    | "暂停"
    | "恢复"
    | "归档"
    | "取消"
    | "重新打开",
  eligible = false,
): Lifecycle {
  const { phase, version } = current;
  if (action === "归档" && phase !== "归档" && phase !== "暂停")
    return { phase: "归档", version, resume: phase };
  if (action === "暂停" && (phase === "推进中" || phase === "待交付"))
    return { phase: "暂停", version, resume: phase };
  if (
    action === "恢复" &&
    (phase === "暂停" || phase === "归档") &&
    current.resume
  )
    return {
      phase:
        current.resume === "待交付" && !eligible ? "推进中" : current.resume,
      version,
    };
  if (action === "取消" && ["草稿", "推进中", "待交付", "暂停"].includes(phase))
    return { phase: "已取消", version };
  if (phase === "已交付" && action === "重新打开")
    return { phase: "推进中", version: version + 1 };
  if (action === "推进" && (phase === "草稿" || phase === "待交付"))
    return { phase: "推进中", version };
  if (eligible && phase === "推进中" && action === "准备交付")
    return { phase: "待交付", version };
  if (eligible && phase === "待交付" && action === "交付")
    return { phase: "已交付", version };
  throw new Problem("需求状态或交付条件不允许" + action);
}
