import { useState, useMemo } from "react";
import {
  inspectPlan,
  planFromSource,
  planModes,
  proposalBasis,
  layoutOf,
  type PlanMode,
  type FlowPlan,
  type TaskSeed,
  type AgentConfig,
  type FlowSkill,
  type FlowIssue,
} from "@orbit/protocol";
import { Sheet } from "../shared/components";
import { reason } from "../connections/auth";
import "./plan-starter.css";

/** 仅预览建议结果，采用紧凑分层布局，不写入正式画布坐标。按钮可通过键盘选取。 */
export function ProposalGraph({
  plan,
  agents,
  issues,
  changed = [],
}: {
  plan: FlowPlan;
  agents: AgentConfig[];
  issues: FlowIssue[];
  changed?: string[];
}) {
  const [focus, select] = useState("A");
  const node = plan.nodes.find((n) => n.id === focus) ?? plan.nodes[0];
  const layout = layoutOf(plan, true);
  const positions = new Map(
    [...layout.entries()].map(([id, { x, y }]) => [
      id,
      { x: 12 + x * 0.72, y: 12 + y * 0.55 },
    ]),
  );
  const width = Math.max(...[...positions.values()].map((p) => p.x)) + 170,
    height = Math.max(...[...positions.values()].map((p) => p.y)) + 76;
  const roles = new Map(agents.map((a) => [a.id, a.name]));
  const names = new Map(plan.nodes.map((n) => [n.id, n.name]));
  return (
    <>
      <div className="suggest-map" role="group" aria-label="拆解预览图">
        <div style={{ width, height, position: "relative" }}>
          <svg aria-hidden="true" width={width} height={height}>
            {plan.nodes.flatMap((n) =>
              n.deps.map((from) => {
                const a = positions.get(from),
                  b = positions.get(n.id);
                if (!a || !b) return null;
                const mid = (a.x + 156 + b.x) / 2;
                return (
                  <path
                    key={n.id + "/" + from}
                    d={
                      `M ` +
                      " " +
                      (a.x + 156) +
                      " " +
                      (a.y + 31) +
                      " C " +
                      mid +
                      " " +
                      (a.y + 31) +
                      " " +
                      mid +
                      " " +
                      (b.y + 31) +
                      " " +
                      b.x +
                      " " +
                      (b.y + 31)
                    }
                    fill="none"
                    stroke={
                      from === node.id || n.id === node.id
                        ? "var(--accent)"
                        : "var(--sub)"
                    }
                    strokeWidth="1.6"
                  />
                );
              }),
            )}
          </svg>
          {plan.nodes.map((n) => {
            const pt = positions.get(n.id)!;
            return (
              <button
                key={n.id}
                style={{ top: pt.y, left: pt.x }}
                title={n.name}
                aria-pressed={node.id === n.id}
                onClick={() => select(n.id)}
              >
                <b>{n.name}</b>
                <small>
                  {issues.some((x) => x.node === n.id)
                    ? "待补 · "
                    : changed.includes(n.id)
                      ? "变更 · "
                      : ""}
                  {roles.get(n.agent) ?? n.agent} · {n.tool}
                </small>
              </button>
            );
          })}
        </div>
      </div>
      <div className="suggest-detail">
        <b>
          {node.name}　{node.required ? "必需" : "参考"} · {node.verify}复核
        </b>
        <p>依据　{proposalBasis(plan, node)}</p>
        <p>
          输入　{node.input || "待补充"}　→　交付　{node.output || "待补充"}
        </p>
        <p>
          依赖　
          {node.deps.map((id) => names.get(id) ?? id).join("、") || "起点"}
          　·　条件　
          {node.when
            ? (names.get(node.when.from) ?? node.when.from) +
              " 为 " +
              node.when.grade
            : "无分支条件"}
        </p>
        <p>
          交接　
          {node.transfers?.map((x) => x.from + "." + x.field).join("、") ||
            "未选额外交接字段"}
        </p>
        <p>核验　{node.check || "待补充"}</p>
      </div>
      {issues.length > 0 && (
        <details className="warn">
          <summary>
            检查到 {issues.length} 项待处理，进入画布后可继续补充
          </summary>
          {issues.map((x, i) => (
            <div key={i}>
              {x.node && names.has(x.node) && (
                <button className="link" onClick={() => select(x.node!)}>
                  {names.get(x.node)}
                </button>
              )}{" "}
              {x.reason}
            </div>
          ))}
        </details>
      )}
    </>
  );
}
/** 模板切换只创建候选，明确采纳才进入编辑器。关闭不保存、不发请求。 */
export function PlanStarter({
  release,
  seed,
  agents,
  book,
  close,
  adopt,
}: {
  release: FlowPlan;
  seed?: TaskSeed;
  agents: AgentConfig[];
  book: FlowSkill[];
  close: () => void;
  adopt: (plan: FlowPlan) => void;
}) {
  const [mode, set] = useState<PlanMode>(seed ? "自由编排" : "跨仓提测");
  const { plan, error } = useMemo(() => {
    try {
      return { plan: planFromSource(mode, release, seed) };
    } catch (e) {
      return { error: reason(e) };
    }
  }, [mode, release, seed]);
  return (
    <Sheet
      wide
      center
      title="审阅拆解建议"
      close={close}
      foot={
        <>
          <button className="btn" onClick={close}>
            放弃建议
          </button>
          <button
            className="btn primary"
            disabled={!plan}
            onClick={() => plan && adopt(plan)}
          >
            带入画布
          </button>
        </>
      }
    >
      <div className="flow-confirm">
        <h3>{seed?.goal ?? release.name}</h3>
        {seed && (
          <details>
            <summary>原始要求与约束 · 修订 {seed.revision ?? 1}</summary>
            <pre>
              {[
                seed.goal,
                seed.scope,
                seed.constraints,
                seed.inputs,
                seed.criteria,
                seed.output,
              ]
                .filter(Boolean)
                .join("\n")}
            </pre>
          </details>
        )}
        <div className="desk-actions">
          {planModes.map((x) => (
            <button
              key={x}
              className={x === mode ? "btn primary" : "btn"}
              aria-pressed={mode === x}
              onClick={() => set(x)}
            >
              {x}
            </button>
          ))}
        </div>
        <p>
          {mode === "自由编排"
            ? "按原文逐条举证，可加任务、连线和交接字段。"
            : mode === "双端一致性"
              ? "需填写两端版本、相同场景和字段。两路检查汇入跨端比对。"
              : "分别核对仓库审核、构建版本和缺陷。多 MR 要另行确认覆盖范围。"}
        </p>
        {error && <div className="warn">{error}</div>}
        {plan && (
          <>
            <p className="note">
              {plan.nodes.length} 个节点 · {plan.seedTrace?.items.length ?? 0}{" "}
              条草稿要求。点图中节点核对依据。只生成本机草稿，不保存或授权。
            </p>
            <ProposalGraph
              key={mode}
              plan={plan}
              agents={agents}
              issues={inspectPlan(plan, agents, undefined, book)}
            />
          </>
        )}
      </div>
    </Sheet>
  );
}
