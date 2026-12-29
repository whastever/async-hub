import type { FlowPlan, MRCandidate, Subject, FlowIssue } from "../flow/flow";
import type { PendingItem } from "../index";
import type { Workspace } from "../workspace/workspace";
/** 仅解析本机清单生成的身份，不将原文中的链接当成可访问地址。 */
function gitIdentity(k: string) {
  try {
    const parts = JSON.parse(k);
    if (Array.isArray(parts) && parts[0] === 0 && typeof parts[1] === "string")
      return {
        host: parts[1],
        user: String(parts[2] ?? ""),
        key: String(parts[3]),
      };
  } catch {
    // 旧资料中无法辨认的身份不作为新的 GitLab 目标。
  }
}
/** 从已关联的成员建立稳定候选，缺失时保留身份，不能据消失推断合并。 */
export function candidates(
  space: Pick<Workspace, "members">,
  items: PendingItem[],
): MRCandidate[] {
  const byID = new Map(items.filter((x) => !x.s).map((x) => [x.identity, x]));
  const rows: MRCandidate[] = [];
  for (const identity of [...new Set(space.members)].sort()) {
    const source = gitIdentity(identity),
      x = byID.get(identity);
    if (!source && !x) continue;
    rows.push({
      identity,
      host: source?.host ?? "",
      account: x?.account ?? "",
      repo: x?.repo ?? "未知仓库",
      code: x?.code ?? source?.key ?? "未知 MR",
      sha: x?.sha ?? "",
      branch: x?.to ?? "",
      missing: !x,
      draft: !!x?.draft,
      decision: "待确认",
      reason: "",
    });
  }
  return rows;
}
/** 比对返回的真实版本与身份，不包含人工取舍。 */
export function sameMR(a: MRCandidate, b: MRCandidate) {
  return (
    a.identity === b.identity &&
    a.host === b.host &&
    a.account === b.account &&
    a.repo === b.repo &&
    a.code === b.code &&
    a.sha === b.sha &&
    a.branch === b.branch &&
    a.draft === b.draft &&
    a.missing === b.missing
  );
}
/** 既有同仓计划仍要核对新增成员，排序变化不要求重新选取。 */
export function mrDrift(plan: FlowPlan, current: MRCandidate[]) {
  const prior = plan.mrs ?? [],
    changes: string[] = [];
  const active = new Map(current.map((x) => [x.identity, x]));
  for (const c of prior) {
    const x = active.get(c.identity);
    active.delete(c.identity);
    if (!x) changes.push(c.repo + " " + c.code + " 已解除关联");
    else if (!sameMR(c, x))
      changes.push(
        c.repo +
          " " +
          c.code +
          (x.missing
            ? " 已缺失"
            : " 候选已变化 · " + (c.sha || "未知") + " → " + (x.sha || "未知")),
      );
  }
  for (const c of active.values())
    changes.push(c.repo + " " + c.code + " 尚未纳入");
  return changes;
}
/** 同仓多目标保持实际仓库名，附加 MR 编号区分节点名与交付物。 */
export function subjectLabel(s: Subject) {
  return s.mrLabel
    ? s.name.slice(0, 72) + " " + s.mrLabel.slice(0, 54)
    : s.name;
}
/** 只认绑定在当前候选上的完整 MR 身份，不能靠同一仓库路径或分支换源。 */
export function sourceMR(plan: FlowPlan, id?: string) {
  return id ? plan.mrs?.find((c) => c.subject === id) : undefined;
}
/** 只在相同来源、登录身份、项目与目标分支内提供合并构建候选。 */
export function buildOwners(plan: FlowPlan, id: string) {
  const current = sourceMR(plan, id);
  const origin = current && gitIdentity(current.identity);
  if (!origin?.user || current?.decision !== "合并覆盖" || current.missing)
    return [];
  return plan.subjects.filter((s) => {
    const x = sourceMR(plan, s.id),
      git = x && gitIdentity(x.identity);
    return (
      s.id !== id &&
      !s.sharedBuild &&
      x?.decision === "本次目标" &&
      !x.missing &&
      x.host === current.host &&
      x.account === current.account &&
      x.repo === current.repo &&
      x.branch === current.branch &&
      git?.user === origin.user &&
      git.host === origin.host &&
      git.key.split(":")[0] === origin.key.split(":")[0]
    );
  });
}
/** 每个目标仍须独立举证审核，只允许明确合并关系的构建共享。 */
export function sharedBuildGaps(plan: FlowPlan) {
  const issues: FlowIssue[] = [];
  for (const s of plan.subjects) {
    if (!s.sharedBuild) continue;
    const owner = buildOwners(plan, s.id).find((x) => x.id === s.sharedBuild);
    const label = subjectLabel(s) + " · ";
    if (!owner) issues.push({ reason: label + "共享构建缺少同源的本次目标" });
    else if (
      !s.mergeSha ||
      owner.mergeSha !== s.mergeSha ||
      !owner.mergeProof.trim() ||
      !s.mergeProof.trim() ||
      sourceMR(plan, s.id)?.reason.trim() !== s.mergeProof.trim() ||
      s.job !== owner.job ||
      !s.job ||
      s.environment !== owner.environment ||
      !s.environment
    )
      issues.push({
        reason:
          label + "共享构建的合并提交、依据、环境或 Job 不一致，请重新确认",
      });
    if (plan.nodes.some((n) => n.subject === s.id && n.kind === "构建"))
      issues.push({ reason: label + "已共享构建，仍有重复构建节点" });
  }
  if (!plan.mrs?.length) return issues;
  const builds = new Set<string>();
  for (const n of plan.nodes.filter(
    (n) => n.kind === "构建" && n.tool === "Jenkins" && n.build,
  )) {
    if (builds.has(n.build!))
      issues.push({
        node: n.id,
        reason: "同一构建不能冒充多份证据，请指定合并覆盖或独立构建",
      });
    builds.add(n.build!);
  }
  return issues;
}
/** 逐条检查处置依据以及选定目标、审核来源和合并版本，不能靠排除全部 MR 获取通过。 */
export function mrGaps(plan: FlowPlan): FlowIssue[] {
  const list = plan.mrs ?? [],
    issues: FlowIssue[] = sharedBuildGaps(plan);
  if (!list.length) return issues;
  if (!plan.space || plan.free || plan.parity)
    issues.push({ reason: "请在关联需求的提测计划中核对 MR 范围" });
  if (new Set(list.map((r) => r.identity)).size !== list.length)
    issues.push({ reason: "MR 候选身份重复" });
  const targets = new Set<string>();
  for (const x of list) {
    const label = x.repo + " " + x.code + " · ";
    /** 带上仓库与编号，便于定位到未决候选。 */
    const problem = (msg: string) => issues.push({ reason: label + msg });
    if (x.decision === "待确认") problem("范围待确认");
    if (
      ["本次排除", "合并覆盖", "另行计划"].includes(x.decision) &&
      !x.reason.trim()
    )
      problem("请填写" + x.decision + "依据");
    if (x.decision !== "本次目标" && x.decision !== "合并覆盖") {
      if (x.subject) problem("范围决定与目标冲突");
      continue;
    }
    const s = plan.subjects.find((s) => s.id === x.subject);
    if (x.missing || !x.sha || !x.branch)
      problem("清单缺少可核实的提交或目标分支");
    if (!s || s.sha !== x.sha || s.branch !== x.branch || s.name !== x.repo)
      problem("目标与选定 MR 的仓库、提交或分支不符");
    if (!s) continue;
    if (targets.has(s.id)) problem("每条 MR 须有独立审核目标");
    targets.add(s.id);
    if (
      plan.nodes.some(
        (n) =>
          n.subject === s.id &&
          n.kind === "审核" &&
          n.tool === "GitLab" &&
          n.mr !== x.identity,
      )
    )
      problem("审核来源与选定的 MR 身份不符");
    if (x.decision === "合并覆盖" && (!s.mergeSha || !s.mergeProof.trim()))
      problem("请提供合并提交和覆盖依据");
  }
  if (!targets.size)
    issues.push({ reason: "请至少确认一个本次核对的 MR 目标" });
  return issues;
}
/** 报告和授权使用相同范围说明，同时列出排除和拆分依据。 */
export function mrText(x: MRCandidate) {
  return [
    x.repo + " " + x.code,
    x.account || "身份待核实",
    x.host,
    x.branch || "分支未知",
    x.sha || "提交未知",
    x.decision,
    x.reason,
  ]
    .filter(Boolean)
    .join(" · ");
}
