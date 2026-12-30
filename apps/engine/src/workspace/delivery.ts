import {
  type DeliveryItem,
  type DeliveryView,
  type Repository,
  type FlowRun,
  type Workspace,
  type FlowPlan,
  Problem,
  subjectLabel,
  sourceMR,
  runSummary,
  mrDrift,
  candidates,
  redact,
} from "@orbit/protocol";
import type { Store } from "../store";
import { editionItems, deliveryEdition } from "./delivery-edition";
import { coverageGaps } from "./delivery-summary";
import { stamp } from "../flow/flow-read";

/** 关联身份在清单外仍可区分来源，无法识别时明确展示未知。 */
function missingMember(id: string): DeliveryItem {
  let kind: DeliveryItem["kind"] = "关联项",
    key = "旧记录";
  try {
    const value = JSON.parse(id);
    if (Array.isArray(value)) {
      kind = value[0] === 0 ? "MR" : value[0] === 1 ? "Bug" : "关联项";
      key = String(value[3] ?? key);
    }
  } catch {
    /* 只保留本机关联，不解析为外部地址。 */
  }
  return {
    kind,
    id,
    title: key,
    detail: "不在当前清单，无法判断是否已关闭",
    unknown: true,
    version: "",
  };
}
/** 以工作区当前绑定为准。读取已同步资料，不拉仓库、不请求服务，不按名称认定覆盖。 */
export function deliveryItems(db: Store, space: Workspace) {
  const result: DeliveryItem[] = [];
  const members = new Map(db.checklist().map((x) => [x.identity, x]));
  const tasks = new Map(db.tasks().map((t) => [t.id, t]));
  for (const id of new Set(space.members)) {
    const x = members.get(id);
    if (!x) {
      result.push(missingMember(id));
      continue;
    }
    // 清单字段取自排序后的第一份快照，其他监控的旧成功记录不能证明当前这行已刷新。
    const origin = tasks.get(x.task);
    const stale = !!origin?.error || !origin?.last;
    result.push({
      kind: x.s ? "Bug" : "MR",
      id,
      title: x.repo + " " + x.code,
      detail: [
        x.status,
        x.draft ? "草稿" : "",
        x.s ? x.priority : x.to,
        x.s ? x.who : x.sha,
        x.s && x.status === "已解决" ? "待验证" : "",
        stale ? "来源失败或未同步" : "",
      ]
        .filter(Boolean)
        .join(" · "),
      pending: x.s === 1 && x.status === "已解决",
      unknown: stale || (!x.s && (!x.sha || !x.to)),
      version: stamp([
        x.sha,
        x.draft,
        x.to,
        x.status,
        x.account,
        x.s ? x.activations : undefined,
        x.s ? x.who : undefined,
        x.priority,
        x.productId,
        x.story,
      ]),
    });
  }
  for (const id of new Set(space.roots)) {
    const r = db.record<Repository>("repo", id);
    result.push({
      kind: "仓库",
      id,
      title: r?.name ?? "仓库已解除",
      detail:
        r && !r.error
          ? [
              r.branch,
              r.sha || "提交未知",
              "工作区变化 " + r.files.length + " 项",
            ].join(" · ")
          : "关联不存在或刷新失败",
      version: r
        ? stamp([
            r.branch,
            r.sha,
            r.files.slice().sort(),
            r.submodules.slice().sort(),
          ])
        : "",
      unknown: !r?.sha || !!r.error,
    });
  }
  const presets = new Map(db.buildPresets().map((p) => [p.id, p]));
  for (const id of new Set(space.presets)) {
    const p = presets.get(id);
    result.push({
      kind: "预设",
      id,
      title: p?.name ?? "预设已解除",
      detail: p?.job.join("/") ?? "无法核实构建目标",
      version: p ? stamp([p.authId, p.job, p.user]) : "",
      unknown: !p,
    });
  }
  const builds = new Set([
    ...space.runs,
    ...db.latestBuilds(space.presets).map((x) => x.id),
  ]);
  for (const id of builds) {
    const b = db.build(id);
    result.push({
      kind: "构建",
      id,
      title: b ? b.job.join("/") + " #" + (b.number ?? "未知") : "构建已移除",
      detail: b
        ? [
            b.environment || "环境未知",
            b.status,
            space.runs.includes(id) ? "指定构建" : "预设最近一次",
          ].join(" · ")
        : "缺少构建记录",
      unknown:
        !b?.number ||
        !b.environment ||
        !["成功", "失败", "不稳定"].includes(b.status),
      version: b
        ? stamp([b.authId, b.job, b.user, b.number, b.status, b.environment])
        : "",
    });
  }
  result.push(...editionItems(db, space));
  return result.map((x) => ({
    ...x,
    title: redact(x.title),
    detail: redact(x.detail),
  }));
}
/** 自由任务与双端检查另有覆盖定义，不能代替正式提测的范围。 */
export function scopeItems(db: Store, plan: FlowPlan) {
  if (!plan.space || plan.free || plan.parity) return;
  const space = db.record<Workspace>("workspace", plan.space);
  if (!space) throw new Problem("需求已移除");
  return deliveryItems(db, space);
}
/** 变化按类型和稳定来源逐项报告。新增事项需要本人选取，不重写历史判断。 */
export function scopeChanges(
  before: DeliveryItem[] | undefined,
  after: DeliveryItem[] | undefined,
) {
  if (!after) return [];
  if (!before) return ["历史版本没有完整的交付范围快照，需重新核对"];
  const key = (x: DeliveryItem) => x.kind + " " + x.id;
  const seen = new Map(before.map((x) => [key(x), x])),
    out: string[] = [];
  for (const item of after) {
    const old = seen.get(key(item)),
      title = item.kind + " " + item.title;
    if (!old) out.push(title + " 尚未纳入");
    else if (
      old.version !== item.version ||
      old.detail !== item.detail ||
      old.title !== item.title ||
      !!old.unknown !== !!item.unknown
    )
      out.push(title + " 已变化 · " + old.detail + " → " + item.detail);
    seen.delete(key(item));
  }
  for (const x of seen.values())
    out.push(x.kind + " " + x.title + " 已解除关联");
  return out;
}

/** 交付卡片并列最新正式提测和最近签收。指定历史只读详情，不将其自动设为当前结论。 */
export function deliveryView(
  db: Store,
  space: Workspace,
  id?: string,
): DeliveryView {
  const items = deliveryItems(db, space);
  const edition = db.record<number>("deliveryVersion", space.id);
  const last = db.summaries.release(space.id),
    signed = db.summaries.release(space.id, true);
  const reports: DeliveryView["reports"] = [];
  let run: FlowRun | undefined;
  for (const key of new Set([last?.id, signed?.id, id])) {
    if (!key) continue;
    const r = db.record<FlowRun>("flow", key);
    if (
      !r ||
      r.plan.space !== space.id ||
      r.plan.free ||
      r.plan.parity ||
      r.trial ||
      r.selected
    ) {
      if (id === key) throw new Problem("不是本需求的正式提测记录");
      continue;
    }
    if (id === key || (!id && !run)) run = r;
    reports.push({
      id: key,
      name: r.plan.name,
      time: r.report?.time ?? r.updated,
      grade: r.report?.grade,
      version: r.plan.version,
      accepted: r.signed?.exceptions.length,
      signed: r.signed?.time,
      phase: r.phase,
    });
  }
  if (!run)
    return {
      items,
      edition,
      reports,
      changes: [],
      targets: [],
      current: false,
      next: "还没有正式提测，先核对目标和缺口",
    };
  const plan = run.plan;
  const fixed=edition && deliveryEdition(db,space.id,edition);
  const changes = [
    ...new Set([
      ...mrDrift(plan, candidates(space, db.checklist())),
      ...scopeChanges(run.delivery, items),
      ...(fixed && run.report ? coverageGaps(db,space,fixed,run):[]),
      ...(plan.spaceAuth !== space.authId ||
      plan.story !== space.number ||
      plan.product !== space.product
        ? ["需求账号、编号或产品变更"]
        : []),
      ...(run.stale ? [run.stale] : []),
    ]),
  ];
  const current =
    !!run.report &&
    !run.archived &&
    !run.report.partial &&
    !changes.length &&
    !items.some((x) => x.unknown) &&
    run.phase === "已结束" &&
    !!(run.signed || (!plan.requireSignature && run.report.grade === "通过"));
  const targets = plan.subjects.map((s) => {
    /** 审核只认本条 MR，构建按计划里明确的共享关系定位。 */
    const step = (kind: "审核" | "构建", subject: string) => {
      const n = plan.nodes.find(
        (n) => n.kind === kind && n.required && n.subject === subject,
      );
      return run.steps.find((x) => x.id === n?.id);
    };
    const r = step("审核", s.id),
      b = step("构建", s.sharedBuild || s.id);
    const proof = b?.current?.proof;
    return {
      id: s.id,
      name: subjectLabel(s),
      reviewId: r?.id,
      buildId: b?.id,
      review:
        (r?.current?.grade ?? r?.state ?? "缺少节点") +
        " · " +
        (r?.current?.proof?.version ?? "提交未知"),
      build: [
        b?.current?.grade ?? b?.state ?? "缺少节点",
        proof?.job ?? s.job,
        proof?.number ? "#" + proof.number : "编号未知",
        proof?.environment ?? s.environment,
        s.sharedBuild
          ? "共用 " + (sourceMR(plan, s.sharedBuild)?.code ?? "合并构建")
          : "",
      ]
        .filter(Boolean)
        .join(" · "),
      expected: s.mergeSha || s.sha,
      actual: proof?.version || "未知",
    };
  });
  const action = runSummary(run).action;
  const next = changes.length
    ? "先重新核对变化范围，再规划补验"
    : items.some((x) => x.unknown)
      ? "补齐未知来源后再判断覆盖"
      : action
        ? [action.title, action.reason].join(" · ")
        : items.some((x) => x.pending)
          ? "仍有待验证缺陷，请核对修复结果"
          : undefined;
  return { items, edition, reports, changes, current, targets, next, compared: run.id };
}
