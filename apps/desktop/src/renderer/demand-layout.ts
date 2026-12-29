import type { DemandNode, DemandAction, DemandView, DemandStep } from "../../../../packages/protocol/src";
import type { Review } from "./demand-suggestions";
export type Density = "精简" | "标准" | "详细";
export type Point = { x: number; y: number; tone: string; width: number; height: number; density: Density };
const tones = ["#10ae8a", "#9165f6", "var(--accent)", "#ee9341", "#6094ec", "#19a8bf"];

/** 建立子树索引。排序后的节点不保证父节点位于数组前方。 */
export function childrenOf(nodes: DemandNode[]) {
  const children = new Map<string, DemandNode[]>();
  for (const n of nodes)
    if (n.parent) {
      if (!children.has(n.parent)) children.set(n.parent, []);
      children.get(n.parent)!.push(n);
    }
  return children;
}

/** 同时选中父子时只移动顶层，子树保持原有的相对位置。 */
export function descendants(nodes: DemandNode[], ids: string[]) {
  const children = childrenOf(nodes),
    result = new Set(ids);
  for (const id of result) for (const n of children.get(id) ?? []) result.add(n.id);
  return result;
}

/** 先计算子树包围盒，再按各自高度摆放。单个节点展开时也为它留足空间。 */
export function positionTree(
  nodes: DemandNode[],
  compact: boolean,
  density: Density,
  details: ReadonlySet<string>,
) {
  const children = childrenOf(nodes),
    points = new Map<string, Point>(),
    spans = new Map<string, number>();
  const ids = new Set(nodes.map((n) => n.id)),
    roots = nodes.filter((n) => !n.parent || !ids.has(n.parent));
  const gap = compact ? 34 : 54,
    space = compact ? 17 : 22;
  let width = 0,
    height = 0;
  /** 计算每个分支独占的纵向区间，父节点不挤压相邻的叶子。 */
  function measure(n: DemandNode, x: number, tone: string, depth: number): number {
    const d = details.has(n.id) ? "详细" : density;
    const w =
      d === "详细" ? (compact ? 232 : 276) : d === "标准" ? (compact ? 179 : 214) : compact ? 142 : 174;
    const h = d === "详细" ? 280 : d === "标准" ? 110 : n.parent ? 50 : 60;
    points.set(n.id, { x, y: 0, width: w, height: h, tone, density: d });
    width = Math.max(width, x + w);
    let sum = 0;
    for (const [i, child] of (children.get(n.id) ?? []).entries())
      sum += measure(child, x + w + gap, depth ? tone : tones[i % tones.length], depth + 1);
    const span = Math.max(h + space, sum);
    spans.set(n.id, span);
    return span;
  }
  /** 父项居中，子项不足一行时纵向居中对齐。 */
  function place(n: DemandNode, y: number) {
    const span = spans.get(n.id)!,
      list = children.get(n.id) ?? [];
    points.get(n.id)!.y = y + span / 2;
    let start = y + (span - list.reduce((a, c) => a + spans.get(c.id)!, 0)) / 2;
    for (const c of list) {
      place(c, start);
      start += spans.get(c.id)!;
    }
  }
  for (const root of roots) {
    const span = measure(root, 0, "var(--accent)", 0);
    place(root, height);
    height += span;
  }
  return { points, width, height };
}

/** 按展示顺序构造一次批量移动。禁止回环、移动根和把父子拆散。 */
export function groupDrop(
  v: DemandView,
  ids: string[],
  target: DemandNode,
  zone: string,
): DemandAction | undefined {
  const picked = new Set(ids),
    all = descendants(v.nodes, ids);
  if (all.has(target.id) || picked.has(v.id)) return;
  const group = v.nodes.filter((n) => picked.has(n.id) && n.parent && !all.has(n.parent));
  if (!group.length || group.length > 60) return;
  if (zone !== "inside" && group.every((n) => n.parent === target.parent)) {
    const rest = v.nodes.filter((n) => n.parent === target.parent && !picked.has(n.id));
    const before = zone === "before" ? target : rest[rest.indexOf(target) + 1];
    return {
      kind: "改计划",
      changes: group.map((n) => ({ op: "排序", node: n.id, before: before?.id, why: "批量调整同级顺序" })),
    };
  }
  const changed = group.filter((n) => n.parent !== target.id);
  if (changed.length)
    return {
      kind: "改计划",
      changes: changed.map((n) => ({
        op: "调整",
        node: n.id,
        parent: target.id,
        why: "批量移动，保留子树和原依赖",
      })),
    };
}

/** 只投影已通过引擎校验的 AI 步骤。删除项及排除项保留为对照，不写入原视图。 */
export function project(v: DemandView, review: Review) {
  const nodes = v.nodes.slice(),
    byId = new Map(nodes.map((n) => [n.id, n]));
  const changes = new Map<string, { index: number; step: DemandStep; included: boolean }>();
  for (const [i, s] of review.proposal.changes.entries()) {
    if (s.op === "合并" || s.op === "拆分") continue;
    const id = s.op === "新增" ? s.id : s.node,
      included = review.changes.includes(s);
    const patch = review.patches[i];
    changes.set(id, { index: i, step: s, included });
    if (s.op === "新增") {
      const added: DemandNode = { kind: "人工", inputs: [], revision: v.revision, scope: "", ...s, ...patch };
      byId.set(id, added);
      nodes.push(added);
    } else if (included) {
      const n = byId.get(id)!;
      if (s.op === "调整") {
        const next = { ...n, ...s, when: n.when, ...patch };
        nodes[nodes.indexOf(n)] = next;
        byId.set(id, next);
      } else if (s.op === "排序") {
        nodes.splice(nodes.indexOf(n), 1);
        nodes.splice(s.before ? nodes.indexOf(byId.get(s.before)!) : nodes.length, 0, n);
      }
    }
  }
  // 用户排除某个前置移动后可能临时成环。仍可查看和选回该项，布局不能跟着失去根节点。
  const reached = descendants(nodes, [v.id]);
  const invalid = nodes.length !== reached.size;
  if (invalid)
    for (const [i, n] of nodes.entries()) {
      if (!reached.has(n.id) && changes.get(n.id)?.step.op === "调整")
        nodes[i] = { ...n, parent: review.nodes.get(n.id)?.parent };
    }
  return { nodes, changes, byId, invalid };
}
