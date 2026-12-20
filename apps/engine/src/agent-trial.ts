import {
  Problem,
  agentSkillIssues,
  resolveSkills,
  releasePlan,
  newSubject,
  parityPlan,
  trialTasks,
  builtinAgents,
  type FlowRequest,
  type FlowSkill,
  type FlowNode,
  type FlowRun,
  type Proof,
  type Outcome,
} from "../../../packages/protocol/src";
import { assess, combine, conclusion, compareVersions } from "./verify";
type Trial = Extract<FlowRequest, { op: "flowTrial" }>;
export type Scenario = "符合" | "缺证" | "阻塞";
/** 生成两个同条件的人工实测结果，复用真实单端检查与组合验收算法，不写入运行库。 */
function twoSides(test: Scenario) {
  const plan = parityPlan();
  plan.parity = {
    fields: ["退款依据"],
    condition: "P03 退回后重提",
    exceptions: [],
  };
  plan.subjects.forEach((s) => {
    s.sha = s.id + "-v1";
  });
  const run: FlowRun = {
    id: "sample",
    phase: "已结束",
    started: 1,
    updated: 1,
    deadline: 2,
    history: [],
    calls: 0,
    audit: [],
    plan: { ...plan, version: 1, agents: builtinAgents, updated: 1 },
    steps: [],
  };
  for (const n of plan.nodes) {
    const s = plan.subjects.find((x) => x.id === n.subject);
    const proof: Proof | undefined = s
      ? {
          citation: "模拟记录",
          facts: "核对退款",
          component: s.name,
          condition: plan.parity.condition,
          version: s.sha,
          environment: s.environment,
          complete: true,
          manual: "通过",
          submission: "已提交",
          fields:
            s.id === "h5" && test === "缺证"
              ? []
              : [
                  {
                    name: "退款依据",
                    initial: "",
                    visible: true,
                    required: s.id === "web" || test !== "阻塞",
                  },
                ],
        }
      : undefined;
    const status: Outcome = proof
      ? assess(plan, n, proof)
      : { grade: "通过", why: [], warnings: [] };
    run.steps.push({
      id: n.id,
      epoch: n.id,
      state: "已完成",
      attempts: [],
      current: {
        ...status,
        proof,
        id: n.id,
        expected: n.check,
        actual: "模拟结果",
        source: "内置样例",
        actor: n.agent,
        reviewer: "本机规则",
        time: 1,
        start: 1,
        version: 1,
      },
    });
  }
  return run;
}
/** 同一输入与预期可用于角色试跑和技能修订对照，文本说明不会改变硬性验收。 */
export function trialResult(kind: FlowNode["kind"], sample: Scenario) {
  const bad = sample === "阻塞",
    gap = sample === "缺证";
  const expected: Outcome["grade"] =
    kind === "分析" || gap ? "待验证" : bad ? "不通过" : "通过";
  const subject = {
    ...newSubject("demo/web", "web"),
    sha: "abc",
    branch: "main",
    job: "web/test",
  };
  const plan = { ...releasePlan([subject]), product: "1", story: "42" };
  const common = { citation: "示例单据", facts: "模拟输入" };
  const version = gap ? undefined : "abc";
  const verify = (data: Proof) =>
    assess(plan, { ...plan.nodes[1], kind }, data);
  let result: Outcome, example: string, required: string;
  switch (kind) {
    case "审核":
      required = "目标提交、分支、批准状态和未解决讨论数";
      example =
        "main · abc，已批准，" +
        (gap ? "讨论未读取" : bad ? "仍有 1 个讨论" : "没有未解决讨论");
      result = verify({
        ...common,
        version: "abc",
        branch: "main",
        approved: true,
        open: gap ? undefined : bad ? 1 : 0,
      });
      break;
    case "构建":
      required = "Job、构建号、环境、状态与实际提交";
      example =
        "web/test #12 · TEST · " +
        (version ?? "提交未知") +
        " · " +
        (bad ? "失败" : "成功");
      result = verify({
        ...common,
        job: "web/test",
        number: "12",
        environment: "TEST",
        version,
        status: bad ? "失败" : "成功",
      });
      break;
    case "缺陷":
      required = "产品、需求、分页完整性和阻塞清单";
      example =
        "产品 1 · 需求 42 · " +
        (bad ? "阻塞 #10" : gap ? "分页不全" : "完整，无阻塞");
      result = verify({
        ...common,
        product: "1",
        story: "42",
        complete: !gap,
        blockers: bad ? ["#10"] : [],
      });
      break;
    case "分析":
      required = "逐项核对事实与引用，独立复核意见";
      example = bad
        ? "材料明确注明失败"
        : gap
          ? "材料缺少引用"
          : "有明确来源的摘要，等待本人复核";
      result = verify(common);
      break;
    case "补充验证":
      required = "验证版本、证据出处、实际记录和人工结论";
      example =
        "退款单据 · abc · " + (gap ? "未给出结论" : bad ? "未通过" : "通过");
      result = verify({
        ...common,
        version: "abc",
        manual: gap ? undefined : bad ? "不通过" : "通过",
      });
      break;
    case "范围":
      required = "目标、审核、构建三方提交与合并关系";
      example = "目标与审核 abc，构建 " + (bad ? "def" : (version ?? "未知"));
      result = compareVersions(
        subject,
        { ...common, version: "abc" },
        { ...common, version: bad ? "def" : version },
      );
      break;
    default: {
      const run = twoSides(sample);
      required = "相同场景、环境、两端版本、字段顺序与必填、提交结果";
      example =
        "Web 退款依据必填，H5 " +
        (bad ? "非必填" : gap ? "记录缺失" : "也必填") +
        " · 两路实测后组合核对";
      result = kind === "报告" ? conclusion(run, 1) : combine(run);
    }
  }
  return { example, expected, required, result };
}
/** 指明当前工具与已挂载说明。只演示配置，不调用模型或代替人工判断。 */
export function agentTrial(m: Trial, book: FlowSkill[]) {
  if (!m.agent.tools.includes(m.tool))
    throw new Problem("超出该角色的可用工具");
  const allowed = trialTasks(m.agent, m.tool),
    kind = m.task ?? allowed[0];
  if (!allowed.includes(kind)) throw new Problem("该任务与所选工具不兼容");
  const issues = agentSkillIssues(m.agent, book);
  if (issues.length) throw new Problem(issues.join("，"));
  const active = resolveSkills(book, m.agent.skills).items.filter((x) =>
    x.tools.some((t) => t === m.tool),
  );
  const test = m.sample ?? (kind === "构建" ? "缺证" : "阻塞");
  const { example, expected, required, result } = trialResult(kind, test);
  return [
    "仅使用内置示例，未联网或调用模型",
    "任务　" + kind + " · " + test,
    "输入　" + example,
    "执行者　" + m.agent.name + " · " + m.tool,
    ...active.map(
      (s) => "可选技能　" + s.name + " v" + s.version + " · " + s.description,
    ),
    "交付格式　" + m.agent.format,
    "限制　" + m.agent.verification,
    "必需证据　" + required,
    "预期结论　" + expected,
    "本机判断　" + result.grade + " " + result.why.join("、"),
    (expected === result.grade ? "与预期一致" : "与预期不符") +
      "。仅检查样例与本机规则，人工执行质量及模型效果需另行复核。",
  ].join("\n");
}
