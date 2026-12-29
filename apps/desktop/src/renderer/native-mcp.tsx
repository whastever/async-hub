import { useEffect, useRef, useState } from "react";
import type { CodexAccount } from "../../../../packages/protocol/src";
import type {
  NativeMcpCommand,
  NativeMcpResult,
} from "../../../../packages/protocol/src/server-settings";
import { NativeSelect, Option } from "./components";
import { Group } from "./preference-controls";

type Registration = Extract<
  NativeMcpCommand["action"],
  { kind: "login" }
>["registration"];
/** 从独立目录按需读取服务，OAuth 地址、令牌和原始状态均不经过页面。 */
export function NativeMcpPanel() {
  const [hosts, list] = useState<CodexAccount[]>([]),
    [host, select] = useState("");
  const [data, show] = useState<NativeMcpResult>(),
    [registration, mode] = useState<Registration>("auto");
  const [message, report] = useState(""),
    [busy, wait] = useState(false);
  const current = useRef<{ host: string; attempt: string }>(undefined);
  const serial = useRef(0);
  /** 主动取消和卸载均释放仅用于本次登录的进程，不复用异步回执。 */
  function cancel() {
    const request = current.current;
    if (request)
      void window.hub
        .call({
          op: "nativeMcp",
          host: request.host,
          action: { kind: "cancel", attempt: request.attempt },
        })
        .catch(() => {});
    current.current = undefined;
    serial.current++;
  }
  useEffect(() => {
    let alive = true;
    void window.hub
      .call({ op: "codexAccounts", action: { kind: "list" } })
      .then((items) => {
        if (alive)
          list(
            items.filter(
              (h) => h.source === "managed" && h.status === "已登录",
            ),
          );
      })
      .catch(() => {
        if (alive) report("无法读取独立登录目录");
      });
    return () => {
      alive = false;
      cancel();
    };
  }, []);
  /** 认证成功后以同一身份、同一服务器的重连结果为准。 */
  async function run(server?: string) {
    const seq = ++serial.current,
      attempt = crypto.randomUUID();
    if (server) current.current = { attempt, host };
    wait(true);
    report("");
    show(undefined);
    try {
      const result = await window.hub.call({
        op: "nativeMcp",
        host,
        action: server
          ? { kind: "login", server, registration, attempt }
          : { kind: "read" },
      });
      if (seq === serial.current) show(result);
    } catch (err) {
      if (seq === serial.current) report((err as Error).message);
    } finally {
      if (seq === serial.current) {
        current.current = undefined;
        wait(false);
      }
    }
  }
  return (
    <Group
      title="独立主机的 MCP 认证"
      note="仅限已在独立 Codex 目录登记的 HTTPS 服务。认证后仍需单独授予会话使用权限。"
    >
      <Option title="选择登录目录">
        <NativeSelect
          aria-label="MCP 登录主机"
          disabled={busy}
          value={host}
          onChange={(e) => {
            select(e.target.value);
            show(undefined);
            report("");
          }}
        >
          <option value="">{hosts.length ? "请选择" : "暂无独立登录"}</option>
          {hosts.map((h) => (
            <option key={h.id} value={h.id}>
              {h.name}
            </option>
          ))}
        </NativeSelect>
        <button
          className="btn"
          disabled={!host || busy}
          onClick={() => void run()}
        >
          读取服务器
        </button>
      </Option>
      {data?.servers.length ? (
        <>
          <Option title="OAuth 客户端注册">
            <NativeSelect
              aria-label="OAuth 客户端注册"
              value={registration}
              onChange={(e) => mode(e.target.value as Registration)}
            >
              <option value="auto">自动</option>
              <option value="cimd">CIMD</option>
              <option value="dcr">DCR</option>
            </NativeSelect>
          </Option>
          {data.servers.map((s) => (
            <Option
              key={s.id}
              title={s.name}
              hint={s.origin + (s.id === data.connected ? " · 本次已重连" : "")}
            >
              <button className="btn" onClick={() => void run(s.id)}>
                授权并重连
              </button>
            </Option>
          ))}
        </>
      ) : data ? (
        <p>没有可用的 HTTPS 服务器。</p>
      ) : null}
      {busy && (
        <p role="status">
          正在核对…{" "}
          {current.current && (
            <button
              className="link"
              onClick={() => {
                cancel();
                wait(false);
                report("已停止本次登录，已在外部授予的权限需到对应服务撤销。");
              }}
            >
              取消认证
            </button>
          )}
        </p>
      )}
      {message && <p role="status">{message}</p>}
    </Group>
  );
}
