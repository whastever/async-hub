import { Loading } from "./loading";
import { NativeSelect } from "./native-select";
import { useEffect, useState } from "react";
import type { DemandMetric } from "../../../../packages/protocol/src";
/** 业务判定与采纳各自用有明确结果的样本作分母。 */
export function counts(rows: DemandMetric[]) {
  const n = (f: (x: DemandMetric) => boolean) => rows.filter(f).length;
  const total = (f: (x: DemandMetric) => number | undefined) =>
    rows.reduce((s, x) => s + (f(x) ?? 0), 0);
  const feedback=rows.flatMap(x=>x.feedback??[]);
  return {
    items:feedback.filter(x=>x==="采纳").length+" / "+feedback.filter(x=>x!=="待处理").length,
    partial:n(x=>!!x.feedback?.includes("采纳")&&x.feedback.some(v=>v!=="采纳")),
    adoption: n((x) => x.decision === "采纳") + " / " + n((x) => !!x.decision),
    passed: n((x) => !!x.passed) + " / " + n((x) => x.passed !== undefined),
    takeover: n((x) => !!x.takeover),
    cost: total((x) => x.cost),
    unknown: total((x) => x.unknown),
    actions: total((x) => x.actions),
  };
}
/** 进入统计页时才读取本机统计，不修改任何任务或执行记录。 */
export function MetricsPanel({ open }: { open: (x: DemandMetric) => void }) {
  const [rows, set] = useState<DemandMetric[]>(),
    [group, choose] = useState("正式"),
    [dimension, by] = useState("任务类型"),
    [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    void window.hub.call({ op: "demandMetrics" }).then(
      (data) => { if (active) set(data); },
      () => { if (active) fail("无法读取统计"); },
    );
    return () => { active = false; };
  }, []);
  if (error) return <p role="alert">{error}</p>;
  if (!rows) return <p role="status"><Loading>正在读取统计…</Loading></p>;
  const index = new Map<string, DemandMetric[]>();
  for (const row of rows.filter((x) => x.group === group)) {
    const keys =
      dimension === "模型"
        ? [row.model]
        : dimension === "角色修订"
          ? [row.role]
          : dimension === "技能版本" && row.skills?.length
            ? row.skills
            : dimension === "任务类型"
              ? [row.kind]
              : [undefined];
    for (const key of new Set(keys)) {
      const id = key ?? "未记录或不适用";
      if (!index.has(id)) index.set(id, []);
      index.get(id)!.push(row);
    }
  }
  return (
    <>
      <nav>
        <NativeSelect
          aria-label="样本类别"
          value={group}
          onChange={(e) => choose(e.target.value)}
        >
          {["正式", "讨论", "调整", "委派", "探索", "试跑", "复用"].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="统计维度"
          value={dimension}
          onChange={(e) => by(e.target.value)}
        >
          {["任务类型", "角色修订", "技能版本", "模型"].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </NativeSelect>
      </nav>
      <p>
        采纳只计明确反馈。通过只计当前有效业务判定。多技能样本会分列，不能跨组相加。费用单位为微单位。
      </p>
      {!index.size && <small>暂无此类样本</small>}
      {[...index].map(([key, items]) => {
        const m = counts(items);
        return (
          <details key={key}>
            <summary>
              {key} · {items.length} 份 · 采纳 {m.adoption} · 业务通过{" "}
              {m.passed}{items.some(x=>x.feedback)&&" · 条目采纳 "+m.items+" · 部分采纳卡 "+m.partial}
            </summary>
            <p>
              接管 {m.takeover} · 调用 {m.actions} · 已知费用 {m.cost} · 未知{" "}
              {m.unknown} 次
            </p>
            {items.map((row) => (
              <article key={row.id}>
                <b>
                  {row.kind} · {row.status} · {row.id.slice(0, 8)}
                </b>
                <p>
                  {row.decision ?? "未评价"} · 证据 {row.proofs ?? "—"} · 耗时{" "}
                  {row.ms ?? "未知"} ms · 等待 {row.wait ?? "未知"} ms
                </p>
                <small>
                  {[row.role, row.model, ...(row.skills ?? [])]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
                {row.canvas && (
                  <button className="link" onClick={() => open(row)}>
                    定位样本 {row.revision ? "r" + row.revision : ""}
                  </button>
                )}
              </article>
            ))}
          </details>
        );
      })}
    </>
  );
}
