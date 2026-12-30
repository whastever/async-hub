import { useEffect, useState } from "react";
import { label, type NoticeExecution } from "@orbit/protocol";
import { Sheet } from "../shared/components";
import { PageLoading } from "../shared/loading";
import { openDemands } from "../demand/demands";
import { reason } from "../connections/auth";
import "./notice-execution.css";

type Target = { id: string; base?: true };
type Artifact = NoticeExecution["artifacts"][number];

/** 只导航到已经存在的对象。详情和跳转不接受授权，也没有重试或执行入口。 */
function navigate(item: Artifact) {
  if (!item.target || !item.id) return;
  const { target: mode, id } = item;
  if (mode === "需求") return openDemands({ canvas: id, room: item.node });
  const event =
    mode === "固定工作流" || mode === "智能体"
      ? "orbit-demand-run"
      : "orbit-notice-target";
  window.dispatchEvent(new CustomEvent(event, { detail: { mode, id } }));
}

/** 从执行记录或提醒时间线打开相同详情，在当前窗口沿原身份复查回执。 */
export function ExecutionButton({
  id,
  base,
  leave,
}: {
  id: string;
  base?: true;
  leave?: () => void;
}) {
  const [open, set] = useState<Target>();
  return (
    <>
      <button type="button" className="link" onClick={() => set({ id, base })}>
        查看本次运行
      </button>
      {open && (
        <Execution
          key={open.id}
          target={open}
          close={() => set(undefined)}
          leave={leave}
        />
      )}
    </>
  );
}

/** 等待中的回执按短间隔重新读取，退出立即停止；结束或证据不足时允许本人手动复查。 */
function Execution({
  target,
  close,
  leave,
}: {
  target: Target;
  close: () => void;
  leave?: () => void;
}) {
  const [other, select] = useState<string>();
  const [run, display] = useState<NoticeExecution>();
  const [error, fail] = useState("");
  const [tick, refresh] = useState(0);
  useEffect(() => {
    let live = true,
      timer: ReturnType<typeof setTimeout> | undefined;
    /** 串行读取，避免较早一次查询覆盖后来的接收回执。 */
    async function read() {
      try {
        const next = await window.hub.call({
          op: "noticeExecution",
          ...(other ? { id: other } : target),
        });
        if (!live) return;
        fail("");
        display(next);
        if (["排队中", "执行中"].includes(next.stage))
          timer = setTimeout(read, 2000);
      } catch (e) {
        if (live) {
          display(undefined);
          fail(reason(e));
        }
      }
    }
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [target, other, tick]);
  /** 从基础通知进入具体规则时保留返回路径，跳到业务页则关闭本层和上一级时间线。 */
  function visit(item: Artifact) {
    if (item.target === "规则") {
      select(item.id);
      display(undefined);
      return;
    }
    close();
    leave?.();
    navigate(item);
  }
  const origin = run?.origin;
  return (
    <Sheet
      title="本次运行"
      wide
      close={close}
      back={
        other
          ? () => {
              display(undefined);
              select(undefined);
            }
          : null
      }
      foot={
        <>
          <button className="btn" onClick={close}>
            返回
          </button>
          <span className="flex" />
          <button className="btn" onClick={() => refresh((n) => n + 1)}>
            刷新记录
          </button>
        </>
      }
    >
      {error ? (
        <p className="warn" role="alert">
          {error}
        </p>
      ) : !run ? (
        <PageLoading label="正在核对运行记录" />
      ) : (
        <section className="notice-execution">
          <header>
            <span>
              <b>{origin?.kind ?? (run.rule ? "规则执行" : "基础通知")}</b>
              <small>
                {label(run.time)} · {run.result}
                {run.policy && " · " + run.policy}
              </small>
            </span>
            <strong data-phase={run.stage}>{run.stage}</strong>
          </header>
          {run.notes.map((n) => (
            <div className="note" key={n}>
              {n}
            </div>
          ))}
          {origin && (
            <p>
              {origin.basis} · {label(origin.at)}
              <br />
              {[
                origin.local && "本机提醒",
                origin.draft && "需求建议",
                origin.remote && "已选私聊",
              ]
                .filter(Boolean)
                .join(" / ") || "仅本机记录"}
            </p>
          )}
          {run.source && (
            <div className="notice-output">
              <span>
                <b>
                  来源检查 · {run.source.way} · {run.source.result}
                </b>
                <small>
                  {label(run.source.time)} · 范围 {run.source.range} · 重试{" "}
                  {run.source.attempts} 次
                </small>
              </span>
              <button
                type="button"
                className="link"
                onClick={() => {
                  close();
                  leave?.();
                  window.dispatchEvent(
                    new CustomEvent("orbit-notice-target", {
                      detail: { mode: "检查", id: run.source!.id },
                    }),
                  );
                }}
              >
                查看检查
              </button>
            </div>
          )}
          <details>
            <summary>
              运行编号 {run.id.slice(0, 8)}
              {run.revision && " · 规则版本 " + run.revision.slice(0, 8)}
            </summary>
            <dl>
              {[
                ["运行", run.id],
                ["上游检查", run.source?.id],
                ["规则", run.rule],
                ["当时版本", run.revision],
                ["事件", run.event],
                ["去重摘要", origin?.dedup],
              ].map(
                ([k, v]) =>
                  v && (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>{v}</dd>
                    </div>
                  ),
              )}
            </dl>
          </details>
          <h4>产物与关联记录 · {run.artifacts.length}</h4>
          {!run.artifacts.length && <small>未记录可核实的关联产物。</small>}
          {run.artifacts.map((a, i) => (
            <div className="notice-output" key={i}>
              <span>
                <b>{a.title}</b>
                <small>{a.detail}</small>
              </span>
              {a.target && a.id && (
                <button type="button" className="link" onClick={() => visit(a)}>
                  查看{a.target}
                </button>
              )}
            </div>
          ))}
          <h4>执行过程与回执</h4>
          {run.actions.map((a, i) => (
            <div className="notice-step" key={i}>
              <small>{label(a.time)}</small>
              <span>
                <b>
                  {a.channel} · {a.phase}
                </b>
                <small>{a.reason}</small>
              </span>
            </div>
          ))}
          {!run.actions.length && <small>没有保留本次运行的独立回执。</small>}
          <small>
            仅查询本机记录。通道接收不代表本人已读，等待事项请到原页面处理。
          </small>
        </section>
      )}
    </Sheet>
  );
}
