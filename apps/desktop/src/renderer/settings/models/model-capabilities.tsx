import { capabilityLabels, type ModelCapabilities } from "@orbit/protocol";
import "./model-capabilities.css";

/** 两个入口共用实时说明。用户可直接查看限制依据，旧使用记录不改变当前状态。 */
export function CapabilityDetails({
  caps,
  compact,
  local,
}: {
  caps: ModelCapabilities;
  compact?: boolean;
  local: boolean;
}) {
  const ids = Object.keys(capabilityLabels) as (keyof ModelCapabilities)[];
  return (
    <details className="model-capabilities" data-compact={!!compact}>
      <summary>
        {local
          ? caps.session.state === "支持"
            ? "Codex · " + caps.session.source.replace(/^Codex /, "")
            : "Codex · " + caps.session.state
          : "兼容接口 · 无原生操作"}
      </summary>
      <dl>
        {ids.map((id) => (
          <div key={id} data-state={caps[id].state}>
            <dt>
              {capabilityLabels[id]}
              <b>{caps[id].state}</b>
            </dt>
            <dd>
              {caps[id].reason}
              <small>依据 · {caps[id].source}</small>
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
