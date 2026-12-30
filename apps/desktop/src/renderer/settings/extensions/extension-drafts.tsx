import { useEffect, useState } from "react";
import {
  latestSkills,
  marketSource,
  pluginManifest,
  type PluginManifest,
  skillSpec,
  type CodexEntry,
  type FlowSkill,
  type SkillSpec,
} from "@orbit/protocol";
import { NativeSelect, Option, Sheet } from "../../shared/components";
import { Group, ScopeCheck, usePreset } from "../preference-controls";
import { emptySkill, SkillEditor } from "../../flow/flow-skills";
import { McpDrafts } from "./mcp-drafts";
import { UpgradeSheet } from "../../skills/skill-upgrade";
import { ImportedReviews } from "../data/import-destinations";
import {
  useMarket,
  MarketCatalog,
  PluginChanges,
  type Market,
} from "./orbit-market";
import { previewAddress } from "./connection-preview";

/** 复用 Orbit 已有的本机技能版本编辑器，关闭后保留之前的插件分类与检索。 */
function SkillLinks() {
  const [book, set] = useState<FlowSkill[]>(),
    [target, pick] = useState(""),
    [draft, edit] = useState<SkillSpec>(),
    [impact, showImpact] = useState(false),
    [error, fail] = useState("");
  const [rev, reload] = useState(0);
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "flowSkills" }).then(
      (rows) => {
        if (live) {
          set(rows);
          fail("");
        }
      },
      () => {
        if (live) fail("无法读取本机技能");
      },
    );
    return () => {
      live = false;
    };
  }, [rev]);
  const skills = latestSkills(book ?? []),
    skill = skills.find((s) => s.id === target) ?? skills[0];
  const versions = (book ?? [])
    .filter((s) => s.id === skill?.id)
    .sort((a, b) => b.version - a.version);
  return (
    <Group
      title="Orbit 本机技能"
      note="编辑会创建本机版本。不会覆盖上方的 Codex 技能或自动挂载给角色。"
    >
      {error && (
        <button className="link" onClick={() => reload(rev + 1)}>
          {error}，重试
        </button>
      )}
      <Option
        title="创建与编辑"
        hint={skill ? "当前版本 " + skill.version : "暂无本机技能"}
      >
        <NativeSelect
          aria-label="本机技能版本"
          value={skill?.id ?? ""}
          disabled={!skill}
          onChange={(e) => pick(e.target.value)}
        >
          {skills.map((s) => (
            <option value={s.id} key={s.id}>
              {s.name}
            </option>
          ))}
        </NativeSelect>
        <button
          className="btn"
          disabled={!book || !!error}
          onClick={() => edit(emptySkill())}
        >
          创建技能
        </button>
        <button
          className="btn"
          disabled={!skill || !!error}
          onClick={() => edit(skillSpec.parse(skill))}
        >
          编辑技能
        </button>
      </Option>
      {!!versions.length && (
        <button className="link" onClick={() => showImpact(true)}>
          引用与升级
        </button>
      )}
      {impact && !!versions.length && (
        <UpgradeSheet
          versions={versions}
          version={(versions[1] ?? versions[0]).version}
          close={() => showImpact(false)}
        />
      )}
      {draft && book && (
        <SkillEditor
          book={book}
          initial={draft}
          saved={(id) => {
            pick(id);
            set(undefined);
          }}
          close={() => {
            edit(undefined);
            reload(rev + 1);
          }}
        />
      )}
    </Group>
  );
}

type Source = { name: string; repository: string; ref: string; path: string };
const empty: Source = { name: "", repository: "", ref: "", path: "" };
/** 本页草稿、本机 Codex 目录与持久化市场分开显示。公开市场必须单独确认联网。 */
function Markets({
  entries,
  market,
}: {
  entries: CodexEntry[];
  market: Market;
}) {
  const [rows, update] = useState<Source[]>([]),
    [query, search] = useState(""),
    [draft, edit] = useState<Source>();
  const [target, ask] = useState<Source>(),
    [uninstall, toggle] = useState(false),
    [status, tell] = useState(""),
    [busy, wait] = useState(false);
  const [updating, upgrade] = useState<Source>();
  const installed = [
    ...new Set(entries.filter((e) => e.kind === "插件").map((e) => e.source)),
  ];
  const list = rows.filter((r) =>
    [r.name, r.repository, r.ref, r.path].some((v) =>
      v.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  const location =
    draft &&
    marketSource.safeParse({
      ...draft,
      repository: draft.repository
        .trim()
        .replace(/^https:\/\/github\.com\//i, "")
        .replace(/\.git$/i, ""),
      ref: draft.ref.trim() || "main",
    });
  const matches = installed.filter((name) =>
    name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const issue =
    draft &&
    (!draft.name.trim() ||
    installed.includes(draft.name.trim()) ||
    rows.some((r) => r.name === draft.name.trim())
      ? "请输入未使用的来源名称。"
      : !previewAddress(draft.repository) &&
          !/^[\w.-]+\/[\w.-]+$/.test(draft.repository)
        ? "请填写 HTTPS 仓库或 owner/repo。"
        : draft.ref &&
            (!/^[a-zA-Z0-9_.\-/]+$/.test(draft.ref) ||
              draft.ref.includes("..") ||
              draft.ref.startsWith("-"))
          ? "引用无效。"
          : /^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(draft.path)
            ? "请使用仓库内相对路径。"
            : "");
  /** 只核对本机可见条目变化，区分远端更新与本地刷新。 */
  async function refresh() {
    wait(true);
    tell("");
    try {
      const next = (await window.hub.call({ op: "chatCodexDirectory" }))
        .entries;
      const before = new Set(entries.map((r) => r.key)),
        after = new Set(next.map((r) => r.key));
      tell(
        "本机目录新增 " +
          next.filter((r) => !before.has(r.key)).length +
          " 项，减少 " +
          entries.filter((r) => !after.has(r.key)).length +
          " 项。未请求远端市场。",
      );
    } catch {
      tell("本机目录读取失败，可重试。");
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <Group
        title="插件市场"
        note="本机 Codex 目录只读。选择「添加到本页」只保留临时草稿。「读取并保存到 Orbit」会单独确认联网。"
      >
        <div className="pref-toolbar">
          <input
            type="search"
            className="input"
            aria-label="搜索市场来源"
            placeholder="搜索来源或仓库"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <button className="btn" onClick={() => edit(empty)}>
            添加市场
          </button>
          <button
            className="btn"
            disabled={busy}
            onClick={() => void refresh()}
          >
            更新市场
          </button>
        </div>
        {busy && <progress aria-label="读取市场" />}
        {status && <p role="status">{status}</p>}
        {matches.map((name) => (
          <Option
            key={name}
            title={name}
            hint="本机目录 · 版本与远端更新状态未知"
          >
            只读
          </Option>
        ))}
        {list.map((row) => (
          <Option
            key={row.name}
            title={row.name}
            hint={
              row.repository +
              " · " +
              (row.ref || "默认分支") +
              " · " +
              (row.path || "根目录")
            }
          >
            <button className="link" onClick={() => upgrade(row)}>
              升级市场
            </button>
            <button
              className="link"
              onClick={() => {
                toggle(false);
                ask(row);
              }}
            >
              移除市场
            </button>
          </Option>
        ))}
        {!matches.length && !list.length && <p>未找到匹配的市场来源。</p>}
        {draft && (
          <Sheet
            center
            title="添加市场来源"
            close={() => edit(undefined)}
            dirty={draft !== empty}
            foot={(exit) => (
              <>
                <button className="btn" onClick={exit}>
                  取消
                </button>
                <button
                  className="btn"
                  disabled={
                    !!issue ||
                    !location?.success ||
                    !market.view ||
                    market.pending
                  }
                  onClick={() => {
                    if (location?.success && market.view)
                      void market
                        .run({
                          kind: "add",
                          location: location.data,
                          revision: market.view.revision,
                        })
                        .then((ok) => {
                          if (ok) {
                            edit(undefined);
                            search("");
                          }
                        });
                  }}
                >
                  读取并保存到 Orbit
                </button>
                <button
                  className="btn primary"
                  disabled={!!issue}
                  onClick={() => {
                    update([...rows, { ...draft, name: draft.name.trim() }]);
                    edit(undefined);
                    search("");
                  }}
                >
                  添加到本页
                </button>
              </>
            )}
          >
            <div className="preference-form">
              {(
                [
                  ["name", "来源名称"],
                  ["repository", "市场仓库"],
                  ["ref", "引用或分支"],
                  ["path", "仓库内路径"],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  {label}
                  <input
                    className="input"
                    maxLength={240}
                    value={draft[key]}
                    onChange={(e) => edit({ ...draft, [key]: e.target.value })}
                  />
                </label>
              ))}
              <p>
                支持 GitHub 公开仓库 owner/repo 或 HTTPS 地址。引用留空将读取
                main，路径仅指清单所在目录。只会请求其中的 orbit-market.json。
              </p>
              <p>
                清单示例 ·{" "}
                <code>
                  {
                    '{"plugins":[{"name":"示例","version":"1.0.0","description":"用途","permissions":[],"instructions":"说明"}]}'
                  }
                </code>
              </p>
              {issue && <p role="alert">{issue}</p>}
              {!issue && !location?.success && (
                <p role="alert">
                  保存市场需要公开 GitHub 仓库、单段引用和仓库内相对路径。
                </p>
              )}
              {market.error && <p role="alert">{market.error}</p>}
            </div>
          </Sheet>
        )}
        {updating && (
          <ScopeCheck
            title="升级市场？"
            close={() => upgrade(undefined)}
            action="确认升级"
            reason="需要核对 Git 仓库和变更清单后才能升级。"
          >
            <p>
              {updating.name} · {updating.repository} ·{" "}
              {updating.ref || "默认分支"}
            </p>
            <p>
              仅支持 Git
              来源。当前版本和候选版本未知，未获取新增或移除的插件清单。更新市场不会自动升级已安装插件。
            </p>
          </ScopeCheck>
        )}
        {target && (
          <ScopeCheck
            title="移除市场来源？"
            close={() => ask(undefined)}
            action="移除本页来源"
            confirm={() => {
              update(rows.filter((r) => r !== target));
              ask(undefined);
            }}
          >
            <p>
              {target.name} · {target.repository}
            </p>
            <label className="preference-check">
              <input
                type="checkbox"
                checked={uninstall}
                onChange={(e) => toggle(e.target.checked)}
              />
              同时卸载关联插件
            </label>
            <p>
              {uninstall
                ? "本页来源没有已安装的关联插件。"
                : "保留已安装的插件。"}
              不会修改实际安装。
            </p>
          </ScopeCheck>
        )}
      </Group>
      <MarketCatalog market={market} query={query} />
    </>
  );
}

/** 从当前搜索行进入，核对目录已公开的关联项。未披露的权限保持未知。 */
export function DirectoryInstall({
  entry,
  entries,
}: {
  entry: CodexEntry;
  entries: CodexEntry[];
}) {
  const [open, show] = useState(false);
  const linked = entries.filter((candidate) => candidate.parent === entry.key);
  return (
    <>
      <button
        className="link"
        aria-label={"预览安装 " + entry.name}
        onClick={() => show(true)}
      >
        安装预览
      </button>
      {open && (
        <ScopeCheck
          title={"安装 " + entry.name + "？"}
          action="安装"
          close={() => show(false)}
          reason="目录仅提供本机信息。安装与授权需要连接可信的插件来源。"
        >
          <p>来源 · {entry.source}</p>
          <p>{entry.description}</p>
          <p>
            关联能力 ·{" "}
            {linked.map((item) => item.kind + " " + item.name).join("、") ||
              "未公开"}
          </p>
          <p>
            所需权限 · 未提供权限清单。不能据此判断文件、网络或工具访问范围。
          </p>
        </ScopeCheck>
      )}
    </>
  );
}

/** 从清单候选核对来源与所需能力，未读取权限的项目保留未知标识。 */
function InstallPreview({ market }: { market: Market }) {
  const [target, pick] = useState<{
    name: string;
    features: string[];
    manifest: boolean;
    plugin?: PluginManifest;
  }>();
  const [saved, tell] = useState("");
  return (
    <Group
      title="从目录安装"
      note="只安装根目录下的声明式 plugin.json，最多 64 KiB。忽略目录内所有其他文件，不运行任何代码。"
    >
      {saved && <p role="status">{saved}</p>}
      <label className="btn pref-file">
        选择插件目录
        <input
          aria-label="选择插件目录"
          type="file"
          multiple
          {...{ webkitdirectory: "" }}
          onChange={async (e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (!files.length) return;
            const names = files.map((f) => f.webkitRelativePath || f.name);
            const features = [
              "mcp",
              "hooks",
              "skills",
              "commands",
              "agents",
            ].filter((key) => names.some((n) => n.toLowerCase().includes(key)));
            const matches = files.filter(
              (f) =>
                f.name === "plugin.json" &&
                (!f.webkitRelativePath ||
                  f.webkitRelativePath.split("/").length === 2),
            );
            let plugin: PluginManifest | undefined;
            if (matches.length === 1 && matches[0].size <= 64 * 1024) {
              try {
                plugin = pluginManifest.parse(
                  JSON.parse(await matches[0].text()),
                );
              } catch {
                /* 不回显原文，清单不兼容时仅允许核对文件清单。 */
              }
            }
            tell("");
            pick({
              plugin,
              name: names[0].split("/")[0],
              features,
              manifest: files.some((f) => f.name === "plugin.json"),
            });
          }}
        />
      </label>
      {target && (
        <ScopeCheck
          title="安装插件预览"
          action="安装"
          close={() => pick(undefined)}
          confirm={
            target.plugin && market.view && !market.pending
              ? () => {
                  if (target.plugin && market.view)
                    void market
                      .run({
                        kind: "local",
                        revision: market.view.revision,
                        plugin: target.plugin,
                        directory: target.name,
                      })
                      .then((ok) => {
                        if (ok) {
                          tell(
                            "已安装 " +
                              target.plugin?.name +
                              "，可在「插件」分类管理。",
                          );
                          pick(undefined);
                        }
                      });
                }
              : undefined
          }
          reason={
            target.plugin
              ? "仅在本机保存清单，声明的权限不会自动授予。"
              : "仅支持根目录内一份有效的 Orbit 声明式清单，需包含 name、description、version 和 permissions。"
          }
        >
          <p>
            本机目录 · {target.name} ·{" "}
            {target.manifest ? "发现插件清单" : "未发现 plugin.json"}
          </p>
          <p>
            候选能力 · {target.features.join("、") || "未识别"}
            。目录内的代码不会载入。
          </p>
          {target.plugin && (
            <>
              <p>
                {target.plugin.name} · {target.plugin.version} ·{" "}
                {target.plugin.description}
              </p>
              <p>权限声明 · {target.plugin.permissions.join("、") || "无"}</p>
              <PluginChanges plugin={target.plugin} />
              <p>{target.plugin.instructions}</p>
            </>
          )}
          {market.error && <p role="alert">{market.error}</p>}
        </ScopeCheck>
      )}
    </Group>
  );
}

/** 向导可选择临时保留或建立独立的本机插件清单，不在后台自动保存。 */
function PluginWizard({
  entries,
  market,
}: {
  entries: CodexEntry[];
  market: Market;
}) {
  const [instructions, describe] = useState("");
  const [step, go] = useState(0),
    [name, write] = useState(""),
    [desc, type] = useState(""),
    [needs, mark] = useState<string[]>([]);
  const [created, set] = useState(""),
    [target, choose] = useState(""),
    [update, ask] = useState(false);
  const plugins = entries.filter((e) => e.kind === "插件");
  const active = plugins.find((e) => e.key === target) ?? plugins[0];
  const duplicate = plugins.some((e) => e.name === name.trim());
  const linked = active ? entries.filter((e) => e.parent === active.key) : [];
  return (
    <Group
      title="插件版本与创建"
      note="本机 Codex 目录未公开的版本和权限需在来源核对。Orbit 声明式插件可在下方市场单独管理。"
    >
      <Option
        title="当前版本"
        hint={active ? active.source + " · 版本未知" : "无本机插件"}
      >
        <NativeSelect
          aria-label="选择升级插件"
          value={active?.key ?? ""}
          disabled={!active}
          onChange={(e) => choose(e.target.value)}
        >
          {plugins.map((e) => (
            <option value={e.key} key={e.key}>
              {e.name}
            </option>
          ))}
        </NativeSelect>
        <button className="btn" disabled={!active} onClick={() => ask(true)}>
          升级插件
        </button>
      </Option>
      <Option
        title="创建插件"
        hint={created ? "本页草稿 · " + created : "核对基本信息和所需能力。"}
      >
        <button className="btn" onClick={() => go(1)}>
          创建插件
        </button>
      </Option>
      {update && active && (
        <ScopeCheck
          title="升级插件？"
          close={() => ask(false)}
          reason="缺少候选版本和权限清单，不能确认升级。"
          action="确认升级"
        >
          <p>{active.name} · 当前版本未知 → 待核对</p>
          <p>现有关联 · {linked.map((e) => e.name).join("、") || "未列出"}</p>
          <p>权限差异 · 新增与撤销范围均未知。</p>
        </ScopeCheck>
      )}
      {!!step && (
        <Sheet
          center
          title={"创建插件 · " + step + " / 2"}
          close={() => go(0)}
          back={step === 2 ? () => go(1) : undefined}
          foot={(exit) => (
            <>
              <button className="btn" onClick={exit}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={!name.trim() || !desc.trim() || duplicate}
                onClick={() => {
                  if (step === 1) go(2);
                  else {
                    set(name);
                    go(0);
                  }
                }}
              >
                {step === 1 ? "下一步" : "保留本页草稿"}
              </button>
              {step === 2 && (
                <button
                  className="btn"
                  disabled={!market.view || market.pending || duplicate}
                  onClick={() => {
                    if (market.view)
                      void market
                        .run({
                          kind: "create",
                          revision: market.view.revision,
                          plugin: {
                            name,
                            version: "1.0.0",
                            description: desc,
                            permissions: needs,
                            instructions,
                          },
                        })
                        .then((ok) => {
                          if (ok) {
                            go(0);
                            set("");
                            write("");
                            type("");
                            describe("");
                            mark([]);
                          }
                        });
                  }}
                >
                  创建到 Orbit
                </button>
              )}
            </>
          )}
        >
          {step === 1 ? (
            <div className="preference-form">
              <label>
                插件名称
                <input
                  className="input"
                  value={name}
                  maxLength={80}
                  onChange={(e) => write(e.target.value)}
                />
              </label>
              <label>
                插件说明
                <textarea
                  className="input"
                  value={desc}
                  maxLength={500}
                  onChange={(e) => type(e.target.value)}
                />
              </label>
              {duplicate && <p role="alert">目录中已存在这个名称。</p>}
            </div>
          ) : (
            <>
              <p>
                {name} · {desc}
              </p>
              {["技能", "MCP 服务器", "钩子"].map((n) => (
                <label className="preference-check" key={n}>
                  <input
                    type="checkbox"
                    checked={needs.includes(n)}
                    onChange={(e) =>
                      mark(
                        e.target.checked
                          ? [...needs, n]
                          : needs.filter((x) => x !== n),
                      )
                    }
                  />
                  {n}
                </label>
              ))}
              <label>
                可选的技能正文
                <textarea
                  className="input"
                  maxLength={16000}
                  value={instructions}
                  onChange={(e) => describe(e.target.value)}
                />
              </label>
              <p>
                创建到 Orbit 后在本机保存 1.0.0 清单，可在下方「Orbit
                市场与安装」查看和复制。所需能力仅作声明，不自动授权或执行代码。
              </p>
              {market.error && <p role="alert">{market.error}</p>}
            </>
          )}
        </Sheet>
      )}
    </Group>
  );
}

/** 原有“从 Orbit 移除”只是隐藏本机入口，第三方断开有独立的影响确认。 */
export function ExtensionDrafts({
  kind,
  entries,
  browse,
}: {
  kind: CodexEntry["kind"];
  entries: CodexEntry[];
  browse: boolean;
}) {
  const market = useMarket(kind === "插件" || browse);
  const { change, prefs } = usePreset();
  const apps = entries.filter((e) => e.kind === "应用");
  const [target, ask] = useState<CodexEntry>();
  return (
    <>
      {browse && <InstallPreview market={market} />}
      {kind === "技能" && <SkillLinks />}
      {kind === "插件" && (
        <>
          <ImportedReviews category="插件" market={market.view} />
          <PluginWizard entries={entries} market={market} />
          <Markets entries={entries} market={market} />
        </>
      )}
      {kind === "MCP" && <McpDrafts entries={entries} />}
      {kind === "应用" && (
        <Group
          title="应用连接"
          note="断开 Orbit 会停用此应用并撤销本机工具授权。第三方登录需在相应服务中撤销。"
        >
          {!apps.length && <p>未发现可管理的应用来源。</p>}
          {apps.map((app) => (
            <Option
              key={app.key}
              title={app.name}
              hint={
                app.source +
                (prefs.codexItems?.[app.key] === "off" ? " · Orbit 已停用" : "")
              }
            >
              <button className="btn" onClick={() => ask(app)}>
                断开连接
              </button>
            </Option>
          ))}
          {target && (
            <ScopeCheck
              title="断开应用连接？"
              action="确认断开"
              close={() => ask(undefined)}
              reason="未接入第三方撤销服务。请在对应应用核对授权。"
            >
              {target.name}{" "}
              断开后可能影响会话内的工具和已连接数据。不会清除历史聊天。
              <p>
                仅断开 Orbit
                会撤销会话工具授权并停用此应用，保留入口和第三方登录。如需重新使用，请在应用列表中启用并重新授权。
              </p>
              <button
                className="btn"
                disabled={["removed", "off"].includes(
                  prefs.codexItems?.[target.key] ?? "",
                )}
                onClick={() => {
                  void change({ codexItems: { [target.key]: "off" } });
                  ask(undefined);
                }}
              >
                仅断开 Orbit
              </button>
            </ScopeCheck>
          )}
        </Group>
      )}
    </>
  );
}
