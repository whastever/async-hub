import { useEffect, useState } from "react";
import {
  label,
  type FlowRun,
  type Recipe,
  type ReplayView,
  findRecipe,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { ExtractSheet } from "./template-page";
import { useFlows } from "./flow-index";
import { reason } from "../connections/auth";
const { call } = window.hub;
type Props = {
  run: FlowRun;
  recipes: Recipe[];
  copy: () => void;
};
/** 版本追溯与回放不调用启动入口。重新采集必须建立新运行或者明确重跑。 */
export function RunVersions({ run, recipes, copy }: Props) {
  const [mode, open] = useState<"replay" | "extract">();
  const reports = [
    ...run.history,
    ...(run.report ? [run.report] : []),
  ].reverse();
  const [time, choose] = useState<number>(),
    [compare, select] = useState(run.parent || "");
  const [view, set] = useState<ReplayView>(),
    [error, fail] = useState("");
  const when = time ?? reports[0]?.time;
  useEffect(() => {
    if (mode !== "replay" || !when) return;
    let live = true;
    set(undefined);
    fail("");
    void call({
      op: "flowReplay",
      id: run.id,
      time: when,
      compare: compare || undefined,
    }).then(
      (x) => {
        if (live) set(x);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [mode, compare, when, run.id]);
  const history = useFlows(
    run.updated,
    { scope: "运行", plan: run.plan.id, compare: run.id },
    mode === "replay",
  );
  const choices = history.index?.runs ?? [];
  return (
    <section className="dev-card">
      <div className="dev-row">
        <span>
          <b>子流程与版本</b>
          <small>
            复制到新项目会清空实际资源、私有输入、授权与签收，保留已绑定的子流程版本。
          </small>
        </span>
        <button className="btn" onClick={copy}>
          复制到新项目
        </button>
        {(run.plan.free || run.plan.subjects.length > 0) &&
          run.report?.grade === "通过" &&
          run.phase === "已结束" && (
            <button className="btn" onClick={() => open("extract")}>
              提取子流程
            </button>
          )}
        {!!reports.length && (
          <button
            className="btn"
            onClick={() => {
              choose(reports[0].time);
              select(
                choices.some((x) => x.id === run.parent) ? run.parent! : "",
              );
              open("replay");
            }}
          >
            回放与比较
          </button>
        )}
      </div>
      {run.plan.subjects.map((s) => {
        const root = s.recipe && findRecipe(recipes, s.recipe);
        return (
          <details key={s.id} className="dev-lines">
            <summary>
              {s.name} · {s.sha} · {s.environment} ·{" "}
              {root ? root.title + " v" + root.version : "独立步骤"}
            </summary>
            <p>
              {s.job} {s.branch} {s.mergeSha} {s.mergeProof}
            </p>
            {run.plan.nodes
              .filter((n) => n.subject === s.id)
              .map((n) => {
                const step = run.steps.find((x) => x.id === n.id),
                  link = n.recipe && findRecipe(recipes, n.recipe);
                return (
                  <div key={n.id} className="flow-box">
                    <b>
                      {n.name} ·{" "}
                      {link ? link.title + " v" + link.version : n.tool}
                    </b>
                    <small>输入　{n.input}</small>
                    <small>交付　{n.output}</small>
                    <small>核验　{n.check}</small>
                    <p>
                      {step?.state} · {step?.current?.grade} ·{" "}
                      {step?.current?.proof?.citation || step?.error}
                    </p>
                    {step?.received?.map((x) => (
                      <small key={x.from + x.field}>
                        {x.label} → {x.value}
                      </small>
                    ))}
                  </div>
                );
              })}
          </details>
        );
      })}
      {mode === "extract" && (
        <ExtractSheet run={run} list={recipes} close={() => open(undefined)} />
      )}
      {mode === "replay" && (
        <Sheet center wide title="本机回放与比较" close={() => open(undefined)}>
          <div className="dev-detail">
            <p>
              仅使用原报告的脱敏材料，按保存的计划重新核对。不会读取远端、调用模型、补采证据或更新签收。
            </p>
            <NativeSelect
              aria-label="回放报告"
              value={when}
              onChange={(e) => choose(Number(e.target.value))}
            >
              {reports.map((x, i) => (
                <option key={x.time} value={x.time}>
                  {x === run.report ? "当前" : "历史 " + (reports.length - i)} ·{" "}
                  {label(x.time)} · {x.grade}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="比较基准"
              value={compare}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">仅复核本次</option>
              {compare && !choices.some((x) => x.id === compare) && (
                <option value={compare}>
                  已选基准 · {compare.slice(0, 8)}
                </option>
              )}
              {choices.map((x) => (
                <option key={x.id} value={x.id}>
                  对照 v{x.version} · {label(x.started)} · {x.grade || "旧报告"}
                </option>
              ))}
            </NativeSelect>
            {history.bar}
            {history.error && <div className="warn">{history.error}</div>}
            {error && <div className="warn">{error}</div>}
            {view && (
              <>
                <h3>
                  原结论 {view.original} → 回放 {view.result.grade}
                </h3>
                {view.unavailable.map((x, i) => (
                  <p className="warn" key={i}>
                    无法复核　{x}
                  </p>
                ))}
                {view.compare && (
                  <div className="flow-box">
                    <b>相对 v{view.compare.version} 的变化</b>
                    {view.changes.length ? (
                      view.changes.map((x, i) => <p key={i}>{x}</p>)
                    ) : (
                      <p>没有发现输入、验证条件或结论变化。</p>
                    )}
                  </div>
                )}
                <pre>{view.result.body}</pre>
              </>
            )}
          </div>
        </Sheet>
      )}
    </section>
  );
}
