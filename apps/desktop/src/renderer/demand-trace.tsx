import { useState, useEffect } from "react";
import type { DemandTrace } from "../../../../packages/protocol/src";
/** 普通独立运行没有画布来源。由原始运行号定位，切换报告时清除旧定位。 */
export function TraceLink({
  mode,
  run,
  close,
}: {
  mode: "固定工作流" | "智能体";
  run: string;
  close?: () => void;
}) {
  const [target, set] = useState<DemandTrace | null>(),
    [error, fail] = useState(false);
  useEffect(() => {
    let active = true;
    set(undefined);
    fail(false);
    void window.hub.call({ op: "demandTrace", mode, run }).then(
      (x) => {
        if (active) set(x);
      },
      () => {
        if (active) fail(true);
      },
    );
    return () => {
      active = false;
    };
  }, [mode, run]);
  if (error) return <small>画布来源暂不可用</small>;
  if (!target) return null;
  return (
    <span>
      <button
        className="link"
        onClick={() => {
          close?.();
          window.dispatchEvent(
            new CustomEvent("orbit-demand", { detail: { trace: target } }),
          );
        }}
      >
        回到需求 · {target.name} · r{target.revision} · 第 {target.generation}{" "}
        代
      </button>
      {target.card && (
        <small>
          {target.card.kind} · {target.card.status} ·{" "}
          {target.card.id.slice(0, 8)}
        </small>
      )}
      {target.gap && <small>{target.gap}</small>}
    </span>
  );
}
