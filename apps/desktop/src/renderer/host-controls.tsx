import { useEffect, useRef, useState } from "react";
import type {
  ChatReplies,
  SettingsCommand,
  HostOverview,
  GenerationSettings,
} from "../../../../packages/protocol/src";
import { Option, NativeSelect } from "./components";
import { Group, ScopeCheck, usePreset } from "./preference-controls";
/** 按选中的主机及真实项目目录隔离加载结果，拒绝使用过期响应。 */
export function HostControls({
  host = "local",
  hooks = false,
  onInspect,
}: {
  host?: string;
  hooks?: boolean;
  onInspect?: (info?: HostOverview) => void;
}) {
  const [info, set] = useState<HostOverview>(),
    [busy, wait] = useState(false),
    [msg, report] = useState(""),
    [filter, search] = useState(""),
    [folder, pick] = useState(""),
    [folders, list] = useState<ChatReplies["chatFolders"]>([]),
    [pending, ask] = useState<SettingsCommand["action"]>();
  const current = useRef(0);
  const { choice } = usePreset();
  const settings = {
    verbosity: choice("verbosity"),
    summary: choice("summary"),
    webSearch: choice("webSearch"),
  } as GenerationSettings;
  useEffect(() => {
    let alive = true;
    void window.hub.call({ op: "chatFolders" }).then(
      (x) => {
        if (alive) list(x);
      },
      () => {
        if (alive) report("无法读取项目目录");
      },
    );
    return () => {
      alive = false;
      current.current++;
    };
  }, []);
  /** 只有显式检查才读取宿主，不在打开设置时自动连接。 */
  async function run(action: SettingsCommand["action"]) {
    const n = ++current.current;
    wait(true);
    report("");
    ask(undefined);
    try {
      const result = await window.hub.call({
        op: "hostSettings",
        host,
        folder: folder || undefined,
        action,
      });
      if (current.current !== n) return;
      if (action.kind === "open" || action.kind === "openHandler") {
        report("已交给系统编辑器");
        return;
      }
      if (action.kind === "generation" && !action.settings)
        set((old) => (old ? { ...old, defaults: undefined } : result));
      else {
        set(result);
        onInspect?.(result);
      }
      if (action.kind === "generation")
        report(
          action.settings
            ? "已应用。下次原生普通对话请求生效。"
            : "已恢复主机默认",
        );
    } catch (e) {
      if (current.current === n) {
        report((e as Error).message);
        if (hooks) set(undefined);
      }
    } finally {
      if (n === current.current) wait(false);
    }
  }
  /** 读取时从当前选择重新解析主机，不复用旧项目数据。 */
  const inspect = () => void run({ kind: hooks ? "handlers" : "inspect" });
  const rows = info?.handlers ?? [];
  const pendingRows =
    pending?.kind === "trust"
      ? rows.filter((h) => pending.ids.includes(h.id))
      : [];
  const eligible = rows.filter((h) => h.eligible && !h.approved);
  return (
    <Group
      title={hooks ? "主机钩子审核" : "主机实际配置"}
      note={
        hooks
          ? "按当前主机和项目读取实际来源。审核只记录 Orbit 对该版本的信任，不自动执行命令，也不能更改受管策略。"
          : "读取所选主机声明，不代表项目授权。覆盖仅用于该主机的桌面 Codex 普通聊天，不修改其他应用。"
      }
    >
      <Option
        title="核对目录"
        hint="仅列出已关联项目目录。选择后点击读取，未授信的配置由主机限制。"
      >
        <NativeSelect
          aria-label="主机配置目录"
          value={folder}
          disabled={busy}
          onChange={(e) => {
            set(undefined);
            onInspect?.();
            report("");
            pick(e.target.value);
          }}
        >
          <option value="">主机默认目录</option>
          {folders.flatMap((p) =>
            p.folders.map((f) => (
              <option key={f.id} value={f.id} disabled={!f.available}>
                {p.name} · {f.name}
              </option>
            )),
          )}
        </NativeSelect>
        <button className="btn" disabled={busy} onClick={inspect}>
          {busy ? "读取中…" : info ? "重新读取" : "读取主机"}
        </button>
      </Option>
      {msg && <p role="status">{msg}</p>}
      {info?.error && <p role="alert">{info.error}</p>}
      {info && !hooks && (
        <>
          <Option
            title={"Codex · " + (info.version ?? "版本未确认")}
            hint={
              info.path +
              " · " +
              (!info.regular
                ? "未生成或不可用"
                : info.writable
                  ? "可编辑"
                  : "只读")
            }
          >
            <button
              className="btn"
              disabled={busy || !info.regular}
              onClick={() => void run({ kind: "open" })}
            >
              系统编辑器打开
            </button>
          </Option>
          {info.layers.map((s, i) => (
            <p key={i}>{s}</p>
          ))}
          <p>
            受管限制 ·{" "}
            {info.policy.join("，") || (info.error ? "未知" : "未返回枚举限制")}
          </p>
          <p>{info.network}</p>
          <p>{info.local}</p>
          <input
            className="input"
            aria-label="检索主机域名"
            placeholder="查询允许、禁止或需审核的主机域名"
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
          {info.domains
            .filter((r) =>
              [r.domain, r.access, r.origin].join(" ").includes(filter),
            )
            .map((r, i) => (
              <p key={i}>
                {r.domain} · {r.access} · {r.origin}
              </p>
            ))}
          <Option
            title="此主机的对话覆盖"
            hint={
              info.defaults
                ? Object.values(info.defaults).join(" · ")
                : "跟随运行时默认值"
            }
          >
            <button
              className="btn"
              disabled={busy || !!info.error}
              onClick={() => ask({ kind: "generation", settings })}
            >
              应用智能体默认值
            </button>
            {info.defaults && (
              <button
                className="link"
                onClick={() => void run({ kind: "generation", settings: null })}
              >
                恢复继承
              </button>
            )}
          </Option>
        </>
      )}
      {info && hooks && (
        <>
          <p>
            {rows.length} 个处理程序 · {info.warnings} 条载入警告
          </p>
          <button
            className="btn"
            disabled={!eligible.length || busy}
            onClick={() =>
              ask({
                kind: "trust",
                trust: true,
                ids: eligible.map((h) => h.id),
              })
            }
          >
            审核全部可用项
          </button>
          {rows.map((h) => (
            <Option
              key={h.id}
              title={h.event + " · " + h.type}
              hint={[
                h.source,
                h.label,
                h.file,
                h.trust && "主机信任 · " + h.trust,
                rows.some(
                  (r) =>
                    r.id !== h.id && r.event === h.event && r.type === h.type,
                )
                  ? "同事件存在多个处理器，请核对重复声明"
                  : "",
                h.managed
                  ? "受管或不可信来源，只读"
                  : !h.enabled
                    ? "已停用"
                    : !h.eligible
                      ? "策略限制"
                      : h.approved
                        ? "已审核"
                        : "需审核",
              ]
                .filter(Boolean)
                .join(" · ")}
            >
              {h.toggle && (
                <button
                  className="link"
                  disabled={busy}
                  onClick={() =>
                    void run({
                      kind: "suppress",
                      id: h.id,
                      suppress: !h.suppressed,
                    })
                  }
                >
                  {h.suppressed ? "恢复并重新审核" : "在 Orbit 停用"}
                </button>
              )}
              {h.file && !h.managed && (
                <button
                  className="link"
                  onClick={() => void run({ kind: "openHandler", id: h.id })}
                >
                  打开来源
                </button>
              )}
              {h.eligible && (
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() =>
                    ask({ kind: "trust", trust: !h.approved, ids: [h.id] })
                  }
                >
                  {h.approved ? "撤销信任" : "确认信任"}
                </button>
              )}
            </Option>
          ))}
        </>
      )}
      {pending && (
        <ScopeCheck
          title="核对生效范围"
          close={() => ask(undefined)}
          action="确认"
          confirm={() => void run(pending)}
        >
          {pending.kind === "generation" ? (
            <p>
              输出详细程度、推理摘要、网页搜索 ·{" "}
              {Object.values(settings).join(" / ")}
              。应用到此主机的普通对话，包含其他项目的非授权聊天。实时搜索可能访问网络，模型不支持时请恢复继承。
            </p>
          ) : (
            <>
              <p>仅记录当前版本的审核结果。文件变化后需要重新确认。</p>
              {pendingRows.map((h) => (
                <p key={h.id}>
                  {h.file} · {h.event} · {h.type}
                </p>
              ))}
            </>
          )}
        </ScopeCheck>
      )}
    </Group>
  );
}
