import { openDemands } from "../demand/demands";
import { PlanSuggestions } from "./plan-suggestions";
import { ParitySetup, RecipePicker, RequirementFields } from "./flow-compose";
import {
  bindingIssues,
  bindRecipe,
  findRecipe,
  type Recipe,
} from "@orbit/protocol";
import { useLayoutEffect, useRef, useState } from "react";
import {
  newSubject,
  releasePlan,
  flowPlan,
  inspectPlan,
  setRequirement,
  sourceMR,
  shareBuild,
  buildOwners,
  subjectLabel,
  syncMRs,
  candidates,
  mrDrift,
  chooseMR,
  mrDecisions,
  splitMR,
  type MRCandidate,
  requirementGaps,
  withSubjects,
  editable,
  planChanges,
  type FlowRun,
  type AgentConfig,
  type FlowPlan,
  type Preview,
  type Subject,
  type TaskSeed,
  type FlowIssue,
  type FlowSkill,
  type SkillUsage,
} from "@orbit/protocol";
import type { DevProps } from "../workspace/work-data";
import { NativeSelect, Sheet } from "../shared/components";
import { reason } from "../connections/auth";
import { FlowBoard } from "./flow-board";
import { FlowConfirm } from "./flow-confirm";
const { call } = window.hub;
/** 仅从本机已关联的 MR 和仓库生成候选目标。不会自动安排账号、模型或读取权限。 */
export function seedPlan(dev: DevProps, id?: string, seed?: TaskSeed) {
  const space = dev.data.spaces.find((x) => x.id === id);
  const rows = space ? candidates(space, dev.state.checklist ?? []) : [];
  const subjects: Subject[] = [];
  for (const x of dev.data.repos.filter((x) => space?.roots.includes(x.id)))
    if (
      !rows.some((r) => r.repo.split("/").at(-1) === x.name) &&
      !subjects.some((s) => s.name.split("/").at(-1) === x.name)
    )
      subjects.push({ ...newSubject(x.name), sha: x.sha });
  const plan = releasePlan(
    subjects.length || rows.length ? subjects : [newSubject("仓库 1")],
    seed,
  );
  if (space) {
    plan.space = space.id;
    plan.spaceAuth = space.authId;
    plan.product = space.product;
    plan.story = space.number;
    plan.name = ("#" + space.number + " · " + space.name + " 提测检查").slice(
      0,
      180,
    );
    plan.goal =
      "判断需求 " + space.number + " 是否具备提测条件，标出缺口与阻塞";
  }
  return space ? syncMRs(plan, rows, true) : plan;
}
type Props = {
  dev: DevProps;
  value: FlowPlan;
  configureAgent: (id: string) => void;
  book: FlowSkill[];
  usage: SkillUsage[];
  canvas?: boolean;
  initialFocus?: string;
  frozen?: AgentConfig[];
  agents: AgentConfig[];
  recipes: Recipe[];
  baseline?: string;
  prior?: FlowRun;
  close: () => void;
  open: (run: FlowRun) => void;
};
const fields = [
  ["name", "仓库全路径"],
  ["sha", "目标提交"],
  ["branch", "目标分支"],
  ["environment", "目标环境"],
  ["job", "Job 全路径"],
] as const;
/** 计划编辑与执行确认分开。所有修改只作用于下一版，取消授权不会启动任何分支。 */
export function PlanEditor({
  dev,
  value,
  configureAgent,
  book,
  usage,
  canvas,
  initialFocus,
  frozen,
  agents,
  prior,
  close,
  open,
  recipes,
  baseline,
}: Props) {
  const [plan, changePlan] = useState(value),
    [base, saved] = useState(value);
  const [tab, show] = useState(canvas ? 1 : 0),
    [focus, select] = useState(initialFocus ?? "A"),
    [branch, test] = useState("");
  const [error, fail] = useState(""),
    [issues, report] = useState<FlowIssue[]>(),
    [saving, busy] = useState(false),
    [preview, confirm] = useState<Preview>();
  const [approved, approve] = useState("");
  const [suggestions, propose] = useState(false);
  const planBody = useRef<HTMLDivElement>(null);
  // 翻页后重置计划区域的滚动位置，避免跳过页首检查项。
  useLayoutEffect(() => {
    planBody.current?.parentElement?.scrollTo(0, 0);
  }, [tab]);
  const [roles, snapshot] = useState(frozen),
    [adopt, updateRoles] = useState(false);
  // 一次拖动只提交一次。记录按引用保存，撤销不改变持久化的计划或既有授权。
  const past = useRef<FlowPlan[]>([]),
    future = useRef<FlowPlan[]>([]);
  /** 替换当前编辑稿，并清除只对旧内容有效的检查结果。 */
  function replacePlan(p: FlowPlan) {
    changePlan(p);
    report(undefined);
    fail("");
    if (branch && !p.nodes.some((x) => x.id === branch)) test("");
  }
  /** 所有编辑共用一条时间线，切换标签页不丢失画布操作。 */
  function set(p: FlowPlan) {
    if (p === plan) return;
    past.current = [...past.current.slice(-79), plan];
    future.current = [];
    replacePlan(p);
  }
  /** 撤销或重做一次编辑，删除当前选中项时回到起点。 */
  function travel(back: boolean) {
    const [src, dst] = back ? [past, future] : [future, past];
    const p = src.current.pop();
    if (!p) return;
    dst.current.push(plan);
    if (!p.nodes.some((x) => x.id === focus)) select("A");
    replacePlan(p);
  }
  const { subjects, limits } = plan;
  const missing = tab === 2 ? requirementGaps(plan) : [];
  const change = planChanges(base, plan, book, [...(roles ?? []), ...agents]);
  const updatedRoles =
    roles
      ?.filter(
        (a) =>
          plan.nodes.some((n) => n.agent === a.id) &&
          JSON.stringify(agents.find((x) => x.id === a.id)) !==
            JSON.stringify(a),
      )
      .map((a) => a.name) ?? [];
  const dirty =
    JSON.stringify(base) !== JSON.stringify(plan) ||
    (adopt && !!updatedRoles.length);
  const activeRoles =
    !dirty && roles
      ? [...roles, ...agents.filter((a) => !roles.some((x) => x.id === a.id))]
      : agents;
  if (dirty && updatedRoles.length)
    change.push(
      "使用当前智能体配置 · " +
        updatedRoles.join("、") +
        "。请核对本版的模型、工具和接收方。",
    );
  const confirmation = JSON.stringify([plan, activeRoles]);
  /** 保留未编辑的计划字段并支持撤销。 */
  const patch = (x: Partial<FlowPlan>) => set({ ...plan, ...x });
  const bound = dev.data.spaces.find((x) => x.id === plan.space);
  const currentMRs =
    bound && !plan.free && !plan.parity
      ? candidates(bound, dev.state.checklist ?? [])
      : [];
  const drift = mrDrift(plan, currentMRs);
  const changedSpace =
    plan.space &&
    (!bound ||
      bound.authId !== plan.spaceAuth ||
      bound.product !== plan.product ||
      bound.number !== plan.story);
  /** 切换需求后要求重新选择禅道身份，避免同编号沿用原站点的凭据。 */
  function linkSpace(id: string) {
    const x = dev.data.spaces.find((s) => s.id === id);
    const linked: FlowPlan = {
      ...plan,
      space: x?.id,
      spaceAuth: x?.authId,
      product: x?.product ?? plan.product,
      story: x?.number ?? plan.story,
      nodes: plan.nodes.map((n) =>
        n.tool === "禅道" ? { ...n, auth: undefined } : n,
      ),
    };
    if (linked.free || linked.parity) set(linked);
    else
      set(
        syncMRs(
          linked,
          x ? candidates(x, dev.state.checklist ?? []) : [],
          true,
        ),
      );
  }
  /** 拆分不自动启动，保留当前编辑稿。原计划单独保存以确认剩余范围。 */
  async function split(x: MRCandidate) {
    if (saving) return;
    busy(true);
    try {
      const draft = await call({
        op: "flowSave",
        plan: splitMR(plan, x.identity),
      });
      const next = chooseMR(plan, x.identity, "另行计划");
      set({
        ...next,
        mrs: next.mrs?.map((r) =>
          r.identity === x.identity
            ? {
                ...r,
                reason: "转至 " + draft.name + " · v" + draft.version,
                split: draft.id,
              }
            : r,
        ),
      });
    } catch (e) {
      fail(reason(e));
    } finally {
      busy(false);
    }
  }
  /** 仓库更名时一并更新对应节点。 */
  const input = (id: string, data: Partial<Subject>) => {
    const list = subjects.map((s) => (s.id === id ? { ...s, ...data } : s));
    if (data.name !== undefined) set(withSubjects(plan, list));
    else patch({ subjects: list });
  };
  /** 汇总结构、模板绑定和需求范围的检查结果。 */
  const validate = () => {
    const result = [
      ...inspectPlan(plan, activeRoles, branch || undefined, book),
      ...bindingIssues(plan, recipes),
      ...drift.map((reason) => ({ reason })),
      ...(changedSpace
        ? [{ reason: "关联需求已变更或移除，请在目标与范围重新选择" }]
        : []),
    ];
    report(result);
    return result;
  };
  /** 计划即使未满足业务条件仍可保存草稿，真正启动前引擎再次校验。 */
  async function save(run: boolean) {
    if (saving) return;
    fail("");
    if (run && validate().length) return;
    if (!plan.name.trim() || !plan.goal.trim()) {
      fail("请填写计划名称和任务目标");
      return;
    }
    const parsed = flowPlan.safeParse(plan);
    if (!parsed.success) {
      fail(
        "请检查输入及长度 · " +
          parsed.error.issues
            .slice(0, 3)
            .map((x) => x.path.join(" / "))
            .join("、"),
      );
      return;
    }
    if (base.version && dirty && change.length && approved !== confirmation) {
      show(2);
      fail("请核对本版变化并勾选确认。旧报告仍按原版本保留。");
      return;
    }
    busy(true);
    try {
      const current =
        dirty || !plan.version
          ? await call({ op: "flowSave", plan: parsed.data })
          : await call({ op: "flowPlan", id: plan.id, version: plan.version });
      const next = editable(current);
      saved(next);
      snapshot(current.agents);
      updateRoles(false);
      past.current = [];
      future.current = [];
      replacePlan(next);
      approve("");
      if (run)
        confirm(
          await call({
            op: "flowPreview",
            id: current.id,
            version: current.version,
            prior: prior?.id,
            baseline,
            branch: branch || undefined,
          }),
        );
      else close();
    } catch (e) {
      fail(reason(e));
    } finally {
      busy(false);
    }
  }
  return (
    <Sheet
      center
      wide
      title={
        plan.version
          ? "编辑计划 · v" + plan.version
          : plan.free
            ? "新建工作流"
            : plan.parity
              ? "新建跨端一致性检查"
              : "新建提测检查"
      }
      close={() => {
        if (!saving) close();
      }}
      dirty={dirty}
      foot={
        <>
          <button
            className="link"
            onClick={() => {
              fail("");
              validate();
            }}
          >
            仅检查计划
          </button>
          <NativeSelect
            aria-label="试跑分支"
            value={branch}
            onChange={(e) => test(e.target.value)}
          >
            <option value="">整个计划</option>
            {plan.nodes
              .filter((n) => !["范围", "组合验收", "报告"].includes(n.kind))
              .map((n) => (
                <option key={n.id} value={n.id}>
                  试跑 · {n.name}
                </option>
              ))}
          </NativeSelect>
          <span className="flow-grow" />
          <button
            className="btn"
            onClick={() =>
              openDemands({ plan, goal: plan.goal, space: plan.space })
            }
          >
            另存为需求画布
          </button>
          <button className="btn" onClick={() => save(false)} disabled={saving}>
            保存草稿
          </button>
          <button
            className="btn primary"
            onClick={() => save(true)}
            disabled={saving}
          >
            保存并预览授权
          </button>
        </>
      }
    >
      <div
        className={"dev-detail flow-plan" + (tab === 1 ? " is-canvas" : "")}
        ref={planBody}
        onKeyDown={(e) => {
          if (
            tab !== 1 ||
            !(e.metaKey || e.ctrlKey) ||
            e.key.toLowerCase() !== "z" ||
            (e.target as HTMLElement).closest(
              "input,textarea,select,dialog dialog",
            )
          )
            return;
          e.preventDefault();
          travel(!e.shiftKey);
        }}
      >
        <div className="desk-actions flow-tabs">
          {["目标与范围", "编排画布", "验收与预算"].map((title, i) => (
            <button
              className="btn"
              key={title}
              aria-pressed={tab === i}
              onClick={() => show(i)}
            >
              {i + 1}　{title}
            </button>
          ))}
          <button className="btn" onClick={() => propose(true)}>
            审阅节点变更
          </button>
          <span className="flow-grow" />
          {tab === 1 && plan.free && (
            <div className="flow-naming">
              <input
                aria-label="画布名称"
                maxLength={180}
                placeholder="计划名称"
                value={plan.name}
                onChange={(e) => patch({ name: e.target.value })}
              />
              <input
                aria-label="画布目标"
                maxLength={4000}
                placeholder="填写任务目标"
                value={plan.goal}
                onChange={(e) => patch({ goal: e.target.value })}
              />
            </div>
          )}
          <small>
            {!plan.free && (
              <>
                {subjects.length} 个{plan.parity ? "端" : "仓库"} ·{" "}
              </>
            )}
            {plan.nodes.length} 个节点 · {plan.criteria.length} 项标准
          </small>
        </div>
        {baseline && (
          <small>
            已复制原任务结构。请重新选择资源，补齐自定义条件、验收方法与等价依据。本次签收需要重新确认。
          </small>
        )}
        {tab === 0 && (
          <div className="desk-form dev-form">
            <div className="dev-pair">
              <label>
                计划名称
                <input
                  value={plan.name}
                  maxLength={180}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </label>
              <label>
                关联需求
                <NativeSelect
                  aria-label="关联需求"
                  value={changedSpace ? "stale" : plan.space || ""}
                  onChange={(e) => linkSpace(e.target.value)}
                >
                  {changedSpace && (
                    <option value="stale" disabled>
                      原需求已变化，请重新选择
                    </option>
                  )}
                  <option value="">独立计划</option>
                  {dev.data.spaces.map((x) => (
                    <option key={x.id} value={x.id}>
                      #{x.number} · {x.name} · 产品 {x.product} ·{" "}
                      {dev.state.auths.find((a) => a.id === x.authId)?.name ||
                        "本机"}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            </div>
            <div className="dev-pair">
              <label>
                产品编号
                <input
                  readOnly={!!plan.space}
                  value={plan.product}
                  onChange={(e) => patch({ product: e.target.value })}
                />
              </label>
              <label>
                需求编号
                <input
                  readOnly={!!plan.space}
                  value={plan.story}
                  onChange={(e) => patch({ story: e.target.value })}
                />
              </label>
            </div>
            {plan.space && (
              <small>
                {changedSpace
                  ? "需求已变更。请重新选择需求，或改为独立计划。"
                  : "产品和需求编号来自工作区。如需手动编辑，请切换为独立计划。"}
              </small>
            )}
            {plan.seedTrace && (
              <section className="flow-box">
                <b>
                  任务草稿 · 修订 {plan.seedTrace.revision} ·{" "}
                  {plan.seedTrace.items.length} 条原始要求
                </b>
                <p>原始约束　{plan.seedTrace.constraints || "未提供"}</p>
                <p>
                  请在「验收与预算」逐条核对来源与目标。调整范围请保留原始依据。
                </p>
                <details>
                  <summary>查看草稿原文</summary>
                  <p style={{ whiteSpace: "pre-wrap" }}>
                    {[
                      "目标　" + plan.seedTrace.goal,
                      "范围　" + plan.seedTrace.scope,
                      "输入　" + plan.seedTrace.inputs,
                      "交付物　" + plan.seedTrace.delivery,
                      "说明　" + plan.seedTrace.review,
                    ].join("\n")}
                  </p>
                </details>
              </section>
            )}
            <label>
              任务目标
              <textarea
                aria-label="任务目标"
                rows={2}
                value={plan.goal}
                onChange={(e) => patch({ goal: e.target.value })}
              />
            </label>
            <div className="dev-pair">
              <label>
                范围和约束
                <textarea
                  aria-label="范围和约束"
                  rows={2}
                  value={plan.scope}
                  onChange={(e) => patch({ scope: e.target.value })}
                />
              </label>
              <label>
                交付物
                <textarea
                  aria-label="交付物"
                  rows={2}
                  value={plan.delivery}
                  onChange={(e) => patch({ delivery: e.target.value })}
                />
              </label>
            </div>
            <label>
              输入资料
              <textarea
                aria-label="输入资料"
                rows={2}
                placeholder="仅填写本机需要的摘要，请勿填入凭据"
                value={plan.inputs}
                onChange={(e) => patch({ inputs: e.target.value })}
              />
            </label>
            {plan.free ? (
              <small>
                在编排画布添加任务，按需选择工具和目标。每项任务可以单独设定验收方法。
              </small>
            ) : plan.parity ? (
              <ParitySetup
                plan={plan}
                set={set}
                recipes={recipes}
                prior={prior}
              />
            ) : (
              <>
                {bound && (currentMRs.length > 0 || !!plan.mrs?.length) && (
                  <section className="flow-box">
                    <div className="between">
                      <b>
                        MR 范围 ·{" "}
                        {plan.mrs?.filter((x) => x.decision === "待确认")
                          .length ?? 0}{" "}
                        项待确认
                      </b>
                      <button
                        className="btn"
                        onClick={() => set(syncMRs(plan, currentMRs))}
                      >
                        刷新 MR 候选
                      </button>
                    </div>
                    <p className="note">
                      候选来自本机清单。同仓多项需逐条选择。合并覆盖仍要填写合并提交与依据，并分别审核。刷新后请复核发生变更的目标。拆出只新建独立提测草稿，原计划另行保存。
                    </p>
                    {drift.map((d, i) => (
                      <p className="warn" key={i}>
                        {d}
                      </p>
                    ))}
                    {plan.mrs?.map((x) => (
                      <div key={x.identity} className="flow-box">
                        <div className="between">
                          <b>
                            {x.repo} {x.code} {x.draft ? " · 草稿" : ""}
                          </b>
                          <NativeSelect
                            aria-label={"范围决定 " + x.code + " " + x.host}
                            value={x.decision}
                            onChange={(e) =>
                              set(
                                chooseMR(
                                  plan,
                                  x.identity,
                                  e.target.value as MRCandidate["decision"],
                                ),
                              )
                            }
                          >
                            {mrDecisions.map((t) => (
                              <option
                                key={t}
                                disabled={
                                  x.missing &&
                                  (t === "本次目标" || t === "合并覆盖")
                                }
                              >
                                {t}
                              </option>
                            ))}
                          </NativeSelect>
                        </div>
                        <small>
                          {x.host} · {x.account || "账号待核对"} ·{" "}
                          {x.missing
                            ? "不在当前清单"
                            : (x.branch || "目标分支未知") +
                              " · " +
                              (x.sha || "提交未知")}
                        </small>
                        {["本次排除", "合并覆盖", "另行计划"].includes(
                          x.decision,
                        ) && (
                          <label>
                            决定依据
                            <input
                              aria-label={"决定依据 " + x.code}
                              maxLength={4000}
                              value={x.reason}
                              onChange={(e) =>
                                patch({
                                  mrs: plan.mrs?.map((t) =>
                                    t === x
                                      ? { ...t, reason: e.target.value }
                                      : t,
                                  ),
                                })
                              }
                            />
                          </label>
                        )}
                        {x.split ? (
                          <small>已拆出草稿 · {x.split}</small>
                        ) : (
                          !x.missing && (
                            <button
                              className="link"
                              disabled={saving || !!drift.length}
                              onClick={() => void split(x)}
                            >
                              为 {x.code} 新建独立计划
                            </button>
                          )
                        )}
                      </div>
                    ))}
                  </section>
                )}
                <div className="dev-row">
                  <span>
                    <b>目标仓库</b>
                    <small>
                      默认拆为审核和构建两项。核对提交、Job
                      及环境，改用只读连接器时再选择具体记录。
                    </small>
                  </span>
                  {plan.space && (
                    <button
                      className="btn"
                      onClick={() => {
                        const more = seedPlan(dev, plan.space).subjects.filter(
                          (s) =>
                            !s.mrLabel &&
                            s.name !== "仓库 1" &&
                            !subjects.some((y) => y.name === s.name),
                        );
                        if (more.length)
                          set(
                            withSubjects(plan, [
                              ...subjects.filter(
                                (s) =>
                                  s.name !== "仓库 1" ||
                                  s.sha ||
                                  s.job ||
                                  s.branch,
                              ),
                              ...more,
                            ]),
                          );
                        else fail("未找到新的已关联仓库，请手动补充");
                      }}
                    >
                      补充关联仓库
                    </button>
                  )}
                  <button
                    className="btn"
                    onClick={() => {
                      const subject = newSubject(
                          "仓库 " + (subjects.length + 1),
                        ),
                        next = withSubjects(plan, [...subjects, subject]);
                      const source = subjects[0]?.recipe,
                        first = source && findRecipe(recipes, source);
                      set(
                        first
                          ? bindRecipe(next, subject.id, first, recipes)
                          : next,
                      );
                    }}
                  >
                    添加仓库
                  </button>
                </div>
                {subjects.map((s, i) => (
                  <section className="flow-box" key={s.id}>
                    <div className="desk-actions">
                      <b>
                        {i + 1}　{s.name || "待命名"} {s.mrLabel}
                      </b>
                      <span className="flow-grow" />
                      <NativeSelect
                        disabled={!!sourceMR(plan, s.id)}
                        aria-label={"从清单填入 " + (i + 1)}
                        value=""
                        onChange={(e) => {
                          const x = dev.state.checklist?.find(
                            (x) => x.identity === e.target.value,
                          );
                          if (x)
                            input(s.id, {
                              name: x.repo,
                              sha: x.sha || "",
                              branch: x.to || "",
                            });
                        }}
                      >
                        <option value="">从本机 MR 清单填入</option>
                        {dev.state.checklist
                          ?.filter((x) => !x.s)
                          .map((x) => (
                            <option key={x.identity} value={x.identity}>
                              {x.repo} {x.code} · {x.account}
                            </option>
                          ))}
                      </NativeSelect>
                      <NativeSelect
                        aria-label={"从构建填入 " + (i + 1)}
                        value=""
                        onChange={(e) => {
                          const b = dev.state.builds.find(
                            (x) => x.id === e.target.value,
                          );
                          if (b)
                            input(s.id, {
                              job: b.job.join("/"),
                              environment: b.environment,
                            });
                        }}
                      >
                        <option value="">从构建记录填入</option>
                        {dev.state.builds.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.job.join("/")} #{b.number} · {b.environment}
                          </option>
                        ))}
                      </NativeSelect>
                      <button
                        className="link"
                        disabled={subjects.length < 2 || !!sourceMR(plan, s.id)}
                        onClick={() =>
                          set(
                            withSubjects(
                              plan,
                              subjects.filter((x) => x.id !== s.id),
                            ),
                          )
                        }
                      >
                        移除仓库
                      </button>
                    </div>
                    {(sourceMR(plan, s.id)?.decision === "合并覆盖" ||
                      s.sharedBuild) && (
                      <div className="flow-box">
                        <b>合并覆盖 · {subjectLabel(s)}</b>
                        <p className="note">
                          仍需单独审核。共享前填写本条决定依据，并在同仓的本次目标填好合并提交、依据、环境与
                          Job。选定后收起本条默认构建节点。
                        </p>
                        <label>
                          构建证据
                          <NativeSelect
                            aria-label={"构建证据 " + s.mrLabel}
                            value={s.sharedBuild ?? ""}
                            onChange={(e) => {
                              try {
                                set(shareBuild(plan, s.id, e.target.value));
                                fail("");
                              } catch (err) {
                                fail(reason(err));
                              }
                            }}
                          >
                            <option value="">独立核对</option>
                            {s.sharedBuild &&
                              !buildOwners(plan, s.id).some(
                                (b) => b.id === s.sharedBuild,
                              ) && (
                                <option value={s.sharedBuild}>
                                  原目标已变化，请重新选择
                                </option>
                              )}
                            {buildOwners(plan, s.id).map((b) => (
                              <option key={b.id} value={b.id}>
                                与 {subjectLabel(b)} 共享构建 ·{" "}
                                {b.mergeSha || "未填写合并提交"}
                              </option>
                            ))}
                          </NativeSelect>
                        </label>
                        {s.sharedBuild && (
                          <button
                            className="link"
                            onClick={() => {
                              try {
                                set(shareBuild(plan, s.id, s.sharedBuild!));
                                fail("");
                              } catch (err) {
                                fail(reason(err));
                              }
                            }}
                          >
                            按当前依据重新确认共享
                          </button>
                        )}
                      </div>
                    )}
                    {!s.sharedBuild && (
                      <RecipePicker
                        plan={plan}
                        set={set}
                        subject={s}
                        recipes={recipes}
                      />
                    )}
                    <div className="flow-inputs">
                      {fields.map(([key, title]) => (
                        <label key={key}>
                          {title}
                          <input
                            aria-label={title + " " + (i + 1)}
                            readOnly={
                              !!s.sharedBuild ||
                              (!!sourceMR(plan, s.id) &&
                                ["name", "sha", "branch"].includes(key))
                            }
                            value={s[key]}
                            onChange={(e) =>
                              input(s.id, { [key]: e.target.value })
                            }
                          />
                        </label>
                      ))}
                    </div>
                    <details
                      className="dev-lines"
                      open={s.mergeSha ? true : undefined}
                    >
                      <summary>合并后构建的关联依据（可选）</summary>
                      <div className="dev-pair">
                        <label>
                          合并提交
                          <input
                            aria-label={"合并提交 " + (i + 1)}
                            readOnly={!!s.sharedBuild}
                            value={s.mergeSha}
                            onChange={(e) =>
                              input(s.id, { mergeSha: e.target.value })
                            }
                          />
                        </label>
                        <label>
                          关联依据
                          <input
                            aria-label={"关联依据 " + (i + 1)}
                            readOnly={!!s.sharedBuild}
                            value={s.mergeProof}
                            onChange={(e) =>
                              input(s.id, { mergeProof: e.target.value })
                            }
                          />
                        </label>
                      </div>
                    </details>
                  </section>
                ))}
              </>
            )}
            <button
              className="btn"
              onClick={() => {
                if (!plan.parity && !plan.free)
                  set(withSubjects(plan, subjects));
                show(1);
              }}
            >
              {plan.free ? "进入编排画布" : "按目标拆解并编辑任务"}
            </button>
          </div>
        )}
        {!!updatedRoles.length && (
          <section className="flow-box">
            <b>角色配置已更新 · {updatedRoles.join("、")}</b>
            <p>原版保留当时的角色。修改计划会使用当前配置并保存新版本。</p>
            {JSON.stringify(base) === JSON.stringify(plan) && (
              <label>
                <input
                  type="checkbox"
                  checked={adopt}
                  onChange={(e) => {
                    updateRoles(e.target.checked);
                    report(undefined);
                    approve("");
                  }}
                />
                仅更新角色配置并保存新版
              </label>
            )}
          </section>
        )}
        {tab === 1 && (
          <FlowBoard
            configureAgent={(id) => {
              if (agents.some((a) => a.id === id)) configureAgent(id);
              else fail("该智能体只保留在历史版本，请选择当前可用的智能体");
            }}
            plan={plan}
            set={set}
            agents={activeRoles}
            book={book}
            usage={usage}
            recipes={recipes}
            prior={prior}
            history={{
              undo: past.current.length ? () => travel(true) : undefined,
              redo: future.current.length ? () => travel(false) : undefined,
            }}
            dev={dev}
            focus={focus}
            select={select}
          />
        )}

        {tab === 2 && (
          <div className="desk-form dev-form">
            {plan.seedTrace && (
              <>
                <h3>原始要求与验证 · 草稿修订 {plan.seedTrace.revision}</h3>
                {plan.seedTrace.items.map((r) => {
                  const n = plan.nodes.find((t) => t.id === "proof." + r.id);
                  const excluded = plan.exclusions?.find((e) => e.id === r.id);
                  const gap = missing.some((i) =>
                    i.reason.startsWith(r.id + " ·"),
                  );
                  return (
                    <section className="flow-box" key={r.id}>
                      <div className="between">
                        <b>
                          {r.id} ·{" "}
                          {r.origin
                            ? "原文第 " + r.origin + " 行"
                            : "草稿第 " + r.line + " 行"}{" "}
                          · {excluded ? "本版排除" : gap ? "待补齐" : "必需"}
                        </b>
                        {n && (
                          <button
                            className="link"
                            onClick={() => {
                              select(n.id);
                              show(1);
                            }}
                          >
                            定位 {n.name}
                          </button>
                        )}
                      </div>
                      <p
                        style={{
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                        }}
                      >
                        {r.text}
                      </p>
                      {n && !excluded && (
                        <label>
                          适用目标
                          <NativeSelect
                            aria-label={"适用目标 " + r.id}
                            value={n.subject ?? ""}
                            onChange={(e) =>
                              patch({
                                nodes: plan.nodes.map((t) =>
                                  t === n
                                    ? {
                                        ...n,
                                        subject: e.target.value || undefined,
                                      }
                                    : t,
                                ),
                              })
                            }
                          >
                            <option value="">整体交付</option>
                            {plan.subjects.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name} · {s.sha || "版本待补"}
                              </option>
                            ))}
                          </NativeSelect>
                        </label>
                      )}
                      {n && !excluded && plan.parity && (
                        <RequirementFields id={r.id} plan={plan} set={set} />
                      )}
                      {excluded && (
                        <label>
                          排除依据
                          <textarea
                            aria-label={"排除依据 " + r.id}
                            rows={2}
                            maxLength={4000}
                            value={excluded.reason}
                            onChange={(e) =>
                              patch({
                                exclusions: plan.exclusions?.map((x) =>
                                  x === excluded
                                    ? { ...x, reason: e.target.value }
                                    : x,
                                ),
                              })
                            }
                          />
                        </label>
                      )}
                      <div className="desk-actions">
                        {(excluded || gap) && (
                          <button
                            className="link"
                            onClick={() => set(setRequirement(plan, r.id))}
                          >
                            恢复必需验证 {r.id}
                          </button>
                        )}
                        {!excluded && (
                          <button
                            className="link"
                            onClick={() => {
                              try {
                                set(setRequirement(plan, r.id, ""));
                              } catch (e) {
                                fail(reason(e));
                              }
                            }}
                          >
                            本版排除 {r.id}
                          </button>
                        )}
                      </div>
                    </section>
                  );
                })}
              </>
            )}
            <h3>验收条件</h3>
            <small>
              内置条件随检查范围自动调整。自定义条件可分配给补充验证节点，或在已有节点完成后由本人复核。
            </small>
            {plan.criteria
              .filter((c) => !plan.seedTrace?.items.some((r) => r.id === c.id))
              .map((c) => (
                <div className="flow-condition" key={c.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={c.required}
                      disabled={[
                        "review",
                        "build",
                        "bug",
                        "match",
                        "side",
                      ].includes(c.id)}
                      onChange={(e) =>
                        patch({
                          criteria: plan.criteria.map((x) =>
                            x.id === c.id
                              ? { ...x, required: e.target.checked }
                              : x,
                          ),
                        })
                      }
                    />
                    必需
                  </label>
                  <label>
                    <input
                      aria-label={"验收条件 " + c.id}
                      placeholder="请填写本项目的验收条件"
                      readOnly={[
                        "review",
                        "build",
                        "bug",
                        "match",
                        "side",
                      ].includes(c.id)}
                      value={c.title}
                      maxLength={180}
                      onChange={(e) =>
                        patch({
                          criteria: plan.criteria.map((x) =>
                            x.id === c.id ? { ...x, title: e.target.value } : x,
                          ),
                        })
                      }
                    />
                    <small>
                      负责节点　
                      {plan.nodes
                        .filter((n) => n.criteria.includes(c.id))
                        .map((n) => n.name)
                        .join("、") || "待分配"}
                    </small>
                  </label>
                  {!["review", "build", "bug", "match", "side"].includes(
                    c.id,
                  ) && (
                    <button
                      className="link"
                      onClick={() =>
                        patch({
                          criteria: plan.criteria.filter((x) => x.id !== c.id),
                          nodes: plan.nodes.map((n) => ({
                            ...n,
                            criteria: n.criteria.filter((id) => id !== c.id),
                          })),
                        })
                      }
                    >
                      移除条件
                    </button>
                  )}
                </div>
              ))}
            <button
              className="btn"
              onClick={() =>
                patch({
                  criteria: [
                    ...plan.criteria,
                    {
                      id: crypto.randomUUID(),
                      title: "",
                      required: true,
                    },
                  ],
                })
              }
            >
              新增验收条件
            </button>
            {!plan.parity && (
              <>
                <div className="desk-actions">
                  <b>阻塞缺陷</b>
                  {(["P1", "P2", "P3", "P4", "未设置"] as const).map((x) => (
                    <label key={x}>
                      <input
                        type="checkbox"
                        checked={plan.block.includes(x)}
                        onChange={(e) =>
                          patch({
                            block: e.target.checked
                              ? [...plan.block, x]
                              : plan.block.filter((p) => p !== x),
                          })
                        }
                      />
                      {x}
                    </label>
                  ))}
                </div>
                <label>
                  <input
                    type="checkbox"
                    checked={plan.requireDiscussion}
                    onChange={(e) =>
                      patch({
                        requireDiscussion: e.target.checked,
                        criteria: plan.criteria.map((c) =>
                          c.id === "review"
                            ? {
                                ...c,
                                title: e.target.checked
                                  ? "每个仓库审核已批准，无未解决讨论"
                                  : "每个仓库审核已批准",
                              }
                            : c,
                        ),
                      })
                    }
                  />
                  要求所有可解决讨论均已解决
                </label>
              </>
            )}
            <label>
              <input
                type="checkbox"
                checked={plan.requireSignature}
                onChange={(e) => patch({ requireSignature: e.target.checked })}
              />
              报告生成后需本人签收
            </label>
            <h3>执行预算</h3>
            <div className="flow-inputs">
              {(
                [
                  ["minutes", "时限（分钟）", 1, 10080],
                  ["attempts", "单项尝试上限", 1, 100],
                  ["calls", "模型调用上限", 0, 100],
                  ["cost", "费用上限（美元）", 0, undefined],
                ] as const
              ).map(([k, title, min, max]) => (
                <label key={k}>
                  {title}
                  <input
                    type="number"
                    min={min}
                    max={max}
                    value={limits[k] ?? ""}
                    step={k === "cost" ? "any" : "1"}
                    placeholder="不限制"
                    onChange={(e) =>
                      patch({
                        limits: {
                          ...limits,
                          [k]:
                            !e.target.value && k === "cost"
                              ? undefined
                              : Number(e.target.value),
                        },
                      })
                    }
                  />
                </label>
              ))}
            </div>
            <small>
              模型无法保证强制金额上限时，设置费用上限将阻止外发。耗尽预算后可以新建版本重新授权。
            </small>
            {!!change.length && base.version > 0 && (
              <section className="flow-box">
                <b>相对 v{base.version} 的变化</b>
                {change.map((x, i) => (
                  <p key={i}>{x}</p>
                ))}
                <label>
                  <input
                    type="checkbox"
                    checked={approved === confirmation}
                    onChange={(e) =>
                      approve(e.target.checked ? confirmation : "")
                    }
                  />
                  确认以上变化并保留原计划与报告
                </label>
              </section>
            )}
          </div>
        )}
        {issues && (
          <section className="flow-box plan-issues" role="status">
            <button className="link" onClick={() => report(undefined)}>
              收起检查
            </button>
            <b>
              {issues.length
                ? "需要处理 " + issues.length + " 项"
                : "依赖与验收覆盖检查通过"}
            </b>
            {issues.map((x, i) => (
              <p key={i}>
                {x.node ? (
                  <button
                    className="link"
                    onClick={() => {
                      select(x.node!);
                      report(undefined);
                      show(1);
                    }}
                  >
                    {x.reason}
                  </button>
                ) : (
                  x.reason
                )}
              </p>
            ))}
          </section>
        )}
        {error && (
          <div role="alert" className="warn plan-warning">
            {error}
          </div>
        )}
        {suggestions && (
          <PlanSuggestions
            plan={plan}
            agents={activeRoles}
            base={base}
            book={book}
            close={() => propose(false)}
            adopt={(next) => {
              propose(false);
              set(next);
              if (!next.nodes.some((n) => n.id === focus)) select("A");
              show(1);
            }}
          />
        )}
        {preview && (
          <FlowConfirm
            value={preview}
            close={() => confirm(undefined)}
            open={open}
          />
        )}
      </div>
    </Sheet>
  );
}
