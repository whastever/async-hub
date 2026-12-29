import { useEffect, useState } from "react";
import { codexEnabled, type CodexEntry, type ChatProject } from "../../../../packages/protocol/src";
import { NativeSelect, Option, Toggle } from "./components";
import { Group, ScopeCheck, usePreset } from "./preference-controls";
import { overlaps, type HookReport, type HandlerInfo } from "./hook-report";

type Props = {
  reports: HookReport[];
  prior: HookReport[];
  changed: Map<string, string[]>;
  busy: boolean;
  revision: number;
  refresh: () => void;
};
const kinds = ["独立文件", "插件", "项目配置", "会话或未知", "受管配置"];

/** 用手动指定的来源分组检查已选择的配置，不根据文件名推定项目或信任。 */
export function HookSources({ reports, prior, changed, busy, revision, refresh }: Props) {
  const { prefs } = usePreset();
  const [projects, set] = useState<ChatProject[]>([]),
    [plugins, list] = useState<CodexEntry[]>([]),
    [error, fail] = useState("");
  const [scope, filter] = useState(""),
    [sources, save] = useState<Record<string, string>>({});
  const [enabled, mark] = useState<string[]>([]),
    [confirmed, check] = useState<string[]>([]);
  const [view, open] = useState<{ report: HookReport; handler?: HandlerInfo }>(),
    [review, ask] = useState<string[]>(),
    [second, next] = useState(false);
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "chatList" }).then(
      (r) => {
        if (live) set(r.projects);
      },
      () => {
        if (live) fail("无法读取项目清单。");
      },
    );
    void window.hub.call({ op: "chatCodexDirectory" }).then(
      (r) => {
        if (live) list(r.entries.filter((e) => e.kind === "插件"));
      },
      () => {
        if (live) fail("无法读取插件名称，仍可核对手选文件。");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  /** 配置来源由类别与实际关联标识组成，切换后原核对状态作废。 */
  function origin(r: HookReport) {
    return (
      sources[r.source] ??
      (r.source.toLowerCase().endsWith(" · config.toml") ? "内联定义" : "独立文件")
    );
  }
  /** 更改归属时清除上一归属的开关及核对标记。 */
  function change(r: HookReport, value: string) {
    save({ ...sources, [r.source]: value });
    mark(enabled.filter((s) => s !== r.source));
    check(confirmed.filter((v) => !v.startsWith(r.source + " / ")));
  }
  const visible = reports.filter((r) => !scope || origin(r) === "项目配置:" + scope);
  // 同一插件或项目下的多个来源相邻呈现，不按上传顺序分散显示。
  const groups = new Map<string, HookReport[]>();
  for (const r of visible) {
    const key = origin(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  /** 展示人可读的项目或插件名称，不把不透明 ID 当作来源。 */
  function groupLabel(value: string) {
    if (value.startsWith("插件:"))
      return "插件 · " + (plugins.find((p) => p.key === value.slice(3))?.name ?? "未指定");
    if (value.startsWith("项目配置:"))
      return "项目配置 · " + (projects.find((p) => p.id === value.slice(5))?.name ?? "未指定");
    return value;
  }
  const items = visible
    .filter((r) => !origin(r).startsWith("受管配置"))
    .flatMap((r) => r.handlers.map((h, i) => r.source + " / " + (i + 1) + " · " + h.event));
  /** 批量操作必须经过范围和二次确认，结果也仅作为本页标记。 */
  function start(values: string[]) {
    ask(values);
    next(false);
  }
  return (
    <Group
      title="钩子来源与信任"
      scope="draft"
      note="按你指定的来源核对。只预览开关和信任，不执行处理程序。重载或更换来源后需重新审核。"
    >
      <div className="pref-toolbar">
        <NativeSelect
          aria-label="钩子项目筛选"
          value={scope}
          onChange={(e) => filter(e.target.value)}
        >
          <option value="">全部项目</option>
          {projects.map((p) => (
            <option value={p.id} key={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
        <button className="btn" disabled={busy || !reports.length} onClick={refresh}>
          重新加载配置
        </button>
        <button className="btn" disabled={!items.length} onClick={() => start(items)}>
          全部信任
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      <p role="status">
        {revision
          ? "第 " +
            revision +
            " 次检查 · 文件 " +
            reports.length +
            " 个 · 内容变化 " +
            changed.size +
            " 个"
          : "请选择文件后核对来源。"}
      </p>
      {prior
        .filter((p) => !reports.some((r) => r.source === p.source))
        .map((p) => (
          <p key={p.source}>已移出 · {p.source}</p>
        ))}
      {Array.from(groups, ([group, reportsInGroup]) => (
        <div key={group} className="hook-sources">
          <h4>
            {groupLabel(group)} · {reportsInGroup.length} 个来源
          </h4>
          {reportsInGroup.map((r) => {
            const [kind, id] = origin(r).split(":");
            const plugin = plugins.find((e) => e.key === origin(r).slice(3));
            const locked = kind === "受管配置",
              modified = changed.get(r.source);
            const previous = prior.find((p) => p.source === r.source);
            const state = locked
              ? "受管只读"
              : kind === "项目配置"
                ? "未授权项目 · 仅手选文件"
                : kind === "插件"
                  ? plugin
                    ? plugin.name +
                      " · " +
                      (codexEnabled(plugin, prefs.codexItems) ? "已启用" : "已停用")
                    : "请指定插件"
                  : kind === "会话或未知"
                    ? "来源未核实"
                    : kind;
            return (
              <section key={r.source} aria-label={"审核 " + r.source}>
                <Option
                  title={r.source}
                  hint={
                    state +
                    " · " +
                    (locked
                      ? "受管项始终开启"
                      : enabled.includes(r.source)
                        ? "预览已启用"
                        : "预览已停用")
                  }
                >
                  <NativeSelect
                    aria-label={r.source + " 来源"}
                    value={kind}
                    onChange={(e) => change(r, e.target.value)}
                  >
                    {[...kinds, "内联定义"].map((k) => (
                      <option key={k}>{k}</option>
                    ))}
                  </NativeSelect>
                  <Toggle
                    label={"启停 " + r.source}
                    disabled={locked}
                    on={locked || enabled.includes(r.source)}
                    change={(v) =>
                      mark(v ? [...enabled, r.source] : enabled.filter((s) => s !== r.source))
                    }
                  />
                </Option>
                {kind === "项目配置" && (
                  <NativeSelect
                    aria-label="配置关联项目"
                    value={id ?? ""}
                    onChange={(e) => change(r, kind + ":" + e.target.value)}
                  >
                    <option value="">选择项目</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </NativeSelect>
                )}
                {kind === "插件" && (
                  <NativeSelect
                    aria-label="配置关联插件"
                    value={plugin?.key ?? ""}
                    onChange={(e) => change(r, kind + ":" + e.target.value)}
                  >
                    <option value="">选择插件</option>
                    {plugins.map((e) => (
                      <option key={e.key} value={e.key}>
                        {e.name}
                      </option>
                    ))}
                  </NativeSelect>
                )}
                <button className="link" onClick={() => open({ report: r })}>
                  打开配置文件摘要
                </button>
                {overlaps(reports, r) && (
                  <p>内联配置与独立文件含相同事件，可能重复。实际生效来源待核对。</p>
                )}
                {modified && (
                  <p role="alert">
                    内容已变更，需重新审核。处理程序 {previous?.handlers.length} →{" "}
                    {r.handlers.length}，问题 {previous?.issues.length} → {r.issues.length}。
                  </p>
                )}
                {modified?.map((label, i) => (
                  <p className="preference-hint" key={i}>
                    {label}
                  </p>
                ))}
                {r.handlers.map((h, i) => {
                  const key = r.source + " / " + (i + 1) + " · " + h.event;
                  const done = confirmed.includes(key);
                  return (
                    <Option
                      key={key}
                      title={h.event + " · " + h.handler}
                      hint={done ? "本页已核对，未实际授信" : locked ? "受管限制" : "需审核"}
                    >
                      <button
                        className="link"
                        aria-label={"打开配置文件 " + r.source + " " + (i + 1)}
                        onClick={() => open({ report: r, handler: h })}
                      >
                        打开配置文件
                      </button>
                      <button
                        className="btn"
                        disabled={locked}
                        onClick={() =>
                          done ? check(confirmed.filter((v) => v !== key)) : start([key])
                        }
                      >
                        {done ? "撤销信任预览" : modified ? "重新审核" : "新增审核"}
                      </button>
                    </Option>
                  );
                })}
              </section>
            );
          })}
        </div>
      ))}
      {view && (
        <ScopeCheck
          title={view.handler ? "配置文件 · 处理程序" : "配置文件摘要"}
          close={() => open(undefined)}
        >
          <p>{view.report.source} · 只读 · 已隐藏命令、提示词和原始值</p>
          {view.handler ? (
            <>
              <p>{view.handler.location}</p>
              <pre className="preference-review">{view.handler.masked}</pre>
              <p>仅展示所选声明的结构，不会打开外部编辑器。</p>
            </>
          ) : (
            view.report.handlers.map((h, i) => (
              <p key={i}>
                {h.event} · {h.handler} · {h.timeout}
              </p>
            ))
          )}
          {view.report.issues.map((v, i) => (
            <p key={i}>{v}</p>
          ))}
        </ScopeCheck>
      )}
      {review && (
        <ScopeCheck
          title={second ? "确认信任预览？" : "审核处理程序"}
          close={() => ask(undefined)}
          action={second ? "仅标记本页" : "继续核对"}
          confirm={() => {
            if (!second) next(true);
            else {
              check([...new Set([...confirmed, ...review])]);
              ask(undefined);
            }
          }}
        >
          <p>共 {review.length} 条 · 受管来源不参与。不会执行或写入授权。</p>
          {review.map((s) => (
            <p key={s}>{s}</p>
          ))}
        </ScopeCheck>
      )}
    </Group>
  );
}
