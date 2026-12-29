import { PageLoading } from "../shared/loading";
import { pages } from "../app/sidebar";
import { openReviews } from "../review/reviews";
import { PlanStarter } from "./plan-starter";
import { TemplatePage } from "./template-page";
import { useState, useEffect } from "react";
import { Plus, Network, Bot, Blocks, FileSearch, Workflow } from "lucide-react";
import {
  builtinAgents,
  freePlan,
  exampleWorkflow,
  agentSkillIssues,
  trialTasks,
  feedbackGroups,
  type FlowNode,
  resolveSkills,
  skillKey,
  type FlowSkill,
  type SkillUsage,
  editable,
  label,
  flowTools,
  agentConfig,
  type AgentConfig,
  type Recipe,
  type TaskSeed,
  type ModelProvider,
  type FlowPlan,
  type SavedPlan,
  type FlowRun,
  type RunSummary,
  type Snapshot,
} from "@orbit/protocol";
import type { DevProps } from "../workspace/work-data";
import { NativeSelect, Sheet } from "../shared/components";
import { SearchInput } from "../shared/search-input";
import { reason } from "../connections/auth";
import { ModelSelect } from "../settings/models/model-settings";
import { PlanEditor, seedPlan } from "./flow-editor";
import { RunView, GradeTag } from "./flow-run";
import { SkillPage, SkillPicker } from "./flow-skills";
import "./flow.css";
const { call } = window.hub;
import { useFlows } from "./flow-index";
/** 模型选择只是角色能力配置，角色不保存服务密钥或执行授权。 */
export function AgentSheet({
  book,
  prefilled,
  initial,
  close,
  imported,
  saved,
}: {
  initial: AgentConfig;
  book: FlowSkill[];
  prefilled?: boolean;
  imported?: string;
  saved?: () => void;
  close: () => void;
}) {
  const [agent, set] = useState(initial),
    [list, models] = useState<ModelProvider[]>([]),
    [error, fail] = useState(""),
    [sample, trial] = useState(""),
    [tool, select] = useState(initial.tools[0]);
  useEffect(() => {
    void call({ op: "chatProviders" }).then(models, (e) => fail(reason(e)));
  }, []);
  // 试运行只代表对应配置和工具的示例，改动后不继续展示旧示例。
  useEffect(() => trial(""), [agent, tool]);
  const tasks = trialTasks(agent, tool);
  const [task, setTask] = useState<FlowNode["kind"]>();
  const current = task && tasks.includes(task) ? task : tasks[0];
  const [scenario, setScenario] = useState<"符合" | "缺证" | "阻塞">();
  const example = scenario ?? (current === "构建" ? "缺证" : "阻塞");
  useEffect(() => trial(""), [current, example]);
  const source = builtinAgents.find((x) => x.id === initial.id);
  /** 使用示例验证角色与工具约束，保存时另行核对字段。 */
  async function submit(action: "save" | "test" | "remove") {
    try {
      if (action === "remove") {
        await call({ op: "flowAgentRemove", id: agent.id });
        close();
        return;
      }
      if (!agentConfig.safeParse(agent).success) {
        fail("请补全角色信息，并至少选择一种允许的工具");
        return;
      }
      const issues = agentSkillIssues(agent, book);
      if (issues.length) {
        fail(issues[0]);
        return;
      }
      fail("");
      if (action === "test") {
        trial(
          await call({
            op: "flowTrial",
            agent,
            tool,
            task: current,
            sample: example,
          }),
        );
        return;
      }
      await call({ op: "flowAgent", agent });
      saved?.();
      close();
    } catch (e) {
      fail(reason(e));
    }
  }
  return (
    <Sheet
      center
      wide
      title="配置智能体"
      close={close}
      dirty={!!prefilled || initial !== agent}
      foot={
        <>
          {initial.name && !imported && (
            <button className="link" onClick={() => submit("remove")}>
              {source ? "恢复内置配置" : "移除自定义角色"}
            </button>
          )}
          <span className="flow-grow" />
          <button className="btn primary" onClick={() => submit("save")}>
            保存角色
          </button>
        </>
      }
    >
      <div className="desk-form dev-form flow-fields">
        {imported && (
          <p>来自 {imported} 的独立草稿。未绑定模型、工具和技能，保存后新建 Orbit 角色。</p>
        )}
        <p>修改仅用于后续保存的计划版本。历史运行仍使用原角色。</p>
        <label>
          名称
          <input
            value={agent.name}
            maxLength={180}
            onChange={(e) => set({ ...agent, name: e.target.value })}
          />
        </label>
        {(
          [
            ["duty", "职责"],
            ["format", "交付格式"],
            ["verification", "默认验证方式"],
          ] as const
        ).map(([k, title]) => (
          <label key={k}>
            {title}
            <textarea
              rows={2}
              maxLength={4000}
              value={agent[k]}
              onChange={(e) => set({ ...agent, [k]: e.target.value })}
            />
          </label>
        ))}
        <b>允许的来源和工具</b>
        <div className="desk-actions">
          {flowTools.map((x) => (
            <label key={x}>
              <input
                type="checkbox"
                checked={agent.tools.includes(x)}
                onChange={(e) => {
                  const tools = e.target.checked
                    ? [...agent.tools, x]
                    : agent.tools.filter((t) => t !== x);
                  set({
                    ...agent,
                    tools,
                    choice: tools.includes("模型") ? agent.choice : undefined,
                  });
                  select(tools.includes(tool) ? tool : tools[0]);
                  trial("");
                }}
              />
              {x}
            </label>
          ))}
        </div>
        <SkillPicker
          book={book}
          title="挂载技能"
          value={agent.skills}
          change={(skills) => {
            set({ ...agent, skills });
            trial("");
          }}
        />
        <small>
          挂载后可在节点中选择使用。只勾选需要的技能，相关依赖会自动带入。
        </small>
        {agentSkillIssues(agent, book).map((s) => (
          <small className="skill-warning" key={s}>
            {s}
          </small>
        ))}
        {agent.tools.includes("模型") && (
          <ModelSelect
            label="接收模型"
            choice={agent.choice}
            providers={list}
            select={(choice) => set({ ...agent, choice })}
          />
        )}
        <div className="desk-actions">
          <NativeSelect
            aria-label="试运行工具"
            value={tool ?? ""}
            onChange={(e) => select(e.target.value as typeof tool)}
          >
            {agent.tools.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="试运行任务"
            value={current}
            onChange={(e) => setTask(e.target.value as FlowNode["kind"])}
          >
            {tasks.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="试运行样例"
            value={example}
            onChange={(e) => setScenario(e.target.value as typeof example)}
          >
            {["符合", "缺证", "阻塞"].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </NativeSelect>
          <button className="btn" onClick={() => submit("test")}>
            本机示例试运行
          </button>
        </div>
        {sample && (
          <div className="dev-detail">
            <pre>{sample}</pre>
          </div>
        )}
        {error && (
          <p className="warn" role="alert">
            {error}
          </p>
        )}
      </div>
    </Sheet>
  );
}
/** 同一运行在工作台、需求和运行列表使用同一个摘要及详情入口。 */
function RunRow({ run, go }: { run: RunSummary; go: DevProps["go"] }) {
  return (
    <button
      className="dev-row dev-click"
      disabled={!!run.unavailable}
      onClick={() =>
        go(
          14,
          undefined,
          run.id + (run.action?.node ? "/" + run.action.node : ""),
        )
      }
    >
      <span>
        <b>{run.name}</b>　<GradeTag value={run.grade} />
        <small>
          v{run.version} · {run.trial ? "分支试跑 " + run.trial : "正式运行"} ·{" "}
          {run.archived ? "已归档" : run.phase} · {label(run.updated)}
          {run.pending > 0 && " · 待处理节点 " + run.pending + " 项"}
          {run.blocked > 0 && " · 阻塞 " + run.blocked + " 项"}{" "}
          {run.stale ? "· 原报告已失效" : ""}
        </small>
        {run.action && (
          <small>
            {run.action.title} · {run.action.reason} · 截止{" "}
            {label(run.deadline)}
          </small>
        )}
        {run.archived && <small>{run.archived.reason}</small>}
      </span>
      {run.unavailable ?? "查看运行 →"}
    </button>
  );
}
/** 需求页按关联标识展示可分页回看的全部运行。 */
export function FlowLinks({
  state,
  go,
  space,
}: {
  state: Snapshot;
  go: DevProps["go"];
  space: string;
}) {
  const { index, error, bar, busy } = useFlows(state, { scope: "运行", space });
  const rows = busy ? [] : (index?.runs ?? []);
  return (
    <section className="dev-card flow-links">
      <div className="dev-row">
        <span>
          <b>任务编排与历史报告{index && " · " + index.count + " 次"}</b>
        </span>
        <button
          className="btn"
          onClick={() => go(12, undefined, "space:" + space)}
        >
          创建提测检查
        </button>
        <button
          className="link"
          onClick={() => go(12, undefined, "suggest-space:" + space)}
        >
          审阅拆解建议
        </button>
        <button className="link" onClick={() => go(14)}>
          所有运行
        </button>
      </div>
      {error && <p className="warn">{error}</p>}
      {busy && !error && (
        <PageLoading variant="section" label="正在读取本机运行记录" />
      )}
      {rows.map((x) => (
        <RunRow run={x} go={go} key={x.id} />
      ))}
      {bar}
    </section>
  );
}
type Draft = {
  canvas?: boolean;
  focus?: string;
  plan: FlowPlan;
  frozen?: AgentConfig[];
  prior?: FlowRun;
  baseline?: string;
};
/** 分页管理角色、计划和执行，工作区及任务草稿只预填内容。 */
export function FlowPage({ page, ...dev }: DevProps & { page: number }) {
  const { state, go, target } = dev;
  const locator = target?.startsWith("locate:")
    ? target.slice(7).split("/")
    : undefined;
  const [located, locate] = useState<SavedPlan | AgentConfig>();
  const [report, showFeedback] = useState<AgentConfig>();
  const [agent, edit] = useState<AgentConfig>(),
    [draft, plan] = useState<Draft>(),
    [run, updated] = useState<FlowRun>(),
    [message, fail] = useState(""),
    [q, filter] = useState("");
  const { index, error, bar, busy } = useFlows(state, {
    scope: page === 14 && !target ? "运行" : page === 12 ? "计划" : "角色",
    query: page === 12 || page === 14 ? q : "",
  });
  const [book, skills] = useState<FlowSkill[]>([]),
    [usage, feedback] = useState<SkillUsage[]>([]),
    [prefilled, mount] = useState(false);
  useEffect(() => {
    let current = true;
    void call({ op: "flowSkills" }).then(
      (x) => {
        if (current) skills(x);
      },
      (e) => {
        if (current) fail(reason(e));
      },
    );
    if (page === 13 || draft)
      void call({ op: "flowFeedback" }).then(
        (x) => {
          if (current) feedback(x);
        },
        (e) => {
          if (current) fail(reason(e));
        },
      );
    return () => {
      current = false;
    };
  }, [page, state, !!draft]);
  const [recipes, library] = useState<Recipe[]>([]);
  useEffect(() => {
    if (page === 13 || page === 16) return;
    let live = true;
    void call({ op: "recipeIndex" }).then(
      (data) => {
        if (live) library(data);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [page, state]);
  /** 按选中的子流程版本创建独立草稿。 */
  const launch = (r: Recipe) =>
    void call({ op: "recipePlan", ref: { id: r.id, version: r.version } }).then(
      (value) => plan({ plan: value, canvas: value.free }),
      (e) => fail(reason(e)),
    );
  const [starter, suggest] = useState<{ release: FlowPlan; seed?: TaskSeed }>();
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!target?.startsWith("locate:") || (page !== 12 && page !== 13)) return;
    const [id, rev] = target.slice(7).split("/");
    let active = true;
    const request =
      page === 12
        ? call({ op: "flowPlan", id, version: Number(rev) })
        : call({
            op: "flowAgentRead",
            id,
            revision: rev ? Number(rev) : undefined,
          });
    void request.then(
      (x) => {
        if (active) locate(x);
      },
      (e) => {
        if (active) fail(reason(e));
      },
    );
    return () => {
      active = false;
    };
  }, [target, page]);
  const space =
    target?.startsWith("space:") || target?.startsWith("suggest-space:")
      ? dev.data.spaces.find((x) => x.id === target.split(":")[1])
      : undefined;
  useEffect(() => {
    if (page !== 14 || !target) return;
    let current = true;
    void call({ op: "flowRead", id: target.split("/")[0] }).then(
      (x) => {
        if (current) updated(x);
      },
      (e) => {
        if (current) fail(reason(e));
      },
    );
    return () => {
      current = false;
    };
  }, [page, target, state]);
  useEffect(() => {
    if (
      page !== 12 ||
      !target ||
      target.startsWith("locate:") ||
      opened ||
      !index
    )
      return;
    if (
      (target.startsWith("space:") || target.startsWith("suggest-space:")) &&
      !space
    )
      return;
    setOpened(true);
    if (target.startsWith("suggest-space:"))
      suggest({ release: seedPlan(dev, space!.id) });
    else if (target.startsWith("seed:") || target.startsWith("suggest-seed:"))
      void call({ op: "taskSeeds", id: target.split(":")[1] }).then(
        ([x]) => {
          if (!x) return fail("任务草稿已移除");
          try {
            if (target.startsWith("suggest-seed:"))
              suggest({ release: seedPlan(dev), seed: x });
            else plan({ plan: seedPlan(dev, undefined, x) });
          } catch (e) {
            fail(reason(e) + "，请回研发助手编辑草稿");
          }
        },
        (e) => fail(reason(e)),
      );
    else if (target.startsWith("copy:"))
      void call({ op: "flowCopy", id: target.slice(5) }).then(
        (value) => plan({ plan: value, baseline: target.slice(5) }),
        (e) => fail(reason(e)),
      );
    else if (target.startsWith("run:"))
      void call({ op: "flowRead", id: target.slice(4).split("/")[0] })
        .then(async (prior) => {
          const latest = await call({ op: "flowPlan", id: prior.plan.id });
          plan({
            plan: editable(latest),
            frozen: latest.agents,
            prior,
            canvas: target.includes("/"),
            focus: target.split("/")[1],
          });
        })
        .catch((e) => fail(reason(e)));
    else plan({ plan: seedPlan(dev, space?.id) });
  }, [page, target, space, opened, index, dev]);
  if (!index)
    return error ? (
      <div className="note" role="alert">{error}</div>
    ) : (
      <PageLoading label={"正在读取" + pages[page].label} />
    );
  if (page === 14 && run)
    return (
      <RunView
        key={run.id}
        dev={dev}
        run={run}
        initialFocus={target?.split("/")[1]}
        updated={updated}
        recipes={recipes}
      />
    );
  /** 在当前模块按关键字过滤列表。 */
  const matches = (s: string) =>
    s.toLowerCase().includes(q.trim().toLowerCase());
  const available =
    page === 13
      ? index.agents.filter((x) =>
          matches(
            [
              x.name,
              x.duty,
              ...x.tools,
              ...resolveSkills(book, x.skills).items.map((v) => v.name),
            ].join(" "),
          ),
        )
      : [];
  return (
    <div className="dev-page flow-page">
      {(error || message) && (
        <p className="warn" role="alert">
          {error || message}
        </p>
      )}
      {located && (
        <Sheet
          center
          wide
          title={
            "定位 · " +
            located.name +
            " v" +
            ("nodes" in located ? located.version : (located.revision ?? 1))
          }
          close={() => locate(undefined)}
        >
          <div className="dev-detail">
            <small>只读查看 · {located.id}</small>
            {"nodes" in located ? (
              <>
                <h3>{located.goal}</h3>
                <p>
                  需求 {located.story || "未关联"} · {label(located.updated)} ·{" "}
                  {located.nodes.length} 个节点
                </p>
                {located.nodes.map((n) => (
                  <div className="dev-row" key={n.id}>
                    <span>
                      <b>{n.name}</b>
                      <small>
                        {located.agents.find((a) => a.id === n.agent)?.name ||
                          n.agent}{" "}
                        · {n.tool} · 依赖 {n.deps.join("、") || "无"}
                      </small>
                    </span>
                  </div>
                ))}
                <button
                  className="btn"
                  onClick={() => {
                    plan({
                      plan: editable(located),
                      frozen: located.agents,
                      canvas: true,
                    });
                    locate(undefined);
                  }}
                >
                  查看该版画布
                </button>
                <p className="note">
                  旧版本保存受版本检查保护，修改请从最新版开始。
                </p>
              </>
            ) : (
              <>
                <h3>{located.duty}</h3>
                <p>工具 · {located.tools.join("、")}</p>
                <p>交付 · {located.format}</p>
                <p>复核 · {located.verification}</p>
                {resolveSkills(book, located.skills).items.map((s) => (
                  <p key={skillKey(s)}>
                    {s.name} v{s.version}
                  </p>
                ))}
                <button
                  className="btn"
                  onClick={() => {
                    filter(
                      index.agents.find((x) => x.id === located.id)?.name ||
                        located.name,
                    );
                    locate(undefined);
                  }}
                >
                  定位当前配置
                </button>
              </>
            )}
          </div>
        </Sheet>
      )}
      {page === 16 && (
        <SkillPage
          locator={locator}
          book={book}
          agents={index.agents}
          configure={(a, attached) => {
            mount(!!attached);
            edit(a);
          }}
        />
      )}
      {agent && (
        <AgentSheet
          book={book}
          prefilled={prefilled}
          initial={agent}
          close={() => {
            edit(undefined);
            mount(false);
          }}
        />
      )}
      {page === 15 && (
        <TemplatePage
          locator={locator}
          list={recipes}
          launch={launch}
          book={book}
        />
      )}
      {page === 12 && (
        <>
          <section className="dev-card flow-start">
            <div className="skill-head">
              <div>
                <h2>
                  <Network size={18} />
                  任务编排
                </h2>
                <p>拆解目标、分派智能体，沿连线查看每项结果如何影响验收。</p>
              </div>
              <div className="desk-actions">
                <button
                  className="btn"
                  title="评审与构建并行核对，再汇总风险。打开时不会执行或保存。"
                  onClick={() => {
                    const sample = exampleWorkflow();
                    plan({
                      plan: sample,
                      canvas: true,
                      focus: sample.nodes.find((n) => n.transfers?.length)?.id,
                    });
                  }}
                >
                  <Workflow size={15} />
                  打开示例画布
                </button>
                <button
                  className="btn primary"
                  onClick={() => plan({ plan: freePlan(), canvas: true })}
                >
                  <Plus size={16} />
                  新建空白画布
                </button>
              </div>
            </div>
            <div className="desk-actions">
              <button className="btn" onClick={() => go(13)}>
                <Bot size={15} />
                管理智能体
              </button>
              <button className="btn" onClick={() => go(16)}>
                <Blocks size={15} />
                管理技能
              </button>
              <span className="flow-grow" />
              <button
                className="btn"
                onClick={() => plan({ plan: seedPlan(dev) })}
              >
                <Plus size={15} />
                新建提测检查
              </button>
              <button
                className="btn"
                disabled={!recipes.length}
                onClick={() =>
                  launch(recipes.find((x) => x.id === "component")!)
                }
              >
                跨端一致性检查
              </button>
              <button className="link" onClick={() => go(15)}>
                子流程库
              </button>
            </div>
            <p className="note">
              也可从「需求工作区」或「研发助手 →
              任务草稿」带入目标。执行前会单独展示所需权限。
            </p>
          </section>
          <section className="dev-card">
            <div className="dev-row">
              <span>
                <b>已存计划 · {index.count}</b>
              </span>
              <SearchInput
                aria-label="搜索计划"
                maxLength={180}
                placeholder="搜索目标"
                value={q}
                onChange={(e) => filter(e.target.value)}
              />
            </div>
            {!busy &&
              !index.plans.length &&
              (q ? (
                <p className="note">没有匹配的计划</p>
              ) : (
                <p className="note">
                  尚未保存计划。打开示例画布可查看两路任务如何汇总，示例不会自动保存或执行。
                </p>
              ))}
            {!busy &&
              index.plans.map((x) => (
                <div className="dev-row" key={x.id}>
                  <span>
                    <b>{x.name}</b>
                    <small>
                      v{x.version} · {label(x.updated)} · {x.goal}
                    </small>
                  </span>
                  <button
                    className="btn"
                    onClick={() =>
                      void call({ op: "flowPlan", id: x.id }).then(
                        (y) =>
                          plan({
                            plan: editable(y),
                            frozen: y.agents,
                            canvas: true,
                          }),
                        (e) => fail(reason(e)),
                      )
                    }
                  >
                    <Workflow size={14} />
                    打开画布
                  </button>
                  <button
                    className="btn"
                    onClick={() =>
                      void call({ op: "flowPlan", id: x.id }).then(
                        (y) => plan({ plan: editable(y), frozen: y.agents }),
                        (e) => fail(reason(e)),
                      )
                    }
                  >
                    编辑或运行
                  </button>
                </div>
              ))}
            {bar}
          </section>
        </>
      )}
      {report && (
        <Sheet
          center
          title={report.name + " · 执行反馈"}
          close={() => showFeedback(undefined)}
        >
          <div className="dev-detail agent-feedback">
            <small>
              全部角色最近 100
              次有正式反馈的运行。试跑、取消、复用和人工接管不计入。采纳只看本人证据评价及明确退回，不代表业务通过。旧记录缺版本时不混算。
            </small>
            {feedbackGroups(usage.filter((x) => x.agent === report.id)).map(
              (g) => (
                <section key={g.key} className="flow-box">
                  <b>
                    {g.key} · {g.list.length} 项
                  </b>
                  <p>{g.summary}</p>
                </section>
              ),
            )}
            <h3>节点记录</h3>
            {usage
              .filter((a) => a.agent === report.id)
              .map((x, i) => {
                const previous = x.source;
                return (
                  <button
                    key={i}
                    className="dev-row dev-click"
                    disabled={!previous || !x.node}
                    onClick={() => go(14, undefined, x.run + "/" + x.node)}
                  >
                    <span>
                      <b>{x.title || x.kind}</b>
                      <small>
                        {previous?.name || "历史运行"} · {x.tool}{" "}
                        {previous &&
                          "· v" +
                            previous.version +
                            " · " +
                            label(previous.updated)}
                      </small>
                      <small>
                        {x.revision ? "角色 v" + x.revision : "旧版，无法比较"}{" "}
                        · {x.outcome ?? x.state} · {x.review ?? "未评价"}{" "}
                        {x.at && label(x.at)}
                      </small>
                      {!!x.skills?.length && (
                        <small>
                          {x.skills
                            .map(
                              (ref) =>
                                (book.find((s) => skillKey(s) === skillKey(ref))
                                  ?.name ?? ref.id) +
                                " v" +
                                ref.version,
                            )
                            .join("、")}
                        </small>
                      )}
                    </span>
                    {x.grade ? (
                      <GradeTag value={x.grade} />
                    ) : (
                      <span>{x.state}</span>
                    )}
                  </button>
                );
              })}
          </div>
        </Sheet>
      )}
      {page === 13 && (
        <>
          <div className="skill-head agent-toolbar">
            <h2>
              智能体管理 <small>{index.agents.length} 个智能体</small>
            </h2>
            <div className="desk-actions">
              <SearchInput
                aria-label="搜索智能体"
                placeholder="搜索名称、职责或技能"
                value={q}
                onChange={(e) => filter(e.target.value)}
              />
              <button
                className="btn"
                onClick={() => openReviews({ source: "direct" })}
              >
                <FileSearch size={14} />
                只读评审
              </button>
              <button className="btn" onClick={() => go(16)}>
                <Blocks size={14} />
                管理技能
              </button>
              <button
                className="btn primary"
                onClick={() =>
                  edit({
                    id: crypto.randomUUID(),
                    name: "",
                    duty: "",
                    tools: ["人工举证"],
                    format: "",
                    verification: "",
                  })
                }
              >
                <Plus size={14} />
                新建智能体
              </button>
            </div>
          </div>
          {!available.length && (
            <p className="note">
              没有匹配的智能体。可按技能名称查找，或新建智能体。
            </p>
          )}
          <div className="dev-pair agent-directory">
            {available.map((x) => {
              const used = usage.filter((a) => a.agent === x.id);
              const current = used.filter(
                (a) =>
                  a.revision === (x.revision ?? 1) &&
                  a.at !== undefined &&
                  a.resolved,
              );
              const { items } = resolveSkills(book, x.skills);
              return (
                <section className="dev-card" key={x.id}>
                  <div className="dev-row">
                    <span>
                      <b>
                        <Bot size={16} /> {x.name}
                      </b>
                      <small>
                        v{x.revision ?? 1} · {x.tools.join(" · ")}　
                        {x.choice?.model}
                      </small>
                    </span>
                    <button className="link" onClick={() => edit(x)}>
                      配置与试运行
                    </button>
                  </div>
                  <p>{x.duty}</p>
                  <small>
                    <strong>交付</strong>　{x.format}
                  </small>
                  <small>
                    <strong>核对</strong>　{x.verification}
                  </small>
                  <div className="skill-tags">
                    {items.map((v) => (
                      <span key={skillKey(v)}>
                        {x.skills?.some((a) => a.id === v.id) ? "" : "前置 · "}
                        {v.name} v{v.version}
                      </span>
                    ))}
                    {!items.length && <small>未挂载技能</small>}
                  </div>
                  {agentSkillIssues(x, book).map((s) => (
                    <small className="skill-warning" key={s}>
                      {s}
                    </small>
                  ))}
                  <small className="agent-stats">
                    {used.length
                      ? "本版记录 " +
                        current.length +
                        " 项 · 其他修订或旧版 " +
                        (used.length - current.length) +
                        " 项"
                      : "暂无执行反馈"}
                    {!!used.length && (
                      <>
                        　
                        <button
                          className="link"
                          onClick={() => showFeedback(x)}
                        >
                          查看执行反馈 →
                        </button>
                      </>
                    )}
                  </small>
                </section>
              );
            })}
          </div>
        </>
      )}
      {page === 14 && (
        <section className="dev-card">
          <div className="dev-row">
            <span>
              <h3>运行与验收 · {index.count}</h3>
            </span>
            <SearchInput
              aria-label="搜索运行"
              maxLength={180}
              placeholder="计划、状态或结论"
              value={q}
              onChange={(e) => filter(e.target.value)}
            />
            <button className="btn" onClick={() => go(12)}>
              打开任务编排
            </button>
          </div>
          {!busy && !index.runs.length && (
            <p>
              {q
                ? "没有匹配的运行"
                : index.count
                  ? "本页记录已更新，请返回首页刷新。"
                  : "授权运行后，在这里跟进各项证据和检查报告。"}
            </p>
          )}
          {!busy &&
            index.runs.map((x) => <RunRow key={x.id} run={x} go={go} />)}
          {bar}
        </section>
      )}
      {starter && (
        <PlanStarter
          {...starter}
          agents={index.agents}
          book={book}
          close={() => suggest(undefined)}
          adopt={(next) => {
            suggest(undefined);
            plan({ plan: next, canvas: true });
          }}
        />
      )}
      {draft && (
        <PlanEditor
          dev={dev}
          configureAgent={(id) => {
            const a = index.agents.find((x) => x.id === id);
            if (a) {
              mount(false);
              edit(a);
            }
          }}
          value={draft.plan}
          book={book}
          usage={usage}
          canvas={draft.canvas}
          initialFocus={draft.focus}
          frozen={draft.frozen}
          agents={index.agents}
          prior={draft.prior}
          recipes={recipes}
          baseline={draft.baseline}
          open={(x) => go(14, undefined, x.id)}
          close={() => plan(undefined)}
        />
      )}
    </div>
  );
}
