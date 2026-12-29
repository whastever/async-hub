import type { DemandStep, DemandView } from "./demand";
import { readSuggestions } from "../flow/proposals";

/** 沿用已有任务建议白名单，外部临时编号只在本批建议中有效。 */
export function demandSuggestions(
  answer: string,
  board: DemandView,
  parent: string,
): DemandStep[] {
  const items = readSuggestions(answer);
  const ids = new Map<string, string>();
  for (const item of items) {
    if (item.op !== "add") continue;
    if (board.nodes.some((n) => n.id === item.id))
      throw Error("新增编号与当前任务冲突");
    ids.set(item.id, crypto.randomUUID());
  }
  /** 只允许引用当前画布或该批次中的任务。 */
  function resolve(id: string) {
    const ref = ids.get(id) ?? board.nodes.find((n) => n.id === id)?.id;
    if (!ref) throw Error("建议引用了未知任务");
    return ref;
  }
  return items.map((item): DemandStep => {
    const why = item.why;
    if (
      item.basis !== "goal" &&
      !board.requirements?.some((r) => r.id === item.basis)
    )
      throw Error("建议依据不是原目标或已确认要求");
    if (item.op === "remove")
      return { op: "删除", node: resolve(item.id), why };
    if (
      (item.agent && item.agent !== "person") ||
      item.transfers?.length ||
      (item.when && item.op === "add")
    )
      throw Error("建议只可调整人工任务，字段交接及新增条件请单独核对");
    if (item.op === "add")
      return {
        op: "新增",
        id: resolve(item.id),
        parent,
        why,
        name: item.name,
        required: item.required,
        goal: item.input,
        delivery: item.output,
        check: item.check,
        deps: item.deps.map(resolve),
      };
    const change: Extract<DemandStep, { op: "调整" }> = {
      op: "调整",
      node: resolve(item.id),
      why,
    };
    if (item.name !== undefined) change.name = item.name;
    if (item.input !== undefined) change.goal = item.input;
    if (item.output !== undefined) change.delivery = item.output;
    if (item.check !== undefined) change.check = item.check;
    if (item.deps) change.deps = item.deps.map(resolve);
    if (item.when)
      change.when = { ...item.when, from: resolve(item.when.from) };
    return change;
  });
}
