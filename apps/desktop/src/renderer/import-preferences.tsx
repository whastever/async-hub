import { useEffect, useState } from "react";
import type {
  ChatRequest,
  ImportKind,
  ImportState,
  ImportProfile,
  ChatProject,
} from "../../../../packages/protocol/src";
type ImportAction = Extract<ChatRequest, { op: "dataImport" }>["action"];
import { NativeSelect, Option, Toggle } from "./components";
import { ImportDestination } from "./import-destinations";
import { ImportProfiles } from "./import-profiles";
import { Group, Pick, ScopeCheck, usePreset } from "./preference-controls";

// 仅依据文件名识别候选。文件内容兼容性仍需由各导入器校验。
const kinds = [
  [
    "聊天",
    /^(?:chats?|conversations?|history|rollout[-_].+)\.(?:jsonl?|html)$/i,
    "本机历史 · 不继承执行权限",
  ],
  ["指令", /^(?:agents|claude|gemini|instructions)\.md$/i, "使用上方指令导入"],
  [
    "设置",
    /^(settings|preferences|config)\.(json|toml)$/i,
    "语言、外观待匹配 · 跳过凭据和未知字段",
  ],
  ["技能", /^skill\.md$/i, "使用上方技能导入"],
  [
    "插件",
    /^(?:plugin|plugins|marketplace|installed_plugins)\.json$/i,
    "版本未核对 · 不自动安装或启用",
  ],
  [
    "MCP 服务器",
    /^\.?(?:mcp|mcp_servers|mcp-servers)\.(json|toml)$/i,
    "只核对服务器定义 · 需重新认证",
  ],
  ["智能体", /^agents?\.(?:json|toml|yaml)$/i, "角色草稿 · 模型与工具未绑定"],
  ["钩子", /^hooks?\.(?:json|toml)$/i, "定义待审核 · 不继承信任"],
  ["命令", /^commands?\.(?:json|md|toml)$/i, "可转换为技能的候选 · 不执行"],
  ["记忆", /^memory\.(?:md|json)$/i, "本机记忆草稿 · 需单独确认作用域"],
] as const;
type Candidate = {
  file: File;
  source: string;
  name: string;
  category: string;
  issue: string;
};
type Selected = Record<string, boolean>;

/** 用顶层配置目录区分来源。文件匹配不打开历史、令牌或插件代码。 */
function classify(file: File): Candidate {
  const name = file.webkitRelativePath || file.name;
  const parts = name.split("/");
  const source =
    parts.length > 1
      ? parts
          .slice(0, parts.length > 2 && !/^\./.test(parts[0]) ? 2 : 1)
          .join(" / ")
      : "手选文件";
  const category = /\/commands\/[^/]+\.(md|toml)$/i.test(name)
    ? "命令"
    : /\/agents\/[^/]+\.md$/i.test(name)
      ? "智能体"
      : (kinds.find(([, pattern]) => pattern.test(file.name))?.[0] ?? "");
  const issue = !category ? "无法识别或不支持" : !file.size ? "文件为空" : "";
  return { file, source, name, category, issue };
}

/** 在来源、类别和失败项之内复核候选，禁止把扫描预览当成导入或同步成功。 */
export function ImportPreferences() {
  const { flag, choice, save } = usePreset();
  const [state, update] = useState<ImportState>(),
    [profile, selectProfile] = useState<ImportProfile>(),
    [projects, setProjects] = useState<ChatProject[]>([]);
  const [ack, check] = useState(false),
    [project, assign] = useState("");
  const [reports, results] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void Promise.all([
      window.hub.call({ op: "dataImport", action: { kind: "read" } }),
      window.hub.call({ op: "chatList" }),
    ]).then(
      ([v, list]) => {
        if (live) {
          update(v);
          if (v.sync?.scope === "custom")
            select(Object.fromEntries(v.sync.categories.map((k) => [k, true])));
          setProjects(list.projects);
        }
      },
      () => {
        if (live) fail("无法读取已导入记录，请重试");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const [items, set] = useState<Candidate[]>(),
    [selected, choose] = useState(""),
    [checks, mark] = useState<Selected>({});
  const [sync, select] = useState<Selected>({}),
    [confirm, ask] = useState(false),
    [error, fail] = useState("");
  const [retry, review] = useState<Set<Candidate>>(new Set()),
    [busy, wait] = useState(false);
  const [retryOnly, restrict] = useState<Set<File>>();
  const sources = [...new Set(items?.map((c) => c.source))];
  const current = items?.filter((c) => c.source === selected) ?? [];
  const failures = current.filter((c) => c.issue);
  const valid = current.filter(
    (c) => !c.issue && (!retryOnly || retryOnly.has(c.file)),
  );
  const picked = valid.filter((c) => checks[c.category]);
  const custom = choice("syncScope") === "自定义";
  const scope = custom ? "custom" : choice("syncScope") === "仅聊天" ? "chat" : "all";
  const included = kinds
    .map(([k]) => k)
    .filter((k) =>
      custom ? sync[k] : choice("syncScope") !== "仅聊天" || k === "聊天",
    );
  /** 仅在确认后读取勾选文件，失败项可重新选择，不回放整批。 */
  async function apply() {
    wait(true);
    const log: string[] = [];
    const errors = new Map<Candidate, string>();
    for (const candidate of picked) {
      try {
        if (candidate.file.size > 4194304) throw Error("文件超过 4 MiB");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
          await candidate.file.arrayBuffer(),
        );
        const data = await window.hub.call({
          op: "dataImport",
          action: {
            kind: "file",
            source: selected,
            name: candidate.file.name,
            category: candidate.category as ImportKind,
            text,
            project: project || undefined,
          },
        });
        log.push(...data.reports.map((line) => candidate.name + " · " + line));
        update(data);
      } catch (e) {
        const why =
          e instanceof TypeError
            ? "请使用 UTF-8 编码"
            : e instanceof DOMException && e.name === "NotAllowedError"
              ? "没有读取权限"
              : e instanceof DOMException
                ? "读取失败或文件已变化"
                : (e as Error).message;
        errors.set(candidate, why);
        log.push(candidate.name + " · " + why);
      }
    }
    set(
      items?.map((c) => (errors.has(c) ? { ...c, issue: errors.get(c)! } : c)),
    );
    restrict(undefined);
    mark({});
    results(log);
    wait(false);
    ask(false);
  }
  /** 处理已导入候选或另行授权后台同步，失败时保留已知状态并展示原因。 */
  async function command(action: ImportAction) {
    wait(true);
    fail("");
    try {
      const data = await window.hub.call({ op: "dataImport", action });
      update(data);
      if (action.kind === "stop") await save("sync", false);
      if (action.kind === "accept" && data.reports.length) results(data.reports);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  /** 切换来源后清空关联的选择，包括尚未确认的重试。 */
  function reset(source: string) {
    restrict(undefined);
    choose(source);
    assign("");
    check(false);
    results([]);
    mark({});
    select({});
    ask(false);
    review(new Set());
    fail("");
  }
  /** 主动选择一个目录或一批导出文件。大型目录拒绝截断以免误判数量。 */
  function scan(files: FileList | null) {
    if (!files?.length) return;
    if (files.length > 5000) {
      reset("");
      set([]);
      fail("文件超过 5,000 个，请选择范围更小的来源。");
      return;
    }
    const rows = Array.from(files, classify);
    set(rows);
    reset(rows[0].source);
  }
  /** 只重新检查已选择的失败文件是否可读，不接触其他候选。 */
  async function recheck() {
    wait(true);
    const next = await Promise.all(
      (items ?? []).map(async (c) => {
        if (!retry.has(c)) return c;
        try {
          await c.file.slice(0, 0).arrayBuffer();
          return classify(c.file);
        } catch {
          return { ...c, issue: "无读取权限或文件已移动" };
        }
      }),
    );
    set(next);
    const requested = new Set([...retry].map((c) => c.file));
    // 重试只展示失败项。即使仍无法读取也不能重新勾选其他成功项。
    restrict(requested);
    mark({});
    ask(false);
    check(false);
    review(new Set());
    wait(false);
    fail(
      "已重新检查 " +
        retry.size +
        " 个失败项。仍不支持或已变更的文件请重新选择。",
    );
  }
  return (
    <>
      <ImportProfiles
        profile={profile} select={selectProfile} busy={busy}
        wait={wait} update={update}
      />
      <Group
        title="从其他 AI 应用导入"
        note="手选文件或文件夹按显示的来源去重，每份不超过 4 MiB。这里不能确认系统目录身份，若计划持续同步，请使用上方「识别应用和档案」。确认后才读取正文。"
      >
        <div className="preference-actions">
          {["扫描兼容来源", "选择导出文件"].map((label, i) => (
            <label className="btn pref-file" key={label}>
              {label}
              <input
                aria-label={label}
                type="file"
                disabled={busy}
                multiple
                {...(i ? {} : { webkitdirectory: "" })}
                onChange={(e) => {
                  scan(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
          ))}
          {items && (
            <button
              className="link"
              disabled={busy}
              onClick={() => {
                reset("");
                set(undefined);
              }}
            >
              清空扫描
            </button>
          )}
        </div>
        {items && (
          <Option
            title="来源应用与配置"
            hint={
              "共 " +
              sources.length +
              " 个来源 · " +
              valid.length +
              " 个候选文件"
            }
          >
            <NativeSelect
              aria-label="导入来源"
              value={selected}
              disabled={!sources.length || busy}
              onChange={(e) => reset(e.target.value)}
            >
              {sources.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </NativeSelect>
          </Option>
        )}
        {items && !valid.length && (
          <p role="status">未发现兼容来源，请更换目录或检查文件。</p>
        )}
        {error && <p role="status">{error}</p>}
        {retryOnly && (
          <button
            className="link"
            disabled={busy}
            onClick={() => reset(selected)}
          >
            仅显示重试项，返回全部候选
          </button>
        )}
        {kinds.map(([kind, , hint]) => {
          const rows = valid.filter((c) => c.category === kind);
          return (
            <div key={kind}>
              <label className="preference-check">
                <input
                  type="checkbox"
                  aria-label={"导入" + kind}
                  disabled={busy || !rows.length}
                  checked={!!checks[kind] && !!rows.length}
                  onChange={(e) =>
                    mark({ ...checks, [kind]: e.target.checked })
                  }
                />
                <span>
                  {kind} · {rows.length}
                  <br />
                  <span className="preference-hint">{hint}</span>
                </span>
              </label>
              {checks[kind] &&
                rows.map((r, i) => (
                  <div className="preference-hint" key={i}>
                    {r.name} · {r.file.size} B
                  </div>
                ))}
            </div>
          );
        })}
        <button
          className="btn"
          disabled={busy || !picked.length}
          onClick={() => {
            check(false);
            ask(true);
          }}
        >
          预览所选内容
        </button>
        {confirm && (
          <ScopeCheck
            title="导入范围"
            close={() => {
              if (!busy) ask(false);
            }}
            reason="任何指令与脚本都不会随导入自动执行。恢复聊天后若选择发送可能会附带历史。"
            confirm={ack && !busy ? () => void apply() : undefined}
            action="导入到本机"
          >
            <p>
              {selected} → Orbit · {picked.length} 个文件
            </p>
            {picked.map((c, i) => (
              <p key={i}>
                {c.category} · {c.name}
              </p>
            ))}
            {checks["聊天"] && (
              <NativeSelect
                aria-label="历史目标项目"
                value={project}
                onChange={(e) => {
                  assign(e.target.value);
                  check(false);
                }}
                disabled={busy}
              >
                <option value="">独立归档聊天</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </NativeSelect>
            )}
            <label className="preference-check">
              <input
                type="checkbox"
                disabled={busy}
                checked={ack}
                onChange={(e) => check(e.target.checked)}
              />
              已核对文件及目标，允许读取并保存本机副本
            </label>
          </ScopeCheck>
        )}
        {reports.map((line, i) => (
          <p key={i} role="status">
            {line}
          </p>
        ))}
        {!!failures.length && (
          <details>
            <summary>扫描失败与跳过 · {failures.length}</summary>
            {failures.map((c, i) => (
              <label key={i} className="preference-check">
                <input
                  type="checkbox"
                  checked={retry.has(c)}
                  disabled={busy}
                  onChange={(e) => {
                    const values = new Set(retry);
                    if (e.target.checked) values.add(c);
                    else values.delete(c);
                    review(values);
                  }}
                />
                {c.name} · {c.issue}
              </label>
            ))}
            <button
              className="btn"
              disabled={!retry.size || busy}
              onClick={() => void recheck()}
            >
              重试所选项
            </button>
          </details>
        )}
      </Group>
      <Group
        title="自动同步"
        note="每 5 分钟单向追加到独立归档和本机候选，不删除或覆盖。只读授权档案与所选类别的标准子目录。修改范围或新增类别需重新授权。"
      >
        <Option
          title="保持导入内容同步"
          hint={(profile?.label || selected || "所选来源") + " → Orbit · 仅打开开关不会读取文件，关闭即停止同步"}
        >
          <Toggle
            label="保持导入内容同步"
            on={flag("sync") || !!state?.sync}
            disabled={busy}
            change={(v) =>
              v ? void save("sync", true) : void command({ kind: "stop" })
            }
          />
        </Option>
        {state?.sync && (
          <div>
            <p>
              {state.sync.source} → Orbit · {state.sync.categories.join("、")}
            </p>
            <p>当前授权 · {state.sync.nested ? "仅此档案及所选类别的标准子目录" : "仅目录第一层"}</p>
            {!!state.sync.pending?.length && (
              <p role="status">未来新增类别尚未授权 · {state.sync.pending.join("、")}</p>
            )}
            <p role="status">
              {state.sync.issue ||
                "上次检查 " + new Date(state.sync.last).toLocaleString()}
            </p>
            <button
              className="btn"
              disabled={busy || !!state.sync.issue}
              onClick={() => void command({ kind: "check" })}
            >
              立即同步
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() => void command({ kind: "stop" })}
            >
              停止同步
            </button>
            {state.sync.reports?.map((line, i) => (
              <p key={i}>{line}</p>
            ))}
          </div>
        )}
        {flag("sync") && (
          <>
            <Pick
              id="syncScope"
              title="同步类别"
              disabled={busy}
              override={{
                value: choice("syncScope"),
                select: async (value) => {
                  // 范围落库后才允许提交授权，避免立即点击时仍使用上个选项。
                  wait(true);
                  try {
                    await save("syncScope", value);
                  } finally {
                    wait(false);
                  }
                },
              }}
              hint={
                custom
                  ? "请至少勾选一类。"
                  : choice("syncScope") === "仅聊天"
                    ? "不包含设置、指令和授权。"
                    : "核对全部及未来新增的类别。新类别需要再次授权。"
              }
            />
            {custom && (
              <>
                {kinds.map(([name]) => (
                  <label key={name} className="preference-check">
                    <input
                      aria-label={"同步" + name}
                      disabled={busy}
                      type="checkbox"
                      checked={!!sync[name]}
                      onChange={(e) =>
                        select({ ...sync, [name]: e.target.checked })
                      }
                    />
                    {name}
                    <small>
                      {(profile?.files ?? valid).filter((c) => c.category === name && !c.issue).length} 个候选
                    </small>
                  </label>
                ))}
                {!Object.values(sync).some(Boolean) && (
                  <p role="alert">未选择任何类别。请选择类别或关闭同步预设。</p>
                )}
              </>
            )}
            {profile && (
              <Option title={"同步档案 · " + profile.application + " / " + profile.label}
                hint="按上面所选类别持续同步，包含该档案内今后新增的同类文件，不限本次手选的文件。">
                <button className="btn" disabled={busy || !included.length}
                  onClick={() => void command({ kind: "sync", categories: included, scope, profile: profile.id })}>
                  授权同步所选档案
                </button>
              </Option>
            )}
            <button
              className="btn"
              disabled={busy || !included.length}
              onClick={() =>
                void command({ kind: "sync", categories: included, scope })
              }
            >
              选择目录并授权同步
            </button>
          </>
        )}
      </Group>
      <Group
        title="已导入的定义和候选"
        note="逐条确认后可预填本机编辑器，或送到插件、钩子设置核对。原定义继续保留，不沿用旧权限。"
      >
        {state?.records.map((r) => (
          <details key={r.id}>
            <summary>
              {r.category} · {r.name}
            </summary>
            <p>
              {r.source} · {r.note}
            </p>
            <pre className="pref-text">{r.detail}</pre>
            <ImportDestination record={r} disabled={busy} update={update} />
            {["指令", "记忆", "设置"].includes(r.category) && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => void command({ kind: "accept", id: r.id })}
              >
                {r.category === "记忆"
                  ? "加入个人记忆候选"
                  : r.category === "设置"
                    ? "补充尚未设置的偏好"
                    : "加入手动引用列表"}
              </button>
            )}
            <details>
              <summary>移除此候选</summary>
              <p>
                删除本机候选及其核对标记，无法撤销。保留去重标识，已另行保存的配置不受影响。
              </p>
              <button
                className="btn"
                disabled={busy}
                onClick={() => void command({ kind: "remove", id: r.id })}
              >
                确认移除
              </button>
            </details>
          </details>
        ))}
        {!state?.records.length && <p>暂无候选。</p>}
      </Group>
    </>
  );
}
