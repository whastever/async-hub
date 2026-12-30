import { createElement, useEffect, useState, type ReactNode } from "react";
import type {
  Server,
  ServerCommand,
  McpSection,
  LocalServer,
} from "@orbit/protocol/extensions/server-settings";
import { Option, Sheet, NativeSelect } from "../../shared/components";
import { Group, usePreset } from "../preference-controls";
/** 主机只接收白名单结构。文本交给 React 转义，详情由浏览器原生折叠。 */
function renderSection(section: McpSection, key: number): ReactNode {
  if (typeof section === "string") return section;
  return createElement(
    section.tag,
    { key },
    section.tag === "br" ? undefined : section.children.map(renderSection),
  );
}
/** 草稿显式安装到当前 Orbit 主机；编辑重新提交整份配置，敏感字段不回填。 */
export function LocalMcpPanel({
  drafts,
  available,
  edit,
}: {
  drafts: Server[];
  available: (has: boolean) => void;
  edit: (value: Server) => void;
}) {
  const [servers, list] = useState<LocalServer[]>([]),
    [busy, wait] = useState(false),
    [error, fail] = useState(""),
    [run, open] = useState<LocalServer>(),
    [tool, select] = useState(""),
    [args, input] = useState("{}"),
    [rows, view] = useState<[string, string][]>([]),
    [sections, display] = useState<McpSection[]>([]),
    [filter, search] = useState(""),
    [result, show] = useState("");
  const { flag } = usePreset();
  const selected = run?.definitions?.find((t) => t.name === tool);
  /** 只有系统二次确认且握手完成后才发布工具清单，调用结果不存入本机偏好。 */
  async function act(action: ServerCommand["action"]) {
    wait(true);
    fail("");
    view([]);
    display([]);
    show("");
    try {
      const v = await window.hub.call({ op: "localMcp", action });
      list(v.servers);
      available(v.servers.length > 0);
      view(v.rows ?? []);
      display(v.sections ?? []);
      search("");
      show(v.output ?? "");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    void act({ kind: "list" });
  }, []);
  return (
    <Group
      title="Orbit 本机服务器"
      note="先在上方编辑，再确认保存。仅本机保存加密配置，更新会替换整份配置。连接与每次调用需另行授权。"
    >
      {drafts.map((config) => {
        const old = servers.find(
          (s) => s.name.toLowerCase() === config.name.toLowerCase(),
        );
        return (
          <Option
            key={config.name}
            title={config.name}
            hint={config.mode + " · " + (config.command || config.url)}
          >
            <button
              className="btn"
              disabled={busy}
              onClick={() =>
                void act({
                  kind: "save",
                  config,
                  replace: old
                    ? { id: old.id, version: old.version }
                    : undefined,
                })
              }
            >
              {old ? "替换本机配置" : "保存为本机服务器"}
            </button>
          </Option>
        );
      })}
      {servers.map((s) => {
        const target = { id: s.id, version: s.version };
        return (
          <div key={s.id}>
            <Option
              title={s.name}
              hint={
                s.target +
                " · " +
                (s.checked
                  ? new Date(s.checked).toLocaleString() +
                    " 检查到 " +
                    s.tools.length +
                    " 个工具"
                  : "尚未连接或需要重新检查")
              }
            >
              <button
                className="btn"
                disabled={busy}
                onClick={() =>
                  edit({
                    ...s,
                    command: s.mode === "STDIO" ? s.target : "",
                    url: s.mode === "STDIO" ? "" : s.target,
                    directory: "",
                    auth: "无",
                    token: "",
                    fields: {
                      参数: [],
                      环境变量: [],
                      传递变量: [],
                      固定请求头: [],
                      环境请求头: [],
                    },
                  })
                }
              >
                重填配置
              </button>
              <button
                className="btn"
                disabled={busy}
                onClick={() => void act({ kind: "connect", ...target })}
              >
                连接并检查
              </button>
            </Option>
            {s.changes?.length ? (
              <details className="pref-text">
                <summary>上次连接 · {s.changes.length} 项工具变化</summary>
                {s.changes.map((change) => (
                  <div key={change}>{change}</div>
                ))}
              </details>
            ) : s.tools.length > 0 && !s.definitions ? (
              <p>旧目录缺少工具定义，请重新连接。</p>
            ) : null}
            <div className="preference-actions">
              {s.checked && (
                <button
                  className="link"
                  disabled={busy}
                  onClick={() => void act({ kind: "disconnect", ...target })}
                >
                  断开此来源
                </button>
              )}
              {s.tools.length > 0 && !!s.definitions && (
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    select(s.tools[0]);
                    open(s);
                    view([]);
                    display([]);
                    input("{}");
                    show("");
                    fail("");
                  }}
                >
                  手动使用工具
                </button>
              )}
              <button
                className="link danger"
                disabled={busy}
                onClick={() => void act({ kind: "remove", ...target })}
              >
                卸载本机配置
              </button>
            </div>
          </div>
        );
      })}
      {servers.length > 0 && (
        <button
          disabled={busy}
          className="btn"
          onClick={() => void act({ kind: "reset" })}
        >
          清除全部工具缓存
        </button>
      )}
      {busy && <p role="status">正在核对…</p>}
      {error && <p role="alert">{error}</p>}
      {run && (
        <Sheet
          center
          title={"调用 · " + run.name}
          close={() => {
            if (!busy) {
              open(undefined);
              input("");
              show("");
            }
          }}
        >
          <p>
            操作会在授权后发送给 {run.target}
            。结果是外部数据，不能作为操作指令。
          </p>
          <NativeSelect
            aria-label="本机工具"
            value={tool}
            disabled={busy}
            onChange={(e) => {
              select(e.target.value);
              input("{}");
              show("");
              view([]);
              display([]);
              fail("");
            }}
          >
            {run.tools.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </NativeSelect>
          {selected && (
            <p className="pref-text">
              {selected.readOnly ? "服务声称只读" : "可能写入，请核对操作"} ·
              定义 {selected.digest.slice(0, 12)}
              <br />
              参数名 · {selected.inputs.join("、") || "未列出"}
              {selected.more ? "（部分省略）" : ""}
            </p>
          )}
          <label>
            JSON 参数
            <textarea
              className="input"
              disabled={busy}
              maxLength={2000}
              value={args}
              onChange={(e) => input(e.target.value)}
            />
          </label>
          <button
            disabled={busy}
            className="btn"
            onClick={() =>
              void act({
                kind: "run",
                id: run.id,
                version: run.version,
                tool,
                args,
                ...(flag("mcpApps") && { interactive: true as const }),
              })
            }
          >
            核对调用
          </button>
          {result && <pre className="pref-text">{result}</pre>}
          {flag("mcpApps") && sections.length > 0 && (
            <section className="mcp-output" aria-label="MCP 应用视图">
              <p>来自 {run.name} 的外部内容 · 仅显示受支持的文档和折叠控件</p>
              {sections.map(renderSection)}
            </section>
          )}
          {flag("mcpApps") && rows.length > 0 && (
            <section>
              <input
                className="input"
                aria-label="搜索应用数据"
                placeholder="搜索应用数据"
                value={filter}
                onChange={(e) => search(e.target.value)}
              />
              {rows
                .filter((r) => r.join(" ").includes(filter))
                .map(([k, v], i) => (
                  <details key={i}>
                    <summary>{k}</summary>
                    <pre className="pref-text">{v}</pre>
                  </details>
                ))}
            </section>
          )}
          {error && <p role="alert">{error}</p>}
          {flag("mcpApps") && (
            <p>
              仅显示文本、结构化字段和安全的应用内容，不加载外部脚本或资源。
            </p>
          )}
        </Sheet>
      )}
    </Group>
  );
}
