import { RoutingPanel } from "./flow-compose";
import { useState } from "react";
import {
  ancestors,
  sourceMR,
  reviewRequired,
  appendTask,
  insertFragment,
  detachFragment,
  decompose,
  dropTask,
  mergeTasks,
  dependency,
  matchesFor,
  findRecipe,
  operationChecks,
  resolveSkills,
  type FlowSkill,
  type FlowRun,
  type SkillUsage,
  type CanvasKind,
  type XY,
  type Recipe,
  type Subject,
  type FlowPlan,
  type FlowNode,
  type AgentConfig,
} from "@orbit/protocol";
import type { DevProps } from "../workspace/work-data";
import { FlowCanvas, Neighbours, nodeIcons } from "./flow-canvas";
import { AgentPalette } from "./flow-palette";
import { SkillPicker } from "./flow-skills";
import { Undo2, Redo2, Split, Plus, ArrowRight, Blocks } from "lucide-react";
import { NativeSelect, Sheet } from "../shared/components";

type BoardProps = {
  plan: FlowPlan;
  book: FlowSkill[];
  configureAgent: (id: string) => void;
  usage: SkillUsage[];
  recipes: Recipe[];
  prior?: FlowRun;
  history: { undo?: () => void; redo?: () => void };
  set: (p: FlowPlan) => void;
  agents: AgentConfig[];
  dev: DevProps;
  focus: string;
  select: (id: string) => void;
};
// 旧计划仍按仓库或端管理固定检查，空白画布可直接添加本机支持的全部工作节点。
const taskKinds: [CanvasKind, string][] = [
  ["补充验证", "人工任务"],
  ["分析", "模型分析"],
  ["审核", "MR 审核"],
  ["构建", "构建检查"],
  ["缺陷", "缺陷检查"],
];
/** 画布、任务树和属性面板修改同一份计划，执行只读取保存过的版本。 */
export function FlowBoard({
  plan,
  book,
  configureAgent,
  usage,
  history,
  recipes,
  prior,
  set,
  agents,
  dev,
  focus,
  select,
}: BoardProps) {
  const { nodes, subjects, criteria } = plan,
    { state } = dev;
  const n = nodes.find((x) => x.id === focus) || nodes[0];
  const [target, merge] = useState("");
  const [message, fail] = useState(""),
    [split, openSplit] = useState(false),
    [parts, describe] = useState(""),
    [chain, serial] = useState(false),
    [sub, child] = useState(false);
  const [section, panel] = useState(0);
  const current = subjects.find((s) => s.id === n.subject);
  const block = plan.fragments?.find((f) => f.nodes.includes(n.id));
  const locked = n.recipe
    ? findRecipe(recipes, n.recipe)?.steps.find(
        (x) => x.slot === n.recipe?.slot,
      )?.skills
    : undefined;
  const scores = matchesFor(n, agents, book, usage);
  const best = scores.find((x) => !x.errors.length);
  const assigned = scores.find((x) => x.agent.id === n.agent);
  const previous = prior?.steps.find((x) => x.id === n.id);
  /** 名称和必需性同步自动创建的原始条件，手工维护的标题和其他条件原样保留。 */
  function update(patch: Partial<FlowNode>, subject?: Partial<Subject>) {
    const autoTitle = n.name + " · ";
    const output =
      patch.name != null && n.output.startsWith(autoTitle)
        ? (patch.name + n.output.slice(n.name.length)).slice(0, 200)
        : n.output;
    set({
      ...plan,
      subjects: subject
        ? subjects.map((x) => (x.id === n.subject ? { ...x, ...subject } : x))
        : subjects,
      criteria: criteria.map((x) =>
        x.id === n.id
          ? {
              ...x,
              title: x.title === n.name ? (patch.name ?? x.title) : x.title,
              required: patch.required ?? x.required,
            }
          : x,
      ),
      nodes: nodes.map((x) => (x.id === n.id ? { ...x, output, ...patch } : x)),
    });
    fail("");
  }
  /** 选中另外一个节点时清除仅针对当前节点的合并选项。 */
  function choose(id: string) {
    if (id !== n.id) {
      panel(0);
      merge("");
      fail("");
    }
    select(id);
  }
  /** 连线、合并或容量错误只在本次编辑中提示。 */
  function attempt(action: () => void) {
    fail("");
    try {
      action();
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const fixed = ["范围", "组合验收", "报告"].includes(n.kind);
  const switchable =
    plan.free && !n.recipe && (n.kind === "分析" || n.kind === "补充验证");
  const tool = switchable
    ? "模型"
    : n.kind === "审核"
      ? "GitLab"
      : n.kind === "构建"
        ? "Jenkins"
        : n.kind === "缺陷"
          ? "禅道"
          : undefined;
  const role = agents.find((a) => a.id === n.agent);
  const siblings = nodes.filter(
    (x) =>
      x.id !== n.id &&
      x.kind === "补充验证" &&
      !x.recipe &&
      x.subject === n.subject &&
      !ancestors(plan, n.deps).includes(x.id) &&
      !ancestors(plan, x.deps).includes(n.id),
  );
  const boundMR = sourceMR(plan, n?.subject);
  const repos =
    state.checklist?.filter(
      (x) =>
        !x.s &&
        (plan.free || x.repo === current?.name) &&
        (!boundMR || boundMR.identity === x.identity),
    ) ?? [];
  const builds = state.builds.filter(
    (b) => !!b.number && (plan.free || b.job.join("/") === current?.job),
  );
  /** 通过工具栏或拖放插入节点，默认接入范围和汇合节点，可再手动改线。 */
  function add(
    kind: CanvasKind,
    point?: XY,
    parent?: FlowNode,
    from?: FlowNode,
    agent?: AgentConfig,
  ) {
    attempt(() => {
      const x = appendTask(plan, kind, { parent, from, point, agent });
      if (agent && !agent.tools.includes(x.node.tool))
        throw Error("智能体不支持该工具");
      set(x.plan);
      choose(x.node.id);
      if (agent) panel(1);
    });
  }
  /** 一次批量拆解只占用一个撤销位置，交接内容保持空白待用户选择。 */
  function generate() {
    attempt(() => {
      const x = decompose(plan, parts, chain, sub && !fixed ? n : undefined);
      set(x.plan);
      choose(x.node.id);
      openSplit(false);
      describe("");
      child(false);
    });
  }
  /** 合并前校验双方没有前后依赖，按节点标识重定向下游。 */
  function join() {
    const other = siblings.find((x) => x.id === target);
    if (other)
      attempt(() => {
        set(mergeTasks(plan, n, other));
        merge("");
      });
  }
  const used = resolveSkills(book, n.skills, n.tool).items;
  const error = assigned?.errors[0] || (!assigned ? "请重新选择智能体" : "");
  const tabs = ["任务", "智能体与技能", "依赖与交接"];
  return (
    <>
      <div className="canvas-tools">
        <AgentPalette
          agents={agents}
          book={book}
          free={plan.free}
          place={(kind, a) => add(kind, undefined, undefined, undefined, a)}
        />
        {taskKinds
          .filter(
            ([kind]) => plan.free || kind === "分析" || kind === "补充验证",
          )
          .map(([kind, title]) => {
            const Icon = nodeIcons[kind];
            return (
              <button
                key={kind}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "copy";
                  e.dataTransfer.setData("application/x-orbit-task", kind);
                }}
                className="btn"
                aria-label={"添加" + title}
                title={"点击添加或拖至画布 · " + title}
                onClick={() => add(kind)}
              >
                <Icon size={15} />
                {title}
              </button>
            );
          })}
        <button
          className="btn"
          onClick={() => {
            openSplit(true);
            fail("");
          }}
        >
          <Split size={15} />
          批量拆解
        </button>
        {plan.free && (
          <NativeSelect
            aria-label="插入通用子流程"
            value=""
            onChange={(e) => {
              const item = recipes.find(
                (x) => x.id + "@" + x.version === e.target.value,
              );
              if (item)
                attempt(() => {
                  const next = insertFragment(plan, item, recipes);
                  set(next);
                  choose(next.fragments!.at(-1)!.nodes[0]);
                });
            }}
          >
            <option value="">＋ 通用子流程</option>
            {recipes
              .filter((x) => x.domain === "通用")
              .map((x) => (
                <option
                  value={x.id + "@" + x.version}
                  key={x.id + "@" + x.version}
                >
                  {x.title} · v{x.version}
                </option>
              ))}
          </NativeSelect>
        )}
        <span className="flow-grow" />
        <button
          aria-label="撤销"
          title="撤销"
          disabled={!history.undo}
          onClick={history.undo}
        >
          <Undo2 size={16} />
        </button>
        <button
          aria-label="重做"
          title="重做"
          disabled={!history.redo}
          onClick={history.redo}
        >
          <Redo2 size={16} />
        </button>
      </div>
      {split && (
        <Sheet
          center
          title="批量拆解任务"
          dirty={!!parts}
          close={() => {
            openSplit(false);
            describe("");
            child(false);
            fail("");
          }}
          foot={
            <button className="btn primary" onClick={generate}>
              生成 {parts.split(/\r?\n/).filter((x) => x.trim()).length} 个任务
            </button>
          }
        >
          <div className="desk-form dev-form flow-fields">
            <label>
              每行一个任务
              <textarea
                aria-label="拆解清单"
                rows={6}
                value={parts}
                placeholder={"整理来源和证据\n核对接口契约\n汇总风险与建议"}
                onChange={(e) => describe(e.target.value)}
              />
            </label>
            <div className="desk-actions">
              <label>
                <input
                  type="radio"
                  name="mode"
                  checked={!chain}
                  onChange={() => serial(false)}
                />
                并行处理
              </label>
              <label>
                <input
                  type="radio"
                  name="mode"
                  checked={chain}
                  onChange={() => serial(true)}
                />
                按顺序执行
              </label>
            </div>
            {!fixed && (
              <label>
                <input
                  type="checkbox"
                  checked={sub}
                  onChange={(e) => child(e.target.checked)}
                />
                作为「{n.name}」的子项，沿用其前置依赖和必需性
              </label>
            )}
            <small>
              先创建人工任务，保留原节点。可以逐项调整执行者、条件、所需技能和传递字段。
            </small>
            {message && (
              <p className="warn" role="alert">
                {message}
              </p>
            )}
          </div>
        </Sheet>
      )}
      {message && !split && (
        <p className="warn" role="alert">
          {message}
        </p>
      )}
      <div className="flow-board">
        <FlowCanvas
          plan={plan}
          agents={agents}
          focus={n.id}
          select={choose}
          book={book}
          edit={{
            set,
            add: (kind, point, agent) =>
              add(kind, point, undefined, undefined, agent),
            split: () => openSplit(true),
          }}
        />
        <section className="desk-form dev-form canvas-inspector" key={n.id}>
          <div className="inspector-tabs">
            {tabs.map((t, i) => (
              <button
                key={t}
                aria-pressed={section === i}
                onClick={(e) => {
                  panel(i);
                  e.currentTarget.closest("section")?.scrollTo(0, 0);
                }}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="inspector-header">
            <b>{section === 0 ? "编辑节点 · " + n.kind : n.name}</b>
            {!fixed && (
              <button
                className="link"
                onClick={() => add("补充验证", undefined, undefined, n)}
              >
                <Plus size={13} />
                后续任务
              </button>
            )}
          </div>
          {section === 0 && (
            <>
              <label>
                节点名称
                <input
                  aria-label="节点名称"
                  value={n.name}
                  maxLength={180}
                  onChange={(e) => update({ name: e.target.value })}
                />
              </label>
              <div className="dev-pair">
                <label>
                  执行者
                  <NativeSelect
                    aria-label="执行者"
                    value={n.agent}
                    onChange={(e) => update({ agent: e.target.value })}
                  >
                    {!agents.some(
                      (x) => x.id === n.agent && x.tools.includes(n.tool),
                    ) && <option value={n.agent}>需改派</option>}
                    {agents
                      .filter((x) => x.tools.includes(n.tool))
                      .map((x) => (
                        <option value={x.id} key={x.id}>
                          {x.name}
                        </option>
                      ))}
                  </NativeSelect>
                </label>
                <label>
                  工具
                  <NativeSelect
                    aria-label="工具"
                    value={n.tool}
                    disabled={!tool || !!n.recipe}
                    onChange={(e) => {
                      const next = e.target.value as FlowNode["tool"];
                      update({
                        ...(switchable
                          ? next === "模型"
                            ? {
                                kind: "分析" as const,
                                verify: "本人" as const,
                                check:
                                  n.check === "核对实际产物、判断及证据出处"
                                    ? operationChecks.分析
                                    : n.check,
                              }
                            : {
                                kind: "补充验证" as const,
                                verify: "规则" as const,
                                check:
                                  n.check === operationChecks.分析
                                    ? "核对实际产物、判断及证据出处"
                                    : n.check,
                              }
                          : {}),
                        tool: next,
                        agent: role?.tools.includes(next)
                          ? n.agent
                          : agents.find((x) => x.tools.includes(next))?.id ||
                            n.agent,
                        mr: next === "GitLab" ? boundMR?.identity : undefined,
                        build: undefined,
                        auth: undefined,
                        logs: undefined,
                      });
                    }}
                  >
                    {tool ? (
                      <>
                        <option>人工举证</option>
                        <option>{tool}</option>
                      </>
                    ) : (
                      <option>{n.tool}</option>
                    )}
                  </NativeSelect>
                </label>
              </div>
              <small>
                {role?.duty || "角色已移除"} · {role?.verification}
              </small>
              {!fixed && (
                <button className="inspector-skills" onClick={() => panel(1)}>
                  <span>
                    <Blocks size={15} />{" "}
                    {used.length
                      ? used.map((x) => x.name).join("、")
                      : "选择技能与匹配智能体"}
                  </span>
                  <ArrowRight size={14} />
                </button>
              )}
              {error && <small className="skill-warning">{error}</small>}
              {previous && (
                <div className="flow-box">
                  <b>上次执行 · {previous.current?.grade ?? previous.state}</b>
                  <small>
                    {previous.error ||
                      previous.current?.actual ||
                      previous.current?.why.join("。")}
                  </small>
                </div>
              )}
              {plan.free && current && ["审核", "构建"].includes(n.kind) && (
                <div className="flow-box">
                  <b>目标与版本</b>
                  {(
                    [
                      ["name", "仓库全路径"],
                      ["sha", "目标提交"],
                      ...(n.kind === "审核"
                        ? [["branch", "目标分支"]]
                        : [
                            ["environment", "目标环境"],
                            ["job", "Job 全路径"],
                          ]),
                    ] as [keyof Subject, string][]
                  ).map(([k, title]) => (
                    <label key={k}>
                      {title}
                      <input
                        aria-label={title}
                        value={String(current[k] ?? "")}
                        onChange={(e) => update({}, { [k]: e.target.value })}
                      />
                    </label>
                  ))}
                </div>
              )}
              {plan.free && n.kind === "缺陷" && (
                <small>
                  请在目标与范围设置产品与需求，在验收与预算设置阻塞优先级。
                </small>
              )}
              {n.tool === "GitLab" && (
                <label>
                  GitLab MR
                  <NativeSelect
                    aria-label="GitLab MR"
                    value={n.mr || ""}
                    onChange={(e) => {
                      const mr = e.target.value || undefined;
                      const x = repos.find((y) => y.identity === mr);
                      update(
                        { mr },
                        plan.free && x
                          ? {
                              name: x.repo,
                              sha: x.sha || "",
                              branch: x.to || "",
                            }
                          : undefined,
                      );
                    }}
                  >
                    <option value="">
                      {plan.free ? "从清单选择 MR" : "选择同项目的清单项"}
                    </option>
                    {repos.map((x) => (
                      <option key={x.identity} value={x.identity}>
                        {plan.free && x.repo + " · "}
                        {x.account} · {x.code} {x.title} · {x.sha}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              )}
              {n.tool === "禅道" && (
                <label>
                  禅道身份
                  <NativeSelect
                    aria-label="禅道身份"
                    value={n.auth || ""}
                    onChange={(e) =>
                      update({ auth: e.target.value || undefined })
                    }
                  >
                    <option value="">选择读取账号</option>
                    {state.auths
                      .filter(
                        (x) =>
                          x.s === 1 &&
                          (!plan.spaceAuth || x.id === plan.spaceAuth),
                      )
                      .map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name} · {x.user} · {x.host}
                        </option>
                      ))}
                  </NativeSelect>
                </label>
              )}
              {n.tool === "Jenkins" && (
                <>
                  <label>
                    构建记录
                    <NativeSelect
                      aria-label="构建记录"
                      value={n.build || ""}
                      onChange={(e) => {
                        const build = e.target.value || undefined;
                        const b = builds.find((x) => x.id === build);
                        update(
                          { build },
                          plan.free && b
                            ? {
                                job: b.job.join("/"),
                                environment: b.environment,
                              }
                            : undefined,
                        );
                      }}
                    >
                      <option value="">
                        {plan.free ? "从记录选择构建" : "选择同 Job 的构建"}
                      </option>
                      {builds.map((b) => (
                        <option key={b.id} value={b.id}>
                          {state.auths.find((x) => x.id === b.authId)?.name} ·{" "}
                          {plan.free && b.job.join("/") + " · "}
                          {b.user} #{b.number} · {b.environment}
                        </option>
                      ))}
                    </NativeSelect>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      disabled={!!n.recipe}
                      checked={!!n.logs}
                      onChange={(e) => update({ logs: e.target.checked })}
                    />
                    允许在确认页申请失败日志
                  </label>
                </>
              )}
              {n.kind === "补充验证" && (
                <label>
                  指定目标
                  <NativeSelect
                    aria-label="指定目标"
                    disabled={!!n.recipe}
                    value={n.subject || ""}
                    onChange={(e) =>
                      update({ subject: e.target.value || undefined })
                    }
                  >
                    <option value="">整个需求</option>
                    {subjects.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              )}
              {(
                [
                  ["input", "输入"],
                  ["output", "交付物"],
                  ["check", "验收方法"],
                ] as const
              ).map(([k, title]) => (
                <label key={k}>
                  {title}
                  <textarea
                    rows={2}
                    maxLength={k === "output" ? 200 : 4000}
                    disabled={k === "check" && (fixed || !!n.recipe)}
                    value={n[k]}
                    onChange={(e) => update({ [k]: e.target.value })}
                  />
                </label>
              ))}
              {!fixed && (
                <>
                  {n.verify === "规则" && reviewRequired(plan, n) && (
                    <small>
                      此节点增加了自定义标准。内置检查后，仍需本人核对实际产物。
                    </small>
                  )}
                  <div className="dev-pair">
                    <label>
                      验证方式
                      <NativeSelect
                        aria-label="验证方式"
                        disabled={n.tool === "模型" || !!n.recipe}
                        value={n.verify}
                        onChange={(e) =>
                          update({
                            verify: e.target.value as FlowNode["verify"],
                          })
                        }
                      >
                        <option>规则</option>
                        <option>本人</option>
                      </NativeSelect>
                    </label>
                    <label>
                      失败处理
                      <NativeSelect
                        aria-label="失败处理"
                        value={n.failure}
                        onChange={(e) =>
                          update({
                            failure: e.target.value as FlowNode["failure"],
                          })
                        }
                      >
                        <option>继续汇总</option>
                        <option>等待补充</option>
                      </NativeSelect>
                    </label>
                  </div>
                  <label>
                    <input
                      type="checkbox"
                      disabled={!!n.recipe}
                      checked={n.required}
                      onChange={(e) => update({ required: e.target.checked })}
                    />
                    本项必需
                  </label>
                  <label>
                    归属任务
                    <NativeSelect
                      aria-label="归属"
                      value={n.parent || ""}
                      onChange={(e) =>
                        update({ parent: e.target.value || undefined })
                      }
                    >
                      <option value="">顶层</option>
                      {nodes
                        .filter((x) => x.id !== n.id)
                        .map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.name}
                          </option>
                        ))}
                    </NativeSelect>
                  </label>
                  <b>对应验收条件</b>
                  <div className="dev-choices">
                    {criteria.map((x) => (
                      <label key={x.id}>
                        <input
                          type="checkbox"
                          checked={n.criteria.includes(x.id)}
                          onChange={(e) =>
                            update({
                              criteria: e.target.checked
                                ? [...n.criteria, x.id]
                                : n.criteria.filter((k) => k !== x.id),
                            })
                          }
                        />
                        {x.title || "尚未填写的验收条件"}
                      </label>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
          {section === 1 && (
            <>
              <b>
                {role?.name || "尚未分配"} · {n.tool}
              </b>
              <small>
                {role?.duty}{" "}
                {role?.choice && n.tool === "模型"
                  ? " · " + role.choice.model
                  : ""}
              </small>
              {fixed ? (
                <small>本机规则执行固定检查，不使用额外技能。</small>
              ) : (
                <SkillPicker
                  book={book}
                  title="本节点技能"
                  value={n.skills}
                  change={(skills) => update({ skills })}
                  locked={locked}
                  preferred={role?.skills}
                  tool={n.tool}
                />
              )}
              {!fixed && role && (
                <button
                  className="link"
                  onClick={() => configureAgent(role.id)}
                >
                  配置当前智能体与挂载技能 →
                </button>
              )}
              <b>匹配智能体</b>
              <small>
                按工具、技能和默认分工推荐。只比较同任务、工具、角色修订、技能与依赖版本。业务通过和证据采纳分开。
              </small>
              {error && <small className="skill-warning">{error}</small>}
              {scores.map((x) => (
                <button
                  key={x.agent.id}
                  className="agent-choice"
                  aria-pressed={n.agent === x.agent.id}
                  disabled={!!x.errors.length || n.agent === x.agent.id}
                  onClick={() => update({ agent: x.agent.id })}
                >
                  <b>
                    {x.agent.name}
                    {n.agent === x.agent.id
                      ? " · 当前"
                      : best === x
                        ? " · 推荐"
                        : ""}
                  </b>
                  <small>{x.why}</small>
                  {!x.errors.length && <small>{x.agent.duty}</small>}
                  <small>{x.summary}</small>
                  {x.total > 0 && (
                    <small>
                      近期执行 {x.total} 项 · 通过 {x.passed} 项
                    </small>
                  )}
                </button>
              ))}
              {!fixed && (
                <small>
                  更改角色配置仅影响新保存的计划。技能可以单独选择，不会自动发给模型。
                </small>
              )}
            </>
          )}
          {section === 2 && (
            <>
              <Neighbours plan={plan} node={n} select={choose} />
              {n.kind !== "范围" && n.kind !== "报告" && (
                <>
                  <b>前置依赖</b>
                  <div className="dev-choices">
                    {nodes
                      .filter(
                        (x) =>
                          x.id !== n.id &&
                          x.kind !== "报告" &&
                          x.kind !== "组合验收",
                      )
                      .map((x) => (
                        <label key={x.id}>
                          <input
                            type="checkbox"
                            checked={n.deps.includes(x.id)}
                            onChange={(e) =>
                              attempt(() =>
                                set(
                                  dependency(
                                    plan,
                                    x.id,
                                    n.id,
                                    e.target.checked,
                                  ),
                                ),
                              )
                            }
                          />
                          {x.name}
                        </label>
                      ))}
                  </div>
                </>
              )}
              <RoutingPanel plan={plan} set={set} n={n} select={choose} />
            </>
          )}
          {block ? (
            <div className="flow-box">
              <b>
                {findRecipe(recipes, block.source)?.title} · v
                {block.source.version}
              </b>
              <small>
                此实例包含 {block.nodes.length}{" "}
                步。解除绑定后保留当前任务、技能和连接，可逐步编辑。
              </small>
              <button
                className="link"
                onClick={() => set(detachFragment(plan, n.id))}
              >
                解除本组绑定
              </button>
            </div>
          ) : (
            n.recipe && (
              <small>
                模板 v{n.recipe.version}{" "}
                的工具和标准已固定。返回目标与范围可切换版本或解除绑定。
              </small>
            )
          )}
          {!fixed && (
            <div className="desk-actions">
              <button
                className="btn"
                onClick={() => add("补充验证", undefined, n)}
              >
                拆分验证
              </button>
              <button
                className="link"
                disabled={!!n.recipe}
                onClick={() => {
                  attempt(() => {
                    set(dropTask(plan, n));
                    choose("A");
                  });
                }}
              >
                删除节点
              </button>
            </div>
          )}
          {n.kind === "补充验证" && !n.recipe && !!siblings.length && (
            <div className="desk-actions">
              <NativeSelect
                aria-label="选择合并节点"
                value={target}
                onChange={(e) => merge(e.target.value)}
              >
                <option value="">选择同范围的人工项</option>
                {siblings.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </NativeSelect>
              <button
                className="btn"
                disabled={!siblings.some((x) => x.id === target)}
                onClick={join}
              >
                合并到本项
              </button>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
