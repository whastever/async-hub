import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import {
  builtinAgents,
  builtinSkills,
  builtins,
  skillKey,
  agentSkillIssues,
  resolveSkills,
  flattenRecipe,
  findRecipe,
  type AgentConfig,
  type Recipe,
  type FlowSkill,
  type SavedPlan,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
import { storePlan } from "./skill-upgrade";
import { RestoreBatch, unique } from "./restore-batch";
import type { Portable } from "./portable-data";

// 所有依赖只在本包可成功落库的记录与内置库中解析，避免自动使用同名但内容不同的本机资产。
type Data = Portable["data"];
type Mapping = { spaces: Map<string, string>; seeds: Map<string, string> };

/** 先按依赖排序写到演练清单。没有更多可解析项时保留缺失或循环原因。 */
function ordered<T>(
  rows: T[],
  visit: (item: T) => string | undefined,
  skip: (item: T, reason: string) => void,
) {
  let pending = rows;
  while (pending.length) {
    const rest = new Map<T, string>();
    for (const row of pending) {
      const reason = visit(row);
      if (reason) rest.set(row, reason);
    }
    if (rest.size === pending.length) {
      rest.forEach((reason, row) => skip(row, reason));
      break;
    }
    pending = [...rest.keys()];
  }
}

/** 已存在的同号技能不会被替换。只接受依赖版本与适用工具都可解析的说明。 */
function skills(db: Store, b: RestoreBatch, input: Data["skills"]) {
  const book = [...builtinSkills],
    local = db.records<FlowSkill>("skill");
  if (!input) return book;
  unique(input.versions.map(skillKey));
  const disabled = new Set(input.disabled),
    names = new Map([...book, ...local].map((x) => [x.name, x.id]));
  const skip = (x: FlowSkill, reason: string) =>
    b.add("skills", x.name + " · " + skillKey(x), "跳过", reason);
  ordered(
    input.versions,
    (x) => {
      const prior = [...book, ...local].find(
        (y) => skillKey(x) === skillKey(y),
      );
      if (
        prior ||
        local.some((y) => y.id === x.id) ||
        (names.has(x.name) && names.get(x.name) !== x.id)
      ) {
        if (prior && isDeepStrictEqual(prior, x) && !book.includes(prior))
          book.push(prior);
        skip(x, "本机已有同名或同编号技能，未替换");
        return;
      }
      if (new Set(x.tools).size !== x.tools.length) return "适用工具重复";
      for (const tool of x.tools) {
        const issue = resolveSkills(
          [...book, x],
          [{ id: x.id, version: x.version }],
          tool,
        ).errors[0];
        if (issue) return issue;
      }
      book.push(x);
      names.set(x.name, x.id);
      const off =
        disabled.has(x.id) && !builtinSkills.some((y) => y.id === x.id);
      b.add(
        "skills",
        x.name + " · " + skillKey(x),
        "新增",
        off ? "保持停用" : "已核对前置版本",
        (target) => {
          target.putRecord("skill", skillKey(x), x);
          if (off) target.putRecord("disabledSkill", x.id, { id: x.id });
        },
      );
    },
    skip,
  );
  for (const id of disabled)
    if (
      !input.versions.some((x) => x.id === id) ||
      builtinSkills.some((x) => x.id === id)
    ) {
      b.add("skills", id + " 停用标记", "跳过", "保留本机内置或既有技能状态");
    }
  return book;
}

/** 子流程约束与手动保存共用展开和技能适配校验。 */
function recipes(
  db: Store,
  b: RestoreBatch,
  rows: Recipe[],
  book: FlowSkill[],
) {
  const list = [...builtins],
    local = db.records<Recipe>("recipe");
  unique(rows.map(skillKey));
  const names = new Map([...list, ...local].map((x) => [x.title, x.id]));
  const skip = (x: Recipe, reason: string) =>
    b.add("recipes", x.title + " · " + skillKey(x), "跳过", reason);
  ordered(
    rows,
    (x) => {
      const prior = findRecipe([...list, ...local], x);
      if (
        prior ||
        local.some((y) => y.id === x.id) ||
        (names.has(x.title) && names.get(x.title) !== x.id)
      ) {
        if (prior && isDeepStrictEqual(prior, x) && !list.includes(prior))
          list.push(prior);
        skip(x, "本机已有同名或同编号子流程");
        return;
      }
      if (list.some((y) => y.id === x.id && y.domain !== x.domain))
        return "既有子流程的输入类型不同";
      const { problems, steps } = flattenRecipe(x, list);
      if (problems.length) return problems[0];
      for (const { op } of steps) {
        const issue = resolveSkills(book, op.skills, op.tool).errors[0];
        if (issue) return issue;
      }
      list.push(x);
      names.set(x.title, x.id);
      b.add(
        "recipes",
        x.title + " · " + skillKey(x),
        "新增",
        "已核对子流程和工具",
        (target) => target.putRecord("recipe", x.id + ":" + x.version, x),
      );
    },
    skip,
  );
  return list;
}

/** 修订记录与当前角色一起迁移。已有本机自定义角色优先，模型接收方始终重新选择。 */
function agents(
  db: Store,
  b: RestoreBatch,
  rows: NonNullable<Data["people"]>,
  book: FlowSkill[],
) {
  const local = db.records<AgentConfig>("agent"),
    roles = new Map(builtinAgents.map((x) => [x.id, x]));
  const names = new Map(
    [...builtinAgents, ...local].map((x) => [x.name, x.id]),
  );
  for (const id of new Set(rows.map((x) => x.data.id))) {
    const group = rows.filter((x) => x.data.id === id);
    unique(group.map((x) => String(x.data.revision ?? 1)));
    const current = group.filter((x) => x.current).map((x) => x.data);
    const latest = current[0];
    let issue =
      current.length !== 1
        ? "缺少唯一的当前修订"
        : group.some((x) => (x.data.revision ?? 1) > (latest.revision ?? 1))
          ? "当前修订早于历史版本"
          : "";
    if (
      !issue &&
      (local.some((y) => y.id === id) ||
        (names.has(latest.name) && names.get(latest.name) !== id))
    )
      issue = "本机已有同名或同编号智能体";
    if (!issue)
      issue = group.flatMap((x) => agentSkillIssues(x.data, book))[0] ?? "";
    if (issue) {
      b.add(
        "people",
        latest?.name ?? id,
        "跳过",
        issue,
        undefined,
        group.length,
      );
      continue;
    }
    roles.set(id, latest);
    names.set(latest.name, id);
    const rebind = latest.tools.includes("模型");
    b.add(
      "people",
      latest.name,
      rebind ? "待绑定" : "新增",
      rebind ? "请重新选择模型和接收方" : "保留角色修订",
      (target) => {
        for (const { current, data } of group)
          target.putRecord(
            current ? "agent" : "agentHistory",
            current ? id : id + ":" + (data.revision ?? 1),
            data,
          );
      },
      group.length,
    );
  }
  return roles;
}

/** 新机保留计划所有版本并生成新编号。缺来源、子流程或执行依赖时不写入残缺的版本链。 */
export function restoreLibrary(
  db: Store,
  b: RestoreBatch,
  data: Data,
  map: Mapping,
) {
  const book = skills(db, b, data.skills),
    list = recipes(db, b, data.recipes ?? [], book),
    roles = agents(db, b, data.people ?? [], book);
  const plans = data.plans ?? [],
    names = new Set(
      db.records<{ name: string }>("planSummary").map((p) => p.name),
    );
  for (const id of new Set(plans.map((x) => x.data.id))) {
    const group = plans
      .filter((x) => x.data.id === id)
      .sort((a, b) => a.data.version - b.data.version);
    unique(group.map((x) => String(x.data.version)));
    const name = group.at(-1)!.data.name;
    const fresh = randomUUID(),
      versions: SavedPlan[] = [];
    let issue =
      names.has(name) || db.record("planSummary", id)
        ? "本机已有同名或同号计划"
        : "";
    for (const { data: p, agents, book: old, updated } of group) {
      if (issue) break;
      const space = p.space && map.spaces.get(p.space),
        seed = p.seed && map.seeds.get(p.seed);
      if (p.space && !space) issue = "缺少所属需求或与现有需求重名";
      else if (p.seed && !seed) issue = "缺少任务草稿，请同时选择草稿";
      for (const n of p.nodes) {
        if (issue) break;
        if (!roles.has(n.agent)) issue = "缺少智能体 " + n.agent;
        else issue = resolveSkills(book, n.skills, n.tool).errors[0] ?? "";
      }
      for (const ref of [
        ...p.subjects.map((x) => x.recipe),
        ...(p.fragments ?? []).map((x) => x.source),
        ...p.nodes.map((x) => x.recipe),
      ]) {
        if (!issue && ref && !findRecipe(list, ref))
          issue = "缺少子流程 " + skillKey(ref);
      }
      versions.push({
        ...p,
        id: fresh,
        space,
        seed,
        agents,
        skillBook: old,
        updated,
      });
    }
    if (issue) {
      b.add("plans", name, "跳过", issue, undefined, group.length);
      continue;
    }
    names.add(name);
    b.add(
      "plans",
      name,
      "待绑定",
      "核对执行对象、输入、角色和验收例外，另存新版本后才能运行",
      (target) => {
        for (const plan of versions) storePlan(target, plan);
        target.putRecord("importedPlan", fresh, {
          version: versions.at(-1)!.version,
        });
      },
      group.length,
    );
  }
}
