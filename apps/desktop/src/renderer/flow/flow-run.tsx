import {TraceLink} from "../demand/demand-trace";
import { TraceSheet } from "./flow-trace";
import { RunVersions } from "./flow-replay";
import {PausedFlow} from "./resume-check";
import { ParityView } from "./flow-parity";
import type { Recipe } from "@orbit/protocol";
import { useEffect, useState, useRef } from "react";
import {
  label,
  expectedResult,
  openChecks,
  requiredExceptions,
  stepOf,
  progress,
  type Preview,
  type FlowRun,
  type ChatChoice,
  type FlowRequest,
  type Grade,
} from "@orbit/protocol";
import { Sheet } from "../shared/components";
import { reason } from "../connections/auth";
import { ModelConsent } from "../settings/models/model-consent";
import { AddProof, Decision } from "./flow-actions";
import { FlowCanvas, Neighbours } from "./flow-canvas";
import { SavedGuides } from "./flow-skills";
import { FlowConfirm } from "./flow-confirm";
import type { DevProps } from "../workspace/work-data";
const { call } = window.hub;
type Action =
  Extract<FlowRequest, { op: "flowStep" }>["action"] | "签收" | "复核" | "举证";
type Props = {
  recipes: Recipe[];
  dev: DevProps;
  run: FlowRun;
  initialFocus?: string;
  updated: (x: FlowRun) => void;
};
/** 同时显示运行阶段和业务判定，避免把完成误解为通过。 */
export function GradeTag({ value }: { value?: Grade }) {
  return value ? (
    <span
      className={
        "flow-tag " +
        (value === "通过" ? "ok" : value === "不通过" ? "risk" : "")
      }
    >
      {value}
    </span>
  ) : null;
}
/** 逐次比较本地报告，原始版本与处理原因可以回查。 */
function Reports({
  run,
  trace,
}: {
  run: FlowRun;
  trace: (id: string) => void;
}) {
  const [message, notify] = useState("");
  const active = run.report;
  return (
    <section className="dev-card">
      <div className="dev-row">
        <span>
          <b>验收报告</b>　<GradeTag value={active?.grade} />
          <small>
            {active
              ? label(active.time) + (active.partial ? " · 仅试跑" : "")
              : "尚无本次有效报告"}
          </small>
        </span>
        {message && <small>{message}</small>}
        {active && (
          <button
            className="btn"
            onClick={() =>
              void navigator.clipboard.writeText(active.body).then(
                () => notify("已复制"),
                () => notify("复制失败，请手动选择正文"),
              )
            }
          >
            复制报告
          </button>
        )}
      </div>
      {active && (
        <>
          {active.why.map((s, i) => (
            <p key={i}>{s}</p>
          ))}
          {active.accepted?.map((x) => (
            <p key={x.key}>
              仅本版接受例外　{x.description} · {x.reason}
            </p>
          ))}
          {active.warnings.map((s, i) => (
            <p className="note" key={i}>
              关注　{s}
            </p>
          ))}
          <button
            className="link"
            onClick={() =>
              trace(
                run.plan.nodes.find((x) => x.kind === "报告")?.id ??
                  run.plan.nodes[0].id,
              )
            }
          >
            从报告追溯依据
          </button>
          <details className="dev-lines">
            <summary>完整报告与依据</summary>
            <pre>{active.body}</pre>
          </details>
        </>
      )}
      {run.history
        .slice()
        .reverse()
        .map((prev, i) => (
          <details className="dev-lines" key={i}>
            <summary>
              历史报告 · {label(prev.time)} · {prev.grade}
              {active ? " → " + active.grade : " · 已失效"}
            </summary>
            {active &&
              prev.rows.map((old) => {
                const next = active.rows.find((n) => n.id === old.id);
                if (next?.actual === old.actual && next?.grade === old.grade)
                  return null;
                return (
                  <p key={old.id}>
                    {run.plan.nodes.find((n) => n.id === old.id)?.name}　
                    {old.grade} · {old.actual} → {next?.grade || "无结果"} ·{" "}
                    {next?.actual}
                  </p>
                );
              })}
            <pre>{prev.body}</pre>
          </details>
        ))}
    </section>
  );
}
/** 刷新时保留选中的节点和处理弹窗，异步回写前的证据使用打开时的快照。 */
export function RunView({ dev, run, updated, recipes, initialFocus }: Props) {
  const { plan, id, phase } = run;
  const [tracing, trace] = useState<string>();
  const canvas = useRef<HTMLDivElement>(null);
  const [focus, select] = useState(
    () =>
      (initialFocus && run.steps.find((x) => x.id === initialFocus)?.id) ||
      run.steps.find((x) => !["已完成", "已跳过"].includes(x.state))?.id ||
      "E",
  );
  const [dialog, request] = useState<{ action: Action; run: FlowRun }>(),
    [preview, confirm] = useState<Preview>(),
    [model, check] = useState<{
      choice: ChatChoice;
      text: string;
      ticket: string;
    }>();
  const [error, fail] = useState(""),
    [cancel, ask] = useState(false),
    [busy, lock] = useState(false);
  const n = plan.nodes.find((x) => x.id === focus) ?? plan.nodes[0],
    s = stepOf(run, n.id),
    out = s.current,
    role = plan.agents.find((x) => x.id === n.agent);
  const cancelled = phase === "已取消" || !!run.archived,
    expired = phase === "已超期" || Date.now() >= run.deadline,
    active = !cancelled && !expired && phase === "运行中",
    core = n.tool === "本机规则";
  const canChange = !cancelled && !expired && s.state !== "已跳过";
  const counts = progress(run);
  const events = run.audit.filter((x) => x.node === n.id).reverse();
  const problems =
    run.report?.grade !== "通过" && run.report?.why.length
      ? run.report.why
      : [];
  const missing = problems.length
    ? requiredExceptions(run).map((x) => x.id)
    : [];
  // 组合冲突时单端可能全部通过，仍然提供实际版本有差异的原始节点。
  const inspect = problems.length
    ? plan.nodes.filter((node) => {
        if (missing.includes(node.id)) return true;
        if (node.kind === "单端检查") return true;
        if (node.kind !== "审核" && node.kind !== "构建") return false;
        const target = plan.subjects.find((x) => x.id === node.subject);
        return (
          stepOf(run, node.id).current?.proof?.version !==
          ((node.kind === "构建" && target?.mergeSha) || target?.sha)
        );
      })
    : [];
  const time = out ? Math.max(0, out.time - out.start) : undefined;
  const source = out?.ref;
  /** 固定打开弹窗时的运行快照，供引擎校验结果是否过期。 */
  const action = (action: Action) => request({ action, run });
  const shared = {
    updated,
    close: () => request(undefined),
    n,
    run: dialog?.run || run,
  };
  useEffect(() => fail(""), [id, focus]);
  /** 所有临时错误保留在当前页面，避免关掉仍待继续的运行。 */
  async function perform(fn: () => Promise<void>) {
    if (busy) return;
    lock(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(reason(e));
    } finally {
      lock(false);
    }
  }
  /** 统一处理暂停、恢复与取消后的页面状态。 */
  const control = (action: "暂停" | "取消" | "归档" | "取消归档") =>
    perform(async () => {
      updated(await call({ op: "flowControl", id, action }));
      ask(false);
    });
  /** 将记录中的节点编号还原为当时的名称。 */
  const name = (id: string) => plan.nodes.find((x) => x.id === id)?.name || id;
  return (
    <div className="dev-page flow-page live-flow">
      <section className="dev-card">
        <div className="dev-row">
          <span>
            <button className="link" onClick={() => dev.go(14)}>
              ← 所有运行
            </button>
            <h2>
              {plan.name}　<GradeTag value={run.report?.grade} />
            </h2>
            <small>
              计划 v{plan.version} ·{" "}
              {run.trial ? "分支试跑 · " + name(run.trial) : "正式运行"} ·{" "}
              {run.archived ? "已归档" : phase} · {label(run.started)} 启动 ·{" "}
              {expired ? "授权已到期" : "授权至 " + label(run.deadline)}
            </small>
            <TraceLink key={run.id} run={run.id} mode="固定工作流"/>
          </span>
          <div className="desk-actions">
            {active && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => control("暂停")}
              >
                暂停
              </button>
            )}
            {!cancelled && (active || phase === "已暂停") && (
              <button className="btn" onClick={() => ask(true)}>
                取消运行
              </button>
            )}
            {!cancelled && !expired && (
              <button
                className="btn"
                disabled={busy}
                onClick={() =>
                  perform(async () =>
                    confirm(
                      await call({
                        op: "flowPreview",
                        id: plan.id,
                        version: plan.version,
                        run: id,
                      }),
                    ),
                  )
                }
              >
                补充授权
              </button>
            )}
            <button
              className="btn"
              onClick={() => dev.go(12, undefined, "run:" + id)}
            >
              重新规划
            </button>
            {phase === "已超期" && !run.archived?.replacement && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => control(run.archived ? "取消归档" : "归档")}
              >
                {run.archived ? "取消归档" : "归档超期运行"}
              </button>
            )}
            {!cancelled && !expired && phase === "待确认" && (
              <button
                className="btn primary"
                disabled={expired}
                onClick={() => action("签收")}
              >
                签收报告
              </button>
            )}
          </div>
        </div>
        <p>{plan.goal}</p>
        {run.archived ? (
          <p className="note">
            已归档 · {label(run.archived.time)} · {run.archived.reason}{" "}
            {run.archived.replacement && (
              <button
                className="link"
                onClick={() => dev.go(14, undefined, run.archived!.replacement)}
              >
                打开替代运行
              </button>
            )}
          </p>
        ) : (
          phase === "已超期" && (
            <p className="warn">
              本轮已超期，原报告和证据可回查。请重新规划，或将本轮归档。
            </p>
          )
        )}
        {run.parent && (
          <button
            className="link"
            onClick={() => dev.go(14, undefined, run.parent)}
          >
            查看重新规划前的运行
          </button>
        )}
        <p className="note">
          模型已申请 {run.calls} / {plan.limits.calls} 次 ·{" "}
          {run.calls ? "费用以服务商账单为准" : "无模型调用"} · 单项限{" "}
          {plan.limits.attempts} 次
        </p>
        {!cancelled && phase==="已暂停"&&<PausedFlow key={run.id} run={run} updated={updated}
          locate={node=>{select(node);requestAnimationFrame(()=>canvas.current?.querySelector<HTMLElement>("section.dev-card")?.scrollIntoView({block:"nearest"}));}}
          thread={key=>dev.go(3,undefined,key)}/>}
        {!!problems.length && (
          <div className="flow-summary" role="status">
            <b>
              {run.report?.grade === "不通过" ? "阻塞原因" : "待验证"}
              {"　"}
              {problems[0]}
            </b>
            {problems.length > 1 && (
              <div>另有 {problems.length - 1} 项，请查看下方验收报告。</div>
            )}
            <div className="desk-actions">
              {inspect.map((x) => (
                <button
                  key={x.id}
                  className="link"
                  onClick={() => select(x.id)}
                >
                  核对 {x.name}
                </button>
              ))}
            </div>
          </div>
        )}
        {plan.space && (
          <button
            className="link"
            onClick={() => dev.go(7, undefined, plan.space)}
          >
            查看需求 #{plan.story}
          </button>
        )}
        　
        {run.parent && (
          <button
            className="link"
            onClick={() => dev.go(14, undefined, run.parent)}
          >
            查看上一次运行
          </button>
        )}
        {openChecks(run).map((x) => (
          <p key={x.node} className="warn">
            签收前复查 · {name(x.node)} · {x.status}　{x.details.join("、")}{" "}
            <button className="link" onClick={() => select(x.node)}>
              定位证据
            </button>
          </p>
        ))}
        {run.stale && <p className="warn">{run.stale}。旧报告与签收已失效。</p>}
        {run.signed && (
          <p>
            签收人　{run.signed.by} · {label(run.signed.time)} ·{" "}
            {run.signed.reason} {run.signed.exceptions.map(name).join("、")}
          </p>
        )}
        {error && (
          <p className="warn" role="alert">
            {error}
          </p>
        )}
      </section>
      <div className="live-totals">
        <div>
          <b>执行进度　{counts.percent}%</b>
          <progress max={100} value={counts.percent} aria-label="执行进度" />
          <span>
            已完成 {counts.done}/{counts.total}
          </span>
          <span>已跳过 {counts.skipped}</span>
          {!!counts.cancelled && <span>已取消 {counts.cancelled}</span>}
          {!!counts.running && (
            <span data-tone="accent">执行中 {counts.running}</span>
          )}
          {!!counts.failed && (
            <span data-tone="orange">未通过 {counts.failed}</span>
          )}
          {!!counts.blocked && (
            <span data-tone="orange">受阻或失效 {counts.blocked}</span>
          )}
          {!cancelled && !expired && !!counts.attention && (
            <span data-tone="orange">待处理节点 {counts.attention} 项</span>
          )}
        </div>
        {!cancelled && !expired && !!(counts.attention || counts.blocked) && (
          <button
            className="link"
            onClick={() => {
              const items = run.steps.filter(
                (x) =>
                  (!run.selected || run.selected.includes(x.id)) &&
                  [
                    "待授权",
                    "待发送",
                    "待举证",
                    "待复核",
                    "受阻",
                    "已失效",
                  ].includes(x.state),
              );
              select(
                items[
                  (items.findIndex((x) => x.id === n.id) + 1) % items.length
                ].id,
              );
            }}
          >
            定位待处理项 →
          </button>
        )}
      </div>
      <div className="flow-split" ref={canvas}>
        <FlowCanvas
          plan={plan}
          agents={plan.agents}
          book={plan.skillBook ?? []}
          focus={n.id}
          select={select}
          run={run}
        />
        <section className="dev-card" key={focus}>
          <h3>
            {n.name}　<GradeTag value={out?.grade} />
          </h3>
          <p>
            {s.state} ·{" "}
            {s.grant?.binding === "manual" ? "本人接管" : role?.name} ·{" "}
            {n.required ? "必需" : "参考"} · 尝试{" "}
            {s.attempts.length + (s.state === "执行中" ? 1 : 0)} 次
            {time != null ? " · 用时 " + time + " 毫秒" : ""}
          </p>
          <button className="link" onClick={() => trace(n.id)}>
            追踪字段与补验范围
          </button>
          <p>预期　{expectedResult(plan, n)}</p>
          <SavedGuides plan={plan} node={n} />
          {s.state === "等待依赖" && (
            <small>
              等待　
              {n.deps
                .filter(
                  (x) => !["已完成", "已跳过"].includes(stepOf(run, x).state),
                )
                .map(name)
                .join("、") || "调度中"}
            </small>
          )}
          {s.reuseUntil && (
            <p>
              复用 v{out?.version} 的证据 · 有效至 {label(s.reuseUntil)}
            </p>
          )}
          {s.error && <p className="warn">{s.error}</p>}
          {s.grant && (
            <details className="dev-lines">
              <summary>本次授权 · {s.grant.identity}</summary>
              <p>
                {s.grant.scope} → {s.grant.recipient}
              </p>
              <p>
                {s.grant.fields.join("、")} ·{" "}
                {s.grant.logs ? "含失败日志" : "不含日志"} · 至{" "}
                {label(s.grant.expires)}
              </p>
            </details>
          )}
          {s.received?.map((x) => (
            <p key={x.from + x.field}>
              交接　{x.label} → {x.value}（{x.type}）
            </p>
          ))}
          {out && (
            <div className="flow-box">
              <b>实际　{out.actual}</b>
              <p>{out.why.join("。")}</p>
              <p>{out.warnings.join("。")}</p>
              <small>
                计划 v{out.version} · {out.source} · {out.proof?.citation} ·
                复核 {out.reviewer} · {label(out.time)}{" "}
                {out.adoption && " · 证据评价 " + out.adoption}
              </small>
              {source && (
                <button
                  className="link"
                  onClick={() =>
                    source.kind === "原单"
                      ? dev.follow(source.id)
                      : dev.go(
                          source.kind === "对话"
                            ? 3
                            : source.kind === "需求"
                              ? 7
                              : 6,
                          undefined,
                          source.id,
                        )
                  }
                >
                  查看证据来源
                </button>
              )}
            </div>
          )}
          <div className="desk-actions">
            {active && s.state === "待举证" && (
              <button className="btn primary" onClick={() => action("举证")}>
                补充证据
              </button>
            )}
            {active && s.state === "待复核" && (
              <button className="btn primary" onClick={() => action("复核")}>
                复核证据
              </button>
            )}
            {active && s.state === "待发送" && (
              <button
                className="btn primary"
                onClick={() =>
                  perform(async () =>
                    check(
                      await call({ op: "flowModelPreview", id, node: n.id }),
                    ),
                  )
                }
              >
                核对外发
              </button>
            )}
            {s.thread && (
              <button
                className="link"
                onClick={() => dev.go(3, undefined, s.thread)}
              >
                查看模型会话
              </button>
            )}
            {canChange &&
              !expired &&
              !!s.grant &&
              s.state !== "等待依赖" &&
              s.state !== "执行中" && (
                <button className="btn" onClick={() => action("重跑")}>
                  局部重跑
                </button>
              )}
            {canChange && !expired && !!out && (
              <button className="btn" onClick={() => action("驳回")}>
                驳回
              </button>
            )}
            {canChange && !core && !expired && s.state !== "待举证" && (
              <button className="btn" onClick={() => action("人工接管")}>
                人工接管
              </button>
            )}
            {canChange && !core && s.grant && (
              <button className="link" onClick={() => action("撤销")}>
                撤销授权
              </button>
            )}
          </div>
          {!core && (
            <button
              className="link"
              onClick={() => dev.go(12, undefined, "run:" + id + "/" + n.id)}
            >
              重新规划并改派智能体 →
            </button>
          )}
          <Neighbours plan={plan} node={n} run={run} select={select} />
          <details className="dev-lines">
            <summary>输入、交付物与处理策略</summary>
            <p>{n.input}</p>
            <p>
              {n.output} · {n.failure}
            </p>
          </details>
          <details className="dev-lines">
            <summary>节点操作与反馈 · {events.length} 项</summary>
            {events.map((item, i) => (
              <p key={i}>
                <b>{item.action}</b> ·{" "}
                {new Date(item.time).toLocaleTimeString("zh-CN")}
                <br />
                {item.note}
              </p>
            ))}
          </details>
          {s.attempts.map((attempt, i) => (
            <details className="dev-lines" key={i}>
              <summary>
                第 {i + 1} 次 · {attempt.grade} · {label(attempt.time)}
              </summary>
              <p>{attempt.actual}</p>
              <p>{attempt.why.join("。")}</p>
              <p>
                {attempt.source} · {attempt.proof?.citation}
              </p>
            </details>
          ))}
        </section>
      </div>
      <ParityView run={run} trace={trace} />
      <Reports run={run} trace={trace} />
      {!!run.checks?.length && (
        <section className="dev-card">
          <details className="dev-lines">
            <summary>签收前复查历史 · {run.checks.length} 项</summary>
            {run.checks
              .slice()
              .reverse()
              .map((x) => (
                <p key={x.batch + x.node}>
                  {label(x.time)} · 计划 v{x.version} · {name(x.node)} ·{" "}
                  {x.status} · {x.scope} · {x.details.join("、")}
                </p>
              ))}
          </details>
        </section>
      )}
      {tracing && (
        <TraceSheet
          key={tracing}
          run={run}
          id={tracing}
          choose={trace}
          close={() => trace(undefined)}
          locate={(id) => {
            select(id);
            trace(undefined);
            requestAnimationFrame(() =>
              canvas.current?.scrollIntoView({ block: "start" }),
            );
          }}
        />
      )}
      <RunVersions
        run={run}
        recipes={recipes}
        copy={() => dev.go(12, undefined, "copy:" + run.id)}
      />
      <section className="dev-card">
        <details className="dev-lines">
          <summary>授权与操作记录 · {run.audit.length} 项</summary>
          {run.audit
            .slice()
            .reverse()
            .map((x, i) => (
              <p key={i}>
                {label(x.time)} · {x.node && name(x.node)} {x.action} · {x.note}
              </p>
            ))}
        </details>
      </section>
      {dialog &&
        (dialog.action === "举证" ? (
          <AddProof {...shared} />
        ) : (
          <Decision {...shared} action={dialog.action} />
        ))}
      {preview && (
        <FlowConfirm
          value={preview}
          renew={run}
          close={() => confirm(undefined)}
          open={(result) => {
            updated(result);
            confirm(undefined);
          }}
        />
      )}
      {model && (
        <ModelConsent
          text={model.text}
          locked={model.choice}
          close={() => check(undefined)}
          send={async (choice, text) =>
            updated(
              await call({
                op: "flowModel",
                ticket: model.ticket,
                id,
                node: n.id,
                choice,
                text,
              }),
            )
          }
        />
      )}
      {cancel && (
        <Sheet
          center
          title="取消本次运行"
          close={() => ask(false)}
          foot={
            <button className="btn primary" onClick={() => control("取消")}>
              确认取消
            </button>
          }
        >
          保留已完成的证据，停止后续动作。外部已收到的请求无法撤回。{error}
        </Sheet>
      )}
    </div>
  );
}
