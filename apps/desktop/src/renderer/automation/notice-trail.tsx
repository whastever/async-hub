import { PageLoading } from "../shared/loading";
import { ExecutionButton } from "./notice-execution";
import { useEffect, useState } from "react";
import { label, type NoticeTrace } from "@orbit/protocol";
import { reason } from "../connections/auth";
import { Sheet } from "../shared/components";

/** 独立的只读抽屉，关掉后回到原来的编辑、模拟或跟进内容。 */
export function TraceButton({
  by,
  id,
  comparison,
}: {
  by: "key" | "rule" | "event" | "run";
  id: string;
  comparison?: string;
}) {
  const [open, show] = useState(false);
  return (
    <>
      <button type="button" className="link" onClick={() => show(true)}>
        {comparison ? "对照实际记录" : "提醒时间线"}
      </button>
      {open && (
        <Timeline
          key={by + id}
          by={by}
          id={id}
          comparison={comparison}
          close={() => show(false)}
        />
      )}
    </>
  );
}
/** 只在点开或明确刷新时取证，未采集的历史不按新规则补算。 */
function Timeline({
  by,
  id,
  comparison,
  close,
}: {
  by: "key" | "rule" | "event" | "run";
  id: string;
  comparison?: string;
  close: () => void;
}) {
  const [rows, set] = useState<NoticeTrace[]>(),
    [error, fail] = useState(""),
    [tick, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    fail("");
    void window.hub.call({ op: "noticeTrail", by, id }).then(
      (x) => {
        if (active) set(x);
      },
      (e) => {
        if (active) fail(reason(e));
      },
    );
    return () => {
      active = false;
    };
  }, [by, id, tick]);
  return (
    <Sheet
      title="为什么没提醒"
      close={close}
      foot={
        <button
          type="button"
          className="btn"
          onClick={() => refresh((x) => x + 1)}
        >
          刷新记录
        </button>
      }
    >
      {comparison && (
        <div className="note">
          当前模拟 · {comparison}
          。下方是当时各规则的实际记录，规则和授权可能已变更。
        </div>
      )}
      <p>
        按时间倒序，最多显示最近 300
        条。查看和刷新不会重发。系统回执不能证明本人已读。
      </p>
      {error ? (
        <div className="warn">{error}</div>
      ) : !rows ? (
        <PageLoading label="正在查询提醒记录" />
      ) : rows.length === 0 ? (
        <div className="note">
          未采集到可关联的记录。旧版本、首次基准或没有新变化均可能无记录，无法确认曾否送达。
        </div>
      ) : (
        rows.map((x) => (
          <div className="dev-row" key={x.id}>
            <span>
              <b>
                {x.channel} · {x.phase}
                {x.code && " · " + x.code}
              </b>
              <small>
                {label(x.time)}
                {x.rule && " · 规则 " + x.rule.slice(0, 8)}
                {x.revision && " · 版本 " + x.revision.slice(0, 8)}
                {x.range !== undefined && " · 范围 " + x.range}
              </small>
              {x.reason}
            </span>
            {x.execution ? (
              <ExecutionButton id={x.execution} leave={close} />
            ) : x.channel === "基础通知" && x.run ? (
              <ExecutionButton id={x.id} base leave={close} />
            ) : null}
          </div>
        ))
      )}
    </Sheet>
  );
}
