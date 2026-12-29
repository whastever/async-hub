import type { DemandView, DemandNode } from "../../../../packages/protocol/src";
import { openQuestions } from "../../../../packages/protocol/src/demand-manuscript";

/** 当前路径包含所有直接依赖、条件、交接及验证关系，不把兄弟节点自动视为上下游。 */
function predecessors(n: DemandNode) {
  return [
    n.parent,
    ...n.deps,
    n.when?.from,
    n.verify?.node,
    ...n.inputs.map((i) => i.from),
  ];
}

/** 仅筛选展示范围，保留焦点及命中项归属链。分支标记按实际节点归并。 */
export function visibleTasks(v: DemandView, filter: string) {
  const { focus, fold } = v.position;
  const nodes = new Map(v.nodes.map((n) => [n.id, n]));
  const roomNodes = new Map(v.rooms.map((r) => [r.id, r.node]));
  const branches = new Set(v.rooms.filter((r) => r.fork).map((r) => r.node));
  const marked = new Set(
    v.marks
      .filter((m) => filter === (m.name ? "有成果" : "决策历史"))
      .flatMap((m) => [roomNodes.get(m.room), ...m.recipients]),
  );
  const current = nodes.get(focus);
  const questions = new Set(openQuestions(v.annotations).map(q=>q.node));
  const upstream = new Set(current ? predecessors(current) : []);
  const pending = new Set(
    v.progress?.states
      .filter(
        (x) =>
          !x.passed &&
          (x.ready ||
            x.blocked.length > 0 ||
            ["进行中", "需调整", "待验收"].includes(x.stage)),
      )
      .map((x) => x.id),
  );
  const included = new Set<string>();
  for (const n of v.nodes) {
    if (
      !filter ||
      n.id === focus ||
      filter === n.kind ||
      marked.has(n.id) ||
      (filter === "当前路径" &&
        (upstream.has(n.id) || predecessors(n).includes(focus))) ||
      (filter === "待处理" &&
        (pending.has(n.id) ||
          !n.check.trim() ||
          !n.delivery.trim() ||
          branches.has(n.id))) ||
      (filter === "缺验收" && !n.check.trim()) ||
      (filter === "待澄清" && questions.has(n.id)) ||
      (filter === "有探索" && branches.has(n.id))
    ) {
      let x: DemandNode | undefined = n;
      while (x && !included.has(x.id)) {
        included.add(x.id);
        x = x.parent ? nodes.get(x.parent) : undefined;
      }
    }
  }
  const folded = new Set(fold);
  const hidden = new Set<string>();
  const children = new Map<string, string[]>();
  for (const n of v.nodes) {
    if (!n.parent) continue;
    if (!children.has(n.parent)) children.set(n.parent, []);
    children.get(n.parent)!.push(n.id);
  }
  const queue = [...folded];
  for (const id of queue) {
    for (const child of children.get(id) ?? []) {
      if (hidden.has(child)) continue;
      hidden.add(child);
      queue.push(child);
    }
  }
  return v.nodes.filter((n) => included.has(n.id) && !hidden.has(n.id));
}
