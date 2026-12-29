import { Loading, PageLoading } from "../shared/loading";
import { useEffect, useState } from "react";
import {
  label,
  type FlowRun,
  type SignView,
} from "@orbit/protocol";
import { reason } from "../connections/auth";

/** 打开只取本地范围。勾选后由本人显式启动读取，关闭或切换页面不自动重试。 */
export function SignReview({
  run,
  ready,
}: {
  run: FlowRun;
  ready: (v: boolean) => void;
}) {
  const [view, set] = useState<SignView>(),
    [error, fail] = useState(""),
    [busy, lock] = useState(false),
    [ids, select] = useState<string[]>([]);
  const id = run.id,
    at = run.report!.time;
  useEffect(() => {
    let live = true;
    window.hub
      .call({ op: "flowSignView", id, at })
      .then((x) => {
        if (live) set(x);
      })
      .catch((e) => {
        if (live) fail(reason(e));
      });
    return () => {
      live = false;
    };
  }, [id, at]);
  const blocked = view?.rows.some(
    (x) => x.error || (x.latest && x.latest.status !== "一致"),
  );
  useEffect(
    () => ready(!!view && !view.drift.length && !blocked && !busy && !error),
    [view, blocked, busy, error, ready],
  );
  /** 只请求当前勾选项。无论成功与否，签收仍由本人再次确认。 */
  async function read() {
    if (!view || !ids.length || busy) return;
    lock(true);
    fail("");
    ready(false);
    try {
      set(
        await window.hub.call({
          op: "flowRecheck",
          id,
          at,
          nodes: ids,
          fingerprint: view.fingerprint,
        }),
      );
      select([]);
    } catch (e) {
      fail(reason(e) + "。请关闭并重新打开签收页核对。");
    } finally {
      lock(false);
    }
  }
  return (
    <div className="flow-box sign-review">
      <b>签收前复查</b>
      {error && <p role="alert">{error}</p>}
      {!view && !error && <PageLoading variant="section" label="正在核对本机范围" />}
      {view && (
        <>
          {view.drift.length ? (
            <>
              <p className="warn">当前范围与采集时不同，请重新规划。</p>
              {view.drift.map((x, i) => (
                <small key={i}>{x}</small>
              ))}
            </>
          ) : (
            <p>
              本机范围核对未发现变化。
              {view.rows.length
                ? "原结论仅代表采集时的状态。可勾选原服务对象重新读取，不读取失败日志。"
                : "没有可直接复查的服务证据。人工材料请回节点核实。"}
            </p>
          )}
          {view.rows.map((x) => (
            <div key={x.node}>
              <label>
                <input
                  type="checkbox"
                  aria-label={"复查 " + x.title}
                  checked={ids.includes(x.node)}
                  disabled={!!x.error || busy || !!view.drift.length || !!error}
                  onChange={(e) =>
                    select(
                      e.target.checked
                        ? [...ids, x.node]
                        : ids.filter((i) => i !== x.node),
                    )
                  }
                />
                {x.title} · {x.latest?.status ?? "尚未复查"}
              </label>
              <small>
                {x.identity} · {x.scope}
              </small>
              <small>
                采集于 {x.time === undefined ? "未知时间" : label(x.time)} ·{" "}
                {x.fields.join("、")}
              </small>
              {x.latest && (
                <p>
                  复查于 {label(x.latest.time)} · {x.latest.details.join("，")}
                </p>
              )}
              {x.error && <small className="warn">{x.error}</small>}
            </div>
          ))}
          {!!view.rows.length && (
            <button
              className="btn"
              onClick={read}
              disabled={!ids.length || busy || !!error}
            >
              {busy ? <Loading>正在读取…</Loading> : "只读复查所选项 · " + ids.length}
            </button>
          )}
          {blocked && (
            <p className="warn">
              新结果与原证据不一致或当前不可核实。请重新取证，或在恢复后重新复查。原始报告已保留。
            </p>
          )}
        </>
      )}
    </div>
  );
}
