import {
  redact,
  type DeliveryCheck,
  type DeliveryEdition,
  type DeliverySummary,
  type FlowRun,
  type Workspace,
} from "@orbit/protocol";
import type { Store } from "../store";
import { deliveryBinding, buildEvidence } from "./delivery-edition";

/** 将计划内的审核和构建逐份映射到原版本。只命中仓库名、分支或另一个构建号都不能覆盖。 */
export function coverageGaps(
  db: Store,
  space: Workspace,
  edition: DeliveryEdition,
  run: FlowRun,
) {
  const gaps: string[] = [];
  const used = new Set<string>();
  const { plan } = run;
  const selected = run.delivery?.filter((item) => item.edition) ?? [];
  if (
    selected.length !== edition.trees.length ||
    selected.some(
      (x) =>
        x.edition?.key !== edition.key || x.edition.version !== edition.version,
    )
  )
    return ["正式运行使用了其他清单版本"];
  for (const tree of edition.trees) {
    const source =
      tree.mr && plan.mrs?.find((x) => x.identity === tree.mr!.identity);
    const subject =
      source?.subject && plan.subjects.find((s) => s.id === source.subject);
    const item = selected.find((x) => x.id === tree.id);
    const bound = deliveryBinding(db, space, edition, tree);
    if (
      !source ||
      !subject ||
      source.missing ||
      source.sha.toLowerCase() !== tree.head ||
      source.branch !== tree.target ||
      subject.sha.toLowerCase() !== tree.head ||
      subject.branch !== tree.target ||
      item?.edition?.mr !== source.identity ||
      used.has(subject.id)
    ) {
      gaps.push(tree.name + " · 缺少该 MR、目标分支和提交对应的独立审核目标");
      continue;
    }
    used.add(subject.id);
    const review = plan.nodes.find(
      (n) => n.kind === "审核" && n.required && n.subject === subject.id,
    );
    const build = plan.nodes.find(
      (n) =>
        n.kind === "构建" &&
        n.required &&
        n.subject === (subject.sharedBuild || subject.id),
    );
    const proof = run.steps.find((s) => s.id === review?.id)?.current?.proof;
    const actual = run.steps.find((s) => s.id === build?.id)?.current?.proof;
    if (
      !proof ||
      proof.version?.toLowerCase() !== tree.head ||
      proof.branch !== tree.target
    )
      gaps.push(tree.name + " · 正式审核未核实指定提交与目标分支");
    const b = bound && db.build(bound.id);
    const receipt = b && buildEvidence(db, b);
    if (
      !bound ||
      !b ||
      !receipt?.target ||
      receipt.target !== bound.target ||
      !receipt.number ||
      item?.edition?.build !== bound.id ||
      !build ||
      (build.tool === "Jenkins" && build.build !== bound.id) ||
      (build.build && build.build !== bound.id) ||
      receipt.sha !== tree.head ||
      actual?.version?.toLowerCase() !== tree.head ||
      actual.number !== String(receipt.number) ||
      actual.job !== b.job.join("/") ||
      subject.job !== actual.job ||
      !receipt.environment ||
      actual.environment !== receipt.environment ||
      subject.environment !== actual.environment ||
      actual.status !== receipt.status
    )
      gaps.push(
        tree.name + " · 正式构建未核实指定任务、编号、提交、环境和结果",
      );
  }
  return gaps;
}

/** 只读所选版本的最新正式提测与当时的缺陷清单。技术结论、覆盖缺口、本人签收和已接受例外分别展示。 */
export function releaseSummary(
  db: Store,
  space: Workspace,
  edition: DeliveryEdition,
  rows: DeliveryCheck["rows"],
): DeliverySummary {
  const result: DeliverySummary = {
    bugs: edition.bugs,
    exceptions: [],
    gaps: [],
    evidence: [],
  };
  if (!edition.bugs) result.gaps.push("旧版未保存缺陷清单");
  for (const bug of edition.bugs ?? [])
    if (bug.unknown) result.gaps.push(bug.title + " · " + bug.status);
  for (const [i, row] of rows.entries()) {
    const tree = edition.trees[i];
    const b = row.build;
    const problems = row.checks
      .filter((c) => c.state !== "一致")
      .map((c) => c.name + " " + c.state);
    if (problems.length)
      result.gaps.push(row.name + " · " + problems.join("、"));
    result.evidence.push(
      [
        row.name + " · " + tree.head,
        tree.mr
          ? tree.mr.repo + " " + tree.mr.code + " → " + tree.target
          : "未指定 MR",
        b
          ? b.job +
            " · " +
            (b.environment || "环境未知") +
            " · 队列 " +
            (b.queue ?? "未知") +
            " · #" +
            (b.number ?? "未知") +
            " · " +
            b.status +
            " · " +
            (b.sha ?? "构建版本未知")
          : "未绑定构建",
      ].join(" · "),
    );
  }
  const summary = db.summaries.release(space.id, false, edition.key);
  const run = summary && db.record<FlowRun>("flow", summary.id);
  if (
    !run ||
    run.plan.space !== space.id ||
    run.plan.parity ||
    run.plan.free ||
    run.trial ||
    run.selected ||
    !run.delivery?.some((x) => x.edition?.key === edition.key)
  ) {
    result.gaps.push("本版尚无正式提测记录");
    return result;
  }
  result.run = {
    name: redact(run.plan.name),
    plan: run.plan.version,
    phase: run.archived ? "已归档" : run.phase,
    grade: run.report?.grade,
    signed: run.signed?.time,
    by: run.signed?.by && redact(run.signed.by),
  };
  if (run.stale) result.gaps.push(redact(run.stale));
  if (!run.report || run.report.partial)
    result.gaps.push("本版尚未形成完整报告");
  result.gaps.push(...coverageGaps(db, space, edition, run));
  for (const item of run.report?.accepted ?? [])
    result.exceptions.push(redact(item.description + " · " + item.reason));
  if (!result.exceptions.length)
    result.exceptions.push(
      ...(run.signed?.exceptions ?? []).map((id) =>
        redact("已接受例外 · " + id),
      ),
    );
  for (const n of run.plan.nodes.filter((n) => n.required)) {
    const s = run.steps.find((s) => s.id === n.id);
    if (!s?.current || s.current.grade !== "通过")
      result.gaps.push(
        redact(n.name + " · " + (s?.current?.grade ?? s?.state ?? "未核实")),
      );
  }
  return result;
}
