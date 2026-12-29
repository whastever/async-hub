import { SkillPicker } from "./flow-skills";
import { useState, useEffect } from "react";
import { Layers3, Plus } from "lucide-react";
import {
  flattenRecipe,
  resolveSkills,
  exchange,
  grades,
  outputs,
  type FlowSkill,
  operationOf,
  recipePorts,
  recipe,
  type Recipe,
  type Operation,
  type FlowRun,
  type RecipeRef,
} from "@orbit/protocol";
import { reason } from "../connections/auth";
import { NativeSelect, Sheet } from "../shared/components";
const { call } = window.hub;
/** 区分同一模板的多个可选版本。 */
const token = (x: RecipeRef) => x.id + "@" + x.version;
const tools: Record<Operation["kind"], Operation["tool"][]> = {
  审核: ["人工举证", "GitLab"],
  构建: ["人工举证", "Jenkins"],
  缺陷: ["人工举证", "禅道"],
  分析: ["模型"],
  补充验证: ["人工举证"],
  单端检查: ["人工举证"],
};
/** 固定版本只允许另存下一版，历史版本可单独使用或复制成新模板。 */
export function RecipeEditor({
  value,
  list,
  close,
}: {
  value: Recipe;
  list: Recipe[];
  close: () => void;
}) {
  const [data, set] = useState(value),
    [error, fail] = useState(""),
    [saving, busy] = useState(false);
  const [book, skills] = useState<FlowSkill[]>([]);
  useEffect(() => {
    let live = true;
    void call({ op: "flowSkills" }).then(
      (x) => {
        if (live) skills(x);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const { problems, steps } = flattenRecipe(data, list);
  /** 按槽位改动单个步骤，避免改写其他实例。 */
  const patch = (slot: string, v: Partial<Operation>) =>
    set({
      ...data,
      steps: data.steps.map((x) => (x.slot === slot ? { ...x, ...v } : x)),
    });
  const kinds: Operation["kind"][] = ["补充验证", "分析", "缺陷"];
  if (data.domain === "仓库") kinds.push("审核", "构建");
  if (data.domain === "单端") kinds.push("单端检查");
  /** 仅保存无账号和业务输入的声明，不创建运行。 */
  async function save() {
    if (!recipe.safeParse(data).success) {
      fail("请检查模板名称、步骤数量与验证标准");
      return;
    }
    busy(true);
    try {
      await call({ op: "recipeSave", data });
      close();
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
      title={data.version ? "发布子流程新版本" : "保存子流程模板"}
      dirty={value !== data}
      close={() => {
        if (!saving) close();
      }}
      foot={
        <>
          <span className="flow-grow">
            {data.domain} · 共 {steps.length} 步
          </span>
          <button
            className="btn primary"
            disabled={saving || !!problems.length}
            onClick={save}
          >
            保存为 v{data.version + 1}
          </button>
        </>
      }
    >
      <div className="desk-form dev-form flow-fields">
        <label>
          模板名称
          <input
            value={data.title}
            maxLength={180}
            onChange={(e) => set({ ...data, title: e.target.value })}
          />
        </label>
        <small>
          验证条件使用通用文字。不要填入原项目、账号、私有资料或实际结果。运行时再绑定资源和权限。
        </small>
        <div className="flow-box">
          输入　{recipePorts[data.domain].inputs.join("、")}
          <p>输出　{recipePorts[data.domain].outputs.join("、")}</p>
        </div>
        {data.steps.map((op, i) => (
          <section className="flow-box" key={op.slot}>
            <div className="dev-row">
              <span>
                <b>
                  {i + 1}　{op.kind}
                </b>
              </span>
              <button
                className="link"
                disabled={data.steps.length === 1}
                onClick={() =>
                  set({
                    ...data,
                    steps: data.steps
                      .filter((x) => x !== op)
                      .map((x) => ({
                        ...x,
                        deps: x.deps.filter((k) => k !== op.slot),
                        when: x.when?.from === op.slot ? undefined : x.when,
                        transfers: x.transfers?.filter(
                          (t) => t.from !== op.slot,
                        ),
                      })),
                  })
                }
              >
                移除步骤
              </button>
            </div>
            <label>
              所需工具
              <NativeSelect
                aria-label={"所需工具 " + (i + 1)}
                value={op.tool}
                onChange={(e) =>
                  patch(op.slot, {
                    tool: e.target.value as Operation["tool"],
                    logs: false,
                  })
                }
              >
                {tools[op.kind].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </NativeSelect>
            </label>
            <label>
              验证标准
              <input
                aria-label={"验证标准 " + (i + 1)}
                value={op.check}
                maxLength={2000}
                onChange={(e) => patch(op.slot, { check: e.target.value })}
              />
            </label>
            <div className="desk-actions">
              <label>
                <input
                  type="checkbox"
                  checked={op.required}
                  disabled={["审核", "构建", "单端检查"].includes(op.kind)}
                  onChange={(e) =>
                    patch(op.slot, { required: e.target.checked })
                  }
                />
                必需
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={op.review}
                  disabled={op.tool === "模型"}
                  onChange={(e) => patch(op.slot, { review: e.target.checked })}
                />
                本人复核
              </label>
              {op.tool === "Jenkins" && (
                <label>
                  <input
                    type="checkbox"
                    checked={op.logs}
                    onChange={(e) => patch(op.slot, { logs: e.target.checked })}
                  />
                  申请失败日志
                </label>
              )}
            </div>
            <details className="dev-lines">
              <summary>技能要求 · {op.skills?.length || 0} 项</summary>
              <SkillPicker
                title={"模板技能 " + (i + 1)}
                tool={op.tool}
                book={book}
                value={op.skills}
                change={(skills) => patch(op.slot, { skills })}
              />
            </details>
            {i > 0 && (
              <div className="desk-actions">
                前置步骤
                {data.steps.slice(0, i).map((x, j) => (
                  <label key={x.slot}>
                    <input
                      type="checkbox"
                      checked={op.deps.includes(x.slot)}
                      onChange={(e) =>
                        patch(op.slot, {
                          deps: e.target.checked
                            ? [...op.deps, x.slot]
                            : op.deps.filter((k) => k !== x.slot),
                          when:
                            !e.target.checked && op.when?.from === x.slot
                              ? undefined
                              : op.when,
                          transfers: e.target.checked
                            ? op.transfers
                            : op.transfers?.filter((m) => m.from !== x.slot),
                        })
                      }
                    />
                    {j + 1} {x.kind}
                  </label>
                ))}
              </div>
            )}
            {!!op.deps.length && ["补充验证", "分析"].includes(op.kind) && (
              <details className="dev-lines">
                <summary>
                  交接与条件 · {op.transfers?.length ?? 0} 个字段
                </summary>
                {data.steps.slice(0, i).map(
                  (x, j) =>
                    op.deps.includes(x.slot) && (
                      <div key={x.slot}>
                        <b>
                          来自步骤 {j + 1} · {x.kind}
                        </b>
                        {outputs(x.kind).map((field) => {
                          const ms = op.transfers ?? [],
                            m = ms.find(
                              (a) => a.from === x.slot && a.field === field,
                            );
                          return (
                            <label key={field}>
                              <input
                                type="checkbox"
                                checked={!!m}
                                onChange={(e) =>
                                  patch(op.slot, {
                                    transfers: e.target.checked
                                      ? [
                                          ...ms,
                                          {
                                            from: x.slot,
                                            field,
                                            type: exchange[field][1],
                                          },
                                        ]
                                      : ms.filter((a) => a !== m),
                                  })
                                }
                              />
                              {exchange[field][0]}
                            </label>
                          );
                        })}
                      </div>
                    ),
                )}
                {(!op.required || op.when) && (
                  <NativeSelect
                    aria-label={"触发本步 " + (i + 1)}
                    value={op.when ? op.when.from + ":" + op.when.grade : ""}
                    onChange={(e) => {
                      const [from, grade] = e.target.value.split(":");
                      patch(op.slot, {
                        when: from
                          ? { from, grade: grade as (typeof grades)[number] }
                          : undefined,
                      });
                    }}
                  >
                    <option value="">等待全部前置</option>
                    {data.steps.slice(0, i).flatMap((x, j) =>
                      op.deps.includes(x.slot)
                        ? grades.map((grade) => (
                            <option
                              key={x.slot + grade}
                              value={x.slot + ":" + grade}
                            >
                              步骤 {j + 1} 为{grade}
                            </option>
                          ))
                        : [],
                    )}
                  </NativeSelect>
                )}
              </details>
            )}
          </section>
        ))}
        <div className="desk-actions">
          {kinds.map((x) => (
            <button
              key={x}
              className="btn"
              onClick={() =>
                set({
                  ...data,
                  steps: [...data.steps, operationOf(x, crypto.randomUUID())],
                })
              }
            >
              <Plus size={13} />
              {x}
            </button>
          ))}
        </div>
        <b>嵌套已有子流程</b>
        <div className="dev-choices">
          {list
            .filter(
              (x) =>
                x.id !== data.id &&
                (x.domain === "通用" || x.domain === data.domain),
            )
            .map((x) => (
              <label key={token(x)}>
                <input
                  type="checkbox"
                  checked={data.includes.some((y) => token(x) === token(y))}
                  onChange={(e) =>
                    set({
                      ...data,
                      includes: e.target.checked
                        ? [
                            ...data.includes.filter((y) => y.id !== x.id),
                            { id: x.id, version: x.version },
                          ]
                        : data.includes.filter((y) => y.id !== x.id),
                    })
                  }
                />
                {x.title} · v{x.version} ·{" "}
                {x.steps.map((a) => a.tool).join("、")}
              </label>
            ))}
        </div>
        <p>
          嵌套只固定输入输出与步骤，每个实例独立确认。修改模板不会改变已有计划或报告。
        </p>
        {(error || problems.length > 0) && (
          <div role="alert" className="warn">
            {error || problems.join("。")}
          </div>
        )}
      </div>
    </Sheet>
  );
}
/** 默认展示最新版，并允许明确选择旧版本来创建全新实例。 */
export function TemplatePage({
  locator,
  book,
  list,
  launch,
}: {
  list: Recipe[];
  book: FlowSkill[];
  locator?: string[];
  launch: (r: Recipe) => void;
}) {
  const [editing, edit] = useState<Recipe>(),
    [chosen, select] = useState<Record<string, string>>(
      locator ? { [locator[0]]: locator[0] + "@" + locator[1] } : {},
    );
  const ids = [...new Set(list.map((x) => x.id))].sort(
    (a, b) => Number(b === locator?.[0]) - Number(a === locator?.[0]),
  );
  return (
    <>
      <section className="dev-card">
        <div className="dev-row">
          <span>
            <h2>
              <Layers3 size={17} />
              　子流程库
            </h2>
            <small>
              跨仓库按仓库实例化，跨端按 Web 和 H5
              分别举证。通用子流程可带入技能版本、依赖和交接字段，每次使用都单独授权。
            </small>
          </span>
          <button
            className="btn primary"
            onClick={() =>
              edit({
                id: crypto.randomUUID(),
                version: 0,
                title: "通用验证",
                domain: "通用",
                steps: [operationOf("补充验证", "one")],
                includes: [],
              })
            }
          >
            新建通用子流程
          </button>
        </div>
      </section>
      <div className="dev-pair">
        {ids.map((id) => {
          const versions = list.filter((x) => x.id === id),
            item = versions.find((x) => token(x) === chosen[id]) || versions[0],
            ports = recipePorts[item.domain],
            expanded = flattenRecipe(item, list);
          return (
            <section key={id} className="dev-card">
              <div className="dev-row">
                <span>
                  <b>{item.title}</b>
                  <small>
                    {item.domain} · {expanded.steps.length} 步 ·{" "}
                    {item.includes.length} 个嵌套
                  </small>
                </span>
                <NativeSelect
                  aria-label={item.title + "版本"}
                  value={token(item)}
                  onChange={(e) => select({ ...chosen, [id]: e.target.value })}
                >
                  {versions.map((x) => (
                    <option key={x.version} value={token(x)}>
                      v{x.version}
                      {versions[0] === x ? " · 最新" : ""}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <p>输入　{ports.inputs.join("、")}</p>
              <p>输出　{ports.outputs.join("、")}</p>
              <details className="dev-lines">
                <summary>工具与验收要求</summary>
                {expanded.steps.map(({ op, ref }) => (
                  <p key={ref.id + op.slot}>
                    {op.kind} · {op.tool}
                    {!!op.skills?.length && (
                      <small>
                        所需技能　
                        {resolveSkills(book, op.skills, op.tool)
                          .items.map((s) => s.name + " v" + s.version)
                          .join("、")}
                      </small>
                    )}
                    {op.logs ? " + 日志" : ""} · {op.required ? "必需" : "参考"}{" "}
                    · {op.check}{" "}
                    <small>
                      {ref.id} v{ref.version} ·{" "}
                      {op.deps.length ? "等待 " + op.deps.join("、") : "可并行"}
                    </small>
                  </p>
                ))}
              </details>
              <div className="desk-actions">
                <button className="btn primary" onClick={() => launch(item)}>
                  使用此版本
                </button>
                {versions[0] === item && (
                  <button className="btn" onClick={() => edit(item)}>
                    编辑新版本
                  </button>
                )}
                <button
                  className="link"
                  onClick={() =>
                    edit({
                      ...item,
                      id: crypto.randomUUID(),
                      version: 0,
                      title: item.title + " 副本",
                    })
                  }
                >
                  另存为
                </button>
              </div>
            </section>
          );
        })}
      </div>
      {editing && (
        <RecipeEditor
          value={editing}
          list={list}
          close={() => edit(undefined)}
        />
      )}
    </>
  );
}
/** 从已成功的目标勾选一个或多个步骤，预览时只显示引擎重建的通用声明。 */
export function ExtractSheet({
  run,
  list,
  close,
}: {
  run: FlowRun;
  list: Recipe[];
  close: () => void;
}) {
  const [subject, select] = useState(
      run.plan.free ? "" : (run.plan.subjects[0]?.id ?? ""),
    ),
    [ids, pick] = useState<string[]>([]),
    [draft, set] = useState<Recipe>(),
    [error, fail] = useState("");
  const nodes = run.plan.nodes.filter(
    (n) =>
      n.tool !== "本机规则" &&
      (n.subject ?? "") === subject &&
      run.steps.find((x) => x.id === n.id)?.current?.grade === "通过",
  );
  if (draft) return <RecipeEditor value={draft} list={list} close={close} />;
  return (
    <Sheet
      center
      wide
      title="提取已验证步骤"
      close={close}
      foot={
        <button
          className="btn primary"
          disabled={!ids.length}
          onClick={() =>
            void call({
              op: "recipeExtract",
              run: run.id,
              subject,
              nodes: ids,
            }).then(set, (e) => fail(reason(e)))
          }
        >
          预览脱敏模板
        </button>
      }
    >
      <div className="desk-form dev-form flow-fields">
        <label>
          来源目标
          <NativeSelect
            aria-label="来源目标"
            value={subject}
            onChange={(e) => {
              pick([]);
              select(e.target.value);
            }}
          >
            {run.plan.free && <option value="">独立任务</option>}
            {run.plan.subjects.map((s) => (
              <option value={s.id} key={s.id}>
                {s.name} · {s.sha}
              </option>
            ))}
          </NativeSelect>
        </label>
        {nodes.map((n) => (
          <label key={n.id}>
            <input
              type="checkbox"
              checked={ids.includes(n.id)}
              onChange={(e) =>
                pick(
                  e.target.checked
                    ? [...ids, n.id]
                    : ids.filter((k) => k !== n.id),
                )
              }
            />
            {n.name} · {n.tool}
          </label>
        ))}
        <p>
          保留检查类型、工具、技能版本和所选步骤间的依赖、条件、字段映射与复核要求。私有文字替换成通用标准，不带原始产物、账号和授权。
        </p>
        {error && <p className="warn">{error}</p>}
      </div>
    </Sheet>
  );
}
