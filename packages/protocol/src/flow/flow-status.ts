import type { FlowRun, RunSummary } from "./flow";
/** 同一证据的最新检查一直有效，局部补验其他分支不清除已发现的异议。 */
export function lastCheck(run: FlowRun, node: string) {
  const epoch = run.steps.find((x) => x.id === node)?.epoch;
  return run.checks?.findLast(
    (x) =>
      x.node === node && x.epoch === epoch && x.version === run.plan.version,
  );
}
/** 已变化或读取失败的项目无权用旧结论签收。 */
export function openChecks(run: FlowRun) {
  return run.steps.flatMap((x) => {
    const row = lastCheck(run, x.id);
    return row && row.status !== "一致" ? [row] : [];
  });
}
/** 有明确截止时间的活动运行才会超期。完成、例外签收和取消均保留原业务结论。 */
export function overdue(
  run: Pick<FlowRun, "phase" | "deadline" | "archived">,
  now: number,
) {
  return (
    !run.archived &&
    ["运行中", "已暂停", "待确认"].includes(run.phase) &&
    run.deadline <= now
  );
}
/** 唯一的下一步判定。试跑独立分组，已结束的试跑即使报告待验证也没有后续动作。 */
export function runSummary(run: FlowRun): RunSummary {
  const {
    id,
    plan,
    started,
    updated,
    phase,
    stale,
    calls,
    deadline,
    archived,
    parent,
  } = run;
  const trial = run.trial ?? (run.selected ? "选定分支" : undefined);
  const own = run.steps.filter(
    (s) => !run.selected || run.selected.includes(s.id),
  );
  const pending = own.filter((x) =>
    ["待授权", "待复核", "待举证", "待发送"].includes(x.state),
  );
  const blocked = own.filter((x) => ["受阻", "已失效"].includes(x.state));
  const summary: RunSummary = {
    id,
    name: plan.name,
    version: plan.version,
    plan: plan.id,
    space: plan.space,
    phase,
    grade: run.report?.grade,
    started,
    updated,
    stale,
    calls,
    deadline,
    archived,
    parent,
    trial,
    signedAt: run.signed?.time,
    editionKey: run.delivery?.find((x) => x.edition)?.edition?.key,
    story: plan.story,
    mode: plan.free ? "自由" : plan.parity ? "双端" : "提测",
    pending: 0,
    blocked: blocked.length,
  };
  if (
    archived ||
    run.signed ||
    phase === "已取消" ||
    (phase === "已结束" && (trial || run.report?.grade === "通过"))
  )
    return summary;
  const open = ["运行中", "已暂停", "待确认"].includes(phase);
  // 复用期限可能先于执行预算到期，调度索引取更早的那个时间。
  if (open)
    summary.due = Math.min(
      deadline,
      ...own.map((s) => s.reuseUntil ?? deadline),
    );
  const rank = trial ? 10 : 0;
  const step = pending[0] ?? blocked[0],
    name = step && plan.nodes.find((n) => n.id === step.id)?.name;
  if (phase === "已超期") {
    summary.action = {
      title: "重新规划或归档",
      reason: "已超期，原报告不能签收",
      rank: rank + 4,
    };
  } else if (phase === "已暂停") {
    summary.action = {
      title: stale ? "复查变化" : "处理暂停",
      reason: stale || "核对中断原因后继续",
      node: step?.id,
      rank: rank + 2,
    };
  } else if (pending.length) {
    summary.action = {
      title: step.state,
      reason: name || step.id,
      node: step.id,
      rank,
    };
  } else if (phase === "待确认") {
    const objection = openChecks(run)[0];
    summary.action = objection
      ? {
          title: "核对签收复查",
          reason: objection.status + " · " + objection.details.join("，"),
          node: objection.node,
          rank: rank + 1,
        }
      : {
          title: run.report?.grade === "通过" ? "签收报告" : "核对例外或补验",
          reason: run.report?.why[0] || "报告等待本人签收",
          node: blocked[0]?.id ?? "E",
          rank: rank + 1,
        };
  } else if (
    blocked.length ||
    (phase === "已结束" && run.report?.grade !== "通过")
  ) {
    summary.action = {
      title: "复查阻塞",
      reason: step?.error || run.report?.why[0] || "核对证据缺口",
      node: step?.id ?? "E",
      rank: rank + 2,
    };
  }
  if (summary.action && phase !== "已超期") summary.pending = pending.length;
  if (!open && phase !== "已超期" && summary.action) summary.due = deadline;
  return summary;
}
/** 先筛出可处置的运行，再按动作、期限和稳定标识排序，截取不会被历史挤占。 */
export function actionableRuns(rows: RunSummary[]) {
  return rows
    .filter((r) => r.action)
    .sort(
      (a, b) =>
        a.action!.rank - b.action!.rank ||
        a.deadline - b.deadline ||
        b.updated - a.updated ||
        a.id.localeCompare(b.id),
    );
}
