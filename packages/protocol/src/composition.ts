import { outputs } from "./routing";
import {
  exchange,
  type Recipe,
  type RecipeRef,
  type Operation,
} from "./blocks";
import {
  coreCriteria,
  freeCriteria,
  freePlan,
  reviewRequired,
  operationChecks as checks,
  newNode,
  newSubject,
  releasePlan,
  removeSteps,
} from "./planning";
import type { FlowNode, FlowPlan, FlowRun, FlowIssue, Subject } from "./flow";
const roles: Record<Operation["kind"], string> = {
  审核: "reviewer",
  构建: "builder",
  缺陷: "tester",
  单端检查: "person",
  补充验证: "person",
  分析: "analyst",
};
/** 生成不含资源、参数、账号、角色私有配置和历史意见的操作声明。 */
export function operationOf(kind: Operation["kind"], slot: string): Operation {
  return {
    kind,
    slot,
    tool: kind === "分析" ? "模型" : "人工举证",
    check: checks[kind],
    required: kind !== "分析",
    review: kind === "分析",
    logs: false,
    deps: [],
  };
}
export const builtins: Recipe[] = [
  {
    id: "repository",
    version: 1,
    title: "单仓库版本核对",
    domain: "仓库",
    steps: [operationOf("审核", "review"), operationOf("构建", "build")],
    includes: [],
  },
  {
    id: "component",
    version: 1,
    title: "单端检查",
    domain: "单端",
    steps: [operationOf("单端检查", "component")],
    includes: [],
  },
  {
    id: "evidence",
    version: 1,
    title: "补充测试记录",
    domain: "通用",
    steps: [operationOf("补充验证", "proof")],
    includes: [],
  },
];
export const recipePorts = {
  仓库: {
    inputs: ["仓库全路径", "目标提交", "分支", "Job", "环境"],
    outputs: ["审核版本", "构建号", "实际提交", "结果", "证据"],
  },
  单端: {
    inputs: ["端名称", "版本", "环境", "业务条件", "字段范围"],
    outputs: ["字段记录", "提交结果", "结论", "证据"],
  },
  通用: {
    inputs: ["目标对象", "目标版本", "验收条件"],
    outputs: ["事实摘要", "判断", "证据"],
  },
};
/** 从同一模板的历史版本中精确选取，引用不随最新版漂移。 */
export function findRecipe(list: Recipe[], ref: RecipeRef) {
  return list.find((x) => x.id === ref.id && x.version === ref.version);
}
/** 只展开指定版本。嵌套不继承用户的授权，也不能引入循环或越界的工具类型。 */
export function flattenRecipe(root: Recipe, list: Recipe[]) {
  const steps: { op: Operation; ref: RecipeRef }[] = [],
    problems: string[] = [],
    visited = new Set<string>();
  const tools: Record<Operation["kind"], string[]> = {
    审核: ["GitLab", "人工举证"],
    构建: ["Jenkins", "人工举证"],
    缺陷: ["禅道", "人工举证"],
    单端检查: ["人工举证"],
    补充验证: ["人工举证"],
    分析: ["模型"],
  };
  /** 每个子流程引用至多展开一次，未声明的依赖不能指向另一个模板。 */
  function walk(recipe: Recipe, path: string[]) {
    if (path.includes(recipe.id)) {
      problems.push("子流程循环 · " + [...path, recipe.id].join(" → "));
      return;
    }
    if (visited.has(recipe.id)) {
      problems.push("不能在同一目标重复引用子流程 " + recipe.title);
      return;
    }
    visited.add(recipe.id);
    if (recipe.domain !== "通用" && recipe.domain !== root.domain) {
      problems.push("子流程输入类型不匹配 · " + recipe.title);
      return;
    }
    const added = new Set<string>();
    for (const op of recipe.steps) {
      if (
        added.has(op.slot) ||
        op.deps.some((k) => !added.has(k)) ||
        op.deps.length !== new Set(op.deps).size
      )
        problems.push("模板依赖只能引用之前的唯一节点 · " + op.slot);
      if (
        !op.check.trim() ||
        !tools[op.kind].includes(op.tool) ||
        (op.logs && op.tool !== "Jenkins") ||
        (op.tool === "模型" && !op.review)
      )
        problems.push("模板工具或验证约束无效 · " + op.slot);
      if (
        (op.kind === "单端检查" && recipe.domain !== "单端") ||
        (["审核", "构建"].includes(op.kind) && recipe.domain !== "仓库")
      )
        problems.push("检查类型与模板输入不一致 · " + op.kind);
      if (
        ["单端检查", "审核", "构建"].includes(op.kind) &&
        (!op.required || steps.some((x) => x.op.kind === op.kind))
      )
        problems.push("基础检查必须唯一且必需 · " + op.kind);
      const custom = op.kind === "分析" || op.kind === "补充验证";
      if (
        op.when &&
        (!custom || !op.deps.includes(op.when.from) || op.required)
      )
        problems.push("条件只能引用参考任务的直接前置步骤 · " + op.slot);
      const mapped = new Set<string>();
      for (const m of op.transfers ?? []) {
        const prev = recipe.steps.find((x) => x.slot === m.from);
        const key = m.from + ":" + m.field;
        if (
          !custom ||
          !prev ||
          !op.deps.includes(m.from) ||
          !outputs(prev.kind).includes(m.field) ||
          m.type !== exchange[m.field][1] ||
          mapped.has(key)
        )
          problems.push("模板交接字段与前置步骤不符 · " + op.slot);
        mapped.add(key);
      }
      added.add(op.slot);
      steps.push({ op, ref: { id: recipe.id, version: recipe.version } });
    }
    for (const inner of recipe.includes) {
      const child = findRecipe(list, inner);
      if (!child) {
        problems.push("子流程版本不存在 · " + inner.id);
        continue;
      }
      walk(child, [...path, recipe.id]);
    }
  }
  walk(root, []);
  if (steps.length > 60) problems.push("嵌套步骤超出单个子流程容量");
  if (root.domain === "单端" && !steps.some((x) => x.op.kind === "单端检查"))
    problems.push("单端模板缺少字段检查");
  return { steps, problems };
}
/** 跨端目标只收两份独立版本证据，汇合后再判断同一条件的行为差异。 */
export function parityPlan(
  subjects: Subject[] = [newSubject("Web", "web"), newSubject("H5", "h5")],
): FlowPlan {
  const base = releasePlan(subjects),
    a = base.nodes[0];
  a.name = "确认同一业务条件";
  a.check = "确认目标端、版本、环境与比对范围";
  const sides = subjects.map((s) => {
    const n = newNode(
      "S." + s.id,
      "单端检查",
      "person",
      "人工举证",
      ["A"],
      s.name + " · 单端检查",
      s.id,
    );
    n.criteria = ["side"];
    n.check = checks.单端检查;
    n.input = "本端测试记录和场景条件";
    n.output = s.name + " · 字段与提交记录";
    return n;
  });
  const join = newNode(
    "E",
    "组合验收",
    "judge",
    "本机规则",
    sides.map((x) => x.id),
    "跨端比对",
  );
  join.criteria = ["match"];
  join.check = "同一业务条件逐字段比对及提交结果一致";
  return {
    ...base,
    name: "Web 与 H5 一致性检查",
    goal: "核对同一审批场景在两端的实际表现和提交结果",
    scope: "使用各端授权的记录，不操作真实审批",
    delivery: "逐字段差异、依据和补验建议",
    parity: { condition: "", fields: [], exceptions: [] },
    criteria: coreCriteria(true),
    nodes: [
      a,
      ...sides,
      join,
      newNode("F", "报告", "writer", "本机规则", ["E"], "交付验收报告"),
    ],
  };
}

/** 将模板内的槽位转换为本实例专用编号，其他实例的输入和授权不得串用。 */
function recipeSettings(
  op: Operation,
  ref: RecipeRef,
  slotMap: Map<string, string>,
) {
  /** 仅同一版本模板的前序步骤可作为该操作的上游。 */
  const lookup = (slot: string) => slotMap.get(ref.id + ":" + slot)!;
  return {
    tool: op.tool,
    skills: op.skills,
    verify: op.review ? ("本人" as const) : ("规则" as const),
    check: op.check,
    required: op.required,
    logs: op.logs || undefined,
    recipe: { ...ref, slot: op.slot },
    deps: op.deps.length ? op.deps.map(lookup) : ["A"],
    transfers: op.transfers?.map((t) => ({ ...t, from: lookup(t.from) })),
    when: op.when ? { ...op.when, from: lookup(op.when.from) } : undefined,
  };
}
/** 在空白画布上展开通用子流程，不引入仓库、模型、连接器身份或上次结果。 */
export function insertFragment(plan: FlowPlan, recipe: Recipe, list: Recipe[]) {
  if (!plan.free || recipe.domain !== "通用" || !recipe.version)
    throw Error("空白画布只接受已保存的通用子流程");
  const { steps, problems } = flattenRecipe(recipe, list);
  if (problems.length) throw Error(problems[0]);
  if (
    steps.length + plan.nodes.length > 160 ||
    steps.length + plan.criteria.length > 100
  )
    throw Error("加入子流程后会超出计划容量");
  const slots = new Map<string, string>(),
    added: FlowNode[] = [];
  const criteria = [...plan.criteria];
  const names = new Set(plan.nodes.map((n) => n.name));
  for (const { op, ref } of steps) {
    const id = crypto.randomUUID();
    const prefix = recipe.title.slice(0, 76) + " · " + op.kind + " ";
    let index = 1;
    while (names.has(prefix + index)) index++;
    const name = prefix + index;
    names.add(name);
    const item = newNode(id, op.kind, roles[op.kind], op.tool, ["A"], name);
    Object.assign(item, recipeSettings(op, ref, slots));
    item.criteria = [id];
    criteria.push({ id, title: name, required: op.required });
    added.push(item);
    slots.set(ref.id + ":" + op.slot, id);
  }
  const ids = added.map((x) => x.id);
  const nodes = plan.nodes.flatMap((n) =>
    n.kind === "组合验收"
      ? [...added, { ...n, deps: [...n.deps, ...ids] }]
      : [n],
  );
  const fragment = {
    source: { id: recipe.id, version: recipe.version },
    nodes: ids,
  };
  return {
    ...plan,
    criteria,
    nodes,
    fragments: [...(plan.fragments ?? []), fragment],
  };
}
/** 只解除选中的一组模板限制，已展开的技能、任务、条件与连接按当前草稿保留。 */
export function detachFragment(plan: FlowPlan, node: string): FlowPlan {
  const block = plan.fragments?.find((x) => x.nodes.includes(node));
  if (!block) return plan;
  return {
    ...plan,
    fragments: plan.fragments?.filter((x) => x !== block),
    nodes: plan.nodes.map((x) =>
      block.nodes.includes(x.id) ? { ...x, recipe: undefined } : x,
    ),
  };
}

/** 按主体绑定独立实例。更换版本时清空该实例的账号，既有兄弟分支保持不变。 */
export function bindRecipe(
  input: FlowPlan,
  subject: string,
  recipe: Recipe,
  list: Recipe[],
): FlowPlan {
  const s = input.subjects.find((x) => x.id === subject);
  if (!s) throw Error("目标不存在");
  if (
    recipe.domain !== "通用" &&
    recipe.domain !== (input.parity ? "单端" : "仓库")
  )
    throw Error("子流程与本次目标类型不匹配");
  const flat = flattenRecipe(recipe, list);
  if (flat.problems.length) throw Error(flat.problems[0]);
  const defaultNodes = (input.parity ? parityPlan : releasePlan)([
    s,
  ]).nodes.filter((n) => n.subject === s.id);
  const old = input.nodes.filter(
    (n) =>
      n.subject === s.id &&
      n.recipe &&
      !defaultNodes.some((x) => x.id === n.id),
  );
  const plan = removeSteps(
    input,
    old.map((n) => n.id),
  );
  const nodes = plan.nodes.map(
    (n) => defaultNodes.find((x) => x.id === n.id) ?? n,
  );
  for (const d of defaultNodes)
    if (!nodes.some((x) => x.id === d.id))
      nodes.splice(
        nodes.findIndex((x) => x.kind === "组合验收"),
        0,
        d,
      );
  const criteria = plan.criteria.filter(
    (c) =>
      !old.some((n) => n.criteria.includes(c.id)) ||
      nodes.some((n) => n.criteria.includes(c.id)),
  );
  const slotMap = new Map<string, string>();
  for (const [i, { op, ref }] of flat.steps.entries()) {
    const base = defaultNodes.find((n) => n.kind === op.kind);
    const id = base?.id ?? "X." + s.id + "." + i;
    const item =
      base ??
      newNode(
        id,
        op.kind,
        roles[op.kind],
        op.tool,
        ["A"],
        s.name + " · " + op.kind + " " + (i + 1),
        s.id,
      );
    if (!base) {
      item.criteria = [id];
      criteria.push({ id, title: item.name, required: op.required });
      nodes.splice(
        nodes.findIndex((x) => x.kind === "组合验收"),
        0,
        item,
      );
    }
    Object.assign(item, recipeSettings(op, ref, slotMap));
    slotMap.set(ref.id + ":" + op.slot, id);
  }
  const result = nodes.map((n) =>
    n.kind === "组合验收"
      ? {
          ...n,
          deps: [
            ...new Set([
              ...n.deps,
              ...nodes.filter((x) => x.subject === subject).map((x) => x.id),
            ]),
          ],
        }
      : n,
  );
  return {
    ...plan,
    criteria,
    subjects: plan.subjects.map((x) =>
      x.id === subject
        ? { ...x, recipe: { id: recipe.id, version: recipe.version } }
        : x,
    ),
    nodes: result,
  };
}
/** 实例化时只产生新项目空输入，服务账号、运行、签收和原项目关联都不会继承。 */
export function freshRecipe(recipe: Recipe, list: Recipe[]) {
  if (recipe.domain === "通用")
    return insertFragment(
      { ...freePlan(), name: recipe.title, goal: "" },
      recipe,
      list,
    );
  let plan =
    recipe.domain === "单端"
      ? parityPlan()
      : releasePlan([newSubject("仓库 1")]);
  for (const s of plan.subjects) plan = bindRecipe(plan, s.id, recipe, list);
  return plan;
}
/** 引擎按固定模板版本检查必要节点、工具、前置关系、验证方式和验证标准。 */
export function bindingIssues(plan: FlowPlan, list: Recipe[]) {
  const issues: FlowIssue[] = [];
  const claimed = new Set<string>();
  const groups = plan.subjects.map((s) => ({
    name: s.name,
    source: s.recipe,
    local: false,
    nodes: plan.nodes.filter((n) => n.subject === s.id && n.recipe),
  }));
  for (const f of plan.fragments ?? []) {
    const nodes = plan.nodes.filter((n) => f.nodes.includes(n.id));
    if (
      !plan.free ||
      nodes.length !== f.nodes.length ||
      nodes.some((n) => n.subject || !n.recipe || claimed.has(n.id))
    )
      issues.push({ reason: "通用子流程实例归属不合法" });
    nodes.forEach((n) => claimed.add(n.id));
    groups.push({
      name: findRecipe(list, f.source)?.title ?? "通用子流程",
      source: f.source,
      local: true,
      nodes,
    });
  }
  for (const s of groups) {
    const nodes = s.nodes;
    if (!s.source && !nodes.length) continue;
    const root = s.source && findRecipe(list, s.source);
    if (
      !root ||
      (s.local
        ? root.domain !== "通用"
        : root.domain !== "通用" &&
          root.domain !== (plan.parity ? "单端" : "仓库"))
    ) {
      issues.push({ reason: "子流程版本或类型不适用 · " + s.name });
      continue;
    }
    const flat = flattenRecipe(root, list);
    for (const reason of flat.problems) issues.push({ reason });
    if (nodes.length !== flat.steps.length)
      issues.push({ reason: s.name + " 的子流程步骤数量异常" });
    for (const { op, ref } of flat.steps) {
      /** 仅在当前实例和指定模板版本内定位步骤。 */
      const locate = (slot: string) =>
        nodes.find(
          (n) =>
            n.recipe?.slot === slot &&
            n.recipe.id === ref.id &&
            n.recipe.version === ref.version,
        );
      const n = locate(op.slot);
      if (
        !n ||
        n.kind !== op.kind ||
        n.tool !== op.tool ||
        op.skills?.some(
          (s) =>
            !n.skills?.some((x) => s.id === x.id && s.version === x.version),
        ) ||
        n.check !== op.check ||
        n.required !== op.required ||
        n.verify !== (op.review ? "本人" : "规则") ||
        !!n.logs !== op.logs ||
        (op.when &&
          (n.when?.from !== locate(op.when.from)?.id ||
            n.when?.grade !== op.when.grade)) ||
        op.transfers?.some(
          (m) =>
            !n.transfers?.some(
              (t) =>
                t.from === locate(m.from)?.id &&
                m.field === t.field &&
                m.type === t.type,
            ),
        ) ||
        op.deps.some((d) => !n.deps.includes(locate(d)?.id ?? ""))
      ) {
        issues.push({
          node: n?.id,
          reason:
            s.name +
            " · " +
            root.title +
            " v" +
            root.version +
            " 的 " +
            op.kind +
            " 不符，请更新模板或解除绑定",
        });
      }
    }
  }
  for (const n of plan.nodes)
    if (
      n.recipe &&
      !claimed.has(n.id) &&
      !plan.subjects.some((s) => s.id === n.subject && s.recipe)
    )
      issues.push({ node: n.id, reason: "节点缺少模板归属" });
  return issues;
}
/** 按成功节点白名单抽取通用结构。名称、业务文本、模型、账号和上次权限一律舍弃。 */
export function extractRecipe(
  run: FlowRun,
  subject: string,
  ids: string[],
): Recipe {
  if (
    run.phase !== "已结束" ||
    run.report?.grade !== "通过" ||
    run.report.partial ||
    run.stale
  )
    throw Error("只能从已完成验收的成功运行提取");
  const nodes = run.plan.nodes.filter((n) => ids.includes(n.id));
  if (
    !ids.length ||
    nodes.length !== ids.length ||
    nodes.some(
      (n) =>
        (run.plan.free && !subject ? !!n.subject : n.subject !== subject) ||
        !(n.kind in checks) ||
        n.tool === "本机规则" ||
        run.steps.find((s) => s.id === n.id)?.current?.grade !== "通过",
    )
  )
    throw Error("仅支持本目标已通过的证据节点");
  const steps: Operation[] = [],
    slots = new Map<string, string>();
  while (steps.length < ids.length) {
    const next = nodes.find(
      (n) =>
        !slots.has(n.id) &&
        n.deps.every((d) => !ids.includes(d) || slots.has(d)),
    );
    if (!next) throw Error("所选节点存在循环");
    const slot = "item" + (steps.length + 1),
      kind = next.kind as Operation["kind"];
    if (next.when && (next.required || !slots.has(next.when.from)))
      throw Error("条件引用了组外步骤或等价备选，无法直接提取");
    if (next.transfers?.some((t) => !slots.has(t.from)))
      throw Error("请一并选择提供交接字段的上游任务");
    slots.set(next.id, slot);
    steps.push({
      ...operationOf(kind, slot),
      tool: next.tool as Operation["tool"],
      skills: next.skills,
      when: next.when
        ? { ...next.when, from: slots.get(next.when.from)! }
        : undefined,
      transfers: next.transfers?.map((t) => ({
        ...t,
        from: slots.get(t.from)!,
      })),
      logs: !!next.logs,
      required: next.required,
      review: reviewRequired(run.plan, next),
      deps: next.deps.filter((d) => ids.includes(d)).map((d) => slots.get(d)!),
    });
  }
  const domain = steps.some((x) => x.kind === "单端检查")
    ? "单端"
    : steps.some((x) => ["审核", "构建"].includes(x.kind))
      ? "仓库"
      : "通用";
  return {
    id: crypto.randomUUID(),
    version: 0,
    title: domain + "检查模板",
    domain,
    steps,
    includes: [],
  };
}
/** 复制无数据的任务结构，重建编号、输入和角色。项目依据与自定义条件必须重新填写。 */
export function copyFresh(run: FlowRun, list: Recipe[]): FlowPlan {
  const prior = run.plan;
  let draft = prior.free
    ? {
        ...freePlan(),
        subjects: prior.subjects.map((_, i) => newSubject("目标 " + (i + 1))),
      }
    : prior.parity
      ? parityPlan()
      : releasePlan(
          prior.subjects.map((_, i) => newSubject("仓库 " + (i + 1))),
        );
  const subjects = new Map<string, Subject>();
  for (const [i, old] of prior.subjects.entries()) {
    const current = draft.subjects[i];
    current.environment = "";
    subjects.set(old.id, current);
    if (old.recipe) {
      const ref = findRecipe(list, old.recipe);
      if (!ref) throw Error("需要原子流程版本才能复制任务");
      draft = bindRecipe(draft, current.id, ref, list);
    }
  }
  const defaults = prior.free
    ? freeCriteria()
    : coreCriteria(!!prior.parity, prior.requireDiscussion);
  const criteria = prior.criteria.map(
    (c) =>
      defaults.find((x) => x.id === c.id) ?? {
        id: crypto.randomUUID(),
        title: "",
        required: c.required,
      },
  );
  const fieldIds = new Map(
    prior.criteria.map((x, i) => [x.id, criteria[i].id]),
  );
  const ids = new Map<string, string>();
  // 只复用新草稿和对应子流程声明，旧计划中的用户文字、资料及资源引用一律不复制。
  const nodes = prior.nodes.map((old, i): FlowNode => {
    const subject = old.subject ? subjects.get(old.subject) : undefined;
    const base = draft.nodes.find(
      (x) =>
        x.kind === old.kind &&
        x.subject === subject?.id &&
        (old.recipe
          ? x.recipe?.id === old.recipe.id &&
            x.recipe.version === old.recipe.version &&
            x.recipe.slot === old.recipe.slot
          : !x.recipe && !["分析", "补充验证"].includes(old.kind)),
    );
    const n =
      base ??
      newNode(
        crypto.randomUUID(),
        old.kind,
        roles[old.kind as Operation["kind"]],
        old.tool,
        [],
        old.kind + " " + (i + 1),
        subject?.id,
      );
    ids.set(old.id, n.id);
    if (old.recipe && prior.free && !old.subject) {
      const op = findRecipe(list, old.recipe)?.steps.find(
        (x) => x.slot === old.recipe?.slot,
      );
      if (!op) throw Error("需要原通用子流程版本才能复制任务");
      n.recipe = old.recipe;
      n.tool = op.tool;
      n.check = op.check;
      n.verify = op.review ? "本人" : "规则";
      n.logs = op.logs || undefined;
    } else if (!old.recipe) {
      n.tool = old.tool;
      n.logs = old.logs;
      n.verify = reviewRequired(prior, old) ? "本人" : "规则";
      // 不随迁移默许不明的验收规范。额外要求与补充检查逐项重填。
      if (
        old.kind === "补充验证" ||
        old.kind === "分析" ||
        n.check !== old.check
      )
        n.check = "";
    }
    return {
      ...n,
      skills: old.skills,
      required: old.required,
      failure: old.failure,
      criteria: old.criteria.map((k) => fieldIds.get(k)!),
    };
  });
  /** 复制到新计划时统一替换依赖、条件和交接来源。 */
  const map = (id: string) => ids.get(id)!;
  for (const [i, n] of nodes.entries()) {
    const old = prior.nodes[i];
    n.parent = old.parent ? map(old.parent) : undefined;
    n.deps = old.deps.map(map);
    if (old.when) n.when = { from: map(old.when.from), grade: old.when.grade };
    if (old.transfers)
      n.transfers = old.transfers.map((x) => ({ ...x, from: map(x.from) }));
  }
  // 复制不携带原合并依据。原本共享的构建恢复为独立的人工举证节点，仍需重新确认资源。
  for (const old of prior.subjects.filter((s) => s.sharedBuild)) {
    const subject = subjects.get(old.id);
    const build = draft.nodes.find(
      (n) => n.subject === subject?.id && n.kind === "构建",
    );
    if (!build || nodes.some((n) => n.id === build.id)) continue;
    nodes.push(build);
    nodes.find((n) => n.kind === "组合验收")?.deps.push(build.id);
  }
  return {
    ...draft,
    fragments: prior.fragments?.map((f) => ({ ...f, nodes: f.nodes.map(map) })),
    layout: prior.layout
      ?.filter((x) => ids.has(x.id))
      .map((x) => ({ ...x, id: map(x.id) })),
    criteria,
    nodes,
    requireDiscussion: prior.requireDiscussion,
    requireSignature: true,
    block: [...prior.block],
    limits: { ...prior.limits },
    alternatives: prior.alternatives?.map((g) => ({
      id: crypto.randomUUID(),
      nodes: g.nodes.map(map),
      reason: "",
      pending: true,
    })),
  };
}
