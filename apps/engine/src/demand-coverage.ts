import {
  Problem,
  type DemandAction,
  type DemandBoard,
  type DemandCoverage,
} from "../../../packages/protocol/src";
import { demandStates, type NodeFacts } from "./demand-state";

/** 每个叶子只计一次。选做子树不能凭借内部的必需标记替代正式要求。 */
export function coverageOf(
  b: DemandBoard,
  facts: ReadonlyMap<string, NodeFacts> = new Map(),
): DemandCoverage {
  const states = demandStates(b, facts);
  const byId = new Map(b.nodes.map((n) => [n.id, n]));
  const required = new Set<string>();
  const parents = new Set<string>();
  const tasks = b.nodes.map((n) => {
    let p = n;
    let depth = 0;
    while (p.parent && p.required) {
      if (++depth > b.nodes.length) throw new Problem("任务归属环");
      const parent = byId.get(p.parent);
      if (!parent) throw new Problem("缺少上级任务");
      p = parent;
    }
    const mandatory = p.required && p.id === b.id;
    if (mandatory) {
      required.add(n.id);
      if (n.parent) parents.add(n.parent);
    }
    const row = facts.get(n.id);
    const current = row?.revision === n.revision ? row : undefined;
    return {
      id: n.id,
      revision: n.revision,
      name: n.name,
      check: n.check,
      required: mandatory,
      review: states.get(n.id)!.review,
      output: current?.output,
      evidence: current?.evidence ?? [],
      drafts: b.marks.filter((m) => m.room === n.id && m.name).map((m) => m.id),
    };
  });
  /** 通过必须与当前目标、验收原文及证据同时有效。 */
  function passed(id: string) {
    return (
      !!states.get(id)?.passed &&
      !!byId.get(id)?.check.trim() &&
      !!facts.get(id)?.evidence?.length
    );
  }
  const rows: DemandCoverage["rows"] = (b.requirements ?? []).map((item) => {
    const linked = tasks.filter((t) =>
      byId.get(t.id)?.requirements?.includes(item.id),
    );
    const mandatory = linked.filter((t) => t.required);
    return {
      id: item.id,
      title: item.title,
      required: item.required,
      tasks: linked,
      state: !item.required
        ? "选做"
        : !mandatory.length
          ? "未覆盖"
          : mandatory.every((t) => passed(t.id))
            ? "通过"
            : "待验收",
    };
  });
  const leaves = [...required].filter((id) => id !== b.id && !parents.has(id));
  const extra = b.nodes
    .filter((n) => n.parent && !n.requirements?.length && !parents.has(n.id))
    .map((n) => n.id);
  const gaps = rows
    .filter((r) => r.required && r.state !== "通过")
    .map((r) => r.title + " · " + r.state);
  if (!rows.some((r) => r.required)) gaps.push("原始要求尚未确认");
  if (!passed(b.id)) gaps.push("根目标待验收");
  if ([...required].some((id) => id !== b.id && !passed(id)))
    gaps.push("必需任务仍缺验证或签收");
  if (extra.some((id) => required.has(id))) gaps.push("额外必需任务待确认归属");
  return {
    rows,
    extra,
    completed: leaves.filter(passed).length,
    total: leaves.length,
    gaps,
    releasable: !gaps.length,
  };
}

/** 一次调整只涉及一条要求，保留变更依据和旧版快照，禁止以标题猜测关联。 */
export function reviseRequirement(
  b: DemandBoard,
  a: Extract<DemandAction, { kind: "调整要求" }>,
  request: string,
) {
  const items = (b.requirements ??= []);
  const item = items.find((x) => x.id === a.requirement);
  const id = a.requirement ?? request;
  if ((a.requirement && !item) || (!item && items.some((x) => x.id === id)))
    throw new Problem("要求身份不匹配");
  const selected = new Set(a.nodes);
  if (
    selected.size !== a.nodes.length ||
    b.nodes.filter((n) => selected.has(n.id)).length !== selected.size
  )
    throw new Problem("选择了重复或无效任务");
  for (const n of b.nodes) {
    const was = !!n.requirements?.includes(id);
    if (!was && !selected.has(n.id)) continue;
    if (n.binding) throw new Problem("已绑定执行，须先核实影响");
    if (
      was !== selected.has(n.id) ||
      item?.title !== a.title ||
      item.required !== a.required
    ) {
      n.requirements = [
        ...(n.requirements ?? []).filter((x) => x !== id),
        ...(selected.has(n.id) ? [id] : []),
      ];
      n.revision = b.revision;
    }
  }
  if (item) Object.assign(item, { title: a.title, required: a.required });
  else items.push({ id, title: a.title, required: a.required });
  (b.scopeChanges ??= []).push({
    id,
    title: a.title,
    required: a.required,
    nodes: a.nodes,
    revision: b.revision,
    reason: a.reason,
  });
}

/** 比较实际关联对象和覆盖状态，不能只比较要求总数。 */
export function coverageDiff(before: DemandCoverage, after: DemandCoverage) {
  const changes: string[] = [];
  /** 小卡片显示可定位的名称和版本，同名任务仍能区分。 */
  function label(r: DemandCoverage["rows"][number]) {
    return [
      r.title,
      r.state,
      ...r.tasks.map(
        (n) => n.name + " #" + n.id.slice(0, 8) + " r" + n.revision,
      ),
    ].join(" · ");
  }
  for (const r of after.rows) {
    const old = before.rows.find((x) => x.id === r.id);
    if (!old || label(old) !== label(r))
      changes.push((old ? label(old) : "新增范围") + " → " + label(r));
  }
  for (const old of before.rows)
    if (!after.rows.some((x) => x.id === old.id))
      changes.push("移除范围 · " + label(old));
  if (before.total !== after.total || before.completed !== after.completed)
    changes.push(
      "必需叶子 " +
        before.completed +
        "/" +
        before.total +
        " → " +
        after.completed +
        "/" +
        after.total,
    );
  return changes;
}
