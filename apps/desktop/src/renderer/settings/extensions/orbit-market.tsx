import { useEffect, useState, useRef } from "react";
import {
  marketURL,
  newerPlugin,
  type MarketCommand,
  type MarketView,
  type PluginManifest,
  type FlowSkill,
} from "@orbit/protocol";
import { Option } from "../../shared/components";
import { Group, ScopeCheck } from "../preference-controls";
import { emptySkill, SkillEditor } from "../../flow/flow-skills";

/** 只在插件设置打开时读取本机记录，绝不在渲染或挂载期间访问远端仓库。 */
export function useMarket(enabled: boolean) {
  const [view, set] = useState<MarketView>(),
    [pending, wait] = useState(false),
    [error, fail] = useState("");
  const token = useRef(0);
  /** 列表更新不能隐式重试用户之前选过的安装或移除。破坏性操作必须沿用当时的版本号。 */
  async function run(action: MarketCommand) {
    const id = ++token.current;
    wait(true);
    fail("");
    try {
      const data = await window.hub.call({ op: "orbitMarket", action });
      if (token.current !== id) return false;
      set(data);
      return true;
    } catch (e) {
      if (token.current === id)
        fail(e instanceof Error ? e.message : "无法访问插件市场");
      return false;
    } finally {
      if (token.current === id) wait(false);
    }
  }
  useEffect(() => {
    if (enabled) void run({ kind: "read" });
    return () => {
      token.current++;
    };
  }, [enabled]);
  return { view, run, error, pending };
}
export type Market = ReturnType<typeof useMarket>;
type Catalog = MarketView["catalogs"][number];
/** 按来源或插件筛选，区分市场记录、本机安装和独立保存的技能副本。 */
export function MarketCatalog({
  market,
  query,
}: {
  market: Market;
  query: string;
}) {
  const { view, run, pending, error } = market;
  const [remove, ask] = useState<Catalog>(),
    [uninstall, toggle] = useState(false);
  const [drop, forget] = useState<PluginManifest>();
  const [next, pick] = useState<{ plugin: PluginManifest; source: Catalog }>();
  const [edit, show] = useState<{
    plugin: PluginManifest;
    book: FlowSkill[];
  }>();
  const [message, tell] = useState("");
  const visible = view?.catalogs.filter((x) =>
    [...Object.values(x.location), ...x.plugins.map((y) => y.name)].some((t) =>
      t.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  const current = view?.installed.find(
    (x) => x.plugin.name === next?.plugin.name,
  )?.plugin;
  const linked = view?.installed.filter((x) => x.source === remove?.id) ?? [];
  /** 用户检查后才把已安装插件的单项文本复制到仅人工可用的技能草稿。 */
  async function copy(plugin: PluginManifest) {
    try {
      const book = await window.hub.call({ op: "flowSkills" });
      show({ book, plugin });
      tell("");
    } catch {
      tell("无法读取本机技能");
    }
  }
  return (
    <Group
      title="Orbit 市场与安装"
      note="市场只读取公开清单。安装在本机保存文本和权限声明，不启用代码、钩子或服务器。技能副本需单独检查和保存。"
    >
      <button
        className="link"
        disabled={pending}
        onClick={() => void run({ kind: "read" })}
      >
        重载本机安装
      </button>
      {pending && <progress aria-label="载入 Orbit 市场" />}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {view && (
        <>
          {!visible?.length && (
            <p>{query ? "没有匹配的已保存市场。" : "没有已保存的市场来源。"}</p>
          )}
          {visible?.map((source) => (
            <details key={source.id}>
              <summary>
                {source.location.name} · {source.plugins.length} 项 ·{" "}
                {
                  source.plugins.filter((p) =>
                    view.installed.some(
                      (x) =>
                        x.source === source.id &&
                        x.plugin.name === p.name &&
                        newerPlugin(p, x.plugin),
                    ),
                  ).length
                }{" "}
                项可升级
              </summary>
              <p>{marketURL(source.location)}</p>
              <p>
                上次读取 · {new Date(source.updated).toLocaleString()} ·{" "}
                {source.summary}
              </p>
              <div className="pref-toolbar">
                <button
                  className="btn"
                  disabled={pending}
                  onClick={() =>
                    void run({
                      kind: "refresh",
                      source: source.id,
                      revision: view.revision,
                    })
                  }
                >
                  更新这份清单
                </button>
                <button
                  className="btn"
                  disabled={pending}
                  onClick={() => {
                    toggle(false);
                    ask(source);
                  }}
                >
                  移除已保存的来源
                </button>
              </div>
              {source.plugins.map((plugin) => {
                const prior = view.installed.find(
                  (x) => x.plugin.name === plugin.name,
                );
                const blocked =
                  prior &&
                  (prior.source !== source.id
                    ? "同名项来自其他来源"
                    : !newerPlugin(plugin, prior.plugin)
                      ? "当前已安装 " + prior.plugin.version
                      : "");
                return (
                  <Option
                    key={plugin.name}
                    title={plugin.name + " · " + plugin.version}
                    hint={plugin.description}
                  >
                    <button
                      className="btn"
                      disabled={!!blocked || pending}
                      onClick={() => pick({ plugin, source })}
                    >
                      {blocked || (prior ? "核对升级" : "核对安装")}
                    </button>
                  </Option>
                );
              })}
            </details>
          ))}
          {view.installed.map(({ plugin, origin }) => (
            <details key={plugin.name}>
              <summary>
                {plugin.name} · 已安装 {plugin.version}
              </summary>
              <p>来源 · {origin}</p>
              <p>权限声明 · {plugin.permissions.join("、") || "无"}</p>
              <label>
                插件清单 plugin.json
                <textarea
                  readOnly
                  className="input"
                  rows={8}
                  value={JSON.stringify(plugin, null, 2)}
                />
              </label>
              <div className="pref-toolbar">
                {plugin.instructions && (
                  <button className="btn" onClick={() => void copy(plugin)}>
                    检查并另存技能
                  </button>
                )}
                <button
                  className="btn"
                  disabled={pending}
                  onClick={() => forget(plugin)}
                >
                  卸载本机插件
                </button>
              </div>
            </details>
          ))}
          {drop && (
            <ScopeCheck
              title="卸载本机插件？"
              action="确认卸载"
              close={() => forget(undefined)}
              confirm={
                pending
                  ? undefined
                  : () =>
                      void run({
                        kind: "uninstall",
                        revision: view.revision,
                        name: drop.name,
                      }).then((ok) => {
                        if (ok) forget(undefined);
                      })
              }
            >
              <p>
                {drop.name} · {drop.version} ·
                仅卸载这个本机插件，保留单独保存的技能和历史版本。
              </p>
              {error && <p role="alert">{error}</p>}
            </ScopeCheck>
          )}
          {remove && (
            <ScopeCheck
              title="移除已保存的市场？"
              action="确认移除来源"
              close={() => ask(undefined)}
              confirm={
                pending
                  ? undefined
                  : () =>
                      void run({
                        kind: "remove",
                        revision: view.revision,
                        source: remove.id,
                        uninstall,
                      }).then((ok) => {
                        if (ok) ask(undefined);
                      })
              }
            >
              <p>{marketURL(remove.location)}</p>
              <label className="preference-check">
                <input
                  type="checkbox"
                  checked={uninstall}
                  onChange={(e) => toggle(e.target.checked)}
                />
                同时卸载关联插件
              </label>
              <p>
                {uninstall ? "卸载" : "保留"} {linked.length} 项 ·{" "}
                {linked.map((x) => x.plugin.name).join("、") || "无关联项"}
                。已另存的技能不受影响。
              </p>
              {error && <p role="alert">{error}</p>}
            </ScopeCheck>
          )}
          {next && (
            <ScopeCheck
              title={(current ? "升级" : "安装") + " Orbit 插件？"}
              action={current ? "确认升级插件" : "确认安装插件"}
              close={() => pick(undefined)}
              confirm={
                pending
                  ? undefined
                  : () =>
                      void run({
                        kind: "install",
                        revision: view.revision,
                        name: next.plugin.name,
                        source: next.source.id,
                      }).then((ok) => {
                        if (ok) pick(undefined);
                      })
              }
            >
              <p>{marketURL(next.source.location)}</p>
              <p>
                {next.plugin.name} · {current?.version || "未安装"} →{" "}
                {next.plugin.version}
              </p>
              <p>{next.plugin.description}</p>
              <p>
                新增权限声明 ·{" "}
                {next.plugin.permissions
                  .filter((x) => !current?.permissions.includes(x))
                  .join("、") || "无"}
              </p>
              <p>
                移除权限声明 ·{" "}
                {current?.permissions
                  .filter((x) => !next.plugin.permissions.includes(x))
                  .join("、") || "无"}
              </p>
              <p>{next.plugin.instructions}</p>
              <p>
                仅保存文本，不授予权限或运行代码。升级会替换旧清单，不更新另存的技能。
              </p>
              {error && <p role="alert">{error}</p>}
            </ScopeCheck>
          )}
          {edit && (
            <SkillEditor
              book={edit.book}
              initial={{
                ...emptySkill(),
                name: edit.plugin.name,
                description: edit.plugin.description,
                instructions: edit.plugin.instructions ?? "",
              }}
              saved={() => tell("已另存本机技能，可在「技能」分类管理。")}
              close={() => show(undefined)}
            />
          )}
        </>
      )}
    </Group>
  );
}
