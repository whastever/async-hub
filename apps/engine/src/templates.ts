import { reviewRequired } from "../../../packages/protocol/src";
import {
  Problem,
  resolveSkills,
  type FlowSkill,
  builtins,
  recipe,
  findRecipe,
  flattenRecipe,
  freshRecipe,
  extractRecipe,
  copyFresh,
  planChanges,
  redact,
  formalPattern,
  type FormalPattern,
  type TemplatesRequest,
  type FlowRun,
  type Recipe,
  type ReplayView,
  type Step,
  type Conclusion,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
import { assess, combine, conclusion, describeProof } from "./verify";

/** 只比较两次实际保存的输入、条件和证据。比较过程中不读服务、凭据或模型。 */
function changes(
  previous: FlowRun,
  run: FlowRun,
  before: Conclusion,
  current: Conclusion,
) {
  const out = planChanges(previous.plan, run.plan);
  if (previous.plan.version !== run.plan.version)
    out.unshift("计划 v" + previous.plan.version + " → v" + run.plan.version);
  if (before.grade !== current.grade)
    out.push("结论 " + before.grade + " → " + current.grade);
  for (const n of run.plan.nodes.filter((n) => n.tool !== "本机规则")) {
    const left = before.rows.find((x) => x.id === n.id),
      right = current.rows.find((x) => x.id === n.id);
    if (
      left?.actual !== right?.actual ||
      left?.grade !== right?.grade ||
      left?.proof?.citation !== right?.proof?.citation
    ) {
      const l = left
        ? left.grade +
          " · " +
          left.actual +
          " · " +
          (left.proof?.citation || "")
        : "缺证";
      const r = right
        ? right.grade +
          " · " +
          right.actual +
          " · " +
          (right.proof?.citation || "")
        : "缺证";
      out.push(n.name + "　" + l + " → " + r);
    }
  }
  return out;
}
/** 使用报告形成时的材料在内存中重算。缺失项不会从现有连接器、对话或新运行补齐。 */
export function replay(
  run: FlowRun,
  now: number,
  time?: number,
  compare?: FlowRun,
): ReplayView {
  const original =
    time === undefined
      ? (run.report ?? run.history.at(-1))
      : [...run.history, run.report].find((x) => x?.time === time);
  if (!original) throw new Problem("没有可回放的本机报告");
  const unavailable: string[] = [];
  const steps = run.plan.nodes.map((n): Step => {
    const saved = original.states?.find((x) => x.id === n.id),
      row = original.rows.find((x) => x.id === n.id);
    const step: Step = {
      id: n.id,
      epoch: "offline",
      attempts: [],
      state: saved?.state ?? (row ? "已完成" : "受阻"),
      error: saved?.error,
    };
    if (step.state === "已跳过") return step;
    if (!row || (n.tool !== "本机规则" && !row.proof)) {
      unavailable.push(n.name + " · " + (step.error || "缺少原始材料"));
      step.state = "受阻";
      step.error = "无法复核 · " + (step.error || "证据不可用");
      return step;
    }
    step.current = { ...row };
    if (row.proof) {
      const computed = assess(run.plan, n, row.proof);
      step.current.actual = describeProof(row.proof);
      if (n.kind !== "分析" && computed.grade !== "通过")
        Object.assign(step.current, computed);
      else if (!reviewRequired(run.plan, n))
        Object.assign(step.current, computed);
      else if (
        !row.reviewer ||
        row.reviewer === "等待本人" ||
        row.reviewer === "本机规则"
      ) {
        step.state = "受阻";
        step.error = "缺少独立复核记录";
        delete step.current;
        unavailable.push(n.name + " · " + step.error);
      }
    }
    return step;
  });
  const snapshot = {
    ...run,
    steps,
    signed: undefined,
    report: undefined,
    history: [],
    audit: [],
  };
  const outcome = combine(snapshot);
  for (const n of run.plan.nodes.filter(
    (x) => x.kind === "组合验收" || x.kind === "报告",
  )) {
    const old = steps.find((x) => x.id === n.id)?.current;
    if (old)
      Object.assign(old, outcome, {
        actual: outcome.grade + " · " + outcome.why.join("，"),
      });
  }
  const result = conclusion(snapshot, original.time);
  result.body =
    "本机回放 · 仅依据当时保留的材料，不代表最新状态或签收\n" + result.body;
  const other = compare?.report ?? compare?.history.at(-1);
  if (compare && (!other || compare.plan.id !== run.plan.id))
    throw new Problem("请选择同一计划的另一份已有报告");
  return {
    run: run.id,
    name: run.plan.name,
    original: original.grade,
    result,
    unavailable,
    replayedAt: now,
    changes: compare && other ? changes(compare, run, other, original) : [],
    compare:
      compare && other
        ? {
            id: compare.id,
            started: compare.started,
            version: compare.plan.version,
            grade: other.grade,
          }
        : undefined,
  };
}
/** 版本只追加。模板库没有凭据、连接器或派发器引用，回放命令也不能触发工作。 */
export class Templates {
  /** 仅需本机记录、变更通知和时钟。 */
  constructor(
    private db: Store,
    private refresh: () => void,
    private now = Date.now,
    private skillBook: () => FlowSkill[],
  ) {}
  /** 画布路径有父级验收，独立于固定流程的扁平步骤。编号不可覆盖。 */
  patterns(){
    return this.db.records<FormalPattern>("demandPattern").map(x=>formalPattern.parse(x));
  }
  /** 与提取决定一同提交，绝不从渲染层接收已构造的模板。 */
  savePattern(value: FormalPattern){
    const item=formalPattern.parse(value);
    if(this.db.record("demandPattern",item.id))throw new Problem("模板编号已使用");
    this.db.putRecord("demandPattern",item.id,item);
  }
  /** 内置版本始终保留，后续修改均为独立版本。 */
  list() {
    return [...builtins, ...this.db.records<Recipe>("recipe")].sort(
      (a, b) => b.version - a.version,
    );
  }
  /** 只按既有运行编号读取快照，拒绝渲染层提供历史结论。 */
  private run(id: string) {
    const run = this.db.record<FlowRun>("flow", id);
    if (!run) throw new Problem("原运行不存在");
    return run;
  }
  /** 严格解析白名单并校验子流程的依赖与输入类型。 */
  private save(data: Recipe) {
    const list = this.list(),
      old = list.find((x) => x.id === data.id);
    if ((old?.version ?? 0) !== data.version)
      throw new Problem("模板已有新版本，请重新选择");
    if (old && old.domain !== data.domain)
      throw new Problem("同一个模板不能改变输入类型");
    const next = recipe.parse({
      ...data,
      title: redact(data.title),
      steps: data.steps.map((x) => ({ ...x, check: redact(x.check) })),
      version: data.version + 1,
    });
    const { problems, steps } = flattenRecipe(next, list);
    const book = this.skillBook();
    for (const { op } of steps) {
      const { errors } = resolveSkills(book, op.skills, op.tool);
      if (errors.length) throw new Problem(errors[0]);
    }
    if (problems.length) throw new Problem(problems[0]);
    this.db.putRecord("recipe", next.id + ":" + next.version, next);
    this.refresh();
    return next;
  }
  /** 预览、提取和复制只返回未执行的新草稿。 */
  handle(m: TemplatesRequest) {
    switch (m.op) {
      case "recipeIndex":
        return this.list();
      case "recipeSave":
        return this.save(m.data);
      case "recipePlan": {
        const list = this.list(),
          found = findRecipe(list, m.ref);
        if (!found) throw new Problem("找不到对应子流程版本");
        return freshRecipe(found, list);
      }
      case "recipeExtract": {
        try {
          return extractRecipe(this.run(m.run), m.subject, m.nodes);
        } catch (e) {
          throw new Problem(
            e instanceof Error ? e.message : "无法提取本次节点",
          );
        }
      }
      case "flowCopy":
        return copyFresh(this.run(m.id), this.list());
      case "flowReplay":
        return replay(
          this.run(m.id),
          this.now(),
          m.time,
          m.compare ? this.run(m.compare) : undefined,
        );
    }
  }
}
