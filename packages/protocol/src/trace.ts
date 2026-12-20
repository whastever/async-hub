import { impacted } from "./planning";
import type { Preview, FlowRequest } from "./flow";

/** 预览界面和启动逻辑共用一次推演。拒绝、收窄授权或要求重取都让该证据及其下游退出复用。 */
export function reuseSelection(
  view: Preview,
  grants: Extract<FlowRequest, { op: "flowStart" }>["grants"],
) {
  const reasons = new Map<string, string>();
  for (const id of view.reuse) {
    const g = grants.find((x) => x.id === id),
      prior = view.reuseDetails?.find((x) => x.node === id);
    if (!g) reasons.set(id, "本次未确认使用该材料");
    else if (g.refresh) reasons.set(id, "本人选择重新取证");
    else if (prior?.logs && !g.logs) reasons.set(id, "未续授原失败日志范围");
  }
  const affected = new Set(impacted(view.plan, [...reasons.keys()]));
  for (const id of view.reuse)
    if (affected.has(id) && !reasons.has(id))
      reasons.set(id, "上游证据需重新核对");
  const keep = view.reuse.filter((id) => !affected.has(id));
  const latest = view.reuseDetails
    ?.filter((x) => keep.includes(x.node) && x.until !== undefined)
    .map((x) => x.until!);
  return {
    keep,
    reasons,
    until: latest?.length
      ? Math.min(...latest)
      : keep.length
        ? view.reuseUntil
        : undefined,
  };
}
