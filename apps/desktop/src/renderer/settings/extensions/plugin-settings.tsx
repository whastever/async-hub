import { DirectoryInstall, ExtensionDrafts } from "./extension-drafts";
import { ToolOverview } from "../effective-settings";
import { PageLoading } from "../../shared/loading";
import { SearchInput } from "../../shared/search-input";
import { ToolPanel } from "./codex-tools";
import { useState, useEffect } from "react";
import {
  AppWindow,
  Blocks,
  ChevronRight,
  Plug,
  Puzzle,
  Plus,
  RefreshCw,
} from "lucide-react";
import {
  codexEnabled,
  type Prefs,
  type CodexEntry,
  type ChatReplies,
} from "@orbit/protocol";
import { Icon, Toggle, Sheet } from "../../shared/components";
import "./plugin-settings.css";

const icons = { 插件: Puzzle, 应用: AppWindow, MCP: Plug, 技能: Blocks };
type Kind = CodexEntry["kind"];
const kinds = Object.keys(icons) as Kind[];

/** 目录只读本地 Codex，开关、移除和重新添加只更新 Orbit 偏好。 */
export function PluginSettings({
  prefs,
  change,
}: {
  prefs: Prefs;
  change: (data: Partial<Prefs>) => void;
}) {
  const [data, setData] = useState<ChatReplies["chatCodexDirectory"]>();
  const [refresh, reload] = useState(0);
  const [error, fail] = useState("");
  const [kind, select] = useState<Kind>("插件");
  const [query, search] = useState("");
  const [view, show] = useState<"manage" | "browse" | "add">("manage");
  const [permissions, overview] = useState(false);
  const [docsError, setDocsError] = useState("");
  /** 保持搜索与选中项不变，复用网页确认、复制及可信来源策略。 */
  async function openDocs() {
    setDocsError("");
    try {
      const opened = await window.hub.call({
        op: "replyBrowse",
        url: "https://learn.chatgpt.com/docs/extend/mcp?surface=cli",
      });
      if (opened && prefs.browserMode === "copy") setDocsError("MCP 文档地址已复制");
    } catch (error) {
      setDocsError((error as Error).message);
    }
  }
  const docs = (
    <>
      <button className="link" onClick={openDocs}>
        {prefs.browserMode === "copy" ? "复制 MCP 文档地址" : "打开 MCP 文档"}
      </button>
      {docsError && <span role="status">{docsError}</span>}
    </>
  );
  const [detail, inspect] = useState<CodexEntry>();
  const policy = prefs.codexItems ?? {};
  useEffect(() => {
    let active = true;
    fail("");
    setData(undefined);
    void window.hub.call({ op: "chatCodexDirectory" }).then(
      (result) => {
        if (active) setData(result);
      },
      (e) => {
        if (active) fail(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [refresh]);
  const entries = data?.entries ?? [];
  const available = entries.filter(
    (x) =>
      view === "browse" ||
      (view === "manage"
        ? policy[x.key] !== "removed"
        : x.available && !codexEnabled(x, policy)),
  );
  const rows = available.filter(
    (x) =>
      x.kind === kind &&
      [x.name, x.source, x.description].some((s) =>
        s.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  );
  /** 更换分类或目录时从头展示匹配结果。 */
  function switchView(next: typeof view, tab: Kind) {
    setDocsError("");
    select(tab);
    overview(false);
    show(next);
    search("");
  }
  /** 只提交当前项，禁用插件保留其子技能各自的偏好。 */
  function set(entry: CodexEntry, value: "on" | "off" | "removed") {
    change({ codexItems: { [entry.key]: value } });
  }
  /** 子技能只有在所属插件启用后才能切换。 */
  function blocked(entry: CodexEntry) {
    return !!entry.parent && ["off", "removed"].includes(policy[entry.parent]);
  }
  const Glyph = icons[kind];
  return (
    <section className="plugins" aria-label="本机插件管理">
      <div className="plugin-head">
        <div>
          <strong>
            {view === "manage"
              ? "管理插件、技能和 MCP"
              : view === "browse"
                ? "本机 Codex 目录"
                : "添加到 Orbit"}
          </strong>
          <p>仅在 Orbit 生效，不修改 Codex 的共享配置。</p>
        </div>
        <div className="line">
          <Icon
            i={RefreshCw}
            label="刷新本机目录"
            disabled={!data && !error}
            onClick={() => reload((x) => x + 1)}
          />
          {view === "manage" ? (
            <>
              <button
                className="btn"
                onClick={() => switchView("browse", kind)}
              >
                浏览目录
              </button>
              <button
                className="btn primary"
                onClick={() =>
                  switchView(
                    "add",
                    kinds.find((k) =>
                      entries.some(
                        (x) =>
                          x.kind === k &&
                          x.available &&
                          !codexEnabled(x, policy),
                      ),
                    ) ?? kind,
                  )
                }
              >
                <Plus size={14} />
                添加
              </button>
            </>
          ) : (
            <button className="btn" onClick={() => switchView("manage", kind)}>
              返回管理
            </button>
          )}
        </div>
      </div>
      <div className="pref-toolbar">
        <button className="btn" aria-pressed={permissions} onClick={() => overview((v) => !v)}>
          {permissions ? "返回插件列表" : "权限总览"}
        </button>
        {kind === "MCP" && !permissions && !detail && docs}
      </div>
      {permissions ? (
        <ToolOverview prefs={prefs} entries={entries} inspect={inspect} />
      ) : (
        <>
          <div className="plugin-tools">
            <div className="seg" role="group" aria-label="插件分类">
              {kinds.map((k) => (
                <button
                  key={k}
                  aria-pressed={k === kind}
                  onClick={() => switchView(view, k)}
                >
                  {k}{" "}
                  <span>
                    {data && available.filter((x) => x.kind === k).length}
                  </span>
                </button>
              ))}
            </div>
            <SearchInput
              type="search"
              placeholder={"搜索" + kind}
              aria-label={"搜索" + kind}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </div>
          <p>
            {kind === "应用" || kind === "MCP"
              ? "启用后点击名称管理权限或直接调用，也可以在对话中输入 / 选择工具。"
              : kind === "技能"
                ? "输入 $ 选择启用的技能。发送时会将所选 SKILL.md 正文交给本机 Codex。"
                : "启用后可在 / 查看插件详情，在 $ 中选择其技能。不会运行插件脚本。"}
          </p>
          {data?.warnings.map((w) => (
            <p key={w} className="warn">
              {w}
            </p>
          ))}
          {error ? (
            <div className="warn" role="alert">
              {error}
              <button className="link" onClick={() => reload((x) => x + 1)}>
                重试
              </button>
            </div>
          ) : !data ? (
            <PageLoading variant="section" label="正在读取本机 Codex 目录" />
          ) : !rows.length ? (
            <p role="status">
              {query
                ? "没有匹配项"
                : view === "add"
                  ? "此分类没有待添加项，可切换分类或刷新本机目录。"
                  : "当前分类为空"}
            </p>
          ) : (
            rows.map((entry) => (
              <div key={entry.key} className="plugin-row">
                <button
                  className="plugin-open"
                  onClick={() => inspect(entry)}
                  title={entry.description}
                >
                  <Glyph size={20} />
                  <span>
                    <b>{entry.name}</b>
                    <small>{entry.description}</small>
                  </span>
                </button>
                {view === "browse" && entry.kind === "插件" && (
                  <DirectoryInstall entry={entry} entries={entries} />
                )}
                {!entry.available ? (
                  <small>本机不可用</small>
                ) : blocked(entry) ? (
                  <small>所属插件已停用</small>
                ) : view === "add" || policy[entry.key] === "removed" ? (
                  <button className="btn" onClick={() => set(entry, "on")}>
                    添加到 Orbit
                  </button>
                ) : (
                  <Toggle
                    label={"启用 " + entry.name}
                    on={codexEnabled(entry, policy)}
                    change={(on) => set(entry, on ? "on" : "off")}
                  />
                )}
                <Icon
                  label={"查看 " + entry.name}
                  i={ChevronRight}
                  onClick={() => inspect(entry)}
                />
              </div>
            ))
          )}
        </>
      )}
      {!permissions && <ExtensionDrafts kind={kind} entries={entries} browse={view === "browse"} />}
      {detail && (
        <Sheet
          title={detail.name}
          center
          close={() => inspect(undefined)}
          foot={
            <>
              {policy[detail.key] !== "removed" && (
                <button
                  className="link"
                  onClick={() => {
                    set(detail, "removed");
                    inspect(undefined);
                  }}
                >
                  从 Orbit 移除
                </button>
              )}
              <button className="btn" onClick={() => inspect(undefined)}>
                完成
              </button>
            </>
          }
        >
          <div className="plugin-detail">
            <small>
              {detail.kind} · {detail.source}
            </small>
            <p>{detail.description}</p>
            {detail.kind === "MCP" && docs}
            {(detail.kind === "应用" || detail.kind === "MCP") &&
              (codexEnabled(detail, policy) ? (
                <>
                  <div className="line">
                    仅允许标注只读的工具
                    <Toggle
                      label="仅允许只读工具"
                      on={!!prefs.codexReadOnly?.[detail.key]}
                      change={(value) =>
                        change({ codexReadOnly: { [detail.key]: value } })
                      }
                    />
                  </div>
                  <small>
                    更改权限或撤销授权会停止此来源正在生成的对话。已提交的操作无法撤回。
                  </small>
                  <ToolPanel
                    key={detail.key + String(prefs.codexReadOnly?.[detail.key])}
                    source={detail.key}
                    rules={prefs.codexToolRules?.[detail.key]}
                    setRule={(key, rule) =>
                      change({
                        codexToolRules: { [detail.key]: { [key]: rule } },
                      })
                    }
                  />
                </>
              ) : (
                <p>请先在列表中启用此来源。</p>
              ))}
            {detail.kind === "插件" && (
              <>
                <h3>关联技能</h3>
                {entries.some((s) => s.parent === detail.key) ? (
                  entries
                    .filter((s) => s.parent === detail.key)
                    .map((s) => (
                      <p key={s.key}>
                        ${s.name} ·{" "}
                        {codexEnabled(s, policy) ? "已启用" : "不可用"}
                      </p>
                    ))
                ) : (
                  <p>没有可见技能，仅提供本机信息。</p>
                )}
              </>
            )}
            <p>移除只会隐藏 Orbit 中的入口，可从本机目录重新添加。</p>
          </div>
        </Sheet>
      )}
    </section>
  );
}
