import { useState } from "react";
import {
  bindRecipe,
  exchange,
  outputs,
  grades,
  newNode,
  differences,
  type FlowNode,
  type FlowPlan,
  type FlowRun,
  type Subject,
  type Recipe,
  type ParityCase,
  type Grade,
} from "../../../../packages/protocol/src";
import { NativeSelect } from "./components";
type Edit = { plan: FlowPlan; set: (next: FlowPlan) => void };
type Link = Edit & { recipes: Recipe[]; subject: Subject };
/** 目标单独固定子流程版本，选择其他版本时重新申请该目标的资源。 */
export function RecipePicker({ plan, set, recipes, subject: s }: Link) {
  const [error, fail] = useState("");
  const options = recipes.filter(
    (x) => x.domain === "通用" || x.domain === (plan.parity ? "单端" : "仓库"),
  );
  const value = s.recipe ? s.recipe.id + "@" + s.recipe.version : "";
  /** 解除版本引用时保留可编辑步骤，不为新步骤填入任何身份。 */
  function choose(key: string) {
    const item = options.find((x) => x.id + "@" + x.version === key);
    fail("");
    if (!key) {
      set({
        ...plan,
        subjects: plan.subjects.map((y) =>
          y.id === s.id ? { ...s, recipe: undefined } : y,
        ),
        nodes: plan.nodes.map((n) =>
          n.subject === s.id ? { ...n, recipe: undefined } : n,
        ),
      });
      return;
    }
    if (!item) return;
    try {
      set(bindRecipe(plan, s.id, item, recipes));
    } catch (e) {
      fail(e instanceof Error ? e.message : "此版本不可用");
    }
  }
  return (
    <>
      <label>
        子流程版本
        <NativeSelect
          aria-label={s.name + " 子流程版本"}
          value={value}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">独立步骤（解除绑定）</option>
          {options.map((x) => (
            <option key={x.id + x.version} value={x.id + "@" + x.version}>
              {x.title} · v{x.version}
            </option>
          ))}
        </NativeSelect>
      </label>
      <small>切换会按新版本重建本目标的检查步骤，请重新选择账号与资源。</small>
      {error && <p className="warn">{error}</p>}
    </>
  );
}
/** 可选的人工映射。已选字段即使被改名也保留原值，直到用户明确解除关联。 */
export function RequirementFields({ plan, set, id }: Edit & { id: string }) {
  const c = plan.criteria.find((x) => x.id === id);
  if (!c || !plan.parity) return null;
  const selected = c.fields ?? [];
  const available = plan.parity.fields.filter((x) => x.trim());
  const fields = Array.from(new Set([...available, ...selected]));
  /** 映射仅标注差异影响，原始验收节点的人工材料仍需单独提交。 */
  function toggle(field: string, checked: boolean) {
    const changed = checked
      ? [...selected, field]
      : selected.filter((x) => x !== field);
    set({
      ...plan,
      criteria: plan.criteria.map((x) =>
        x === c ? { ...x, fields: changed.length ? changed : undefined } : x,
      ),
    });
  }
  return (
    <div>
      <small>
        关联必查字段（选填） ·{" "}
        {fields.length
          ? "字段差异将标出对应要求，仍须逐项举证。"
          : "请先填写双端必查字段。"}
      </small>
      <div className="desk-actions">
        {fields.map((field) => (
          <label
            key={field}
            className={!available.includes(field) ? "warn" : undefined}
          >
            <input
              type="checkbox"
              aria-label={id + " 关联字段 " + field}
              checked={selected.includes(field)}
              onChange={(e) => toggle(field, e.target.checked)}
            />
            {field}
            {!available.includes(field) && "（已移除，请取消或恢复字段）"}
          </label>
        ))}
      </div>
    </div>
  );
}
/** 两端共享业务前提，约定只匹配当时的目标、版本、条件和差值。 */
export function ParitySetup({
  plan,
  set,
  recipes,
  prior,
}: { recipes: Recipe[]; prior?: FlowRun } & Edit) {
  const config = plan.parity!;
  const diff = prior ? differences(prior.plan, prior.steps) : [];
  const [notes, edit] = useState<Record<number, string>>({});
  /** 更新两端共用的比对条件。 */
  const patch = (p: Partial<ParityCase>) =>
    set({ ...plan, parity: { ...config, ...p } });
  /** 对象改名时同步替换对应任务名和产物名。 */
  const input = (id: string, p: Partial<Subject>) => {
    const old = plan.subjects.find((s) => s.id === id)!;
    set({
      ...plan,
      subjects: plan.subjects.map((s) => (s.id === id ? { ...s, ...p } : s)),
      nodes: plan.nodes.map((n) =>
        n.subject === id && p.name !== undefined
          ? {
              ...n,
              name: n.name.replace(old.name, p.name),
              output: n.output.replace(old.name, p.name),
            }
          : n,
      ),
    });
  };
  return (
    <>
      <div className="dev-pair">
        <label>
          共同业务条件
          <input
            maxLength={600}
            placeholder="例如 P03，自采，退回后重新提交"
            value={config.condition}
            onChange={(e) => patch({ condition: e.target.value })}
          />
        </label>
        <label>
          必查字段
          <input
            placeholder="用逗号分隔，例如 举证，处置方式"
            value={config.fields.join("，")}
            onChange={(e) =>
              patch({
                fields: e.target.value.split(/[,，、]/).map((x) => x.trim()),
              })
            }
          />
        </label>
      </div>
      <div className="dev-pair">
        {plan.subjects.map((s, i) => (
          <section className="flow-box" key={s.id}>
            <b>
              目标 {i + 1}　{s.name}
            </b>
            <label>
              端名称
              <input
                value={s.name}
                onChange={(e) => input(s.id, { name: e.target.value })}
              />
            </label>
            <label>
              版本
              <input
                aria-label={s.name + " 目标版本"}
                placeholder="版本号或提交"
                value={s.sha}
                onChange={(e) => input(s.id, { sha: e.target.value })}
              />
            </label>
            <label>
              环境
              <input
                aria-label={s.name + " 环境"}
                value={s.environment}
                onChange={(e) => input(s.id, { environment: e.target.value })}
              />
            </label>
            <RecipePicker plan={plan} set={set} recipes={recipes} subject={s} />
          </section>
        ))}
      </div>
      <p>
        两端各自填写实测结果，核对字段顺序、显隐、默认值、必填和提交结果。任一端缺证时无法给出一致性通过结论。
      </p>
      {!!diff.length && (
        <section className="flow-box">
          <b>上次差异与约定</b>
          <small>
            只适用于上次的场景、两端版本和原始差值。修改版本后旧约定不生效。
          </small>
          {diff.map((x, i) => (
            <div key={x.match}>
              <p>
                {x.field} · {x.dimension}　{x.left} / {x.right}
              </p>
              {!config.exceptions.some((item) => item.match === x.match) && (
                <div className="desk-actions">
                  <input
                    aria-label={"差异约定 " + i}
                    placeholder="约定出处、适用范围与理由"
                    value={notes[i] || ""}
                    onChange={(e) => edit({ ...notes, [i]: e.target.value })}
                  />
                  <button
                    className="btn"
                    disabled={!notes[i]?.trim()}
                    onClick={() =>
                      patch({
                        exceptions: [
                          ...config.exceptions,
                          { match: x.match, basis: notes[i] },
                        ],
                      })
                    }
                  >
                    引用约定
                  </button>
                </div>
              )}
            </div>
          ))}
        </section>
      )}
      {config.exceptions.map((x, i) => (
        <div className="dev-row" key={x.match}>
          <span>
            既有约定 {i + 1} · {x.basis}
            <small>{x.match}</small>
          </span>
          <button
            className="link"
            onClick={() =>
              patch({ exceptions: config.exceptions.filter((y) => y !== x) })
            }
          >
            移除约定
          </button>
        </div>
      ))}
    </>
  );
}
/** 条件只读取前置结论，交接字段逐项勾选。等价备选必须保留适用理由。 */
export function RoutingPanel({
  n,
  plan,
  set,
  select,
}: Edit & { n: FlowNode; select: (id: string) => void }) {
  const [reason, explain] = useState("");
  const deps = plan.nodes.filter((x) => n.deps.includes(x.id)),
    all = plan.alternatives ?? [],
    group = all.find((g) => g.nodes.includes(n.id));
  /** 只改当前节点的条件和字段映射。 */
  const update = (change: Partial<FlowNode>) =>
    set({
      ...plan,
      nodes: plan.nodes.map((x) => (x.id === n.id ? { ...x, ...change } : x)),
    });
  /** 备选与原项承担同一条件，其他节点的门槛不变。 */
  function add() {
    const id = crypto.randomUUID(),
      other = newNode(
        id,
        "补充验证",
        "person",
        "人工举证",
        [...n.deps],
        n.name + " · 备选",
        n.subject,
      );
    other.criteria = [...n.criteria];
    other.check = n.check;
    other.input = n.input;
    const nodes = plan.nodes.map((x) =>
      x.kind === "组合验收" ? { ...x, deps: [...x.deps, id] } : x,
    );
    nodes.splice(nodes.findIndex((x) => x.id === n.id) + 1, 0, other);
    set({
      ...plan,
      nodes,
      alternatives: [
        ...all,
        { id: crypto.randomUUID(), nodes: [n.id, id], reason: reason.trim() },
      ],
    });
    select(id);
  }
  if (!["补充验证", "分析"].includes(n.kind)) return null;
  return (
    <>
      <b>条件与汇合</b>
      <small>
        独立必需项全部通过才能放行。参考项只记录风险。只有明确等价的备选证据允许任选其一。
      </small>
      {group ? (
        <div className="flow-box">
          <label>
            任选其一 · 等价依据
            <input
              aria-label="等价依据"
              value={group.reason}
              maxLength={2000}
              placeholder="请按本项目重新填写等价依据"
              onChange={(e) =>
                set({
                  ...plan,
                  alternatives: all.map((x) =>
                    x === group
                      ? {
                          ...x,
                          reason: e.target.value,
                          pending: e.target.value.trim() ? undefined : true,
                        }
                      : x,
                  ),
                })
              }
            />
          </label>
          <p>
            {group.nodes
              .map((id) => plan.nodes.find((x) => x.id === id)?.name)
              .join(" / ")}
          </p>
          <button
            className="link"
            onClick={() =>
              set({
                ...plan,
                alternatives: all.filter((g) => g !== group),
                nodes: plan.nodes.map((x) =>
                  group.nodes.includes(x.id) ? { ...x, when: undefined } : x,
                ),
              })
            }
          >
            恢复全部必需
          </button>
        </div>
      ) : (
        n.kind === "补充验证" &&
        n.required && (
          <div className="desk-actions">
            <input
              aria-label="等价依据"
              placeholder="两份证据为什么等价"
              value={reason}
              onChange={(e) => explain(e.target.value)}
            />
            <button className="btn" disabled={!reason.trim()} onClick={add}>
              添加等价备选
            </button>
          </div>
        )
      )}
      {(!n.required || group) && (
        <>
          <label>
            触发条件
            <NativeSelect
              aria-label="触发条件"
              value={n.when?.from || ""}
              onChange={(e) =>
                update({
                  when: e.target.value
                    ? { from: e.target.value, grade: "通过" }
                    : undefined,
                })
              }
            >
              <option value="">前置完成即执行</option>
              {deps.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </NativeSelect>
          </label>
          {n.when && (
            <NativeSelect
              aria-label="条件结论"
              value={n.when.grade}
              onChange={(e) =>
                update({
                  when: { from: n.when!.from, grade: e.target.value as Grade },
                })
              }
            >
              {grades.map((g) => (
                <option key={g}>{g}</option>
              ))}
            </NativeSelect>
          )}
        </>
      )}
      <b>交接给本节点的字段</b>
      <small>未选字段仅用于上游验证。模型发送前仍需逐字确认。</small>
      {deps.map((dep) => (
        <details className="dev-lines" key={dep.id}>
          <summary>
            {dep.name} → {n.name} ·{" "}
            {n.transfers?.filter((x) => x.from === dep.id).length ?? 0} 项
          </summary>
          <TransferFields n={n} dep={dep} update={update} />
        </details>
      ))}
    </>
  );
}

/** 画布连线与节点属性共用交接字段，未勾选的内容只作为依赖依据。 */
export function TransferFields({
  n,
  dep,
  update,
}: {
  n: FlowNode;
  dep: FlowNode;
  update: (v: Partial<FlowNode>) => void;
}) {
  return (
    <div className="dev-choices">
      {outputs(dep.kind).map((field) => {
        const list = n.transfers ?? [],
          row = list.find((x) => x.from === dep.id && x.field === field);
        return (
          <label key={field}>
            <input
              type="checkbox"
              checked={!!row}
              onChange={(e) =>
                update({
                  transfers: e.target.checked
                    ? [
                        ...list,
                        { from: dep.id, field, type: exchange[field][1] },
                      ]
                    : list.filter((x) => x !== row),
                })
              }
            />
            {exchange[field][0]} · {exchange[field][1]}
          </label>
        );
      })}
    </div>
  );
}
