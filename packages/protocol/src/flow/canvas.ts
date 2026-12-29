import type { FlowPlan, FlowNode, FlowRun, Step, AgentConfig } from "./flow";
import type { CanvasPoint } from "../skills/skill-types";
import {
  ancestors,
  builtinAgents,
  freePlan,
  impacted,
  nodeLayers,
  newNode,
  newSubject,
  removeSteps,
  operationChecks,
  skippedBy,
} from "./planning";
import type { Transfer } from "./blocks";

// 布局坐标以画布像素为准，缩放与平移只改变视口。
export const tileSize = { width: 212, height: 110, dx: 282, dy: 148 };
export type CanvasKind = "补充验证" | "分析" | "审核" | "构建" | "缺陷";
export type XY = Pick<CanvasPoint, "x" | "y">;
/** 保存手动调整的位置，新增节点按依赖分层填入空位，重排不会改动业务依赖。 */
export function layoutOf(plan: FlowPlan, reset = false) {
  const points = new Map<string, XY>();
  const { dx, dy, width, height } = tileSize;
  const active = new Set(plan.nodes.map((n) => n.id));
  if (!reset)
    for (const pt of plan.layout ?? [])
      if (active.has(pt.id)) points.set(pt.id, { x: pt.x, y: pt.y });
  const layers = nodeLayers(
    plan.nodes.filter((n) => !["组合验收", "报告"].includes(n.kind)),
  );
  for (const kind of ["组合验收", "报告"]) {
    const rows = plan.nodes.filter((n) => n.kind === kind);
    if (rows.length) layers.push(rows);
  }
  const max = Math.max(...layers.map((l) => l.length), 1);
  for (const [i, group] of layers.entries())
    for (const [j, n] of group.entries()) {
      if (points.has(n.id)) continue;
      const x = i * dx;
      let y = (j + (max - group.length) / 2) * dy;
      while (
        [...points.values()].some(
          (pt) =>
            Math.abs(pt.x - x) < width + 20 && Math.abs(pt.y - y) < height + 16,
        )
      )
        y += dy;
      points.set(n.id, { x, y });
    }
  return points;
}
/** 移动节点时冻结其他卡片的位置，历史无坐标的计划也可以直接拖动。 */
export function moved(plan: FlowPlan, id: string, to: XY): FlowPlan {
  const points = layoutOf(plan);
  if (!points.has(id)) return plan;
  /** 限制拖动坐标，避免超出可持久化的画布范围。 */
  const bound = (v: number) =>
    Math.min(1000000, Math.max(-1000000, Math.round(v)));
  points.set(id, { x: bound(to.x), y: bound(to.y) });
  return { ...plan, layout: [...points].map(([id, pos]) => ({ id, ...pos })) };
}
/** 连线与属性勾选经过同一校验，反馈定位到实际任务名称。 */
export function connectionIssue(plan: FlowPlan, from: string, to: string) {
  const a = plan.nodes.find((x) => x.id === from),
    b = plan.nodes.find((x) => x.id === to);
  if (!a || !b) return "找不到连线对应的任务";
  if (from === to) return "不能连接到自己";
  if (b.deps.includes(from)) return "这条依赖已存在";
  if (a.kind === "报告" || b.kind === "范围")
    return "开始没有输入，报告没有输出";
  if (a.kind === "组合验收" || b.kind === "报告")
    return "报告只接收组合验收的结果";
  if (ancestors(plan, [from]).includes(to))
    return "会形成循环 · " + b.name + " 已是 " + a.name + " 的上游";
}
/** 断开连接时同步清除对应条件和映射，其他前置输入原样保留。 */
export function dependency(
  plan: FlowPlan,
  from: string,
  to: string,
  add: boolean,
): FlowPlan {
  const issue = add ? connectionIssue(plan, from, to) : undefined;
  if (issue) throw Error(issue);
  const node = plan.nodes.find((n) => n.id === to);
  if (!node || node.kind === "报告") throw Error("验收与报告的连接不可移除");
  if (!add && !node.deps.includes(from)) return plan;
  return {
    ...plan,
    nodes: plan.nodes.map((n) =>
      n.id !== to
        ? n
        : {
            ...n,
            deps: add ? [...n.deps, from] : n.deps.filter((k) => k !== from),
            when: !add && n.when?.from === from ? undefined : n.when,
            transfers: !add
              ? n.transfers?.filter((x) => x.from !== from)
              : n.transfers,
          },
    ),
  };
}
/** 新建任务默认接入起点和验收，只有用户明确给出上游时才会等它完成。 */
export function appendTask(
  plan: FlowPlan,
  kind: CanvasKind,
  opts: {
    name?: string;
    from?: FlowNode;
    parent?: FlowNode;
    point?: XY;
    agent?: AgentConfig;
  } = {},
) {
  const { from, parent, point, agent } = opts;
  if (plan.nodes.length >= 160 || plan.criteria.length >= 100)
    throw Error("已达到当前计划容量，请拆分流程");
  if (from && ["组合验收", "报告"].includes(from.kind))
    throw Error("请从开始或工作节点添加后续任务");
  if (!plan.free && !(kind === "补充验证" || kind === "分析"))
    throw Error("请从目标与范围增加需要核对的仓库");
  const owners = {
    审核: "reviewer",
    构建: "builder",
    缺陷: "tester",
    补充验证: "person",
    分析: "analyst",
  };
  const tools = {
    审核: "GitLab",
    构建: "Jenkins",
    缺陷: "禅道",
    补充验证: "人工举证",
    分析: "模型",
  } as const;
  const id = crypto.randomUUID(),
    label =
      kind === "补充验证"
        ? "人工任务"
        : kind === "分析"
          ? "模型分析"
          : kind + "检查";
  let seq = plan.nodes.filter((n) => n.kind === kind).length + 1;
  /** 为未命名节点生成不重复的任务名。 */
  const title = () => opts.name?.trim() || label + " " + seq;
  while (!opts.name?.trim() && plan.nodes.some((n) => n.name === title()))
    seq++;
  const name = title().slice(0, 150);
  const target =
    kind === "审核" || kind === "构建" ? newSubject(name) : undefined;
  if (target && plan.subjects.length >= 40) throw Error("目标已达上限");
  const subject =
    target?.id ?? (kind === "补充验证" ? parent?.subject : undefined);
  const n = newNode(
    id,
    kind,
    agent?.id ?? owners[kind],
    tools[kind],
    from ? [from.id] : parent ? [...parent.deps] : ["A"],
    name,
    subject,
  );
  n.input = agent?.duty ?? n.input;
  n.output = (name + " · " + (agent?.format ?? "结果")).slice(0, 200);
  n.parent = parent?.id ?? "A";
  n.required = parent?.required ?? (plan.free || kind !== "分析");
  n.check = operationChecks[kind];
  if (kind === "补充验证") n.check = "核对实际产物、判断及证据出处";
  n.criteria = [id];
  const nodes = plan.nodes.map((x) => {
    if (x.kind === "组合验收") return { ...x, deps: [...x.deps, id] };
    return x;
  });
  nodes.splice(
    nodes.findIndex((x) => x.kind === "组合验收"),
    0,
    n,
  );
  let next: FlowPlan = {
    ...plan,
    nodes,
    subjects: target ? [...plan.subjects, target] : plan.subjects,
    criteria: [...plan.criteria, { id, title: name, required: n.required }],
  };
  if (point) next = moved(next, id, point);
  return { plan: next, node: n };
}
/** 首次体验直接使用可编辑计划。各次打开均独立，默认只接受人工材料，不附加权限和演示结论。 */
export function exampleWorkflow(): FlowPlan {
  const draft = freePlan();
  draft.name = "合并前检查 · 示例";
  draft.goal = "并行核对评审与构建记录，汇总风险后验收";
  draft.scope =
    "依据人工提交的同一版本记录核对。需要自动比对提交时，使用跨仓库提测检查。";
  const review = appendTask(draft, "补充验证", {
    name: "核对评审",
    agent: builtinAgents.find((a) => a.id === "reviewer"),
  });
  review.node.skills = [{ id: "review", version: 1 }];
  review.node.check = "按提交核对评审记录，注明阻塞讨论和依据";
  const build = appendTask(review.plan, "补充验证", {
    name: "核对构建",
    agent: builtinAgents.find((a) => a.id === "builder"),
  });
  build.node.skills = [{ id: "build", version: 1 }];
  build.node.check = "核对同一提交的环境、构建编号和实际结果";
  const summary = appendTask(build.plan, "补充验证", {
    name: "汇总风险",
    from: review.node,
  });
  summary.node.deps.push(build.node.id);
  summary.node.transfers = summary.node.deps.flatMap((from) => [
    { from, field: "facts", type: "文字" },
    { from, field: "grade", type: "文字" },
  ]);
  summary.node.skills = [{ id: "evidence", version: 1 }];
  summary.node.input = "评审与构建节点分别交接的事实摘要和判断";
  summary.node.output = "风险、证据出处与待确认项";
  summary.node.check = "核对两条来源的提交是否一致，保留缺口与风险";
  // 汇总等待两项产物，验收仍会检查全部必需项，不重复画两条跨层连线。
  return dependency(
    dependency(summary.plan, review.node.id, "E", false),
    build.node.id,
    "E",
    false,
  );
}
/** 批量拆解只认非空行，默认生成独立的人工任务，外部工具另选。 */
export function decompose(
  plan: FlowPlan,
  text: string,
  chain: boolean,
  parent?: FlowNode,
) {
  const names = text
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!names.length) throw Error("请先填写要拆出的任务");
  if (names.some((x) => x.length > 150))
    throw Error("每个任务名称请控制在 150 字内");
  let next = plan,
    previous: FlowNode | undefined;
  for (const name of names) {
    const created = appendTask(next, "补充验证", {
      name,
      parent,
      from: chain ? previous : undefined,
    });
    next = created.plan;
    previous = created.node;
  }
  return { plan: next, node: previous! };
}
/** 清理节点自带的条件与独占目标，手工添加的验收要求保留供重新分配。 */
export function dropTask(plan: FlowPlan, n: FlowNode) {
  if (n.recipe || n.tool === "本机规则")
    throw Error("内置流程骨架或已绑定步骤不能删除");
  const next = removeSteps(plan, [n.id]);
  next.criteria = next.criteria.filter(
    (c) => c.id !== n.id || next.nodes.some((a) => a.criteria.includes(c.id)),
  );
  if (plan.free)
    next.subjects = next.subjects.filter(
      (s) => s.id !== n.subject || next.nodes.some((a) => a.subject === s.id),
    );
  return next;
}
/** 只合并不互相依赖且同一范围的人工任务，维护输出映射、条件引用和技能要求。 */
export function mergeTasks(plan: FlowPlan, n: FlowNode, other: FlowNode) {
  if (
    [n, other].some(
      (x) =>
        x.kind !== "补充验证" ||
        x.recipe ||
        x.when ||
        plan.alternatives?.some((g) => g.nodes.includes(x.id)),
    ) ||
    n.subject !== other.subject ||
    ancestors(plan, [n.id]).includes(other.id) ||
    ancestors(plan, [other.id]).includes(n.id)
  )
    throw Error("只能合并独立、同范围且没有条件或等价备选的人工任务");
  /** 合并后同一前置和验收条件只保留一次。 */
  const unique = (arr: string[]) => [...new Set(arr)];
  /** 重定向原任务的输出引用，合并指向同一字段的交接。 */
  const transfers = (xs: Transfer[]) => [
    ...new Map(
      xs.map((x) => {
        const from = x.from === other.id ? n.id : x.from;
        return [from + ":" + x.field, { ...x, from }];
      }),
    ).values(),
  ];
  const nodes = plan.nodes
    .filter((x) => x.id !== other.id)
    .map((x) => {
      if (x.id === n.id)
        return {
          ...x,
          parent: x.parent === other.id ? "A" : x.parent,
          input: x.input + "\n" + other.input,
          check: x.check + "\n" + other.check,
          output: x.output + " / " + other.output,
          verify: other.verify === "本人" ? other.verify : x.verify,
          deps: unique([...x.deps, ...other.deps]),
          required: x.required || other.required,
          criteria: unique([...x.criteria, ...other.criteria]),
          skills: [
            ...new Map(
              [...(x.skills ?? []), ...(other.skills ?? [])].map((s) => [
                s.id + ":" + s.version,
                s,
              ]),
            ).values(),
          ],
          transfers: transfers([
            ...(x.transfers ?? []),
            ...(other.transfers ?? []),
          ]),
        };
      return {
        ...x,
        parent: x.parent === other.id ? n.id : x.parent,
        deps: unique(x.deps.map((k) => (k === other.id ? n.id : k))),
        when: x.when?.from === other.id ? { ...x.when, from: n.id } : x.when,
        transfers: x.transfers && transfers(x.transfers),
      };
    });
  const merged = nodes.find((x) => x.id === n.id)!;
  if (
    merged.input.length > 4000 ||
    merged.check.length > 4000 ||
    merged.output.length > 200 ||
    (merged.skills?.length ?? 0) > 24 ||
    (merged.transfers?.length ?? 0) > 60
  )
    throw Error("合并后内容过长，请精简输入、交付物或验证说明");
  return {
    ...plan,
    nodes,
    layout: plan.layout?.filter((x) => x.id !== other.id),
  };
}
/** 选中节点后的上游路径和重查影响范围与执行引擎共用同一套依赖。 */
export function lineage(plan: FlowPlan, id: string) {
  return {
    before: new Set(ancestors(plan, [id]).filter((k) => k !== id)),
    after: new Set(impacted(plan, [id]).filter((k) => k !== id)),
  };
}
/** 进度只数有效产物和明确跳过项，阻塞、失效及等待不冒充完成。 */
export function progress(run: FlowRun) {
  const steps = run.steps.filter(
    (s) => !run.selected || run.selected.includes(s.id),
  );
  /** 按当前试跑范围统计指定状态的节点。 */
  const count = (...states: Step["state"][]) =>
    steps.filter((s) => states.includes(s.state)).length;
  const done = count("已完成"),
    cancelled = steps.filter((s) => skippedBy(s) === "取消").length,
    skipped = count("已跳过") - cancelled,
    total = steps.length;
  return {
    total,
    done,
    skipped,
    cancelled,
    attention: count("待授权", "待举证", "待复核", "待发送"),
    blocked: count("受阻", "已失效"),
    running: count("执行中"),
    failed: steps.filter(
      (x) => x.state === "已完成" && x.current?.grade === "不通过",
    ).length,
    percent: total ? Math.floor(((done + skipped) * 100) / total) : 0,
  };
}
