import {
  Problem,
  agentConfig,
  builtinSkills,
  type FlowSkill,
  agentSkillIssues,
  editable,
  flowPlan,
  inspectPlan,
  latestSkills,
  refOf,
  resolveSkills,
  skillKey,
  type AgentConfig,
  type SavedPlan,
  type FlowRequest,
  type SkillImpact,
  type SkillRef,
  type Recipe,
  type UpgradeItem,
} from "@orbit/protocol";
import { stamp } from "../flow/flow-read";
import type { Store } from "../store";
import type { SkillLibrary } from "./skills";

/** 计划内容及最新版本指针由调用方放在同一事务，普通保存与批量升级共用此处。 */
export function storePlan(db: Store, saved: SavedPlan) {
  const { id, version, name, goal, space, updated } = saved;
  db.putRecord("plan", id + ":" + version, saved);
  db.putRecord("planSummary", id, { id, version, name, goal, space, updated });
}
/** 保存前保留旧版角色，避免新挂载改变原运行和统计的身份。 */
export function storeAgent(
  db: Store,
  prior: AgentConfig | undefined,
  agent: AgentConfig,
) {
  if (prior)
    db.putRecord("agentHistory", prior.id + ":" + (prior.revision ?? 1), prior);
  db.putRecord("agent", agent.id, {
    ...agent,
    revision: prior ? (prior.revision ?? 1) + 1 : 1,
  });
}
type Inputs = {
  db: Store;
  skills: SkillLibrary;
  roles: AgentConfig[];
  recipes: Recipe[];
  check: (p: SavedPlan) => void;
};
/** 只允许替换选定的直接版本。引用旧版的父技能、模板与历史快照必须保留原说明。 */
export function skillImpact(input: Inputs, source: SkillRef) {
  const { db, skills, roles, recipes } = input,
    book = skills.list(),
    old = book.find((x) => skillKey(x) === skillKey(source)),
    target = latestSkills(book).find((x) => x.id === source.id);
  if (!old || !target) throw new Problem("技能版本已移除");
  /** 工具适用性取所有前置版本的交集。新版本不能替角色或节点增加任何授权。 */
  function scope(skill: FlowSkill) {
    const resolved = resolveSkills(book, [refOf(skill)]);
    const tools = skill.tools.filter((t) =>
      resolved.items.every((s) => s.tools.includes(t)),
    );
    const dependencies = resolved.items
      .filter((s) => s.id !== skill.id)
      .map((s) => s.name + " · " + skillKey(s));
    return {
      ...resolved,
      tools,
      dependencies,
      label:
        (builtinSkills.some((b) => skillKey(b) === skillKey(skill))
          ? "内置"
          : "本机") +
        " · " +
        skill.name +
        " · " +
        skillKey(skill),
    };
  }
  const before = scope(old),
    after = scope(target);
  if (!after.tools.length && !after.errors.length)
    after.errors.push("与前置技能没有共同适用的工具");
  const result: SkillImpact = {
    comparison: {
      before: before.label,
      after: after.label,
      textChanged:
        old.instructions !== target.instructions ||
        old.description !== target.description,
      added: after.tools.filter((t) => !before.tools.includes(t)),
      removed: before.tools.filter((t) => !after.tools.includes(t)),
      dependencies: after.dependencies,
      addedNeeds: after.dependencies.filter(
        (t) => !before.dependencies.includes(t),
      ),
      removedNeeds: before.dependencies.filter(
        (t) => !after.dependencies.includes(t),
      ),
      errors: after.errors,
    },
    source: refOf(source),
    target: refOf(target),
    roles: [],
    plans: [],
    mentions: [],
    fingerprint: "",
  };
  const changes = new Map<string, AgentConfig>(),
    plans = new Map<string, SavedPlan>();
  const match = (s: SkillRef) => skillKey(s) === skillKey(source);
  const upgrade = (refs: SkillRef[] | undefined) =>
    refs?.map((x) => (match(x) ? refOf(target) : x));
  const invalid = target.disabled
    ? "技能已停用"
    : match(target)
      ? "已是最新版"
      : after.errors[0];
  /** 反向沿精确编号查到源版本，逐条标明该来源直接或间接使用的路径。 */
  function paths(roots: SkillRef[] = []) {
    const seen = new Set<string>(),
      found: string[] = [];
    /** 同一共享前置只展开一次，防止损坏的循环引用阻塞管理界面。 */
    function visit(x: SkillRef, before: string[]) {
      const s = book.find((a) => skillKey(a) === skillKey(x));
      const line = [...before, (s?.name ?? x.id) + " v" + x.version];
      if (match(x)) {
        found.push(line.join(" → "));
        return;
      }
      if (!s || seen.has(skillKey(x)) || before.length >= 64) return;
      seen.add(skillKey(x));
      for (const dep of s.needs) visit(dep, line);
    }
    for (const x of roots) visit(x, []);
    return found;
  }
  for (const s of book)
    if (!match(s))
      for (const row of paths([s])) result.mentions.push("上级技能 · " + row);
  for (const r of recipes)
    for (const step of r.steps)
      for (const row of paths(step.skills))
        result.mentions.push(
          "子流程 · " + r.title + " v" + r.version + " · " + row,
        );
  for (const a of roles) {
    const used = paths(a.skills);
    if (!used.length) continue;
    const mapped = {
      ...a,
      skills: upgrade(a.skills),
      revision: (a.revision ?? 1) + 1,
    };
    const error =
      invalid ??
      (!a.skills?.some(match)
        ? "由前置依赖带入，请先升级上级技能"
        : agentSkillIssues(mapped, book)[0]);
    result.roles.push({
      id: a.id,
      title: a.name,
      version: a.revision ?? 1,
      paths: used,
      error,
      requires: [],
    });
    if (!error) changes.set(a.id, mapped);
  }
  for (const p of db.summaries.usingSkill(source)) {
    const lines = p.nodes.flatMap((n) =>
      paths(n.skills).map((row) => n.name + " · " + row),
    );
    const direct = p.nodes.filter((n) => n.skills?.some(match));
    const item: UpgradeItem = {
      id: p.id,
      title: p.name,
      version: p.version,
      paths: lines.length ? lines : ["历史说明快照"],
      requires: [],
      error: invalid,
    };
    result.plans.push(item);
    if (invalid) continue;
    try {
      if (!direct.length) throw new Problem("由前置依赖带入，请先升级上级技能");
      if (direct.some((n) => n.recipe))
        throw new Problem("节点来自子流程，请先核对子流程版本");
      const agents = p.agents.map((a) => {
        if (!direct.some((n) => n.agent === a.id)) return a;
        const next = changes.get(a.id) ?? roles.find((x) => x.id === a.id);
        if (!next?.skills?.some((x) => skillKey(x) === skillKey(target)))
          throw new Problem(a.name + " 尚未兼容目标技能，请检查角色挂载");
        // 防止将其他角色修改（尤其工具、接收模型）顺带写入选中的计划。
        const expected = agentConfig.parse({
          ...a,
          revision: next.revision,
          skills: upgrade(a.skills),
        });
        if (stamp(expected) !== stamp(agentConfig.parse(next)))
          throw new Problem(a.name + " 的配置已另行修改，请在画布中重新核对");
        if (changes.has(a.id)) item.requires.push(a.id);
        return next;
      });
      const draft = flowPlan.parse({
        ...editable(p),
        nodes: p.nodes.map((n) =>
          n.skills?.some(match) ? { ...n, skills: upgrade(n.skills) } : n,
        ),
      });
      const saved: SavedPlan = {
        ...draft,
        agents,
        version: p.version + 1,
        updated: p.updated,
        skillBook: skills.snapshot(draft),
      };
      input.check(saved);
      const issue = inspectPlan(saved, agents, undefined, book)[0];
      if (issue) throw new Problem(issue.reason);
      for (const n of saved.nodes) {
        const err = resolveSkills(book, n.skills, n.tool).errors[0];
        if (err) throw new Problem(err);
      }
      plans.set(p.id, saved);
    } catch (e) {
      item.error =
        e instanceof Problem ? e.message : "计划配置不完整，请打开画布核对";
    }
  }
  result.fingerprint = stamp([
    result,
    before.items,
    after.items,
    [...changes.values()],
    [...plans.values()],
  ]);
  return { result, changes, plans };
}
/** 提交时重新计算清单，拒绝过时、额外、重复或遗漏必要角色的选择。整组成功或整组回滚。 */
export function upgradeSkills(
  input: Inputs,
  m: Extract<FlowRequest, { op: "flowSkillUpgrade" }>,
  now: number,
) {
  const { result, changes, plans } = skillImpact(input, m.source);
  if (m.fingerprint !== result.fingerprint)
    throw new Problem("影响范围已变化，请重新预览");
  if (
    !(m.roles.length + m.plans.length) ||
    new Set(m.roles).size !== m.roles.length ||
    new Set(m.plans).size !== m.plans.length
  )
    throw new Problem("请选择需要升级的对象且不要重复");
  const selected = result.plans.filter((x) => m.plans.includes(x.id));
  if (selected.some((x) => x.requires.some((id) => !m.roles.includes(id))))
    throw new Problem("请明确勾选计划需要的角色");
  input.db.tx(() => {
    for (const id of m.roles) {
      const agent = changes.get(id);
      if (!agent) throw new Problem("该角色不能批量升级");
      storeAgent(
        input.db,
        input.roles.find((x) => x.id === id),
        agent,
      );
    }
    for (const id of m.plans) {
      const plan = plans.get(id);
      if (!plan) throw new Problem("该计划不能批量升级");
      storePlan(input.db, { ...plan, updated: now });
    }
  });
  return { roles: m.roles.length, plans: m.plans.length };
}
