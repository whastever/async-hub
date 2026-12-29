import { flowNode } from "./flow";
import {
  buildOwners,
  sourceMR,
  subjectLabel,
  mrGaps,
  mrText,
  sameMR,
} from "../review/mr-scope";
import type { MRCandidate } from "./flow";
import { skillFit } from "../skills/skills";
import type { FlowSkill } from "../skills/skill-types";
import { exchange, type Operation } from "./blocks";
import { routingIssues } from "./routing";
import type {
  AgentConfig,
  FlowPlan,
  FlowNode,
  FlowIssue,
  Subject,
  SavedPlan,
  FlowRun,
  Step,
} from "./flow";
import {
  seedLimits,
  seedWarnings,
  seedRequirements,
  type TaskSeed,
} from "../brief/brief";
/** 内置角色只声明允许的工具，具体资源与有效期在运行时逐项授权。 */
export const builtinAgents: AgentConfig[] = [
  {
    id: "planner",
    name: "规划",
    duty: "检查目标、约束、提交与验收覆盖",
    tools: ["本机规则"],
    format: "范围清单",
    verification: "逐条检查缺项",
  },
  {
    id: "reviewer",
    skills: [{ id: "review", version: 1 }],
    name: "代码评审",
    duty: "核对指定 MR 目标分支、审核和讨论",
    tools: ["人工举证", "GitLab"],
    format: "提交、审核与未解决讨论",
    verification: "核对 GitLab 原单与提交版本",
  },
  {
    id: "builder",
    skills: [{ id: "build", version: 1 }],
    name: "构建检查",
    duty: "核对指定构建的状态、版本和环境",
    tools: ["人工举证", "Jenkins"],
    format: "Job、编号、环境、实际提交",
    verification: "以本次构建回填为准",
  },
  {
    id: "tester",
    skills: [{ id: "defects", version: 1 }],
    name: "缺陷检查",
    duty: "核对范围、激活缺陷和待验证项",
    tools: ["人工举证", "禅道"],
    format: "完整性与阻塞清单",
    verification: "按产品与需求核对全部分页",
  },
  {
    id: "person",
    skills: [
      { id: "evidence", version: 1 },
      { id: "parity", version: 1 },
    ],
    name: "本人",
    duty: "补充、复核原始证据与测试记录",
    tools: ["人工举证"],
    format: "事实与证据出处",
    verification: "对照原始版本与约定",
  },
  {
    id: "analyst",
    skills: [
      { id: "brief", version: 1 },
      { id: "review", version: 1 },
      { id: "build", version: 1 },
      { id: "defects", version: 1 },
      { id: "parity", version: 1 },
    ],
    name: "分析助手",
    duty: "归纳明确允许传入的材料，标出无法验证的部分",
    tools: ["模型"],
    format: "事实、推测、缺失项、建议",
    verification: "本人核对引用，不直接以模型意见放行",
  },
  {
    id: "judge",
    name: "组合复核",
    duty: "独立检查各仓库的版本对应、必需条件和未知项",
    tools: ["本机规则"],
    format: "逐项比对",
    verification: "按事实与条件重新计算",
  },
  {
    id: "writer",
    name: "报告整理",
    duty: "保留不符合与未核实项目，给出下一步",
    tools: ["本机规则"],
    format: "验收报告",
    verification: "逐条引用有效证据",
  },
];
export const operationChecks: Record<Operation["kind"], string> = {
  审核: "核实目标分支、提交及审核状态",
  构建: "核实 Job、构建号、环境、结果和实际提交",
  缺陷: "核实产品和需求的完整分页与阻塞缺陷",
  单端检查: "逐项记录字段顺序、显隐、默认值、必填及提交结果",
  补充验证: "记录实际验证、目标版本和来源",
  分析: "仅归纳所选证据，由本人独立复核",
};

/** 内置条件与可执行规则共用定义。自定义文字另加证据或由本人逐项复核。 */
export function coreCriteria(
  parity: boolean,
  discussion = true,
): FlowPlan["criteria"] {
  if (parity)
    return [
      { id: "side", title: "两个端的本版本实测均通过", required: true },
      {
        id: "match",
        title: "相同条件的字段行为与提交结果一致",
        required: true,
      },
    ];
  return [
    {
      id: "review",
      title: discussion
        ? "每个仓库审核已批准，无未解决讨论"
        : "每个仓库审核已批准",
      required: true,
    },
    { id: "build", title: "每个目标 Job 在指定环境构建成功", required: true },
    { id: "bug", title: "产品和需求范围完整且无阻塞缺陷", required: true },
    { id: "match", title: "目标提交与审核、构建版本一致", required: true },
  ];
}
// 重命名角色或更换工具时，固定判定仍按原任务类型执行。
const ruleCriteria: Partial<Record<FlowNode["kind"], string>> = {
  审核: "review",
  构建: "build",
  缺陷: "bug",
  单端检查: "side",
  组合验收: "match",
};
const ruleRoles: Partial<Record<FlowNode["kind"], string>> = {
  范围: "planner",
  审核: "reviewer",
  构建: "builder",
  缺陷: "tester",
  组合验收: "judge",
  报告: "writer",
};
/** 超出内置规则的说明不能由程序推测满足，分析、扩展标准和改写的方法需本人复核。 */
export function reviewRequired(plan: FlowPlan, n: FlowNode) {
  if (n.tool === "本机规则") return false;
  if (n.skills?.length || n.verify === "本人" || n.kind === "分析") return true;
  if (n.kind === "补充验证") return false;
  const standard = ruleCriteria[n.kind],
    role = ruleRoles[n.kind];
  return (
    !coreCriteria(!!plan.parity, plan.requireDiscussion).some(
      (c) => c.id === standard,
    ) ||
    n.criteria.some((id) => id !== standard) ||
    (n.check !== operationChecks[n.kind as Operation["kind"]] &&
      n.check !== builtinAgents.find((x) => x.id === role)?.verification)
  );
}
/** 向举证人、复核人和报告显示同一组具体验收条件。 */
export function expectedResult(plan: FlowPlan, n: FlowNode) {
  return [
    n.check,
    ...plan.criteria
      .filter((c) => n.criteria.includes(c.id))
      .map((c) => c.title),
  ].join(" · ");
}
/** 创建可以独立授权和重新执行的节点。 */
export function newNode(
  id: string,
  kind: FlowNode["kind"],
  agent: string,
  tool: FlowNode["tool"],
  deps: string[],
  name: string,
  subject?: string,
): FlowNode {
  const role = builtinAgents.find((x) => x.id === agent);
  return {
    id,
    name,
    kind,
    agent,
    tool,
    deps,
    subject,
    parent: kind === "范围" ? undefined : "A",
    verify: tool === "模型" ? "本人" : "规则",
    required: true,
    input: role?.duty ?? "用户选定的材料",
    output: name + " · " + (role?.format ?? "检查结果"),
    check: role?.verification ?? "按约定复核证据",
    criteria: [],
    failure: "继续汇总",
  };
}
/** 一个仓库一对审核和构建分支，按稳定编号保持其他仓库的计划与授权边界。 */
export function newSubject(
  name: string,
  id: string = crypto.randomUUID(),
): Subject {
  return {
    id,
    name,
    sha: "",
    branch: "",
    environment: "TEST",
    job: "",
    mergeSha: "",
    mergeProof: "",
  };
}
/** 按目标生成固定的首轮任务树，AI 草稿只能预填文字。 */
export function releasePlan(subjects: Subject[], seed?: TaskSeed): FlowPlan {
  const criteria = coreCriteria(false);
  const nodes = [
    newNode("A", "范围", "planner", "本机规则", [], "确认目标和条件"),
  ];
  for (const s of subjects) {
    const review = newNode(
      "B." + s.id,
      "审核",
      "reviewer",
      "人工举证",
      ["A"],
      subjectLabel(s) + " · 审核",
      s.id,
    );
    const build = newNode(
      "C." + s.id,
      "构建",
      "builder",
      "人工举证",
      ["A"],
      subjectLabel(s) + " · 构建",
      s.id,
    );
    review.criteria = ["review"];
    build.criteria = ["build"];
    nodes.push(review);
    if (!s.sharedBuild) nodes.push(build);
  }
  const bug = newNode("D", "缺陷", "tester", "人工举证", ["A"], "需求缺陷");
  bug.criteria = ["bug"];
  nodes.push(bug);
  const join = newNode(
    "E",
    "组合验收",
    "judge",
    "本机规则",
    nodes.slice(1).map((x) => x.id),
    "跨来源核对",
  );
  join.criteria = ["match"];
  nodes.push(
    join,
    newNode("F", "报告", "writer", "本机规则", [join.id], "交付验收报告"),
  );
  const plan: FlowPlan = {
    id: crypto.randomUUID(),
    version: 0,
    name: "跨仓库提测检查",
    goal: "判断所列仓库能否提测，列出阻塞和待补证据",
    scope: "仅检查，不触发构建、发布或发送通知",
    inputs: "",
    delivery: "可逐项回查的验收报告",
    story: "",
    product: "",
    subjects,
    criteria,
    nodes,
    requireSignature: true,
    block: ["P1", "P2"],
    requireDiscussion: true,
    limits: { attempts: 5, minutes: 120, calls: 3 },
  };
  return seed ? applySeed(plan, seed) : plan;
}
type Trace = NonNullable<FlowPlan["seedTrace"]>;
type Requirement = Trace["items"][number];
/** 只固化可进入计划的要求与来源，不附带整轮对话。 */
export function seedTrace(seed: TaskSeed): Trace {
  const warnings = seedWarnings(seed);
  if (warnings.length && !seed.review?.trim())
    throw Error(warnings[0] + "，请在任务草稿补充处理说明");
  return {
    revision: seed.revision ?? 0,
    time: seed.time,
    thread: seed.thread,
    turn: seed.turn,
    goal: seed.goal,
    scope: seed.scope,
    constraints: seed.constraints ?? "",
    inputs: seed.inputs,
    delivery: seed.output,
    review: seed.review ?? "",
    items: seedRequirements(seed),
  };
}
/** 条件名称用于列表，正文和完整判断方法始终进入验证节点。 */
function criterionTitle(item: Requirement) {
  return (
    item.id +
    " · " +
    (item.text.length > 150
      ? item.text.slice(0, 145) + "…（见完整原文）"
      : item.text)
  );
}
/** 由一条原始条件建立独立的人工举证节点，并纳入最终汇合。 */
function includeRequirement(plan: FlowPlan, item: Requirement): FlowPlan {
  const id = "proof." + item.id;
  const n = newNode(
    id,
    "补充验证",
    "person",
    "人工举证",
    ["A"],
    "原始验收 " + item.id,
  );
  n.check = item.text;
  n.criteria = [item.id];
  n.input = "对照 " + item.id + " 提供独立证据、实际结果与结论";
  const nodes = plan.nodes
    .filter((t) => t.id !== id)
    .map((t) =>
      t.kind === "组合验收"
        ? { ...t, deps: [...t.deps.filter((d) => d !== id), id] }
        : t,
    );
  nodes.splice(
    nodes.findIndex((t) => t.kind === "组合验收"),
    0,
    n,
  );
  return {
    ...plan,
    nodes,
    criteria: [
      ...plan.criteria.filter((c) => c.id !== item.id),
      { id: item.id, title: criterionTitle(item), required: true },
    ],
  };
}
/** 各模板按自己的节点和条件余量转换，超出边界时拒绝生成截断的计划。 */
export function applySeed(base: FlowPlan, seed: TaskSeed): FlowPlan {
  const issues = seedLimits(seed, base.nodes.length, base.criteria.length);
  if (issues.length) throw Error(issues.join("。"));
  const trace = seedTrace(seed);
  const plan: FlowPlan = {
    ...base,
    seed: seed.id,
    seedTrace: trace,
    name: seed.goal.trim().slice(0, 80) || base.name,
    goal: seed.goal.trim() || base.goal,
    scope: seed.scope || base.scope,
    inputs: seed.inputs,
    delivery: seed.output || base.delivery,
  };
  return trace.items.reduce(includeRequirement, plan);
}
/** 排除需要独立说明，恢复按原编号重新生成。避免破坏已有下游的材料引用。 */
export function setRequirement(
  plan: FlowPlan,
  id: string,
  reason?: string,
): FlowPlan {
  const item = plan.seedTrace?.items.find((r) => r.id === id);
  if (!item) return plan;
  const exclusions = plan.exclusions?.filter((x) => x.id !== id) ?? [];
  if (reason === undefined)
    return includeRequirement({ ...plan, exclusions }, item);
  const nodeId = "proof." + id;
  if (
    plan.nodes.some(
      (n) =>
        n.kind !== "组合验收" &&
        (n.deps.includes(nodeId) || n.parent === nodeId),
    )
  )
    throw Error("请先解除使用这条验收证据的下游依赖");
  const next = removeSteps(plan, [nodeId]);
  return {
    ...next,
    criteria: next.criteria.filter((c) => c.id !== id),
    exclusions: [...exclusions, { id, reason }],
  };
}
/** 即使同时删除条件和节点，仍从冻结的原始清单反向逐项查缺。 */
export function requirementGaps(plan: FlowPlan) {
  const issues: FlowIssue[] = [];
  const trace = plan.seedTrace,
    exclusions = plan.exclusions ?? [];
  for (const c of plan.criteria) {
    if (!c.fields?.length) continue;
    if (
      !plan.parity ||
      !trace?.items.some((r) => r.id === c.id) ||
      new Set(c.fields).size !== c.fields.length ||
      c.fields.some((x) => !plan.parity!.fields.includes(x))
    )
      issues.push({
        node: "proof." + c.id,
        reason: c.id + " · 请在验收与预算核对已移除或重复的关联字段",
      });
  }
  if (!trace) return issues;
  const join = plan.nodes.find((n) => n.kind === "组合验收");
  const included = new Set(join ? ancestors(plan, [join.id]) : []);
  if (
    new Set(trace.items.map((r) => r.id)).size !== trace.items.length ||
    new Set(exclusions.map((x) => x.id)).size !== exclusions.length ||
    exclusions.some((x) => !trace.items.some((r) => r.id === x.id))
  )
    issues.push({ reason: "草稿要求或排除编号重复、缺失" });
  for (const r of trace.items) {
    const c = plan.criteria.find((t) => t.id === r.id),
      node = "proof." + r.id,
      n = plan.nodes.find((t) => t.id === node),
      excluded = exclusions.find((e) => e.id === r.id);
    if (excluded) {
      if (!excluded.reason.trim() || c || n)
        issues.push({ reason: r.id + " · 请说明排除依据并核对节点" });
    } else if (
      !c?.required ||
      c.title !== criterionTitle(r) ||
      !n?.required ||
      n.tool !== "人工举证" ||
      n.kind !== "补充验证" ||
      !n.criteria.includes(r.id) ||
      n.check !== r.text ||
      !included.has(node) ||
      n.when ||
      plan.alternatives?.some((a) => a.nodes.includes(node))
    )
      issues.push({
        reason:
          r.id +
          " · 原始要求缺少独立必需验证，请在验收与预算恢复或记录排除依据",
        node: n?.id,
      });
  }
  return issues;
}
/** 自由画布只保留公共验收门槛，不引入无关的仓库和产品。 */
export function freeCriteria(): FlowPlan["criteria"] {
  return [
    { id: "match", title: "每个必需任务都有符合条件的证据", required: true },
  ];
}
/** 提供独立的起点、汇合与报告，具体工作由使用者拖入画布。 */
export function freePlan(): FlowPlan {
  const base = releasePlan([]);
  const a = newNode("A", "范围", "planner", "本机规则", [], "开始");
  a.check = "确认任务目标与范围";
  a.input = "目标、材料和约束";
  const e = newNode("E", "组合验收", "judge", "本机规则", [], "组合验收");
  e.check = "逐项核对必需条件和有效证据";
  e.criteria = ["match"];
  return {
    ...base,
    free: true,
    name: "自定义工作流",
    goal: "",
    scope: "按所选输入处理，不自动外发材料",
    criteria: freeCriteria(),
    nodes: [
      a,
      e,
      newNode("F", "报告", "writer", "本机规则", ["E"], "生成报告"),
    ],
  };
}
/** 仅保留可编辑字段，防止把运行授权或旧角色快照写入新计划。 */
export function editable(plan: SavedPlan) {
  const { updated: _, agents: __, skillBook: ___, ...data } = plan;
  return data;
}
/** 找到目标分支的全部前置依赖，试跑不默认包含兄弟节点。 */
export function ancestors(plan: FlowPlan, targets: string[]) {
  const ids = new Set(targets);
  for (const id of ids)
    for (const dep of plan.nodes.find((n) => n.id === id)?.deps ?? [])
      ids.add(dep);
  return [...ids];
}
/** 标出所有派生结论，保留无关分支的有效结果。 */
export function impacted(plan: FlowPlan, targets: string[]) {
  const ids = new Set(targets);
  for (const id of ids)
    for (const node of plan.nodes) if (node.deps.includes(id)) ids.add(node.id);
  return [...ids];
}
/** 兼容早期只保存跳过原因文字的运行。其他状态一律不计为跳过。 */
export function skippedBy(step: Step): Step["skip"] {
  if (step.state !== "已跳过") return;
  if (step.skip) return step.skip;
  if (step.error === "已取消") return "取消";
  if (step.error?.startsWith("已有等价证据")) return "等价";
  if (step.error === "不在本次试跑范围") return "试跑范围外";
  return "条件";
}
/** 重跑已采用的等价证据时，需要重新开放跳过的备选。确认页与引擎共用这一影响范围。 */
export function rerunImpact(run: FlowRun, ids: string[]) {
  let affected = impacted(run.plan, ids);
  const groups = run.plan.alternatives ?? [];
  const skipped = new Set(
    run.steps.filter((s) => skippedBy(s) === "等价").map((s) => s.id),
  );
  // 新开放的备选也可能影响下一组等价证据，直到没有新增节点为止。
  while (skipped.size) {
    const more = groups
      .filter((g) => g.nodes.some((id) => affected.includes(id)))
      .flatMap((g) =>
        g.nodes.filter((id) => skipped.has(id) && !affected.includes(id)),
      );
    if (!more.length) break;
    affected = impacted(run.plan, [...affected, ...more]);
  }
  return run.selected
    ? affected.filter((id) => run.selected!.includes(id))
    : affected;
}
/** 检查覆盖、依赖、归属、结果冲突和角色职责。缺权限留到授权页处理。 */
export function inspectPlan(
  plan: FlowPlan,
  agents: AgentConfig[],
  branch?: string,
  book: FlowSkill[] = ("skillBook" in plan
    ? (plan as SavedPlan).skillBook
    : undefined) ?? [],
) {
  const issues: FlowIssue[] = [],
    active = branch ? ancestors(plan, [branch]) : plan.nodes.map((n) => n.id);
  const subjects = new Set(plan.subjects.map((x) => x.id)),
    ids = new Set(plan.nodes.map((x) => x.id)),
    criteria = new Set(plan.criteria.map((x) => x.id));
  /** 合并同一节点重复出现的检查提示。 */
  const issue = (reason: string, node?: string) => {
    if (!issues.some((x) => x.node === node && x.reason === reason))
      issues.push({ node, reason });
  };
  issues.push(...requirementGaps(plan), ...mrGaps(plan));
  if (!plan.goal.trim() || !plan.delivery.trim()) issue("缺少目标或交付物");
  if (
    plan.subjects.some((x) => !x.name.trim()) ||
    (!plan.free && !plan.subjects.length) ||
    subjects.size !== plan.subjects.length ||
    plan.subjects.some((s) =>
      plan.subjects.some(
        (t) =>
          s.id !== t.id &&
          s.name.trim() === t.name.trim() &&
          (!sourceMR(plan, s.id) || !sourceMR(plan, t.id)),
      ),
    )
  )
    issue("目标仓库为空或名称、编号重复");
  if (ids.size !== plan.nodes.length) issue("任务编号重复");
  if (branch && !ids.has(branch)) issue("试跑分支不存在");
  if (
    plan.criteria.some(
      (c) =>
        !c.title.trim() &&
        (!branch ||
          plan.nodes.some(
            (n) => active.includes(n.id) && n.criteria.includes(c.id),
          )),
    )
  )
    issue("请在验收与预算中补齐自定义条件");
  if (!criteria.size || criteria.size !== plan.criteria.length)
    issue("验收条件为空或编号重复");
  /** 按业务类别核对计划骨架和额外检查。 */
  const byKind = (kind: FlowNode["kind"]) =>
    plan.nodes.filter((n) => n.kind === kind);
  for (const kind of ["范围", "组合验收", "报告"] as const)
    if (byKind(kind).length !== 1) issue("必须有一个" + kind + "节点");
  const start = byKind("范围")[0],
    join = byKind("组合验收")[0],
    report = byKind("报告")[0];
  const included = new Set(join ? ancestors(plan, [join.id]) : []);
  if (
    report &&
    join &&
    (!report.deps.includes(join.id) || report.deps.length !== 1)
  )
    issue("报告必须从组合验收取得结论", report.id);
  if (!branch) {
    for (const c of plan.free
      ? freeCriteria()
      : coreCriteria(!!plan.parity, plan.requireDiscussion)) {
      const actual = plan.criteria.find((x) => x.id === c.id);
      if (!actual?.required || actual.title !== c.title)
        issue("请保留内置条件，额外要求请单独添加 · " + c.title);
    }
    if (plan.free) {
      if (plan.parity || byKind("单端检查").length)
        issue("请用跨端计划承载成对的单端检查");
      if (
        !plan.nodes.some(
          (n) => n.required && n.tool !== "本机规则" && included.has(n.id),
        )
      )
        issue("请添加至少一个接入验收的必需任务");
    } else if (plan.parity) {
      const { condition, fields } = plan.parity;
      if (
        !condition.trim() ||
        !fields.length ||
        fields.some((x) => !x.trim()) ||
        new Set(fields).size !== fields.length
      )
        issue("请填写唯一的字段清单及共同业务条件");
      if (
        plan.subjects.length !== 2 ||
        new Set(plan.subjects.map((x) => x.environment)).size !== 1
      )
        issue("跨端比对需要同一环境中的两个不同对象");
      for (const s of plan.subjects) {
        if (!s.sha || !s.environment) issue(s.name + " 缺少版本或环境");
        if (
          byKind("单端检查").filter(
            (n) => n.subject === s.id && n.required && included.has(n.id),
          ).length !== 1
        )
          issue(s.name + " 需要唯一的必需单端检查");
      }
      if (byKind("审核").length || byKind("构建").length)
        issue("跨端场景不接收仓库审核和构建结果");
    } else {
      if (byKind("单端检查").length) issue("提测计划不能混用跨端字段");
      const localProduct = plan.space && !plan.spaceAuth && plan.product.trim();
      if (
        !/^[1-9]\d*$/.test(plan.story) ||
        (!localProduct && !/^[1-9]\d*$/.test(plan.product))
      )
        issue("请填写产品和需求编号");
      for (const s of plan.subjects) {
        for (const k of ["审核", "构建"] as const) {
          const matches = byKind(k).filter(
            (n) =>
              n.subject ===
                (k === "构建" && s.sharedBuild ? s.sharedBuild : s.id) &&
              n.required &&
              included.has(n.id),
          );
          if (!matches.length) issue(s.name + " 缺少必需" + k + "节点");
          if (matches.length > 1)
            issue(s.name + " 重复" + k + "，请合并或明确等价备选");
        }
      }
      if (!plan.block.length) issue("请选择明确的缺陷阻塞优先级");
      if (!byKind("缺陷").some((x) => included.has(x.id) && x.required))
        issue("缺少需求缺陷检查");
    }
    for (const c of plan.criteria)
      if (
        c.required &&
        !plan.nodes.some(
          (n) =>
            included.has(n.id) &&
            n.required &&
            n.criteria.includes(c.id) &&
            !["范围", "报告"].includes(n.kind) &&
            (n.kind !== "组合验收" || c.id === "match"),
        )
      )
        issue("无人负责条件 · " + c.title);
  }
  const outputs = new Set<string>();
  for (const n of plan.nodes.filter((x) => active.includes(x.id))) {
    const role = agents.find((a) => a.id === n.agent);
    /** 把单项缺口关联到可直接定位的节点。 */
    const fail = (why: string) => issue(n.name + " · " + why, n.id);
    if (!role || !role.tools.includes(n.tool)) fail("执行角色不允许该工具");
    if (n.skills?.length) for (const why of skillFit(n, role, book)) fail(why);
    const allowed: Record<FlowNode["kind"], FlowNode["tool"][]> = {
      范围: ["本机规则"],
      审核: ["GitLab", "人工举证"],
      构建: ["Jenkins", "人工举证"],
      缺陷: ["禅道", "人工举证"],
      单端检查: ["人工举证"],
      补充验证: ["人工举证"],
      分析: ["模型"],
      组合验收: ["本机规则"],
      报告: ["本机规则"],
    };
    if (!allowed[n.kind].includes(n.tool)) fail("工具与输入输出类型不兼容");
    if (
      n.tool === "模型" &&
      ((!role?.choice && !n.recipe) || n.verify !== "本人")
    )
      fail("模型需要固定接收方并由本人复核");
    if (
      (n.subject && !subjects.has(n.subject)) ||
      (["审核", "构建", "单端检查"].includes(n.kind) && !n.subject)
    )
      fail("未指定有效仓库");
    if (!n.name.trim()) fail("请填写节点名称");
    const standard = ruleCriteria[n.kind];
    if (
      standard &&
      (!plan.free || n.kind === "组合验收") &&
      n.required &&
      (n.kind !== "缺陷" || (!n.recipe && !plan.parity)) &&
      !n.criteria.includes(standard)
    )
      fail("未对应本项内置验收条件");
    if (n.tool === "本机规则") {
      const check =
        plan.free && n.kind === "范围"
          ? "确认任务目标与范围"
          : plan.free && n.kind === "组合验收"
            ? "逐项核对必需条件和有效证据"
            : plan.parity && n.kind === "范围"
              ? "确认目标端、版本、环境与比对范围"
              : plan.parity && n.kind === "组合验收"
                ? "同一业务条件逐字段比对及提交结果一致"
                : builtinAgents.find((x) => x.id === ruleRoles[n.kind])
                    ?.verification;
      if (
        n.check !== check ||
        n.criteria.some((id) => n.kind !== "组合验收" || id !== "match")
      )
        fail("本机规则仅验证内置标准，其他条件请分配给执行节点");
    }
    if (
      ["范围", "组合验收", "报告"].includes(n.kind) &&
      (!n.required || n.verify !== "规则")
    )
      fail("本机规则必须执行且不能替换为人工判断");
    if (!n.input.trim() || !n.output.trim() || !n.check.trim())
      fail("缺少输入、交付物或验证方法");
    if (outputs.has(n.output.trim())) fail("交付物重名，可能相互覆盖");
    outputs.add(n.output.trim());
    if (n.criteria.some((k) => !criteria.has(k))) fail("引用不存在的验收条件");
    if (!["范围", "报告", "组合验收"].includes(n.kind)) {
      if (!n.criteria.length) fail("未关联任何验收条件");
      if (!branch && !included.has(n.id)) fail("节点未进入组合验收");
      if (start && !ancestors(plan, n.deps).includes(start.id))
        fail("未依赖范围确认");
    }
    if (n.kind === "范围" && n.deps.length) fail("范围节点不能依赖执行结果");
    if (
      n.deps.some((d) => !ids.has(d)) ||
      new Set(n.deps).size !== n.deps.length
    )
      fail("缺少前置节点或依赖重复");
    if (n.parent && !ids.has(n.parent)) fail("归属节点不存在");
    if (
      !n.recipe &&
      ((n.tool === "GitLab" && !n.mr) ||
        (n.tool === "Jenkins" && !n.build) ||
        (n.tool === "禅道" && !n.auth))
    )
      fail("请选择本次只读资源");
    if (
      n.kind === "单端检查" &&
      (!plan.parity?.condition.trim() ||
        !plan.parity.fields.length ||
        !plan.subjects.find(
          (x) => x.id === n.subject && x.sha && x.environment,
        ))
    )
      fail("请补全场景、版本与字段");
    if (
      plan.free &&
      n.kind === "缺陷" &&
      (!plan.product.trim() || !plan.story.trim() || !plan.block.length)
    )
      fail("请在目标与范围填写产品、需求和阻塞优先级");
    if (n.tool === "禅道") {
      if (plan.spaceAuth && n.auth && n.auth !== plan.spaceAuth)
        fail("禅道账号与关联需求不一致，请重新选择");
      if (![plan.product, plan.story].every((x) => /^[1-9]\d*$/.test(x)))
        fail("只读查询需要有效产品和需求编号");
    }
    if (n.logs && n.tool !== "Jenkins")
      fail("只有指定 Jenkins 构建可以申请读取日志");
    if (n.kind === "审核" || n.kind === "构建") {
      const s = plan.subjects.find((s) => s.id === n.subject);
      if (
        !s?.sha ||
        ((!plan.free || n.kind === "审核") && !s.branch) ||
        ((!plan.free || n.kind === "构建") && (!s.environment || !s.job))
      )
        fail("请补全目标提交、分支、环境与 Job");
      if (s?.mergeSha && !s.mergeProof.trim())
        fail("请提供合并提交与审核版本的关联依据");
    }
  }
  for (const type of ["依赖", "归属"]) {
    const done = new Set<string>();
    /** 深度优先记录具体循环路径。 */
    function visit(id: string, path: string[]) {
      if (path.includes(id)) {
        issue(
          type + "循环 · " + [...path.slice(path.indexOf(id)), id].join(" → "),
          id,
        );
        return;
      }
      if (done.has(id)) return;
      const n = plan.nodes.find((x) => x.id === id);
      if (!n) return;
      for (const d of type === "依赖" ? n.deps : n.parent ? [n.parent] : [])
        visit(d, [...path, id]);
      done.add(id);
    }
    for (const id of active) visit(id, []);
  }
  return [...issues, ...routingIssues(plan, active, branch)];
}
/** 运行节点以唯一编号定位，拒绝按位置复用。 */
export function stepOf(run: FlowRun, id: string): Step {
  const step = run.steps.find((x) => x.id === id);
  if (!step) throw new Error("节点不存在");
  return step;
}

/** 从计划移除指定子项时清理引用，缺少的必需条件仍留在计划检查中。 */
export function removeSteps(plan: FlowPlan, ids: string[]): FlowPlan {
  return {
    ...plan,
    layout: plan.layout?.filter((x) => !ids.includes(x.id)),
    alternatives: plan.alternatives?.filter(
      (g) => !g.nodes.some((id) => ids.includes(id)),
    ),
    nodes: plan.nodes
      .filter((n) => !ids.includes(n.id))
      .map((n) => ({
        ...n,
        parent: n.parent && ids.includes(n.parent) ? "A" : n.parent,
        when: n.when && ids.includes(n.when.from) ? undefined : n.when,
        transfers: n.transfers?.filter((t) => !ids.includes(t.from)),
        deps: n.deps.filter((d) => !ids.includes(d)),
      })),
  };
}
/** 仅补齐新增仓库的依赖，手工改过的角色、条件与顺序继续保留。 */
export function withSubjects(plan: FlowPlan, subjects: Subject[]) {
  const base = removeSteps(
    plan,
    plan.nodes
      .filter((n) => n.subject && !subjects.some((s) => s.id === n.subject))
      .map((x) => x.id),
  );
  const nodes = base.nodes;
  const fresh = releasePlan(subjects).nodes.filter(
    (n) =>
      n.subject &&
      !nodes.some((x) => x.subject === n.subject && x.kind === n.kind),
  );
  for (const node of nodes) {
    if (node.kind === "组合验收")
      node.deps = [...node.deps, ...fresh.map((n) => n.id)];
    const next = subjects.find((x) => x.id === node.subject),
      old = plan.subjects.find((x) => x.id === node.subject);
    if (!next || !old || subjectLabel(next) === subjectLabel(old)) continue;
    const before = subjectLabel(old) + " · " + node.kind,
      after = subjectLabel(next) + " · " + node.kind;
    if (node.name === before) node.name = after;
    if (node.output.startsWith(before))
      node.output = after + node.output.slice(before.length);
  }
  const i = nodes.findIndex((x) => x.kind === "缺陷" || x.kind === "组合验收");
  nodes.splice(i < 0 ? nodes.length : i, 0, ...fresh);
  return { ...base, nodes, subjects };
}
/** 合并只收起未配置的独立构建，不能丢弃额外依赖、技能、子流程或已绑定的资源。 */
export function shareBuild(plan: FlowPlan, id: string, ownerId: string) {
  const subject = plan.subjects.find((s) => s.id === id);
  if (!subject) throw Error("请先选定本次 MR");
  const owner = buildOwners(plan, id).find((s) => s.id === ownerId);
  if (
    ownerId &&
    (!owner ||
      !owner.job ||
      !owner.environment ||
      !owner.mergeSha ||
      !owner.mergeProof.trim())
  )
    throw Error("请先在本次目标填写 Job、环境、合并提交与依据");
  const reason = sourceMR(plan, id)?.reason.trim();
  if (owner && !reason) throw Error("请先填写当前 MR 的合并覆盖依据");
  let base = plan;
  if (owner && !subject.sharedBuild) {
    const build = plan.nodes.find((n) => n.subject === id && n.kind === "构建");
    const original = releasePlan([subject]).nodes.find(
      (n) => n.kind === "构建",
    );
    if (
      !build ||
      !original ||
      subject.recipe ||
      JSON.stringify(flowNode.parse(build)) !==
        JSON.stringify(flowNode.parse(original)) ||
      plan.alternatives?.some((x) => x.nodes.includes(build.id)) ||
      plan.nodes.some(
        (n) =>
          (n.kind !== "组合验收" && n.deps.includes(build.id)) ||
          n.parent === build.id ||
          n.when?.from === build.id ||
          n.transfers?.some((t) => t.from === build.id),
      )
    )
      throw Error(
        "独立构建已配置或被引用，请保留独立检查或先解除引用并恢复默认节点",
      );
    base = removeSteps(plan, [build.id]);
  }
  return withSubjects(
    base,
    base.subjects.map((s) =>
      s.id !== id
        ? s
        : {
            ...s,
            sharedBuild: owner?.id,
            mergeSha: owner?.mergeSha ?? "",
            mergeProof: owner ? reason! : "",
            job: owner?.job ?? s.job,
            environment: owner?.environment ?? s.environment,
          },
    ),
  );
}
/** 明确选取一条 MR 时只调整该条的审核、构建及必要连线。变更提交后不沿用旧构建。 */
export function chooseMR(
  plan: FlowPlan,
  identity: string,
  decision: MRCandidate["decision"],
): FlowPlan {
  const list = plan.mrs ?? [],
    row = list.find((c) => c.identity === identity);
  if (!row) return plan;
  const prior = plan.subjects.find((s) => s.id === row.subject);
  let next = plan,
    subject: string | undefined;
  if (decision === "本次目标" || decision === "合并覆盖") {
    const reusable =
      prior ??
      plan.subjects.find(
        (s) =>
          !sourceMR(plan, s.id) &&
          s.name === row.repo &&
          (!s.sha || s.sha === row.sha) &&
          (!s.branch || s.branch === row.branch),
      );
    const s = reusable ?? newSubject(row.repo);
    const changed = s.sha !== row.sha || s.branch !== row.branch;
    subject = s.id;
    const target: Subject = {
      ...s,
      name: row.repo,
      sha: row.sha,
      branch: row.branch,
      mrLabel: list.some(
        (x) =>
          x.identity !== row.identity &&
          x.code === row.code &&
          x.repo === row.repo,
      )
        ? row.code + " · " + s.id.slice(0, 8)
        : row.code,
      sharedBuild:
        changed || decision !== "合并覆盖" ? undefined : s.sharedBuild,
      mergeSha: changed ? "" : s.mergeSha,
      mergeProof: changed ? "" : s.mergeProof,
    };
    const rest = plan.subjects.filter(
      (t) =>
        t.name !== "仓库 1" ||
        t.job ||
        t.sha ||
        t.branch ||
        t.recipe ||
        t.id === s.id,
    );
    next = withSubjects(
      plan,
      reusable
        ? rest.map((t) => (t.id === s.id ? target : t))
        : [...rest, target],
    );
    next.nodes = next.nodes.map((n) =>
      n.subject !== subject
        ? n
        : n.kind === "审核"
          ? { ...n, mr: row.identity }
          : n.kind === "构建" && changed
            ? { ...n, build: undefined, logs: undefined }
            : n,
    );
  } else if (prior)
    next = withSubjects(
      plan,
      plan.subjects.filter((s) => s.id !== prior.id),
    );
  return {
    ...next,
    mrs: list.map((c) =>
      c !== row
        ? c
        : {
            ...c,
            decision,
            subject,
            split: undefined,
            reason: row.decision === decision ? row.reason : "",
          },
    ),
  };
}
/** 明确刷新后保留未变的选择，出现新成员或版本漂移时交回本人确认。 */
export function syncMRs(plan: FlowPlan, rows: MRCandidate[], initial = false) {
  const prior = new Map((plan.mrs ?? []).map((x) => [x.identity, x]));
  const list = rows.map((c) => {
    const old = prior.get(c.identity);
    prior.delete(c.identity);
    return old && sameMR(old, c)
      ? old
      : old?.subject
        ? { ...c, subject: old.subject }
        : c;
  });
  const removed = new Set(
    [...prior.values()].map((x) => x.subject).filter(Boolean),
  );
  let next: FlowPlan = {
    ...(removed.size
      ? withSubjects(
          plan,
          plan.subjects.filter((s) => !removed.has(s.id)),
        )
      : plan),
    mrs: list,
  };
  if (initial)
    for (const r of rows) {
      if (
        r.missing ||
        rows.filter((c) => c.repo === r.repo).length !== 1 ||
        next.subjects.length >= 40
      )
        continue;
      next = chooseMR(next, r.identity, "本次目标");
    }
  return next;
}
/** 拆分仅保存指定 MR 的新提测草稿。其他目标留在原计划，不复制原授权和证据。 */
export function splitMR(plan: FlowPlan, identity: string) {
  const row = plan.mrs?.find((c) => c.identity === identity && !c.missing);
  if (!row) throw Error("请先刷新 MR 清单");
  const fresh: FlowPlan = {
    ...releasePlan([]),
    space: plan.space,
    spaceAuth: plan.spaceAuth,
    product: plan.product,
    story: plan.story,
    name: (row.repo + " " + row.code + " · 独立检查").slice(0, 180),
    goal: "独立核对 " + row.repo + " " + row.code,
    mrs: plan.mrs?.map((c) => ({
      ...c,
      decision: "本次排除" as const,
      subject: undefined,
      split: undefined,
      reason:
        "仅检查 " +
        row.repo +
        " " +
        row.code +
        "，其余范围见来源计划 " +
        plan.name,
    })),
  };
  return chooseMR(fresh, identity, "本次目标");
}
/** 拆分独立验收项或追加分析，保留显式的前置关系和汇合入口。 */
export function extraStep(
  plan: FlowPlan,
  kind: "分析" | "补充验证",
  from?: FlowNode,
) {
  const id = crypto.randomUUID(),
    name =
      (kind === "分析" ? "分析建议" : "补充验证") +
      " " +
      (plan.nodes.filter((n) => n.kind === kind).length + 1);
  const n = newNode(
    id,
    kind,
    kind === "分析" ? "analyst" : "person",
    kind === "分析" ? "模型" : "人工举证",
    from ? from.deps : ["A"],
    name,
    from?.subject,
  );
  n.parent = from?.id ?? "A";
  n.criteria = from?.criteria.length ? [...from.criteria] : [id];
  n.required = from?.required ?? kind !== "分析";
  const nodes = plan.nodes.map((a) =>
    a.kind === "组合验收" ? { ...a, deps: [...a.deps, id] } : a,
  );
  nodes.splice(
    Math.max(
      1,
      nodes.findIndex((x) => x.kind === "组合验收"),
    ),
    0,
    n,
  );
  const criteria = from?.criteria.length
    ? plan.criteria
    : [...plan.criteria, { id, title: name, required: n.required }];
  return { ...plan, nodes, criteria };
}
/** 变更清单在另存前展示降低门槛、移除范围和费用变化，确认后才保存新版。 */
export function planChanges(
  a: FlowPlan,
  b: FlowPlan,
  book: FlowSkill[] = [],
  agents: AgentConfig[] = [],
) {
  const guideNames = new Map(book.map((s) => [s.id + "@" + s.version, s.name]));
  const roleNames = new Map(agents.map((a) => [a.id, a.name]));
  /** 运行比较可直接读各自的角色快照；编辑时优先用当前目录解释变化。 */
  function role(plan: FlowPlan, id: string) {
    return (
      (plan as Partial<SavedPlan>).agents?.find((s) => s.id === id)?.name ??
      roleNames.get(id) ??
      id
    );
  }
  /** 列出直接选择的技能与固定版本，前置说明另在授权预览里完整展示。 */
  function skills(plan: FlowPlan, n: FlowNode) {
    return (
      n.skills
        ?.map(
          (x) =>
            ((plan as Partial<SavedPlan>).skillBook?.find(
              (s) => s.id === x.id && s.version === x.version,
            )?.name ??
              guideNames.get(x.id + "@" + x.version) ??
              x.id) +
            " v" +
            x.version,
        )
        .join("、") || "无"
    );
  }
  /** 相同字段名可能来自不同输入，变更文案始终保留来源任务。 */
  function handoff(plan: FlowPlan, n: FlowNode) {
    return (
      n.transfers
        ?.map(
          (t) =>
            (plan.nodes.find((x) => x.id === t.from)?.name ?? t.from) +
            " · " +
            exchange[t.field][0],
        )
        .join("、") || "无"
    );
  }
  /** 说明适用条件，区分仅有先后顺序和按结论跳转。 */
  function gate(plan: FlowPlan, n: FlowNode) {
    return n.when
      ? (plan.nodes.find((x) => x.id === n.when!.from)?.name ?? n.when.from) +
          " 为" +
          n.when.grade
      : "前置完成";
  }
  const out: string[] = [];
  if (JSON.stringify(a.exclusions ?? []) !== JSON.stringify(b.exclusions ?? []))
    out.push(
      "草稿排除决定已调整 · " +
        (b.exclusions?.map((x) => x.id + " " + x.reason).join("、") ||
          "已全部恢复"),
    );
  if (JSON.stringify(a.mrs ?? []) !== JSON.stringify(b.mrs ?? []))
    out.push("调整 MR 范围 · " + (b.mrs?.map(mrText).join("，") || "已解除"));
  for (const x of a.subjects) {
    const y = b.subjects.find((s) => s.id === x.id);
    if (!y) out.push("移除目标 " + x.name);
    else if (JSON.stringify(x) !== JSON.stringify(y))
      out.push(
        "更新目标 " + x.name + " · " + x.sha + " → " + y.name + " · " + y.sha,
      );
  }
  for (const x of b.subjects)
    if (!a.subjects.some((s) => s.id === x.id))
      out.push("新增目标 " + x.name + " · " + x.sha);
  for (const x of a.criteria) {
    const y = b.criteria.find((s) => s.id === x.id);
    if (y && JSON.stringify(x.fields ?? []) !== JSON.stringify(y.fields ?? []))
      out.push(
        x.id +
          " 关联字段 " +
          (x.fields?.join("、") || "无") +
          " → " +
          (y.fields?.join("、") || "无"),
      );
    if (!y) out.push("移除条件 " + x.title);
    else if (y.title !== x.title || y.required !== x.required)
      out.push(
        "调整条件 " +
          x.title +
          " → " +
          y.title +
          (y.required ? "（必需）" : "（仅参考）"),
      );
  }
  for (const c of b.criteria)
    if (!a.criteria.some((x) => x.id === c.id))
      out.push(
        "新增条件 " + c.title + (c.required ? "（必需）" : "（仅参考）"),
      );
  for (const n of a.nodes) {
    const y = b.nodes.find((x) => x.id === n.id);
    if (!y) out.push("移除节点 " + n.name);
    else if (JSON.stringify(n) !== JSON.stringify(y)) {
      const changes: string[] = [];
      if (n.name !== y.name) changes.push("更名为 " + y.name);
      if (n.tool !== y.tool) changes.push("工具 " + n.tool + " → " + y.tool);
      if (n.agent !== y.agent)
        changes.push("执行者 " + role(a, n.agent) + " → " + role(b, y.agent));
      if (JSON.stringify(n.skills ?? []) !== JSON.stringify(y.skills ?? []))
        changes.push("技能 " + skills(a, n) + " → " + skills(b, y));
      for (const id of n.deps.filter((x) => !y.deps.includes(x)))
        changes.push(
          "移除依赖 " + (a.nodes.find((x) => x.id === id)?.name ?? id),
        );
      for (const id of y.deps.filter((x) => !n.deps.includes(x)))
        changes.push(
          "新增依赖 " + (b.nodes.find((x) => x.id === id)?.name ?? id),
        );
      if (
        JSON.stringify(n.transfers ?? []) !== JSON.stringify(y.transfers ?? [])
      )
        changes.push("交接 " + handoff(a, n) + " → " + handoff(b, y));
      if (JSON.stringify(n.when) !== JSON.stringify(y.when))
        changes.push("条件 " + gate(a, n) + " → " + gate(b, y));
      if (n.required !== y.required)
        changes.push(y.required ? "改为必需" : "改为仅参考");
      if (n.verify !== y.verify)
        changes.push("验证方式 " + n.verify + " → " + y.verify);
      if (n.check !== y.check) changes.push("验收方法调整");
      if (n.input !== y.input || n.output !== y.output)
        changes.push("输入或交付物调整");
      if (n.logs !== y.logs)
        changes.push(y.logs ? "申请失败日志" : "取消失败日志");
      if (!!n.recipe !== !!y.recipe)
        changes.push(n.recipe ? "解除子流程绑定" : "绑定子流程");
      if (n.mr !== y.mr || n.build !== y.build || n.auth !== y.auth)
        changes.push("所选账号或资源变化");
      if (n.failure !== y.failure)
        changes.push("失败处理 " + n.failure + " → " + y.failure);
      out.push(
        "修改 " + n.name + " · " + (changes.join("，") || "任务配置调整"),
      );
    }
  }
  for (const n of b.nodes)
    if (!a.nodes.some((x) => x.id === n.id))
      out.push("新增节点 " + n.name + " · " + n.tool);
  if (a.free !== b.free) out.push("计划类型变化");
  if (a.requireSignature !== b.requireSignature)
    out.push(b.requireSignature ? "需要人工签收" : "取消强制签收");
  if (a.requireDiscussion !== b.requireDiscussion)
    out.push(b.requireDiscussion ? "要求讨论清零" : "不再要求讨论清零");
  if (a.block.join() !== b.block.join())
    out.push(
      "阻塞优先级 " +
        a.block.join("、") +
        " → " +
        (b.block.join("、") || "未设"),
    );
  if (JSON.stringify(a.limits) !== JSON.stringify(b.limits))
    out.push(
      "更新预算 · " +
        b.limits.calls +
        " 次模型调用，每项 " +
        b.limits.attempts +
        " 次尝试，限时 " +
        b.limits.minutes +
        " 分钟",
    );
  if (
    a.goal !== b.goal ||
    a.scope !== b.scope ||
    a.inputs !== b.inputs ||
    a.product !== b.product ||
    a.story !== b.story ||
    a.space !== b.space ||
    a.spaceAuth !== b.spaceAuth
  )
    out.push("目标、资料或需求范围有变化，请核对受影响的全部节点");
  if (JSON.stringify(a.parity) !== JSON.stringify(b.parity))
    out.push("跨端业务条件、字段清单或适用例外有变化");
  if (JSON.stringify(a.alternatives) !== JSON.stringify(b.alternatives))
    out.push("等价证据的范围或依据已修改");
  for (const s of b.subjects) {
    const old = a.subjects.find((x) => x.id === s.id)?.recipe;
    if (JSON.stringify(old) !== JSON.stringify(s.recipe))
      out.push(
        s.name +
          " 子流程 " +
          (old ? old.id + " v" + old.version : "未绑定") +
          " → " +
          (s.recipe ? s.recipe.id + " v" + s.recipe.version : "无"),
      );
  }
  return out;
}
/** 依赖分层仅用于展示，循环或断开的节点放到最后单列。 */
export function nodeLayers(nodes: FlowNode[]) {
  const pending = new Set(nodes.map((n) => n.id)),
    layers: FlowNode[][] = [];
  while (pending.size) {
    const group = nodes.filter(
      (n) => pending.has(n.id) && n.deps.every((x) => !pending.has(x)),
    );
    if (!group.length) {
      layers.push(nodes.filter((n) => pending.has(n.id)));
      break;
    }
    layers.push(group);
    for (const n of group) pending.delete(n.id);
  }
  return layers;
}
/** 需要明确接受的例外同时覆盖原始检查和跨来源不一致。 */
export function requiredExceptions(run: FlowRun) {
  return run.plan.nodes.filter(
    (n) =>
      n.required &&
      n.kind !== "报告" &&
      !run.plan.alternatives?.some(
        (g) =>
          g.nodes.includes(n.id) &&
          g.nodes.some(
            (id) =>
              stepOf(run, id).state === "已完成" &&
              stepOf(run, id).current?.grade === "通过",
          ),
      ) &&
      stepOf(run, n.id).current?.grade !== "通过",
  );
}
