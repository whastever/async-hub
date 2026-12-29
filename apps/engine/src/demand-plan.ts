import {
  Problem,
  type DemandBoard,
  type DemandAction,
  type DemandNode,
} from "../../../packages/protocol/src";
import { addNode, inspectDemand } from "./demand-graph";

/** 只在事务前的工作副本上重算选中集合。遇到在途或已验对象只给出差异。 */
export function applySteps(
  b: DemandBoard,
  a: Extract<DemandAction, { kind: "改计划" }>,
) {
  const summary: string[] = [];
  const touched = new Set<string>();
  const locked = new Set<string>();
  /** 读取原节点，不按同名推断。 */
  function node(id: string) {
    const n = b.nodes.find((x) => x.id === id);
    if (!n) throw new Problem("计划引用的任务不存在，请检查已选建议");
    return n;
  }
  /** 同一对象在一次操作中只允许一种结构改写。 */
  function edit(id: string, allowRoot = false) {
    const n = node(id);
    if (id === b.id && !allowRoot) throw new Problem("根目标不能作为普通任务替换");
    if (touched.has(id))
      throw new Problem("同一任务有多条改动，请合并或分别预览");
    touched.add(id);
    return n;
  }
  for (const step of a.changes) {
    const from =
      step.op === "新增"
        ? [step.parent]
        : step.op === "调整" && step.parent
          ? [step.node, step.parent]
        : step.op === "合并"
          ? step.nodes
          : [step.node];
    for (const id of from) {
      let n: DemandNode | undefined = b.nodes.find((x) => x.id === id);
      while (n) {
        if (n.binding) locked.add(n.name);
        n = n.parent ? node(n.parent) : undefined;
      }
    }
    const labels = from.map(
      (id) => b.nodes.find((n) => n.id === id)?.name ?? id.slice(0, 8),
    );
    summary.push(step.op + " · " + labels.join("、") + " · " + step.why);
    if ("name" in step && step.name) summary.push("任务名称 · " + step.name);
    if (step.op === "拆分") summary.push("分为 " + step.names.join("、"));
    if (step.op === "排序")
      summary.push(
        step.before
          ? "移至 " + node(step.before).name + " 之前"
          : "移至同级最后",
      );
    if (step.op === "新增" || step.op === "调整") {
      if (step.op === "新增")
        summary.push(step.required ? "必需任务" : "选做任务");
      if (step.op === "调整") {
        const original = node(step.node);
        if (step.goal !== undefined && original.goal) summary.push("原目标 · " + original.goal);
        if (step.scope !== undefined && original.scope) summary.push("原范围 · " + original.scope);
        if (step.delivery !== undefined && original.delivery) summary.push("原交付 · " + original.delivery);
      }
      if (step.scope !== undefined) summary.push("输入与范围 · " + (step.scope || "待补充"));
      if (step.op === "调整" && step.parent) {
        const parent = node(step.node).parent;
        if (!parent) throw new Problem("根目标不能移动");
        summary.push("从「" + node(parent).name + "」移到「" + node(step.parent).name + "」下，依赖保持不变，继承的背景将重新核对");
      }
      if (step.goal !== undefined)
        summary.push("目标 · " + (step.goal || "待补充"));
      if (step.delivery !== undefined)
        summary.push("交付 · " + (step.delivery || "待补充"));
      if (step.check !== undefined)
        summary.push("验收 · " + (step.check || "待补充"));
      if (step.deps)
        summary.push(
          "前置 · " +
            (step.deps
              .map(
                (id) =>
                  b.nodes.find((n) => n.id === id)?.name ?? id.slice(0, 8),
              )
              .join("、") || "无"),
        );
      if (step.op === "调整" && step.when !== undefined)
        summary.push(
          "条件 · " +
            (step.when
              ? node(step.when.from).name + " " + step.when.grade
              : "取消"),
        );
    }
  }
  if (locked.size)
    return {
      summary,
      previewOnly: "需先复核已绑定任务 · " + [...locked].join("、"),
    };
  for (const step of a.changes) {
    let from: string[], to: string[];
    if (step.op === "新增") {
      const p = node(step.parent);
      if (
        b.nodes.some((n) => n.id === step.id) ||
        b.changes?.some(
          (c) => c.from.includes(step.id) || c.to.includes(step.id),
        )
      )
        throw new Problem("不能复用已有或已移除的任务身份");
      const n = addNode(b, step.name, p.id, step.id);
      Object.assign(n, {
        goal: step.goal,
        scope: step.scope ?? n.scope,
        delivery: step.delivery,
        check: step.check,
        required: step.required,
        deps: step.deps,
      });
      from = [p.id];
      to = [n.id];
    } else if (step.op === "合并") {
      const members = step.nodes.map(id => edit(id));
      const parent = members[0].parent!;
      if (members.some((m) => m.parent !== parent))
        throw new Problem("请先把待合并任务移到同一父级");
      // 以新任务汇总，原任务、对话、交接和条件留作子项，避免将某一子项的通过当作整体通过。
      const combined = addNode(b, step.name, parent);
      combined.required = members.some((m) => m.required);
      combined.origin = "合并 " + step.nodes.join(",");
      combined.requirements = [
        ...new Set(members.flatMap((m) => m.requirements ?? [])),
      ];
      for (const m of members) {
        m.parent = combined.id;
        m.revision = b.revision;
      }
      summary.push(
        "合并后保留子项 · " +
          members.map((m) => m.name + " / " + (m.check || "缺验收")).join("、"),
        "汇总任务需独立验收，不继承通过或签收",
      );
      from = step.nodes;
      to = [combined.id];
    } else {
      // 根目标只允许通过有来源的预览修改描述，不得重挂或变更执行条件。
      const n = edit(step.node, !!a.source && step.op === "调整" &&
        !step.parent && !step.deps && step.when === undefined);
      from = [n.id];
      to = [n.id];
      summary.push(
        "原任务 · " +
          n.name +
          " r" +
          n.revision +
          " · " +
          (n.check || "缺验收"),
      );
      if (step.op === "拆分") {
        to = step.names.map((name) => {
          const sub = addNode(b, name, n.id);
          sub.origin = n.id;
          return sub.id;
        });
        n.revision = b.revision;
        summary.push("原范围和本级验收保留，新子项需要明确交付和要求归属");
      } else if (step.op === "排序") {
        const before = step.before && node(step.before);
        if (before && (before.parent !== n.parent || before.id === n.id))
          throw new Problem("只能在同级不同任务间排序");
        b.nodes.splice(b.nodes.indexOf(n), 1);
        b.nodes.splice(before ? b.nodes.indexOf(before) : b.nodes.length, 0, n);
        n.revision = b.revision;
      } else if (step.op === "删除") {
        if (b.annotations?.some(x => x.node === n.id))
          throw new Problem("仍有批注，保留原节点以便追溯");
        if (
          b.rooms.some((r) => r.node === n.id && (r.turns.length || r.fork)) ||
          b.marks.some((m) => m.recipients.includes(n.id))
        )
          throw new Problem("仍有讨论或交接，保留原任务并先核实来源");
        b.nodes.splice(b.nodes.indexOf(n), 1);
        b.rooms = b.rooms.filter((r) => r.node !== n.id);
        to = [];
      } else {
        const { op: _op, node: _id, why: _why, when, ...patch } = step;
        Object.assign(n, patch);
        if (when !== undefined) n.when = when ?? undefined;
        n.revision = b.revision;
      }
    }
    (b.changes ??= []).push({
      op: step.op,
      from,
      to,
      revision: b.revision,
      why: step.why,
      source: a.source,
    });
  }
  inspectDemand(b);
  return { summary, previewOnly: undefined };
}
