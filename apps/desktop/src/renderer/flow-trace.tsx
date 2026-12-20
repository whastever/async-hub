import { useEffect, useState } from "react";
import {
  traceEvidence,
  label,
  expectedResult,
  type FlowRun,
} from "../../../../packages/protocol/src";
import { Sheet } from "./components";

/** 沿结论反查依据，也能从原始节点预估补验范围。切换节点只读当前快照与关联历史。 */
export function TraceSheet({
  run,
  id,
  choose,
  locate,
  close,
}: {
  run: FlowRun;
  id: string;
  choose: (id: string) => void;
  locate: (id: string) => void;
  close: () => void;
}) {
  const [parent, set] = useState<FlowRun>(),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    if (run.parent)
      window.hub
        .call({ op: "flowRead", id: run.parent })
        .then((x) => {
          if (live) set(x);
        })
        .catch(() => {
          if (live) fail("原运行不可用，暂只显示本次尝试");
        });
    return () => {
      live = false;
    };
  }, [run.parent]);
  const data = traceEvidence(run, id, parent);
  if (!data) return null;
  const { node, s, history, fields, upstream, fresh, local, separate } = data;
  const name = (x: string) => run.plan.nodes.find((n) => n.id === x)?.name ?? x;
  const actor = run.plan.agents.find((a) => a.id === node.agent);
  /** 展示依赖与具体证据节点，保留实际传递字段与普通依赖之间的区别。 */
  function links(ids: string[]) {
    return (
      <div className="desk-actions">
        {ids.map((x) => {
          const step = run.steps.find((t) => t.id === x);
          return (
            <button
              className="btn"
              key={x}
              disabled={x === id}
              onClick={() => choose(x)}
            >
              {name(x)} · {step?.current?.grade ?? step?.state ?? "暂无"}
            </button>
          );
        })}
        {!ids.length && <small>无</small>}
      </div>
    );
  }
  return (
    <Sheet
      title={"结果追踪 · " + node.name}
      close={close}
      wide
      center
      foot={
        <button className="btn primary" onClick={() => locate(id)}>
          在画布定位
        </button>
      }
    >
      <div className="dev-detail flow-trace">
        <h3>
          {s.state} · {s.current?.grade ?? "暂无有效判断"}
        </h3>
        <p>
          执行　
          {s.grant?.binding === "manual"
            ? "本人接管"
            : (actor?.name ?? "未配置")}{" "}
          · {node.tool} · 计划 v{run.plan.version}
        </p>
        <p>预期　{expectedResult(run.plan, node)}</p>
        <p>实际　{s.current?.actual || s.error || "暂无结果"}</p>
        {!!s.current?.why.length && <p>依据　{s.current.why.join("、")}</p>}
        {s.current && (
          <small>
            取自 {s.current.source} · v{s.current.version} ·{" "}
            {label(s.current.time)} · 复核 {s.current.reviewer}
          </small>
        )}
        {s.reuseUntil && <small>复用有效至 {label(s.reuseUntil)}</small>}
        {error && <p>{error}</p>}
        {history && (
          <p>
            上次记录　v{history.version} · {label(history.time)} ·{" "}
            {history.grade} · {history.source}
          </p>
        )}
        {fields.length > 0 && (
          <table>
            <caption>原始字段与变化</caption>
            <thead>
              <tr>
                <th>字段</th>
                {history && <th>上次记录</th>}
                <th>本次有效值</th>
              </tr>
            </thead>
            <tbody>
              {fields.map((row) => (
                <tr key={row.key}>
                  <th>
                    {row.key}
                    {row.changed && <small>已变更</small>}
                  </th>
                  {history && <td>{row.previous ?? "未记录"}</td>}
                  <td>{row.current ?? "未记录"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <h3>直接上游</h3>
        {links(node.deps)}
        {s.received?.map((x) => (
          <p key={x.from + x.field}>
            实际交接　{name(x.from)} → {x.label} · {x.value}
          </p>
        ))}
        {upstream.some((x) => !node.deps.includes(x)) && (
          <>
            <h3>更早的来源</h3>
            {links(upstream.filter((x) => !node.deps.includes(x)))}
          </>
        )}
        <h3>从此处补验的影响</h3>
        <p>重新取证　{fresh.map(name).join("、") || "无"}</p>
        <p>本机重算　{local.map(name).join("、") || "无"}</p>
        {links(data.affected.filter((x) => x !== id))}
        <p>本次不受影响的已有证据　{separate.map(name).join("、") || "无"}</p>
        <small>
          此处按当前图推算，不会派发任务。跨版使用以重新规划时的身份、范围和有效期核对为准。
        </small>
      </div>
    </Sheet>
  );
}
