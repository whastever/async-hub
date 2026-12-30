import { useEffect, useState, type ReactNode } from "react";
import type { FlowResume, FlowRun, ResumeRow } from "@orbit/protocol";
import { reason } from "../connections/auth";
import "./resume-check.css";

// 先显示回执未知和需要复核的项，组内保留计划顺序。
const order: ResumeRow["state"][] = [
  "核对回执",
  "需复核",
  "待本人",
  "可继续",
  "可沿用",
  "等待前置",
  "已跳过",
];

/** 核对只导航，任务级恢复、节点重跑与重新授权各用原入口。 */
export function ResumeRows({
  rows,
  locate,
  thread,
  children,
}: {
  rows: ResumeRow[];
  locate: (id: string) => void;
  thread?: (id: string) => void;
  children?: ReactNode;
}) {
  const [filter, select] = useState<ResumeRow["state"]>();
  const sorted = order.flatMap((state) =>
    rows.filter((x) => x.state === state),
  );
  const active = rows.some((r) => r.state === filter) ? filter : undefined;
  return (
    <section className="resume-check" aria-label="继续前核对">
      <strong>继续前核对</strong>
      <div className="resume-counts" role="group" aria-label="按核对结果筛选">
        <button
          type="button"
          aria-pressed={!active}
          onClick={() => select(undefined)}
        >
          全部 {rows.length}
        </button>
        {order.map((state) => {
          const count = rows.filter((r) => r.state === state).length;
          return count > 0 ? (
            <button
              type="button"
              key={state}
              aria-pressed={active === state}
              onClick={() => select(state === active ? undefined : state)}
            >
              {state} {count}
            </button>
          ) : null;
        })}
      </div>
      <div className="resume-rows">
        {sorted
          .filter((r) => !active || r.state === active)
          .map((r) => (
            <div
              key={r.child ? r.node + "/" + r.child : r.node}
              className="resume-item"
              data-state={r.state}
            >
              <b>{r.state}</b>
              <div>
                <strong>{r.title}</strong> · 尝试 {r.attempts} 次
                {r.evidence && " · " + r.evidence}
                <small>
                  {r.reason}　{r.next}
                </small>
              </div>
              <div>
                {thread && r.thread && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => thread(r.thread!)}
                  >
                    查看模型会话
                  </button>
                )}
                <button
                  type="button"
                  className="link"
                  aria-label={"定位 " + r.title}
                  onClick={() => locate(r.node)}
                >
                  定位
                </button>
              </div>
            </div>
          ))}
      </div>
      {children}
    </section>
  );
}

/** 每次收到新的暂停快照都重新读取，失效或切换后的旧回复不更新当前窗口。 */
export function PausedFlow({
  run,
  locate,
  thread,
  updated,
}: {
  run: FlowRun;
  locate: (id: string) => void;
  thread: (id: string) => void;
  updated: (r: FlowRun) => void;
}) {
  const [view, set] = useState<FlowResume>(),
    [rev, refresh] = useState(0),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    set(undefined);
    void window.hub.call({ op: "flowResumeView", id: run.id }).then(
      (r) => {
        if (live) set(r);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [run.id, run.updated, run.audit.length, rev]);
  /** 继续前将刚显示的核对指纹交给引擎；发生变化时只刷新，不代替用户再次提交。 */
  async function resume() {
    if (!view || view.id !== run.id || busy || view.blockers.length) return;
    wait(true);
    fail("");
    try {
      updated(
        await window.hub.call({
          op: "flowControl",
          id: run.id,
          action: "继续",
          fingerprint: view.fingerprint,
        }),
      );
    } catch (e) {
      fail(reason(e));
      refresh((x) => x + 1);
    } finally {
      wait(false);
    }
  }
  const reload = (
    <button
      className="link"
      disabled={busy}
      onClick={() => {
        fail("");
        refresh((x) => x + 1);
      }}
    >
      重新核对
    </button>
  );
  if (!view || view.id !== run.id)
    return (
      <p role="status">
        {error || "正在核对检查点…"} {error && reload}
      </p>
    );
  return (
    <ResumeRows rows={view.rows} locate={locate} thread={thread}>
      {view.notes.map((n) => (
        <p className="note" key={n}>
          {n}
        </p>
      ))}
      {view.blockers.map((n) => (
        <p className="warn" key={n}>
          {n}
        </p>
      ))}
      {error && (
        <p className="warn" role="alert">
          {error}
        </p>
      )}
      <div className="resume-footer">
        <span>仅继续原许可内的工作。不会自动发送模型请求或增加预算。</span>
        {reload}
        <button
          className="btn primary"
          onClick={resume}
          disabled={
            busy || !!view.blockers.length || run.deadline <= Date.now()
          }
        >
          {view.version === view.latest
            ? "继续"
            : "按 v" + view.version + " 继续"}
        </button>
      </div>
    </ResumeRows>
  );
}
