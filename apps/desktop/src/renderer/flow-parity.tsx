import { ArrowUp, ArrowDown } from "lucide-react";
import {
  differences,
  type FieldRecord,
  type Proof,
  type FlowRun,
  type FlowNode,
} from "../../../../packages/protocol/src";
/** 每端独立登记实测事实。预填字段名称和共同条件后，仍需本人核对实际顺序及结果。 */
export function SideEvidence({
  run,
  n,
  p,
  patch,
}: {
  run: FlowRun;
  n: FlowNode;
  p: Proof;
  patch: (x: Partial<Proof>) => void;
}) {
  const rows = p.fields ?? [],
    name = run.plan.subjects.find((s) => s.id === n.subject)?.name;
  const edit = (i: number, x: Partial<FieldRecord>) =>
    patch({
      fields: rows.map((row, k) => (k === i ? { ...row, ...x } : row)),
      complete: false,
    });
  /** 允许按实际出现顺序调整字段，任何变化要求重新确认完整性。 */
  function move(i: number, offset: number) {
    const fields = [...rows];
    fields.splice(i + offset, 0, ...fields.splice(i, 1));
    patch({ fields, complete: false });
  }
  return (
    <>
      <div className="dev-pair">
        <label>
          实际端名称
          <input
            value={p.component ?? ""}
            placeholder={name}
            onChange={(e) =>
              patch({ component: e.target.value, complete: false })
            }
          />
        </label>
        <label>
          实际环境
          <input
            value={p.environment ?? ""}
            onChange={(e) =>
              patch({ environment: e.target.value, complete: false })
            }
          />
        </label>
      </div>
      <label>
        本次业务条件
        <input
          maxLength={600}
          value={p.condition ?? ""}
          onChange={(e) =>
            patch({ condition: e.target.value, complete: false })
          }
        />
      </label>
      <b>实测字段 · 按实际顺序登记</b>
      {rows.map((row, i) => (
        <div className="flow-box" key={i}>
          <div className="dev-pair">
            <label>
              字段 {i + 1}
              <input
                maxLength={180}
                value={row.name}
                onChange={(e) => edit(i, { name: e.target.value })}
              />
            </label>
            <label>
              默认值 {i + 1}
              <input
                maxLength={300}
                value={row.initial}
                placeholder="留空表示空值"
                onChange={(e) => edit(i, { initial: e.target.value })}
              />
            </label>
          </div>
          <div className="desk-actions">
            <label>
              <input
                aria-label={"显示 " + row.name}
                type="checkbox"
                checked={row.visible}
                onChange={(e) => edit(i, { visible: e.target.checked })}
              />
              显示
            </label>
            <label>
              <input
                aria-label={"必填 " + row.name}
                type="checkbox"
                checked={row.required}
                onChange={(e) => edit(i, { required: e.target.checked })}
              />
              必填
            </label>
            <span className="flow-grow" />
            <button
              className="btn"
              aria-label={"上移 " + row.name}
              disabled={!i}
              onClick={() => move(i, -1)}
            >
              <ArrowUp size={13} />
            </button>
            <button
              className="btn"
              aria-label={"下移 " + row.name}
              disabled={i === rows.length - 1}
              onClick={() => move(i, 1)}
            >
              <ArrowDown size={13} />
            </button>
            <button
              className="link"
              onClick={() =>
                patch({
                  fields: rows.filter((_, k) => k !== i),
                  complete: false,
                })
              }
            >
              移除
            </button>
          </div>
        </div>
      ))}
      <button
        className="btn"
        disabled={rows.length >= 60}
        onClick={() =>
          patch({
            fields: [
              ...rows,
              { name: "", visible: true, required: false, initial: "" },
            ],
            complete: false,
          })
        }
      >
        补录字段
      </button>
      <label>
        提交结果
        <input
          maxLength={600}
          placeholder="相同场景使用同一可比结果描述"
          value={p.submission ?? ""}
          onChange={(e) =>
            patch({ submission: e.target.value, complete: false })
          }
        />
      </label>
      <label>
        <input
          type="checkbox"
          checked={!!p.complete}
          onChange={(e) => patch({ complete: e.target.checked })}
        />
        已逐项核实本端字段与实际提交结果
      </label>
    </>
  );
}
/** 用同一条件下的实测值展示差异。缺证或版本不符时不印出一致性承诺。 */
export function ParityView({
  run,
  trace,
}: {
  run: FlowRun;
  trace: (id: string) => void;
}) {
  const { plan, steps } = run;
  if (!plan.parity) return null;
  const rows = differences(plan, steps);
  return (
    <section className="dev-card">
      <h3>跨端对照 · {plan.parity.condition}</h3>
      <p>必查字段　{plan.parity.fields.join("、")}</p>
      <div className="dev-pair">
        {plan.subjects.map((s) => {
          const n = plan.nodes.find(
            (x) => x.subject === s.id && x.kind === "单端检查",
          );
          const step = steps.find((x) => x.id === n?.id),
            out = step?.current,
            p = out?.proof;
          return (
            <div key={s.id} className="flow-box">
              <b>
                {s.name} · {s.sha} · {s.environment}
              </b>
              <small>
                {step?.state}　{out?.grade} · {p?.citation || "待补证据"}
              </small>
              {p?.fields?.map((x, i) => (
                <p key={i}>
                  {i + 1}　{x.name} · {x.visible ? "显示" : "隐藏"} ·{" "}
                  {x.required ? "必填" : "选填"} · 默认{" "}
                  {JSON.stringify(x.initial)}
                </p>
              ))}
              <p>提交　{p?.submission || "待核对"}</p>
            </div>
          );
        })}
      </div>
      {rows.map((x) => (
        <div key={x.match} className="dev-row">
          <span>
            <b>
              {x.field} · {x.dimension}不同
            </b>
            <small>
              {x.left} → {x.right}
            </small>
            {plan.seedTrace?.items.length ? (
              x.requirements?.length ? (
                x.requirements.map((id) => (
                  <button
                    key={id}
                    className="link"
                    onClick={() => trace("proof." + id)}
                  >
                    关联要求 {id} ·{" "}
                    {plan.seedTrace?.items.find((r) => r.id === id)?.text}
                  </button>
                ))
              ) : (
                <small>未标注对应要求，请核对整体一致性及原始验收清单。</small>
              )
            ) : null}
            <span className="desk-actions">
              {plan.subjects.map((s) => {
                const n = plan.nodes.find(
                  (n) =>
                    n.required && n.subject === s.id && n.kind === "单端检查",
                );
                return (
                  n && (
                    <button
                      className="link"
                      key={n.id}
                      onClick={() => trace(n.id)}
                    >
                      追溯 {s.name} · {x.field}
                    </button>
                  )
                );
              })}
            </span>
          </span>
          {x.basis ? (
            <small>约定　{x.basis}</small>
          ) : (
            <span className="flow-tag risk">待处理</span>
          )}
        </div>
      ))}
      {!!rows.length && (
        <p className="note">
          若有明确业务约定，在「重新规划」中为具体差异填写依据。原始版本保留本次结论。
        </p>
      )}
    </section>
  );
}
