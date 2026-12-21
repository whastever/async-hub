import {
  exchange,
  expectedResult,
  requirementGaps,
  mrText,
  mrGaps,
  subjectLabel,
  differences,
  nodeGuides,
} from "../../../packages/protocol/src";
import {
  redact,
  stepOf,
  type FlowNode,
  type FlowPlan,
  type FlowRun,
  type Finding,
  type Outcome,
  type Proof,
  type Grade,
  type Conclusion,
  type Subject,
} from "../../../packages/protocol/src";
/** 明确不符合优先于待核实，未收到必需证据不会默认通过。 */
export function decide(
  failures: string[],
  gaps: string[],
  warnings: string[] = [],
): Outcome {
  return {
    grade: failures.length ? "不通过" : gaps.length ? "待验证" : "通过",
    why: [...new Set([...failures, ...gaps])],
    warnings: [...new Set(warnings)],
  };
}
/** 单项验证只根据结构化原始证据重算，文字中的“通过”没有授权或放行含义。 */
export function assess(plan: FlowPlan, node: FlowNode, p: Proof): Outcome {
  const failures: string[] = [],
    gaps: string[] = [],
    warnings: string[] = [];
  const s = plan.subjects.find((x) => x.id === node.subject);
  /** 分别记录缺少证据和明确不一致。 */
  const compare = (
    actual: string | undefined,
    expected: string,
    key: string,
  ) => {
    if (!actual?.trim() || !expected.trim()) gaps.push(key + "缺少证据");
    else if (actual.trim() !== expected.trim())
      failures.push(key + "不符，预期 " + expected + "，实际 " + actual);
  };
  if (!p.citation.trim()) gaps.push("缺少证据出处");
  switch (node.kind) {
    case "审核":
      if (!s) {
        gaps.push("没有仓库");
        break;
      }
      if (!p.version) gaps.push("未取得审核版本");
      else if (plan.free) compare(p.version, s.sha, "审核提交");
      compare(p.branch, s.branch, "目标分支");
      if (p.approved === false) failures.push("审核未批准或仍为草稿");
      else if (p.approved !== true) gaps.push("无法核实审核状态");
      if (p.open && p.open > 0)
        (plan.requireDiscussion ? failures : warnings).push(
          "仍有 " + p.open + " 个未解决讨论",
        );
      if (p.open === undefined && plan.requireDiscussion)
        gaps.push("讨论未完整读取");
      break;
    case "构建":
      if (!s) {
        gaps.push("没有仓库");
        break;
      }
      compare(p.job, s.job, "Job");
      compare(p.environment, s.environment, "构建环境");
      if (!p.number || !/^[1-9]\d*$/.test(p.number))
        gaps.push("缺少有效构建号");
      if (!p.version) gaps.push("构建提交未知");
      else if (plan.free) compare(p.version, s.mergeSha || s.sha, "构建提交");
      if (["失败", "已终止", "不稳定", "未构建"].includes(p.status ?? ""))
        failures.push("构建" + p.status);
      else if (p.status !== "成功") gaps.push("无法确认构建成功");
      break;
    case "缺陷":
      compare(p.product, plan.product, "产品");
      compare(p.story, plan.story, "需求");
      if (!p.complete) gaps.push("缺陷范围或分页不完整");
      if (!p.blockers || p.unknown) gaps.push("阻塞缺陷无法核实");
      if (p.blockers?.length)
        failures.push("阻塞缺陷 " + p.blockers.join("、"));
      if (p.pending?.length) warnings.push("仍需验证 " + p.pending.join("、"));
      break;
    case "单端检查": {
      const scope = plan.parity;
      if (!s || !scope) {
        gaps.push("缺少比对对象或场景");
        break;
      }
      compare(p.component, s.name, "目标端");
      compare(p.condition, scope.condition, "业务条件");
      compare(p.environment, s.environment, "环境");
      compare(p.version, s.sha, "测试版本");
      if (!p.submission?.trim()) gaps.push("尚未记录提交结果");
      if (!p.complete || !p.fields?.length)
        gaps.push("未确认字段齐全及实际提交");
      const keys = p.fields?.map((x) => x.name) ?? [];
      if (new Set(keys).size !== keys.length)
        gaps.push("字段重复，无法确认顺序");
      for (const name of scope.fields)
        if (!keys.includes(name)) gaps.push("未记录字段 " + name);
      if (JSON.stringify([p.fields, p.submission]).includes("已隐藏"))
        gaps.push("部分实际值已脱敏，不能据此推定相同");
      if (p.manual === "不通过") failures.push("本端实测失败");
      else if (p.manual !== "通过") gaps.push("本端实测结论待确认");
      break;
    }
    case "分析":
      gaps.push("模型输出待独立人工复核");
      break;
    case "补充验证":
      if (!p.facts.trim()) gaps.push("缺少实际验证记录");
      if (s) compare(p.version, s.sha, "验证版本");
      if (p.manual === "不通过") failures.push("人工验证未通过");
      else if (p.manual !== "通过") gaps.push("未提供明确人工结论");
      break;
  }
  return decide(failures, gaps, warnings);
}
/** 不因合并提交不同而误判。选择合并后构建时必须明确两条 SHA 及可回查依据。 */
export function compareVersions(
  subject: Subject,
  review?: Proof,
  build?: Proof,
) {
  const failures: string[] = [],
    gaps: string[] = [],
    warnings: string[] = [];
  const expected = subject.mergeSha || subject.sha,
    name = subjectLabel(subject) + " · ";
  if (!review?.version || !build?.version || !subject.sha)
    gaps.push(name + "缺少目标、审核或构建版本");
  if (review?.version && review.version !== subject.sha)
    failures.push(
      name +
        "审核版本 " +
        review.version +
        " 与目标 " +
        subject.sha +
        " 不一致",
    );
  if (build?.version && build.version !== expected)
    failures.push(
      name + "构建版本 " + build.version + " 与预期 " + expected + " 不一致",
    );
  if (
    !subject.mergeSha &&
    review?.version &&
    build?.version &&
    review.version !== build.version
  )
    failures.push(name + "审核版本与构建版本不同");
  if (subject.mergeSha) {
    if (!subject.mergeProof.trim()) gaps.push(name + "缺少合并提交对应依据");
    else warnings.push(name + "合并关系由本人提供，依据 " + subject.mergeProof);
  }
  return decide(failures, gaps, warnings);
}
/** 复核者重新检查必需产物、范围覆盖与仓库版本，汇合不会把未运行的分支当成成功。 */
export function combine(run: FlowRun, scopeChanges: string[] = []): Outcome {
  const failures: string[] = [],
    gaps: string[] = [],
    warnings: string[] = [],
    plan = run.plan;
  /** 必需项参与整体判定，参考项仅给出提示。 */
  const apply = (label: string, outcome: Outcome, required = true) => {
    if (outcome.grade !== "通过") {
      const target = required
        ? outcome.grade === "不通过"
          ? failures
          : gaps
        : warnings;
      target.push(label + " · " + (outcome.why.join("；") || outcome.grade));
    }
    warnings.push(...outcome.warnings.map((x) => label + " · " + x));
  };
  const groups = plan.alternatives ?? [];
  for (const group of groups) {
    const results = group.nodes.map((id) => {
      const s = stepOf(run, id),
        out = s.current,
        n = plan.nodes.find((x) => x.id === id)!;
      if (s.state !== "已完成" || !out?.proof) return "待验证";
      const raw = assess(plan, n, out.proof);
      return raw.grade !== "通过" ? raw.grade : out.grade;
    });
    if (!results.includes("通过"))
      (results.every((x) => x === "不通过") ? failures : gaps).push(
        "没有合格的等价证据 · " + group.reason,
      );
  }
  if (run.selected) gaps.push("仅试跑所选分支，不能代表整体验收");
  for (const node of plan.nodes) {
    if (["组合验收", "报告"].includes(node.kind)) continue;
    const needed =
      node.required && !groups.some((g) => g.nodes.includes(node.id));
    const step = stepOf(run, node.id),
      out = step.current;
    if (!out || step.state !== "已完成") {
      (needed ? gaps : warnings).push(
        node.name + " · " + (step.error || step.state),
      );
      continue;
    }
    if (out.proof && node.kind !== "分析") {
      const raw = assess(plan, node, out.proof);
      if (raw.grade !== "通过") {
        apply(node.name, raw, needed);
        continue;
      }
    }
    apply(node.name, out, needed);
  }
  if (plan.parity) {
    const [a, b] = plan.subjects;
    if (!a || !b || a.environment !== b.environment)
      gaps.push("缺少同一环境的两端结果");
    else {
      for (const diff of differences(plan, run.steps)) {
        const why =
          diff.field +
          " · " +
          diff.dimension +
          "不同，" +
          a.name +
          " " +
          diff.left +
          "，" +
          b.name +
          " " +
          diff.right +
          (diff.requirements?.length
            ? " · 关联要求 " + diff.requirements.join("、")
            : "");
        if (diff.basis) warnings.push(why + " · 已引用差异约定 " + diff.basis);
        else failures.push(why);
      }
    }
  } else if (!plan.free)
    for (const s of plan.subjects) {
      /** 按仓库和任务类别取得本次必需的版本证据。 */
      const find = (kind: FlowNode["kind"]) => {
        const node = plan.nodes.find(
          (n) =>
            n.subject ===
              (kind === "构建" && s.sharedBuild ? s.sharedBuild : s.id) &&
            n.kind === kind &&
            n.required,
        );
        if (!node) return;
        const step = stepOf(run, node.id);
        return step.state === "已完成" ? step.current?.proof : undefined;
      };
      apply("版本核对", compareVersions(s, find("审核"), find("构建")));
    }
  gaps.push(
    ...scopeChanges,
    ...mrGaps(plan).map((i) => i.reason),
    ...requirementGaps(plan).map((i) => i.reason),
  );
  for (const x of plan.exclusions ?? [])
    warnings.push("按确认范围排除 " + x.id + " · " + x.reason);
  for (const c of plan.criteria.filter((c) => c.required)) {
    const nodes = plan.nodes.filter(
      (n) => n.required && n.criteria.includes(c.id),
    );
    if (!nodes.length) gaps.push("未覆盖必需条件 " + c.title);
  }
  return decide(failures, gaps, warnings);
}
/** 形成可导出的验收记录，保留执行和业务结论之间的区别。 */
export function conclusion(
  run: FlowRun,
  now: number,
  scopeChanges: string[] = [],
): Conclusion {
  const result = combine(run, scopeChanges),
    plan = run.plan;
  const rows = run.steps.flatMap((x) => (x.current ? [x.current] : []));
  const lines = [
    "# " + plan.name + " · 计划 v" + plan.version,
    "目标　" + plan.goal,
    "范围　" + plan.scope,
    "交付物　" + plan.delivery,
    "检查结论　" + result.grade + (run.selected ? "（分支试跑）" : ""),
    ...result.why.map((x) => "- " + x),
    ...result.warnings.map((x) => "- 待关注　" + x),
    "",
    "## 验收依据",
    ...(plan.mrs ?? []).map((c) => "- MR · " + mrText(c)),
    ...(plan.seedTrace
      ? [
          "任务草稿 " + plan.seed + " · 修订 " + plan.seedTrace.revision,
          "原始约束　" + (plan.seedTrace.constraints || "未提供"),
          "处理说明　" + (plan.seedTrace.review || "无"),
          ...plan.seedTrace.items.map((r) => {
            const excluded = plan.exclusions?.find((x) => x.id === r.id);
            const node = plan.nodes.find((n) => n.id === "proof." + r.id);
            const fields = plan.criteria.find((c) => c.id === r.id)?.fields;
            return (
              "- " +
              r.id +
              " · " +
              (r.origin
                ? "原文第 " + r.origin + " 行"
                : "草稿第 " + r.line + " 行") +
              " · " +
              r.text +
              (fields?.length ? " · 关联字段 " + fields.join("、") : "") +
              " → " +
              (excluded
                ? "本版排除 · " + excluded.reason
                : (node?.name ?? "缺少验证"))
            );
          }),
        ]
      : []),
    ...(plan.parity
      ? [
          "业务条件　" + plan.parity.condition,
          "字段范围　" + plan.parity.fields.join("、"),
        ]
      : []),
    ...plan.subjects.map(
      (s) =>
        "- " +
        subjectLabel(s) +
        (s.sharedBuild
          ? " · 共享构建 " +
            (plan.subjects.find((x) => x.id === s.sharedBuild)?.mrLabel ??
              s.sharedBuild) +
            " · " +
            s.mergeSha +
            " · " +
            s.mergeProof
          : "") +
        " · " +
        s.sha +
        " · " +
        s.environment +
        (s.recipe ? " · 模板 " + s.recipe.id + " v" + s.recipe.version : ""),
    ),
    ...(plan.alternatives ?? []).map(
      (x) =>
        "- 任选其一 · " +
        x.reason +
        " · " +
        x.nodes
          .map((id) => plan.nodes.find((n) => n.id === id)?.name)
          .join(" / "),
    ),
    ...plan.criteria.map(
      (c) =>
        "- " +
        (c.required ? "必需" : "参考") +
        " · " +
        c.title +
        " → " +
        plan.nodes
          .filter((n) => n.criteria.includes(c.id))
          .map((n) => n.name)
          .join("、"),
    ),
  ];
  for (const n of plan.nodes.filter((x) => x.kind !== "报告")) {
    const step = stepOf(run, n.id),
      out = step.current;
    lines.push("", "### " + n.name, "预期　" + expectedResult(plan, n));
    if (n.deps.length)
      lines.push(
        "上游　" +
          n.deps
            .map((id) => plan.nodes.find((t) => t.id === id)?.name ?? id)
            .join("、"),
      );
    if (n.when)
      lines.push(
        "执行条件　" +
          (plan.nodes.find((t) => t.id === n.when!.from)?.name ?? n.when.from) +
          " 为" +
          n.when.grade,
      );
    const guides = nodeGuides(plan, n);
    if (guides.length)
      lines.push(
        "技能　" + guides.map((s) => s.name + " v" + s.version).join("、"),
      );
    if (n.recipe)
      lines.push(
        "子流程　" +
          n.recipe.id +
          " v" +
          n.recipe.version +
          " · " +
          n.recipe.slot,
      );
    if (n.transfers?.length)
      lines.push(
        "交接字段　" +
          n.transfers
            .map(
              (x) =>
                (plan.nodes.find((t) => t.id === x.from)?.name ?? x.from) +
                " → " +
                exchange[x.field][0] +
                " · " +
                x.type,
            )
            .join("、"),
      );
    if (!out) {
      lines.push("缺口　" + (step.error || step.state) + " · " + n.agent);
      continue;
    }
    lines.push(
      "实际　" + out.actual,
      "判断　" + out.grade + " " + out.why.join("。"),
      "证据　" +
        out.source +
        " · " +
        (out.proof?.citation || "本机规则") +
        " · " +
        new Date(out.time).toLocaleString("zh-CN"),
      "执行　" + out.actor + " · 复核 " + out.reviewer,
    );
  }
  lines.push(
    "",
    "## 下一步",
    ...(result.why.length
      ? result.why.map((x) => "- 补验或修正 " + x)
      : [
          plan.requireSignature
            ? "请本人核对本版报告并签收。"
            : "本次检查已完成。",
        ]),
    "仅据上述材料判断。未代替用户执行联调、提交构建、发布或通知。",
  );
  return {
    ...result,
    body: redact(lines.join("\n")),
    time: now,
    rows,
    states: run.steps.map(({ id, state, error }) => ({ id, state, error })),
    version: plan.version,
    partial: !!run.selected,
  };
}
/** 用结构化信息呈现实际结果，不在报告保存原始响应或日志。 */
export function describeProof(p: Proof) {
  return (
    [
      p.facts,
      p.component,
      p.condition,
      p.fields
        ?.map(
          (x, i) =>
            i +
            1 +
            " " +
            x.name +
            " " +
            (x.visible ? "显示" : "隐藏") +
            " " +
            (x.required ? "必填" : "选填") +
            " 默认 " +
            JSON.stringify(x.initial),
        )
        .join("、"),
      p.submission && "提交结果 " + p.submission,
      p.version && "提交 " + p.version,
      p.branch && "目标 " + p.branch,
      p.approved === undefined ? "" : p.approved ? "已批准" : "未批准",
      p.open != null ? "未解决 " + p.open + " 项" : "",
      p.job,
      p.number && "#" + p.number,
      p.environment,
      p.status,
      p.product && "产品 " + p.product,
      p.story && "需求 " + p.story,
      p.complete ? "范围完整" : "",
      p.blockers && "阻塞 " + (p.blockers.join("、") || "未发现"),
      p.pending?.length ? "待验证 " + p.pending.join("、") : "",
    ]
      .filter(Boolean)
      .join(" · ") || "没有实际内容"
  );
}
/** 复核不能把明确失败或缺证的程序结论改成通过。模型意见仅由独立人工决定是否采纳。 */
export function reviewed(
  prior: Finding,
  node: FlowNode,
  decision: Grade,
  reviewer: string,
  reason: string,
  time: number,
): Finding {
  const grade =
    prior.grade === "不通过" || (decision === "通过" && node.kind !== "分析")
      ? prior.grade
      : decision;
  return {
    ...prior,
    grade,
    why: [...(node.kind === "分析" ? [] : prior.why), reason],
    reviewer,
    time,
  };
}
