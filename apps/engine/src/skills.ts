import {
  Problem,
  builtinSkills,
  resolveSkills,
  latestSkills,
  skillKey,
  skillSpec,
  refOf,
  redact,
  type FlowSkill,
  type SkillSpec,
  nodeGuides,
  type FlowNode,
  type SavedPlan,
  type FlowPlan,
  type FlowRun,
  type SkillUsage,
} from "../../../packages/protocol/src";
import type { Store } from "./store";

/** 新增技能版本仅写入本机说明库，不接收运行脚本与外部服务权限。 */
export class SkillLibrary {
  /** 复用引擎已有记录事务，按需读取旧版以支持历史回放。 */
  constructor(
    private db: Store,
    private refresh: () => void,
  ) {}
  /** 同一技能的所有历史版本共享停用状态。 */
  list(): FlowSkill[] {
    const disabled = new Set(
      this.db.records<{ id: string }>("disabledSkill").map((x) => x.id),
    );
    return [...builtinSkills, ...this.db.records<FlowSkill>("skill")].map(
      (s) => (disabled.has(s.id) ? { ...s, disabled: true } : s),
    );
  }
  /** 只存版本引用可达的说明，草稿允许缺少的挂载在预览前补齐。 */
  snapshot(plan: FlowPlan) {
    const selected = new Map<string, FlowSkill>();
    if (!plan.nodes.some((n) => n.skills?.length)) return [];
    const book = this.list();
    for (const n of plan.nodes)
      if (n.skills?.length) {
        const { items } = resolveSkills(book, n.skills);
        for (const s of items)
          selected.set(
            skillKey(s),
            skillSpec.parse({
              id: s.id,
              version: s.version,
              name: s.name,
              description: s.description,
              instructions: s.instructions,
              tools: s.tools,
              needs: s.needs,
            }),
          );
      }
    return [...selected.values()];
  }
  /** 人工接管不需要原服务的凭据，但仍须尊重计划里已停用的技能。 */
  ensureEnabled(plan: SavedPlan, node: FlowNode) {
    const blocked = nodeGuides(plan, node).find((s) =>
      this.db.record("disabledSkill", s.id),
    );
    if (blocked)
      throw new Problem(blocked.name + " 已停用，请更新技能或重新规划");
  }
  /** 旧窗口不能覆盖新说明。前置技能必须同时适用于声明的执行方式。 */
  save(data: SkillSpec) {
    if (data.id.startsWith("pkg.")) throw new Problem("请在能力中心另存副本");
    const list = this.list(),
      old = latestSkills(list).find((x) => x.id === data.id);
    if ((old?.version ?? 0) !== data.version)
      throw new Problem("技能版本已变更，请重新打开");
    if (old?.disabled) throw new Problem("请先启用技能");
    if (
      [data.name, data.description, data.instructions].some(
        (x) => redact(x) !== x,
      )
    )
      throw new Problem("技能中疑似包含凭据，请先去除相关内容");
    if (new Set(data.tools).size !== data.tools.length)
      throw new Problem("适用工具重复");
    const next = skillSpec.parse({ ...data, version: data.version + 1 });
    for (const tool of next.tools) {
      const { errors } = resolveSkills([...list, next], [refOf(next)], tool);
      if (errors.length) throw new Problem(errors.join("，"));
    }
    this.db.putRecord("skill", skillKey(next), next);
    this.refresh();
    return next;
  }
  /** 停用只影响后续派发与授权。已存说明和历史报告仍可查阅。 */
  toggle(id: string, disabled: boolean) {
    if (!this.list().some((x) => x.id === id)) throw new Problem("找不到技能");
    this.db.putRecord(
      "capEpoch",
      id,
      (this.db.record<number>("capEpoch", id) ?? 0) + 1,
    );
    if (disabled) this.db.putRecord("disabledSkill", id, { id });
    else this.db.dropRecord("disabledSkill", id);
    this.refresh();
  }
}
/** 实际执行与完整技能版本一起留存，人工接管、试跑和复用不归功于原角色。 */
export function nodeUsage(
  run: FlowRun,
  s: FlowRun["steps"][number],
  returnedAt?: number,
): SkillUsage | undefined {
  const n = run.plan.nodes.find((x) => x.id === s.id),
    current = s.current;
  const failure =
    s.state === "受阻" &&
    !!s.attempts.length &&
    s.start !== undefined &&
    !current;
  if (
    !n ||
    run.selected ||
    run.trial ||
    s.reused ||
    !s.grant ||
    s.grant.binding === "manual" ||
    (!failure &&
      (!current || (returnedAt === undefined && s.state !== "已完成")))
  )
    return;
  const row: SkillUsage = {
    run: run.id,
    node: n.id,
    title: redact(n.name),
    skills: n.skills?.map(refOf),
    agent: n.agent,
    kind: n.kind,
    tool: n.tool,
    state: s.state,
    grade: current?.grade,
  };
  if (!run.feedback) return row;
  return {
    ...row,
    revision: run.plan.agents.find((a) => a.id === n.agent)?.revision ?? 1,
    at: returnedAt ?? current?.time ?? s.attempts.at(-1)?.time,
    attempt: s.epoch,
    resolved: nodeGuides(run.plan, n).map(refOf),
    review: returnedAt !== undefined ? "退回" : current?.adoption,
    outcome:
      returnedAt !== undefined
        ? "已退回"
        : failure
          ? "工具失败"
          : current?.grade === "待验证"
            ? "材料缺失"
            : current?.grade === "不通过"
              ? "业务阻塞"
              : "业务通过",
  };
}
/** 一次尝试只占一条。补验产生新样本，取消整次执行时移除该次反馈。 */
export function skillUsage(run: FlowRun): SkillUsage[] {
  if (run.phase === "已取消" || run.selected || run.trial) return [];
  const rows = run.steps.flatMap((s) => nodeUsage(run, s) ?? []);
  return [...rows, ...(run.feedback ?? [])].sort(
    (a, b) => (b.at ?? 0) - (a.at ?? 0),
  );
}
