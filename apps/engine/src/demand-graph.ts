import { demandStates } from "./demand-state";
import { randomUUID } from "node:crypto";
import {
  Problem,
  demandBoard,
  type DemandBoard,
  type DemandNode,
  type FlowNode,
  type FlowPlan,
} from "../../../packages/protocol/src";
import { exchange, type Recipe } from "../../../packages/protocol/src/blocks";
import { outputs } from "../../../packages/protocol/src/routing";
import { flattenRecipe } from "../../../packages/protocol/src/composition";

/** 对话随节点创建。人工任务不分配默认角色或权限。 */
export function addNode(
  b: DemandBoard,
  name: string,
  parent?: string,
  id: string = randomUUID(),
) {
  const n: DemandNode = {
    id,
    parent,
    revision: b.revision,
    name,
    goal: "",
    scope: "",
    check: "",
    delivery: "",
    required: true,
    kind: "人工",
    inputs: [],
    deps: [],
  };
  b.nodes.push(n);
  b.rooms.push({ id, node: id, turns: [] });
  return n;
}
/** 只接受本修订内可定位的引用。历史记录不具备创建执行授权的能力。 */
function inspectReferences(b: DemandBoard) {
  const valid = demandBoard.safeParse(b);
  if (!valid.success)
    throw new Problem(
      "需求记录格式不支持 · " + valid.error.issues[0].path.join("."),
    );
  const rooms = new Map(b.rooms.map((r) => [r.id, r])),
    nodes = new Map(b.nodes.map((n) => [n.id, n])),
    marks = new Set(b.marks.map((m) => m.id));
  if (
    b.main > b.revision ||
    b.id !== b.nodes[0].id ||
    b.rooms[0]?.id !== b.id ||
    !b.nodes[0].required ||
    !b.nodes[0].goal.trim()
  )
    throw new Problem("根任务或修订无效");
  if (rooms.size !== b.rooms.length || marks.size !== b.marks.length)
    throw new Problem("重复会话或标记");
  const annotations = new Map(b.annotations?.map(a => [a.id, a]));
  const answered = new Set<string>();
  if (annotations.size !== (b.annotations?.length ?? 0)) throw new Problem("批注身份重复");
  for (const note of annotations.values()) {
    const origin = note.source && rooms.get(note.source.room);
    // 从一轮文稿同时建出的子项共用父讨论原话。只有同笔建图记录能证明跨节点来源。
    const generated = note.source && origin?.node !== note.node && b.changes?.some(change =>
      change.op === "新增" && change.revision === note.revision && change.to.includes(note.node) &&
      change.source?.room === origin?.id && change.source?.turn === note.source?.turn);
    if (!nodes.has(note.node) || note.at > note.revision || note.revision > b.revision ||
        (note.source && (!origin || (origin.node !== note.node && !generated) || !origin.turns.includes(note.source.turn))))
      throw new Problem("批注引用失效，请保留原节点与来源");
    const question = note.replyTo && annotations.get(note.replyTo);
    if (note.kind === "回应" ? !question || question.node !== note.node ||
      question.kind !== "待澄清" || question.revision >= note.revision || answered.has(question.id) : !!note.replyTo)
      throw new Problem("批注回应引用无效");
    if (note.replyTo) answered.add(note.replyTo);
  }
  for (const r of b.rooms) {
    if (!nodes.has(r.node) || new Set(r.turns).size !== r.turns.length)
      throw new Problem("会话引用无效");
    if (
      r.path &&
      (r.path.revision > b.revision ||
        r.path.previous >= r.path.revision ||
        rooms.get(r.path.from)?.node !== r.node ||
        !r.path.active.includes(r.path.anchor) ||
        new Set(r.path.active).size !== r.path.active.length ||
        r.path.active.some((k) => !r.turns.includes(k)))
    )
      throw new Problem("讨论路径失效");
    if (!r.fork) {
      if (r.node !== r.id) throw new Problem("主对话身份不匹配");
      continue;
    }
    const parent = rooms.get(r.fork.room);
    if (
      nodes.has(r.id) ||
      parent?.node !== r.node ||
      !parent.turns.includes(r.fork.turn) ||
      r.fork.at > b.revision ||
      r.fork.marks.some((m) => !marks.has(m))
    )
      throw new Problem("分支来源无效");
  }
  for (const m of b.marks) {
    const target = rooms.get(m.room),
      source = rooms.get(m.from ?? m.room);
    if (
      !target ||
      !source ||
      (m.annotation && annotations.get(m.annotation)?.node !== target.node) ||
      source.node !== target.node ||
      !source.turns.includes(m.turn) ||
      (m.question && !source.turns.includes(m.question)) ||
      m.revision > b.revision ||
      m.recipients.some((id) => !nodes.has(id))
    )
      throw new Problem("决定或成果引用无效");
  }
  // 代次与尝试均由引擎占用。读取旧快照也要核对，避免同一代次再次进入队列。
  if (b.work) {
    const attempts = new Map(b.work.attempts.map((a) => [a.id, a]));
    const generations = new Set<string>();
    const open = new Set<string>();
    if (attempts.size !== b.work.attempts.length)
      throw new Problem("尝试身份重复");
    for (const a of b.work.attempts) {
      const key = [a.node, a.revision, a.generation].join(":");
      if (generations.has(key)) throw new Problem("同一任务修订的执行代次重复");
      if (a.snapshot > b.revision || a.revision > a.snapshot)
        throw new Problem("执行快照版本无效");
      generations.add(key);
      if (!["结束", "失败", "取消"].includes(a.state)) {
        if (open.has(a.node)) throw new Problem("同一任务有多个未终结尝试");
        open.add(a.node);
      }
    }
    for (const n of b.nodes) {
      if (!n.binding) continue;
      const a = attempts.get(n.binding.attempt);
      if (!a || a.node !== n.id || a.revision !== n.revision)
        throw new Problem("执行尝试与节点或修订不符");
    }
  }
  const requirements = new Map(b.requirements?.map((x) => [x.id, x]));
  if (requirements.size !== (b.requirements?.length ?? 0))
    throw new Problem("重复验收要求");
  for (const n of b.nodes) {
    if (
      !rooms.has(n.id) ||
      n.revision > b.revision ||
      (n.binding &&
        (n.binding.revision !== n.revision ||
          rooms.get(n.binding.branch)?.node !== n.id))
    )
      throw new Problem(n.name + " · 节点修订或执行绑定无效");
    if (n.requirements?.some((k) => !requirements.has(k)))
      throw new Problem(n.name + " · 验收要求不存在");
    if (
      (n.agent && n.kind !== "智能体") ||
      (n.tool &&
        n.kind !== "工具" &&
        !(
          (n.kind === "人工" && n.tool === "人工举证") ||
          (n.kind === "规则" && n.tool === "本机规则") ||
          (n.kind === "智能体" && n.tool === "模型")
        ))
    )
      throw new Problem(n.name + " · 工具超出节点类型范围");
  }
}
/** 两类环分别定位。先验证结构，再报告允许留空的草稿缺口。 */
export function inspectDemand(b: DemandBoard) {
  inspectReferences(b);
  const map = new Map(b.nodes.map((n) => [n.id, n])),
    issues: string[] = [];
  if (map.size !== b.nodes.length) throw new Problem("重复节点");
  for (const mode of ["归属", "依赖"]) {
    const done = new Set<string>(),
      stack = new Set<string>();
    /** 只沿一种关系递归，防止把父级与同级前置误当成环。 */
    function visit(n: DemandNode) {
      if (stack.has(n.id)) throw new Problem(n.name + " · " + mode + "环");
      if (done.has(n.id)) return;
      stack.add(n.id);
      const refs = mode === "归属" ? (n.parent ? [n.parent] : []) : n.deps;
      for (const ref of refs) {
        const target = map.get(ref);
        if (!target) throw new Problem(n.name + " · " + mode + "对象不存在");
        visit(target);
      }
      stack.delete(n.id);
      done.add(n.id);
    }
    b.nodes.forEach(visit);
  }
  const covered = new Set(
    b.nodes.filter((n) => n.required).flatMap((n) => n.requirements ?? []),
  );
  for (const item of b.requirements ?? [])
    if (item.required && !covered.has(item.id))
      issues.push("必需要求尚未覆盖 · " + item.title);
  for (const n of b.nodes) {
    if ((n.id === b.id) !== !n.parent)
      throw new Problem(n.name + " · 归属缺失或根节点被移动");
    if (
      new Set(n.deps).size !== n.deps.length ||
      (n.when && !n.deps.includes(n.when.from))
    )
      throw new Problem(n.name + " · 条件须指向直接前置");
    const keys = new Set<string>();
    for (const x of n.inputs) {
      const key = x.from + ":" + x.field;
      if (
        !n.deps.includes(x.from) ||
        keys.has(key) ||
        !outputs(map.get(x.from)?.operation ?? "分析").includes(x.field) ||
        exchange[x.field][1] !== x.type
      )
        throw new Problem(n.name + " · 重复或悬空输入 " + x.field);
      keys.add(key);
    }
    if (n.required && !n.check.trim()) issues.push(n.name + " · 缺验收标准");
    if (!n.delivery.trim()) issues.push(n.name + " · 待明确交付");
    if (
      n.kind === "工具" ||
      n.kind === "智能体" ||
      n.agent ||
      (n.tool && !["本机规则", "人工举证"].includes(n.tool))
    )
      issues.push(n.name + " · 未授权执行 " + (n.tool ?? n.kind));
  }
  for (const [id, state] of demandStates(b))
    if (state.blocked.includes("条件待定"))
      issues.push(map.get(id)!.name + " · 条件待定");
  return issues;
}
/** 只导入结构、字段与验收。旧实例的授权、收件人和文件均不跨越画布边界。 */
export function importNodes(
  b: DemandBoard,
  parent: string,
  source: string,
  rows: (Pick<
    FlowNode,
    | "id"
    | "kind"
    | "name"
    | "check"
    | "tool"
    | "required"
    | "deps"
    | "when"
    | "transfers"
    | "parent"
    | "input"
    | "output"
  > &
    Partial<Pick<FlowNode, "criteria"|"skills">>)[],
) {
  const ids = new Map(rows.map((n) => [n.id, randomUUID()]));
  if (ids.size !== rows.length) throw new Problem("重复步骤编号");
  /** 禁止缺失引用按名称回落到另一实例。 */
  function resolve(k: string) {
    const id = ids.get(k);
    if (!id) throw new Problem("模板缺少步骤 " + k);
    return id;
  }
  // 旧工作流的范围节点既是画布容器又是起始步骤。改由需求根承接容器职责，仍保留原执行依赖。
  const containers = new Set(
    rows.filter((r) => r.kind === "范围" && !r.parent).map((r) => r.id),
  );
  for (const row of rows) {
    const n = addNode(
      b,
      row.name,
      row.parent && !containers.has(row.parent) ? resolve(row.parent) : parent,
      resolve(row.id),
    );
    n.operation = row.kind;
    if(row.skills?.length)n.skills=row.skills.map(({id,version})=>({id,version}));
    if (row.criteria) n.requirements = [...row.criteria];
    n.origin = source + " / " + row.id;
    n.delivery = row.output;
    n.scope = row.input;
    n.check = row.check;
    n.required = row.required;
    n.tool = row.tool;
    n.kind =
      row.tool === "人工举证"
        ? "人工"
        : row.tool === "本机规则"
          ? "规则"
          : row.tool === "模型"
            ? "智能体"
            : "工具";
    n.deps = row.deps.map(resolve);
    n.when = row.when && { ...row.when, from: resolve(row.when.from) };
    n.inputs = (row.transfers ?? []).map((i) => ({
      ...i,
      from: resolve(i.from),
    }));
  }
}
/** 旧计划按当前编辑内容另存，保留原验收文字与必须覆盖的项目。 */
export function importPlan(b: DemandBoard, p: FlowPlan) {
  b.requirements = structuredClone(p.criteria);
  b.plan = { id: p.id, version: p.version };
  b.nodes[0].check = p.criteria
    .filter((c) => c.required)
    .map((c) => c.title)
    .join("\n");
  b.nodes[0].delivery = p.delivery;
  importNodes(b, b.id, p.id + " v" + p.version, p.nodes);
}
/** 每个模板内槽位只引用本次展开生成的节点。 */
export function importRecipe(
  b: DemandBoard,
  parent: string,
  r: Recipe,
  list: Recipe[],
) {
  const { steps, problems } = flattenRecipe(r, list);
  if (problems.length) throw new Problem(problems.join("、"));
  for (const ref of new Set(steps.map((s) => s.ref.id))) {
    const group = steps.filter((s) => s.ref.id === ref);
    importNodes(
      b,
      parent,
      ref + " v" + group[0].ref.version,
      group.map(({ op }) => ({
        ...op,
        id: op.slot,
        name: r.title + " · " + op.slot,
        input: "",
        output: "",
      })),
    );
  }
}
