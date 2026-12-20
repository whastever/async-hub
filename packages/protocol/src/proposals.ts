import type { TaskSeed } from "./brief";
import type { FlowPlan, FlowNode } from "./flow";
import { applySeed, freePlan } from "./planning";
import { parityPlan } from "./composition";
import { appendTask } from "./canvas";

export const planModes = ["自由编排", "跨仓提测", "双端一致性"] as const;
export type PlanMode = (typeof planModes)[number];
/** 需求与草稿先选本次检查类型，跨端不猜测 MR 和目标的对应关系，自由任务不生成仓库。 */
export function planFromSource(
  mode: PlanMode,
  release: FlowPlan,
  seed?: TaskSeed,
) {
  let base =
    mode === "自由编排"
      ? freePlan()
      : mode === "双端一致性"
        ? parityPlan()
        : release;
  if (base !== release && release.space) {
    const title = release.name.replace(/ 提测检查$/, "");
    base = {
      ...base,
      name: (title + " · " + mode).slice(0, 180),
      space: release.space,
      spaceAuth: release.spaceAuth,
      product: release.product,
      story: release.story,
      goal: "核对 " + title + " 的" + mode + "要求",
    };
  }
  let plan = seed ? applySeed(base, seed) : base;
  if (plan.free && !plan.seedTrace?.items.length) {
    const added = appendTask(plan, "补充验证", { name: "核对目标与交付物" });
    added.node.input = plan.inputs || plan.scope;
    added.node.check = "按已确认的要求核对实际交付物，补充依据和待验证项";
    plan = added.plan;
  }
  return plan;
}
/** 指向原始要求或说明模板来源，避免把系统预置要求说成用户原话。 */
export function proposalBasis(plan: FlowPlan, node: FlowNode) {
  const source = plan.seedTrace?.items.find((r) =>
    node.criteria.includes(r.id),
  );
  if (source)
    return (
      source.id +
      " · " +
      (source.origin
        ? "原文第 " + source.origin + " 行"
        : "草稿第 " + source.line + " 行") +
      " · " +
      source.text
    );
  return (
    (plan.space ? "需求 #" + plan.story + " · " : "") +
    (plan.parity ? "双端" : plan.free ? "自由" : "提测") +
    "模板 · " +
    node.kind
  );
}
