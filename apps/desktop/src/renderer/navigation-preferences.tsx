import { useEffect, useState } from "react";
import type {
  FolderProject,
  CodeLanguage,
  NavigationAction,
  NavigationResponse,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option, Sheet, Toggle } from "./components";
import { Flag, Group, ScopeCheck, usePreset } from "./preference-controls";

const languages = [
  ["JavaScript", "需 JavaScript 语言服务及项目配置"],
  ["TypeScript", "需 TypeScript 语言服务及项目配置"],
  ["Java", "需兼容的 Java 运行时"],
  ["Kotlin", "需 JVM 与 Kotlin 语言服务"],
  ["Python", "需项目解释器与分析服务"],
  ["Rust", "需 Rust 工具链与语言服务"],
  ["Swift", "受平台及 Swift 工具链限制"],
  ["LaTeX", "需文档语言服务"],
] as const;

/** 使用当前项目绑定，启用语言与读取项目分开授权，离开结果页即清除片段。 */
export function CodeNavigation() {
  const { flag } = usePreset();
  const [rows, set] = useState<FolderProject[]>(),
    [project, select] = useState(""),
    [error, fail] = useState(false),
    [revision, reload] = useState(0);
  const [target, write] = useState(""),
    [operation, go] = useState(""),
    [folderId, focus] = useState("");
  const [language, view] = useState<CodeLanguage | "">(""),
    [remove, ask] = useState(false);
  const [data, update] = useState<NavigationResponse>(),
    [busy, wait] = useState(false),
    [note, say] = useState("");
  const [line, locate] = useState<number>();
  const [planned, plan] = useState<CodeLanguage[]>([]);
  const [stdio, setStdio] = useState(false);
  const on = flag("navigation");
  useEffect(() => {
    if (!on) {
      update(undefined);
      go("");
      view("");
      plan([]);
      return;
    }
    let live = true;
    set(undefined);
    fail(false);
    void Promise.all([
      window.hub.call({ op: "chatFolders" }),
      window.hub.call({ op: "codeNavigation", action: { kind: "list" } }),
    ]).then(
      ([v, s]) => {
        if (live) {
          set(v);
          update(s);
        }
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
    };
  }, [on, revision]);
  const current = rows?.find((p) => p.id === project) ?? rows?.[0];
  const folder =
    current?.folders.find((f) => f.id === folderId) ??
    current?.folders.find((f) => f.available) ??
    current?.folders[0];
  const available = folder?.available;
  const service = data?.services.find((s) => s.language === language);
  const hit = line === undefined ? undefined : data?.hits?.[line];
  const server = service?.servers?.find(
    (b) => b.project === current?.id && b.folder === folder?.id,
  );
  const bound = !!service?.projects.some((p) => p.id === current?.id);
  const hitServer = data?.services
    .find((s) => s.language === hit?.language)
    ?.servers?.find(
      (b) => b.project === current?.id && b.folder === folder?.id,
    );
  /** 项目切换清除旧结果。失败保留服务列表，便于核对未安装及无法读取的范围。 */
  async function run(action: NavigationAction) {
    wait(true);
    say("");
    if (action.kind !== "resolveSymbol") {
      locate(undefined);
      update((prev) => (prev ? { services: prev.services } : undefined));
    }
    try {
      const result = await window.hub.call({ op: "codeNavigation", action });
      update(result);
      if (
        action.kind === "install" &&
        current &&
        planned.includes(action.language)
      ) {
        const enabled = await window.hub.call({
          op: "codeNavigation",
          action: {
            kind: "enable",
            language: action.language,
            project: current.id,
            enabled: true,
          },
        });
        update(enabled);
        plan((prev) => prev.filter((v) => v !== action.language));
      }
      if (
        (action.kind === "query" || action.kind === "resolveSymbol") &&
        result.hits?.length
      )
        locate(0);
      if (action.kind === "bindServer" || action.kind === "probeServer")
        say("已连接并核对服务器能力。进程已退出，每次查找需要重新确认。");
      if (action.kind === "unbindServer")
        say("已解除当前目录的绑定，系统程序保留。");
      if (action.kind === "remove")
        say("已移除本机词法服务，各项目已停用该语言。");
    } catch (e) {
      say((e as Error).message);
      if (action.kind === "probeServer" || action.kind === "bindServer")
        void window.hub
          .call({ op: "codeNavigation", action: { kind: "list" } })
          .then(update, () => {});
    } finally {
      wait(false);
    }
  }
  /** 仅在有处理该项目的已安装服务时尝试查询，否则不申请目录权限。 */
  function query(name: string) {
    if (!current || !folder) return;
    say("");
    go(name);
    if (
      data?.services.some(
        (s) =>
          s.status === "已安装" && s.projects.some((p) => p.id === current.id),
      )
    )
      void run({
        kind: "query",
        project: current.id,
        folder: folder.id,
        symbol: target.trim(),
        definition: name === "跳至定义",
      });
    else
      say(
        "未连接对应的项目语言服务，请安装并在所选项目中启用。没有读取源代码。",
      );
  }
  const valid = /^[\p{L}_$][\p{L}\p{N}_$]{0,159}$/u.test(target.trim());
  return (
    <>
      <Group
        title="代码导航"
        scope="local"
        note="启用后可为每个项目安装并开启本机词法导航。每次查找须确认读取目录，关闭后停止进行中的查询。"
      >
        <Flag id="navigation" title="启用代码导航" />
        {on && (
          <>
            <Option
              title="导航项目"
              hint={
                error
                  ? "清单载入失败"
                  : !rows
                    ? "读取中…"
                    : !current
                      ? "没有项目"
                      : !available
                        ? "未关联可用目录或目录已失效"
                        : "已关联目录，读取仍需授权"
              }
            >
              <NativeSelect
                aria-label="导航项目"
                value={current?.id ?? ""}
                disabled={busy || !rows?.length}
                onChange={(e) => {
                  select(e.target.value);
                  focus("");
                  plan([]);
                  write("");
                  say("");
                }}
              >
                {rows?.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </NativeSelect>
              <button className="link" onClick={() => reload(revision + 1)}>
                刷新项目
              </button>
            </Option>
            {current && !!current.folders.length && (
              <Option title="项目目录" hint={folder?.path}>
                <NativeSelect
                  aria-label="导航目录"
                  value={folder?.id ?? ""}
                  disabled={busy}
                  onChange={(e) => focus(e.target.value)}
                >
                  {current.folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                      {f.available ? "" : " · 不可用"}
                    </option>
                  ))}
                </NativeSelect>
              </Option>
            )}
            {!!note && !operation && !language && <p role="status">{note}</p>}
            <div className="pref-toolbar">
              <input
                className="input"
                aria-label="导航符号"
                placeholder="输入符号名称"
                value={target}
                maxLength={160}
                onChange={(e) => write(e.target.value)}
              />
              {["跳至定义", "查看引用"].map((name) => (
                <button
                  key={name}
                  className="btn"
                  disabled={busy || !valid || !available}
                  onClick={() => query(name)}
                >
                  {name}
                </button>
              ))}
            </div>
            {target && !valid && <p role="alert">请输入符号名，不接受路径。</p>}
          </>
        )}
      </Group>
      {on && (
        <Group
          title="语言和已安装的服务器"
          scope="local"
          note="先用本机词法规则查找候选。可在服务器详情中为所选项目目录连接已安装的 LSP，再从具体位置查看定义或引用。"
        >
          {languages.map(([name]) => {
            const s = data?.services.find((v) => v.language === name);
            const installed = s?.status === "已安装" || s?.status === "运行中";
            return (
              <Option
                key={name}
                title={name}
                hint={
                  "Orbit 词法服务 · " +
                  (s?.status ?? "加载中") +
                  (planned.includes(name) ? " · 需在详情安装后才启用" : "")
                }
              >
                <button
                  className="link"
                  aria-label={name + " 服务器详情"}
                  onClick={() => {
                    say("");
                    setStdio(
                      name === "TypeScript" ||
                        name === "JavaScript" ||
                        name === "Python",
                    );
                    view(name);
                  }}
                >
                  服务器详情
                </button>
                <Toggle
                  label={(installed ? "启用" : "预览") + name + "导航"}
                  disabled={busy || !s || !current}
                  on={
                    installed
                      ? !!s?.projects.some((p) => p.id === current?.id)
                      : planned.includes(name)
                  }
                  change={(v) => {
                    if (!installed)
                      return plan(
                        v
                          ? [...planned, name]
                          : planned.filter((n) => n !== name),
                      );
                    if (current)
                      void run({
                        kind: "enable",
                        project: current.id,
                        language: name,
                        enabled: v,
                      });
                  }}
                />
              </Option>
            );
          })}
        </Group>
      )}
      {on && operation && (
        <Sheet
          center
          title={operation}
          close={() => {
            if (!busy) {
              go("");
              say("");
              update((prev) =>
                prev ? { services: prev.services } : undefined,
              );
            }
          }}
          back={() => {
            if (!busy) {
              go("");
              say("");
              update((prev) =>
                prev ? { services: prev.services } : undefined,
              );
            }
          }}
          foot={
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                go("");
                say("");
                update((prev) =>
                  prev ? { services: prev.services } : undefined,
                );
              }}
            >
              返回代码导航
            </button>
          }
        >
          <p>
            {current?.name} · {target}
          </p>
          <p role="status">{busy ? "查询中…" : note || data?.report}</p>
          {data?.hits && <p>匹配 {data.hits.length} 个候选</p>}
          {hit && (
            <div>
              <strong>
                {hit.path} · 第 {hit.line} 行，第 {hit.column} 列
              </strong>
              <pre className="pref-text">{hit.snippet}</pre>
              {current && folder && hitServer?.state === "可用" && (
                <div className="pref-toolbar">
                  {[true, false].map((definition) => (
                    <button
                      key={String(definition)}
                      className="btn"
                      disabled={
                        busy ||
                        !(definition
                          ? hitServer.definitions
                          : hitServer.references)
                      }
                      onClick={() => {
                        go(definition ? "LSP · 定义" : "LSP · 引用");
                        void run({
                          kind: "resolveSymbol",
                          language: hit.language,
                          project: current.id,
                          folder: folder.id,
                          symbol: target.trim(),
                          definition,
                          path: hit.path,
                          line: hit.line,
                          column: hit.column,
                        });
                      }}
                    >
                      {definition ? "从此处跳至定义" : "从此处查看引用"}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {data?.hits?.map((v, i) => (
            <p key={i}>
              <button
                className="link"
                aria-pressed={line === i}
                onClick={() => locate(i)}
              >
                {v.language} · {v.path}:{v.line}:{v.column}
              </button>
            </p>
          ))}
        </Sheet>
      )}
      {on && language && (
        <Sheet
          center
          title={language + " 服务器详情"}
          close={() => {
            if (!busy) view("");
          }}
        >
          <p>
            {language} · {service?.status}。外部语义服务
            {languages.find(([l]) => l === language)?.[1]}
            。未绑定外部服务器时使用本机词法匹配。
          </p>
          <Option title="运行时与版本">
            {service?.location ? service.runtime : "未知 · 未连接"}
          </Option>
          <Option title="安装位置">
            {service?.location || "未安装或加载失败，无法定位"}
          </Option>
          <p>
            关联项目 · {service?.projects.map((p) => p.name).join("、") || "无"}
          </p>
          {note && <p role="status">{note}</p>}
          {service?.status === "未安装" && (
            <button
              className="btn"
              disabled={busy}
              onClick={() => void run({ kind: "install", language })}
            >
              {planned.includes(language)
                ? "安装并对所选项目启用"
                : "安装本机词法服务"}
            </button>
          )}
          <Option title="所选项目">{current?.name ?? "无"}</Option>
          <Group
            title="本机语言服务器"
            scope="local"
            note={
              service?.externalSupported
                ? "选择已安装的独立 LSP 程序或 env node 入口。只连接标准输入输出，禁网、只读、限时 15 秒。每次查询会确认发送给该程序的代码范围，无需上传或下载。"
                : "此平台暂不支持隔离运行外部程序，可使用内置词法服务。"
            }
          >
            <p>{folder?.path ?? "请先绑定项目目录"}</p>
            {server && (
              <>
                <Option title="程序位置" hint={server.executable}>
                  {server.stdio ? "--stdio" : "无参数"}
                </Option>
                <Option
                  title="上次连接"
                  hint={new Date(server.checked).toLocaleString()}
                >
                  {server.name} · {server.version} · {server.state}
                </Option>
                <p>
                  定义 · {server.definitions ? "支持" : "不支持"}　引用 ·{" "}
                  {server.references ? "支持" : "不支持"}
                </p>
              </>
            )}
            {current && folder && (
              <>
                {service?.externalSupported && (
                  <>
                    {!bound && <p>先安装本机词法服务并对该项目启用导航。</p>}
                    <Option
                      title="启动参数"
                      hint="仅选择要求 --stdio 的程序时开启。"
                    >
                      <Toggle
                        label="使用 --stdio 启动"
                        on={stdio}
                        disabled={busy}
                        change={setStdio}
                      />
                    </Option>
                    <button
                      className="btn"
                      disabled={!bound || busy || !available}
                      onClick={() =>
                        void run({
                          kind: "bindServer",
                          language,
                          project: current.id,
                          folder: folder.id,
                          stdio,
                        })
                      }
                    >
                      {server ? "更换程序并检测" : "选择程序并检测"}
                    </button>
                  </>
                )}
                {server && (
                  <>
                    <button
                      className="btn"
                      disabled={
                        !service?.externalSupported ||
                        !available ||
                        !bound ||
                        busy
                      }
                      onClick={() =>
                        void run({
                          kind: "probeServer",
                          language,
                          project: current.id,
                          folder: folder.id,
                        })
                      }
                    >
                      重新检测服务器
                    </button>
                    <button
                      className="link"
                      disabled={busy}
                      onClick={() =>
                        void run({
                          kind: "unbindServer",
                          language,
                          project: current.id,
                          folder: folder.id,
                        })
                      }
                    >
                      解除绑定
                    </button>
                  </>
                )}
              </>
            )}
          </Group>
          <button
            className="btn preference-danger"
            disabled={busy}
            onClick={() => ask(true)}
          >
            删除服务器
          </button>
          {remove && (
            <ScopeCheck
              title="删除语言服务器？"
              action="确认删除"
              close={() => ask(false)}
              reason={
                service?.status === "已安装"
                  ? "确认后将停用全部关联项目的该项导航，可重新安装。"
                  : "服务未安装、正在运行或加载失败，暂不可删除。"
              }
              confirm={
                !busy && service?.status === "已安装"
                  ? () => {
                      ask(false);
                      void run({ kind: "remove", language });
                    }
                  : undefined
              }
            >
              {language} · 可能影响 {current?.name ?? "相关项目"}{" "}
              的定义和引用查询。实际关联项目 ·{" "}
              {service?.projects.map((p) => p.name).join("、") || "无"}。
            </ScopeCheck>
          )}
        </Sheet>
      )}
    </>
  );
}
