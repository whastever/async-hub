import { NativeMcpPanel } from "./native-mcp";
import { LocalMcpPanel } from "./local-mcp";
import { useState } from "react";
import type { CodexEntry } from "../../../../packages/protocol/src";
import { NativeSelect, Option, Sheet } from "./components";
import {
  blank,
  selectedTransport,
  serverIssue,
  type Server,
  type Pair,
  type Category,
} from "./mcp-preview";
import { Flag, Group, ScopeCheck } from "./preference-controls";

/** 列表按填写顺序保留，变量与固定头的值始终遮挡，输入仅供本页核对。 */
function FieldRows({
  kind,
  rows,
  save,
}: {
  kind: Category;
  rows: Pair[];
  save: (rows: Pair[]) => void;
}) {
  const one = kind === "参数" || kind === "传递变量";
  /** 只变更目标行，不使用输入值作为 React 标识。 */
  function patch(id: string, data: Partial<Pair>) {
    save(rows.map((r) => (r.id === id ? { ...r, ...data } : r)));
  }
  return (
    <section aria-label={kind}>
      <p>
        {kind} · {rows.length}
      </p>
      {rows.map((r, i) => (
        <div className="pref-toolbar" key={r.id}>
          <input
            className="input"
            aria-label={kind + "名称 " + (i + 1)}
            placeholder={
              kind === "参数"
                ? "参数"
                : kind.includes("请求头")
                  ? "请求头名称"
                  : "变量名"
            }
            autoComplete="off"
            value={r.name}
            maxLength={256}
            onChange={(e) => patch(r.id, { name: e.target.value })}
          />
          {!one && (
            <input
              className="input"
              aria-label={kind + "值 " + (i + 1)}
              placeholder={kind === "环境请求头" ? "环境变量名" : "示例值"}
              autoComplete="off"
              type={kind === "环境请求头" ? "text" : "password"}
              value={r.value}
              maxLength={512}
              onChange={(e) => patch(r.id, { value: e.target.value })}
            />
          )}
          {kind === "参数" && (
            <button
              className="link"
              aria-label={"上移参数 " + (i + 1)}
              disabled={!i}
              onClick={() => {
                const next = [...rows];
                next.splice(i, 1);
                next.splice(i - 1, 0, r);
                save(next);
              }}
            >
              上移
            </button>
          )}
          <button
            className="link"
            aria-label={"移除" + kind + " " + (i + 1)}
            onClick={() => save(rows.filter((v) => v !== r))}
          >
            移除
          </button>
        </div>
      ))}
      <button
        className="link"
        disabled={rows.length >= 40}
        onClick={() =>
          save([...rows, { name: "", value: "", id: crypto.randomUUID() }])
        }
      >
        添加{kind}
      </button>
    </section>
  );
}

/** 编辑器与本机 Codex 配置隔离，取消丢弃未保存的本页输入。 */
export function ServerEditor({
  initial,
  names,
  close,
  save,
  imported,
}: {
  initial: Server;
  names: string[];
  close: () => void;
  save: (s: Server) => void | Promise<void>;
  imported?: boolean;
}) {
  const [s, set] = useState(initial),
    [failure, fail] = useState(""),
    [busy, wait] = useState(false);
  const issue =
      serverIssue(s, names) ||
      (s.mode === "流式 HTTP" && s.auth === "OAuth"
        ? "请在「独立主机的 MCP 认证」使用原生服务，Orbit 本机配置不能代办此授权。"
        : ""),
    local = s.mode === "STDIO";
  /** 从系统选取目录后仅回填输入框，不尝试启动服务器。 */
  async function directory() {
    wait(true);
    fail("");
    try {
      const directory = await window.hub.call({
        op: "previewFolder",
        purpose: "mcp",
      });
      if (directory) set((prev) => ({ ...prev, directory }));
    } catch {
      fail("目录不可用，请重新选择。");
    } finally {
      wait(false);
    }
  }
  /** 保留可见字段并丢弃另一传输方式的临时值。 */
  async function submit() {
    if (issue || busy) return;
    wait(true);
    fail("");
    try {
      await save(selectedTransport(s));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  /** 每个表单只展示相应类型的动态字段。 */
  function rows(kind: Category) {
    return (
      <FieldRows
        kind={kind}
        rows={s.fields[kind]}
        save={(next) => set({ ...s, fields: { ...s.fields, [kind]: next } })}
      />
    );
  }
  return (
    <Sheet
      center
      title={
        imported
          ? "导入 MCP 服务器"
          : initial === blank
            ? "添加 MCP 服务器"
            : "编辑 MCP 服务器"
      }
      close={close}
      dirty={s !== initial}
      foot={(exit) => (
        <>
          <button className="btn" onClick={exit}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={!!issue || busy}
            onClick={submit}
          >
            {imported ? "保存为本机服务器" : "保存到本页"}
          </button>
        </>
      )}
    >
      <div className="preference-form">
        {imported && (
          <p>只预填名称和地址或命令。认证信息请重新绑定，不会覆盖同名配置。</p>
        )}
        <p>
          不会自动连接。保存到本机需使用程序绝对路径，敏感项优先通过环境变量引用。仅支持无认证或
          Bearer，OAuth 需使用已授权的 Codex 来源。
        </p>
        {s.original && (
          <p className="preference-hint">
            已发现的来源仅公开名称。其余字段为本页预览，不会覆盖原服务器。
          </p>
        )}
        <label>
          服务器名称
          <input
            className="input"
            value={s.name}
            maxLength={64}
            onChange={(e) => set({ ...s, name: e.target.value })}
          />
        </label>
        <label>
          传输方式
          <NativeSelect
            aria-label="传输方式"
            value={s.mode}
            onChange={(e) =>
              set({ ...s, mode: e.target.value as Server["mode"] })
            }
          >
            <option>STDIO</option>
            <option>流式 HTTP</option>
          </NativeSelect>
        </label>
        {local ? (
          <>
            <label>
              启动命令
              <input
                className="input"
                autoComplete="off"
                value={s.command}
                maxLength={512}
                onChange={(e) => set({ ...s, command: e.target.value })}
              />
            </label>
            {rows("参数")}
            <label>
              工作目录
              <input
                className="input"
                placeholder="默认工作目录"
                value={s.directory}
                maxLength={1024}
                onChange={(e) => set({ ...s, directory: e.target.value })}
              />
            </label>
            <button
              className="link"
              disabled={busy}
              onClick={() => void directory()}
            >
              选择工作目录
            </button>
            {rows("环境变量")}
            {rows("传递变量")}
          </>
        ) : (
          <>
            <label>
              服务地址
              <input
                className="input"
                type="url"
                value={s.url}
                autoComplete="off"
                maxLength={1024}
                onChange={(e) => set({ ...s, url: e.target.value })}
              />
            </label>
            <label>
              认证方式
              <NativeSelect
                aria-label="认证方式"
                value={s.auth}
                onChange={(e) => set({ ...s, auth: e.target.value })}
              >
                <option>无</option>
                <option>Bearer</option>
                <option>OAuth</option>
              </NativeSelect>
            </label>
            {s.auth === "Bearer" && (
              <label>
                Bearer 令牌环境变量
                <input
                  className="input"
                  value={s.token}
                  placeholder="MCP_TOKEN"
                  autoComplete="off"
                  maxLength={128}
                  onChange={(e) => set({ ...s, token: e.target.value })}
                />
              </label>
            )}
            {s.auth === "OAuth" && (
              <p>已登记的 HTTPS 服务可按目标选择自动、CIMD 或 DCR 认证。</p>
            )}
            {rows("固定请求头")}
            {rows("环境请求头")}
          </>
        )}
        {issue && <p role="alert">{issue}</p>}
        {failure && <p role="alert">{failure}</p>}
      </div>
    </Sheet>
  );
}

/** 复用只读的工具授权清单，在认证、重启和卸载前列出会话影响。 */
function ExtensionImpact({
  action,
  server,
  close,
  discard,
  reset,
}: {
  action: string;
  server?: string;
  close: () => void;
  discard?: () => void;
  reset?: () => void;
}) {
  const [progress, step] = useState(""),
    [auth, select] = useState("自动"),
    [registration, register] = useState("自动"),
    [loading, wait] = useState(false);
  /** 重建当前工具缓存，运行中、取消或授权失败时保留窗口。 */
  async function reload() {
    wait(true);
    try {
      await window.hub.call({ op: "localMcp", action: { kind: "reset" } });
      reset?.();
    } catch (e) {
      step((e as Error).message);
    } finally {
      wait(false);
    }
  }
  /** 检查本机引用，不调用任何一个工具或登录页面。 */
  async function check() {
    wait(true);
    try {
      const tools = await window.hub.call({ op: "toolPermissions" });
      const used = tools.filter((row) => !server || row.source === server);
      const sessions = new Set(
        used.flatMap((row) => row.sessions.map((s) => s.thread)),
      );
      step(
        "匹配到 " +
          sessions.size +
          " 个本机会话。" +
          (reset
            ? "不会删除对话或更改授权。"
            : "未接入扩展管理服务，不能" + action + "。"),
      );
    } catch {
      step("无法核对引用，请重试。");
    } finally {
      wait(false);
    }
  }
  return (
    <ScopeCheck
      title={action}
      close={close}
      reason={
        reset
          ? "仅重载 Orbit 本机 MCP。每次操作都会新建连接，清除工具列表和本页结果后需重新检查。保留登录配置及外部来源。"
          : discard
            ? "只移除此页配置，不会卸载本机软件。"
            : "只核对本机状态，尚未接入远端管理。"
      }
      action={discard ? "移除本页配置" : "执行" + action}
      confirm={loading ? undefined : reset ? () => void reload() : discard}
    >
      <p>
        {server ?? "全部本机扩展"} ·{" "}
        {reset
          ? "本机扩展正在执行时无法重载。"
          : action === "清除应用数据"
            ? "范围包括该应用的本机缓存和登录状态，不清除对话。"
            : action.includes("重启")
              ? "运行中的扩展可能中断，请先结束工具调用。"
              : action.includes("认证")
                ? "已登记的 HTTPS 来源请在「独立主机的 MCP 认证」中授权。本页不读取令牌。"
                : "可能断开连接、影响引用此来源的会话及工具。已有聊天不会被删除。"}
      </p>
      {action.includes("认证") && (
        <Option title="认证方式">
          <NativeSelect
            aria-label="重连认证方式"
            value={auth}
            onChange={(e) => {
              select(e.target.value);
              step("");
            }}
          >
            <option>自动</option>
            <option>OAuth</option>
            <option>Bearer 环境变量</option>
          </NativeSelect>
        </Option>
      )}
      {action.includes("认证") && auth === "OAuth" && (
        <Option
          title="客户端注册方式"
          hint={
            registration === "自动"
              ? "由服务器支持的方式决定。"
              : registration === "CIMD"
                ? "通过客户端 ID 元数据文档注册。"
                : "由服务器动态注册客户端。"
          }
        >
          <NativeSelect
            aria-label="客户端注册方式"
            value={registration}
            onChange={(e) => {
              register(e.target.value);
              step("");
            }}
          >
            <option>自动</option>
            <option>CIMD</option>
            <option>DCR</option>
          </NativeSelect>
        </Option>
      )}
      <button className="btn" disabled={loading} onClick={() => void check()}>
        {progress
          ? "重试检查"
          : action.includes("认证")
            ? "检查重连"
            : "检查引用"}
      </button>
      {loading ? (
        <progress aria-label="扩展检查进度" />
      ) : (
        <p role="status">{progress}</p>
      )}
    </ScopeCheck>
  );
}

/** 区分外部只读来源、当页编辑草稿和经确认后生效的 Orbit 配置。 */
export function McpDrafts({ entries }: { entries: CodexEntry[] }) {
  const [drafts, update] = useState<Server[]>([]),
    [editing, edit] = useState<Server>();
  const [action, show] = useState<{
    name: string;
    target?: string;
    draft?: Server;
  }>();
  const found = entries.filter((e) => e.kind === "MCP");
  const pending = new Map(
    drafts.filter((d) => d.original).map((d) => [d.original, d]),
  );
  const [available, link] = useState(false),
    [revision, refresh] = useState(0);
  const enabled =
    available || found.some((e) => e.available) || drafts.length > 0;
  return (
    <>
      <Group
        title="MCP 服务器"
        scope="draft"
        note="先填写本页草稿，再在「Orbit 本机服务器」单独保存。未保存的内容离开分类后清空。"
      >
        <div className="preference-actions">
          <button className="btn" onClick={() => edit(blank)}>
            添加服务器
          </button>
          <button
            className="btn"
            onClick={() => show({ name: "重启扩展功能" })}
          >
            重启扩展功能
          </button>
        </div>
        {[
          ...drafts
            .filter((d) => !d.original)
            .map((d) => ({
              name: d.name,
              draft: d,
              source: d.mode + " · 本页预览",
              key: "draft:" + d.name,
              original: undefined,
            })),
          ...found.map((e) => ({
            name: pending.get(e.key)?.name ?? e.name,
            source:
              e.source + (pending.has(e.key) ? " · 已编辑预览" : " · 只读来源"),
            key: e.key,
            original: e.key,
            draft: pending.get(e.key),
          })),
        ].map((row) => (
          <Option title={row.name} hint={row.source} key={row.key}>
            <button
              className="link"
              onClick={() =>
                edit(
                  row.draft ?? {
                    ...blank,
                    name: row.name,
                    original: row.original,
                  },
                )
              }
            >
              编辑服务器
            </button>
            <button
              className="link"
              onClick={() => show({ name: "认证与重连", target: row.key })}
            >
              认证与重连
            </button>
            <button
              className="link"
              onClick={() =>
                show({ name: "卸载服务器", target: row.key, draft: row.draft })
              }
            >
              卸载
            </button>
          </Option>
        ))}
      </Group>
      <NativeMcpPanel />
      <LocalMcpPanel
        key={revision}
        available={link}
        drafts={drafts}
        edit={(s) =>
          edit(
            drafts.find((d) => d.name === s.name) ?? {
              ...blank,
              name: s.name,
              command: s.command,
              url: s.url,
              mode: s.mode,
            },
          )
        }
      />
      <Group title="MCP 应用数据" scope="local">
        <Flag
          title="启用 MCP 应用"
          id="mcpApps"
          disabled={!enabled}
          hint={
            enabled
              ? "手动调用时可读取应用文档、展开详情和筛选结构化结果。不运行第三方脚本。"
              : "尚无可用服务器。"
          }
        />
        <Option title="清除应用数据" hint="先核对缓存和登录状态的范围。">
          <button
            className="btn"
            onClick={() => show({ name: "清除应用数据" })}
          >
            清除应用数据
          </button>
        </Option>
      </Group>
      {editing && (
        <ServerEditor
          initial={editing}
          names={[
            ...drafts.filter((d) => d !== editing).map((d) => d.name),
            ...found
              .filter((f) => f.key !== editing.original)
              .map((f) => f.name),
          ]}
          close={() => edit(undefined)}
          save={(next) => {
            update(
              drafts.includes(editing)
                ? drafts.map((d) => (d === editing ? next : d))
                : [...drafts, next],
            );
            edit(undefined);
          }}
        />
      )}
      {action && (
        <ExtensionImpact
          action={action.name}
          server={action.target}
          reset={
            available && ["重启扩展功能", "清除应用数据"].includes(action.name)
              ? () => {
                  refresh((v) => v + 1);
                  show(undefined);
                }
              : undefined
          }
          close={() => show(undefined)}
          discard={
            action.draft
              ? () => {
                  update(drafts.filter((d) => d !== action.draft));
                  show(undefined);
                }
              : undefined
          }
        />
      )}
    </>
  );
}
