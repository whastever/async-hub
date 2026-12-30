import { useEffect, useRef, useState } from "react";
import {
  modelProxyAddress,
  proxyTargets,
  type ProxyReading,
  type ProxyTarget,
} from "@orbit/protocol";
import { NativeSelect } from "../../shared/components";
import "./proxy-health.css";

/** 取消仅携带本次操作编号。窗口销毁时由主进程兜底。 */
function revoke(id: string) {
  void window.hub
    .call({ op: "modelProxyHealth", action: { kind: "cancel", id } })
    .catch(() => {});
}

/** 在保存前用选择的模型目录比较出口，不把候选地址、探测或错误记入对话。 */
export function ProxyHealthPanel({
  current,
  draft,
  busy,
  saving,
  setBusy,
}: {
  current: string;
  draft: string;
  busy: boolean;
  saving: boolean;
  setBusy: (value: boolean) => void;
}) {
  const [options, setOptions] = useState<ProxyTarget[]>();
  const [selected, select] = useState("");
  const [results, show] = useState<ProxyReading[]>([]);
  const [error, fail] = useState("");
  const [loadError, setLoadError] = useState(false);
  const pending = useRef<string | undefined>(undefined);
  const target = selected ? options?.[Number(selected)] : undefined;
  const parsed = modelProxyAddress.safeParse(draft);
  const candidate =
    parsed.success && parsed.data !== current ? parsed.data : "";
  useEffect(() => {
    let active = true;
    void window.hub.call({ op: "chatProviders" }).then(
      (rows) => {
        if (active) setOptions(proxyTargets(rows));
      },
      () => {
        if (active) setLoadError(true);
      },
    );
    return () => {
      active = false;
      if (pending.current) {
        revoke(pending.current);
        pending.current = undefined;
        setBusy(false);
      }
    };
  }, [setBusy]);
  useEffect(() => {
    show([]);
    fail("");
  }, [selected, draft, current]);

  /** 丢弃本地等待句柄，让取消后迟到的结果不能替换下一次检测。 */
  function cancel() {
    if (pending.current) revoke(pending.current);
    pending.current = undefined;
    setBusy(false);
    fail("已取消本次检测，代理未更改");
  }

  /** 原生窗口按本次选定的一个或两个出口分别列出影响，取消后不发请求。 */
  async function inspect(addresses: string[]) {
    if (!target || pending.current || saving) return;
    const id = crypto.randomUUID();
    pending.current = id;
    setBusy(true);
    fail("");
    show([]);
    try {
      const rows = await window.hub.call({
        op: "modelProxyHealth",
        action: {
          kind: "probe",
          id,
          providerId: target.providerId,
          model: target.model,
          current,
          addresses,
        },
      });
      if (pending.current === id) show(rows);
    } catch (e) {
      if (pending.current === id) fail((e as Error).message);
    } finally {
      if (pending.current === id) {
        pending.current = undefined;
        setBusy(false);
      }
    }
  }

  return (
    <section className="proxy-health" aria-label="手动检测出口">
      <strong>手动检测出口</strong>
      {loadError ? (
        <span role="alert" className="danger">
          读取供应商失败，请重新打开代理设置
        </span>
      ) : !options ? (
        <span role="status">正在读取可选模型…</span>
      ) : !options.length ? (
        <span>
          没有使用代理的 HTTP 模型。请先保存并启用供应商和模型。本地 Codex
          没有可选的 HTTP 目录。
        </span>
      ) : (
        <>
          <NativeSelect
            value={selected}
            aria-label="检测目标模型"
            disabled={busy || saving}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">选择使用代理的模型</option>
            {options.map((row, i) => (
              <option key={i} value={i}>
                {row.name} · {row.model}
              </option>
            ))}
          </NativeSelect>
          {target && <span>HEAD {target.endpoint}</span>}
          <span>当前代理 · {current || "未设置，不检测默认线路"}</span>
          {candidate && <span>候选代理 · {candidate}</span>}
          {!parsed.success && (
            <span className="danger">
              候选地址须包含主机和端口，不能含账号、路径或参数
            </span>
          )}
          <div className="proxy-health-actions">
            {busy ? (
              <button className="btn" onClick={cancel}>
                取消检测
              </button>
            ) : (
              <>
                {current && (
                  <button
                    className="btn"
                    disabled={!target || saving}
                    onClick={() => inspect([current])}
                  >
                    检测当前
                  </button>
                )}
                {candidate && (
                  <button
                    className="btn"
                    disabled={!target || saving}
                    onClick={() => inspect([candidate])}
                  >
                    检测候选
                  </button>
                )}
                {current && candidate && (
                  <button
                    className="btn"
                    disabled={!target || saving}
                    onClick={() => inspect([current, candidate])}
                  >
                    比较两个出口
                  </button>
                )}
                {!current && !candidate && (
                  <span>填写候选代理后可以单独检测</span>
                )}
              </>
            )}
          </div>
          <div role="status" aria-live="polite">
            {busy && "正在确认或检测出口…"}
            {results.map((row) => (
              <div key={row.address} className="proxy-health-result">
                <strong>
                  {row.address === current ? "当前" : "候选"} · {row.state}
                  {row.code ? " · HTTP " + row.code : ""}
                </strong>
                <span>
                  {new Date(row.at).toLocaleTimeString()} · {row.ms} ms
                </span>
              </div>
            ))}
            {error && <span className="danger">{error}</span>}
          </div>
          <span>
            只检测目录的匿名响应，无法确认模型权限或对话可用性。检测不改设置，故障不切换或直连重试。
          </span>
        </>
      )}
    </section>
  );
}
