import type { DemandBoard, DemandNode } from "../../../packages/protocol/src";

/** 优先还原点名条款，再读直接关联和最近修订。只取正式字段，不从房间、批注、成果或探索拼接正文。 */
export function relatedClauses(
  b: DemandBoard,
  current: DemandNode,
  question: string,
  targets?: Set<string>,
) {
  const parents = new Set<string>();
  const byId = new Map(b.nodes.map((n) => [n.id, n]));
  for (
    let id = current.parent;
    id && !parents.has(id);
    id = byId.get(id)?.parent
  )
    parents.add(id);
  const criteria = new Map(
    b.requirements?.map((item) => [item.id, item.title]),
  );
  const norm = (s: string) => s.toLowerCase().replace(/\s/g, "");
  const input = norm(question);
  /** 点名优先于大纲顺序，同名条款连同上级编号送出，交由用户消歧。 */
  function score(n: DemandNode) {
    const name = norm(n.name);
    if (input.includes(name)) return 1000 + name.length;
    if (current.deps.includes(n.id) || n.deps.includes(current.id)) return 90;
    if (parents.has(n.id)) return 80;
    if (n.parent === current.id) return 70;
    if (n.parent === current.parent) return 60;
    return 0;
  }
  // 限定可选段数量，长文稿按字段整体装入，避免把截断的验收条件当成完整条款。
  return b.nodes
    .map((node, i) => ({ node, i, score: score(node) }))
    .filter((x) => x.node.id !== current.id && (!targets || targets.has(x.node.id)))
    .sort((a, b) => b.score - a.score || b.node.revision - a.node.revision)
    .slice(0, 64)
    .map(({ node: n, i }) => ({
      node: n,
      key: "条款" + i + "·r" + n.revision,
      value: {
        编号: i,
        名称: n.name,
        上级: !targets || targets.has(n.parent ?? "") ? byId.get(n.parent ?? "")?.name : undefined,
        修订: n.revision,
        目标: n.goal,
        范围: n.scope,
        交付: n.delivery,
        验收: n.check,
        必需: n.required,
        前置: n.deps.filter(id=>!targets || targets.has(id)).map((id) => byId.get(id)?.name),
        原始要求: n.requirements?.map((id) => criteria.get(id)),
      },
    }));
}
