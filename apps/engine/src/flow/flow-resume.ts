import {
  nodeGuides,
  lastCheck,
  readHandoff,
  rerunImpact,
  skippedBy,
  stepOf,
  type FlowNode,
  type FlowRun,
  type FlowResume,
  type ResumeRow,
  type SavedPlan,
  type DeliveryItem,
  Problem,
} from "@orbit/protocol";
import { stamp, permission } from "./flow-read";
import { inputChange, scopedChanges } from "./reuse";
import type { Store } from "../store";

type Context = {
  db: Store;
  run: FlowRun;
  now: number;
  latest: SavedPlan;
  delivery?: DeliveryItem[];
  scopeError?: string;
  drift: string[];
  frozen: boolean;
};

/** 只读本机证据和当前权限。新版计划仅作对照，不替换冻结节点、不接纳迟到结果，也不产生调用。 */
export function flowResume({
  db,
  run,
  now,
  latest,
  delivery,
  scopeError,
  drift,
  frozen,
}: Context): FlowResume {
  const { plan } = run;
  const blockers = new Set<string>(),
    notes: string[] = [];
  const changes = new Map<string, string>(),
    pending = new Set<string>(),
    bindings: string[] = [];
  if (run.phase !== "已暂停" || run.archived)
    blockers.add("当前运行未暂停或已归档");
  if (frozen) blockers.add("父任务已冻结，请先核对需求任务");
  if (scopeError) blockers.add(scopeError);
  if (run.deadline <= now) blockers.add("运行已到期，请重新规划");
  if (drift.length) blockers.add("需求清单有变化，请核对后重新规划");
  if (latest.version !== plan.version)
    notes.push(
      "已另存计划 v" +
        latest.version +
        "。继续仍执行 v" +
        plan.version +
        "，采用新输入需重新规划和授权。",
    );
  const active = plan.nodes.filter(
    (n) => !run.selected || run.selected.includes(n.id),
  );
  for (const n of active) {
    const s = stepOf(run, n.id),
      g = s.grant;
    if (s.outstanding || s.state === "执行中") pending.add(s.id);
    if (skippedBy(s) === "试跑范围外") continue;
    const newer = latest.nodes.find((x) => x.id === n.id);
    const changed = !newer
      ? "新版已移除此节点"
      : inputChange(plan, n, latest, newer);
    if (changed) changes.set(s.id, "新版 · " + changed);
    const reason =
      scopeError ?? scopedChanges(run.delivery, delivery, plan, n)[0];
    if (reason) {
      changes.set(s.id, reason);
      blockers.add("执行范围变化，请重新规划");
    }
    if (s.state === "已失效") {
      changes.set(s.id, s.error || "原证据已失效");
      blockers.add("请先处置已失效节点");
    }
    if (s.state === "已跳过") continue;
    if (!g) {
      if (s.current || s.state !== "待授权") changes.set(s.id, "缺少本次授权");
      continue;
    }
    const isManual = g.binding === "manual";
    let invalid: string | undefined;
    try {
      const a = permission(db, plan, n);
      bindings.push(a.binding);
      if (g.node !== s.id || g.run !== run.id || g.expires <= now)
        invalid = "原授权不属于本次运行或已过期";
      else if (!isManual && (a.row.error || g.binding !== a.binding))
        invalid = a.row.error || "账号、工具或读取权限变化";
      else if (
        isManual &&
        (g.tool !== "人工举证" ||
          nodeGuides(plan, n).some((ref) => db.record("disabledSkill", ref.id)))
      )
        invalid = "人工接管或技能授权失效";
    } catch (e) {
      invalid = e instanceof Problem ? e.message : "无法核对原授权";
    }
    if (invalid) {
      changes.set(n.id, invalid);
      blockers.add("请核对失效授权或重新规划");
    }
    const check = lastCheck(run, n.id);
    if (check && check.status !== "一致")
      changes.set(n.id, "签收复查 · " + check.status);
    if (s.reuseUntil !== undefined && s.reuseUntil <= now) {
      changes.set(n.id, "复用证据已超期");
      blockers.add("请重新检查过期证据");
    }
    if (
      s.state === "已完成" &&
      (!s.current ||
        s.current.id !== s.id ||
        (!s.reused && s.current.version !== plan.version) ||
        (!s.current.proof && n.tool !== "本机规则"))
    ) {
      changes.set(n.id, "原产物缺失或与冻结版本不一致");
      blockers.add("请重新核对不完整的产物");
    }
    if (s.received?.length || (s.current && n.transfers?.length)) {
      const handoff = readHandoff(run, n);
      if (
        handoff.error ||
        stamp(handoff.received) !== stamp(s.received ?? [])
      ) {
        changes.set(n.id, handoff.error ?? "上游交接字段已变化");
        blockers.add("请重查输入变化的节点");
      }
    }
  }
  if (pending.size) blockers.add("先核对外部回执，再决定重跑或人工接管");
  const affected = new Set(rerunImpact(run, [...changes.keys()]));
  const waiting = new Set(rerunImpact(run, [...pending]));
  /** 先报告未知回执，再报告输入变化。仅沿依赖边传播，不能要求无关的完成分支重做。 */
  function row(n: FlowNode): ResumeRow {
    const s = stepOf(run, n.id),
      current = s.current;
    const base = {
      node: n.id,
      title: n.name,
      attempts: s.attempts.length + (s.state === "执行中" ? 1 : 0),
      evidence: current
        ? "v" + current.version + " · " + current.source + " · " + current.grade
        : undefined,
    };
    const changed =
      changes.get(n.id) ??
      (affected.has(n.id) ? "上游版本或输入变化" : undefined);
    if (pending.has(n.id)) {
      const thread = s.outstanding?.thread ?? s.thread;
      return {
        ...base,
        state: "核对回执",
        thread,
        reason: [s.error || "外部动作结果未知", changed]
          .filter(Boolean)
          .join(" · "),
        next:
          (thread ? "查看模型会话，" : "核实原服务，") +
          "确认后局部重跑或人工接管",
      };
    }
    if (changed)
      return {
        ...base,
        state: "需复核",
        reason: changed,
        next: changed.startsWith("新版")
          ? "核对版本，使用新版请重新规划"
          : "核对原证据、授权和上游",
      };
    if (s.state === "已跳过")
      return {
        ...base,
        state: "已跳过",
        reason: skippedBy(s) || "原计划跳过",
        next: "保留原路径",
      };
    if (waiting.has(n.id))
      return {
        ...base,
        state: "等待前置",
        reason: "上游回执待核实",
        next: "先核对上游，无需重复派发",
      };
    if (s.state === "已完成" && current) {
      if (current.grade === "待验证" || current.adoption === "需补证")
        return {
          ...base,
          state: "需复核",
          reason: "上次结论仍需补证",
          next: "查看原证据或局部重查",
        };
      return {
        ...base,
        state: "可沿用",
        reason: s.reused ? "原复用期内的证据" : "本次检查已完成，保留原判断",
        next: "无需重跑",
      };
    }
    if (s.state === "受阻")
      return {
        ...base,
        state: "需复核",
        reason: s.error || "上次检查受阻",
        next: "检查失败原因再决定是否重跑",
      };
    if (s.state === "待复核")
      return {
        ...base,
        state: "待本人",
        reason: "已有未采纳产物",
        next: "继续后独立复核",
      };
    if (s.state === "待授权" || !s.grant)
      return {
        ...base,
        state: "待本人",
        reason: "没有本次执行许可",
        next: "按需补充授权",
      };
    if (n.tool !== "本机规则" && s.attempts.length >= plan.limits.attempts)
      return {
        ...base,
        state: "需复核",
        reason: "尝试次数已耗尽",
        next: "核对预算并重新规划",
      };
    if (
      n.deps.some((id) => !["已完成", "已跳过"].includes(stepOf(run, id).state))
    )
      return {
        ...base,
        state: "等待前置",
        reason: "依赖尚未满足",
        next: "等待上游",
      };
    if (s.grant.tool === "模型") {
      if (run.calls >= plan.limits.calls || plan.limits.cost !== undefined)
        return {
          ...base,
          state: "需复核",
          reason: "当前预算不能再次请求模型",
          next: "改为人工或重新规划",
        };
      return {
        ...base,
        state: "待本人",
        reason: "模型请求尚未发出",
        next: "继续后重新预览并逐次确认",
      };
    }
    if (s.grant.tool === "人工举证")
      return {
        ...base,
        state: "待本人",
        reason: "等待人工材料",
        next: "继续后提交证据",
      };
    return {
      ...base,
      state: "可继续",
      reason: "前置满足，原授权有效",
      next: "按原运行检查 · " + s.grant.tool,
    };
  }
  const result = {
    id: run.id,
    version: plan.version,
    latest: latest.version,
    blockers: [...blockers],
    notes,
    rows: active.map(row),
  };
  return {
    ...result,
    fingerprint: stamp([result, run, latest, bindings, drift, delivery]),
  };
}
