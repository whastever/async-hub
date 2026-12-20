import { useState } from "react";
import {
  actionReason,
  label,
  type DailyAction,
  type Queue,
} from "../../../../packages/protocol/src";
import type { DevProps } from "./work-data";
import "./daily.css";
/** 统一标题、理由与依据时间。点击跳转到原始业务记录，不自动修改其状态。 */
export function ActionRow({
  row: x,
  dev,
  children,
}: {
  row: DailyAction;
  dev: DevProps;
  children?: React.ReactNode;
}) {
  const { go, act, follow } = dev,
    source = x.source;
  /** 只使用已登记的业务标识，任务原单交给引擎检查身份与地址。 */
  function open() {
    switch (source.kind) {
      case "运行":
        return go(
          14,
          undefined,
          source.id + (source.key ? "/" + source.key : ""),
        );
      case "构建":
        return go(6, undefined, source.id);
      case "任务":
        return act(() =>
          window.hub.call({ op: "workOpen", id: source.id, task: source.key }),
        );
      case "原单":
        return follow(source.id);
    }
  }
  return (
    <div className="dev-row daily-row">
      <button className="dev-click daily-open" onClick={open}>
        <span>
          <b>
            {x.next} · {x.title}
          </b>
          <small>
            {x.category} · {x.queue} · {actionReason(x)} ·{" "}
            {x.time ? label(x.time) : "来源时间未知"}
          </small>
        </span>
      </button>
      {children}
    </div>
  );
}
/** 工作台只呈现已有行动的前四项。跨页交给个人待办，运行历史仍可独立查看。 */
export function DailyPanel({ dev }: { dev: DevProps }) {
  const {
    state: { daily, flowHome },
    go,
  } = dev;
  const [selected, select] = useState<Queue>();
  if (!daily?.count) return null;
  const group =
    daily.groups.find((x) => x.name === selected) ??
    daily.groups.find((x) => x.total)!;
  return (
    <section
      className="dev-card flow-links today-actions"
      aria-label="今日行动"
    >
      <div className="dev-row">
        <span>
          <b>今日行动 · {daily.count} 项</b>
          {!!flowHome?.waiting && (
            <small>
              编排待处理 {flowHome.waiting} 次 · 待处理节点 {flowHome.nodes} 项
            </small>
          )}
        </span>
        {!!flowHome?.total && (
          <button className="link" onClick={() => go(14)}>
            所有运行
          </button>
        )}
        <button
          className="link"
          onClick={() => go(8, undefined, "@queue:" + group.name)}
        >
          查看本组 →
        </button>
      </div>
      <div className="desk-actions">
        {daily.groups.map((x) => (
          <button
            key={x.name}
            className="btn"
            aria-pressed={group === x}
            onClick={() => select(x.name)}
          >
            {x.name} {x.total}
          </button>
        ))}
      </div>
      {group.rows.map((x) => (
        <ActionRow key={x.id} row={x} dev={dev} />
      ))}
      {!group.total && <p className="note">这一组暂时没有行动。</p>}
    </section>
  );
}
