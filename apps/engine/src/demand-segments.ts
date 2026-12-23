import {
  Problem,
  freePlan,
  newNode,
  flowPlan,
  type DemandBoard,
  type DemandNode,
  type DemandSegment,
  type WorkView,
} from "../../../packages/protocol/src";

/** 按目标格式生成独立工作流草稿。执行入口仍取正式画布的前置、版本与开始决定。 */
export function demandSegments(
  b: DemandBoard,
  view: WorkView,
): DemandSegment[] {
  const base = freePlan();
  const skeleton = new Set(["范围", "组合验收", "报告"]);
  const nodes = b.nodes.filter(
    (n) => n.id !== b.id && !skeleton.has(n.operation ?? ""),
  );
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const requirements = b.requirements ?? [];
  const match = base.criteria[0];
  const custom = requirements.filter((x) => x.id !== match.id);
  if (
    requirements.some(
      (x) => x.id === match.id && (x.title !== match.title || !x.required),
    )
  )
    throw new Problem("内置验收编号冲突，保留原画布");
  if (!nodes.length) throw new Problem("先拆解需要转换的任务");
  for (const x of custom)
    if (
      x.required &&
      !nodes.some((n) => n.required && n.requirements?.includes(x.id))
    )
      throw new Problem("必需条件无法分段 · " + x.title);
  const ordered: DemandNode[] = [];
  const seen = new Set<string>();
  /** 先排实际依赖。条件分支和父级验证无法仅靠截断节点无损还原。 */
  function visit(n: DemandNode) {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    if (
      n.verify ||
      n.sign ||
      b.work?.settings.some((s) => s.node === n.id && s.automatic) ||
      n.parent !== b.id ||
      n.kind !== "人工" ||
      (n.tool && n.tool !== "人工举证") ||
      (n.operation && n.operation !== "补充验证")
    )
      throw new Problem(
        n.name + " · 无法无损转换父子、签收或执行规则，保留原任务",
      );
    for (const id of n.deps) {
      const dep = byId.get(id);
      if (dep) visit(dep);
      else if (b.nodes.find((x) => x.id === id)?.operation !== "范围")
        throw new Problem("无法保留前置 · " + n.name);
    }
    ordered.push(n);
  }
  nodes.forEach(visit);
  const groups: DemandNode[][] = [];
  let batch: DemandNode[] = [],
    criteria = new Set<string>();
  for (const n of ordered) {
    const required = (n.requirements ?? []).filter((x) => x !== match.id);
    if (new Set(required).size + base.criteria.length > 100)
      throw new Problem(n.name + " · 单项验收超过计划容量，不能丢弃条件");
    const all = new Set([...criteria, ...required]);
    if (
      batch.length + base.nodes.length >= 160 ||
      all.size + base.criteria.length > 100
    ) {
      groups.push(batch);
      batch = [];
      criteria = new Set();
    }
    batch.push(n);
    required.forEach((x) => criteria.add(x));
  }
  if (batch.length) groups.push(batch);
  return groups.map((group, index) => {
    const plan = freePlan(),
      [start, join, report] = plan.nodes;
    const ids = new Set(group.map((x) => x.id));
    const links: DemandSegment["links"] = [];
    plan.name = "需求 r" + b.revision + " · 第 " + (index + 1) + " 段";
    plan.goal = b.original;
    plan.scope = b.nodes[0].scope || base.scope;
    plan.inputs = "仅作结构草稿，跨段输入回原需求逐项确认";
    plan.delivery = b.nodes[0].delivery || "待核对交付";
    plan.requireSignature = true;
    plan.criteria.push(
      ...custom.filter((x) =>
        group.some((n) => n.requirements?.includes(x.id)),
      ),
    );
    const rows = group.map((n) => {
      if (n.when && !ids.has(n.when.from))
        throw new Problem(n.name + " · 跨段条件无法保留，请调整分段");
      if (!n.check.trim() || !n.delivery.trim())
        throw new Problem(n.name + " · 请先补齐交付和验收");
      const deps = n.deps.filter((x) => ids.has(x));
      for (const from of n.deps.filter((x) => !ids.has(x) && byId.has(x))) {
        const source = view.states.find((x) => x.id === from)!;
        links.push({
          from,
          to: n.id,
          version: source.output,
          passed: source.passed,
          fields: n.inputs.filter((x) => x.from === from).map((x) => x.field),
        });
      }
      const row = newNode(
        n.id,
        "补充验证",
        "person",
        "人工举证",
        deps.length ? deps : [start.id],
        n.name,
      );
      row.input = n.goal || n.name;
      row.output = n.delivery;
      row.check = n.check;
      row.required = n.required;
      row.criteria = n.requirements?.length ? n.requirements : [match.id];
      row.when = n.when;
      row.skills = n.skills;
      row.transfers = n.inputs.filter((x) => ids.has(x.from));
      return row;
    });
    join.deps = rows.map((x) => x.id);
    plan.nodes = [start, ...rows, join, report];
    const result = flowPlan.safeParse(plan);
    if (!result.success)
      throw new Problem(
        "第 " +
          (index + 1) +
          " 段不能无损转换 · " +
          result.error.issues[0].path.join("."),
      );
    return { plan: result.data, links };
  });
}
