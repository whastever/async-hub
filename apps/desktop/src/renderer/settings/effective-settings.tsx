import { useState, useEffect } from "react";
import { ConfigurationPreferences } from "./configuration-preferences";
import { RefreshCw } from "lucide-react";
import {
  approvalLabels,
  enabledModels,
  modelRoute,
  modelDestination,
  usesModelProxy,
  type ModelProvider,
  type ModelEvidence,
  type ChatReplies,
  type Snapshot,
  type ToolPermissions,
  type CodexEntry,
  type Prefs,
  codexEnabled,
} from "@orbit/protocol";
import { NativeSelect, Option, Badge } from "../shared/components";
import { PageLoading } from "../shared/loading";
import {
  accessMode,
  accessLabels,
  catalogKey,
  conversationDraftKey,
  resolvedChoice,
  suggestedDirect,
} from "../chat/project/chat-access-mode";
import { defaultModel, loadModelProviders, usable } from "./models/model-settings";
import type { ChatSession } from "../chat/chat";
import type { SettingsSection } from "./settings";

const { call } = window.hub;
type Navigate = { openSection: (next: SettingsSection) => void; openChat: (id: string) => void };
type Scope = Navigate & { chatSession: ChatSession; services: { state: Snapshot } };

/** 只读取索引和临时授权。存档的权限快照不能表示现在仍有写权限。 */
export function EffectiveSettings({
  chatSession,
  services: { state },
  openSection,
  openChat,
}: Scope) {
  const [selected, choose] = useState(
    chatSession.active ?? (chatSession.project ? "new:" + chatSession.project : ""),
  );
  const [info, set] = useState<{
    list: ChatReplies["chatList"];
    providers: ModelProvider[];
    folders: ChatReplies["chatFolders"];
    proxy: boolean;
  }>();
  const [rev, reload] = useState(0),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true,
      version = 0;
    /** 通知到达后重新核对当前授权，迟到的读取不能恢复已撤销的权限。 */
    function read() {
      const v = ++version;
      void Promise.all([
        call({ op: "chatList" }),
        loadModelProviders(),
        call({ op: "chatFolders" }),
        call({ op: "chatProxy" }),
      ]).then(
        ([list, providers, folders, proxy]) => {
          if (live && v === version) {
            set({ list, providers, folders, proxy: !!proxy });
            fail("");
          }
        },
        () => {
          if (live && v === version) {
            set(undefined);
            fail("配置读取失败，请刷新");
          }
        },
      );
    }
    read();
    const off = window.hub.listen((e) => {
      if (e.kind === "chat" || e.kind === "online") read();
      if (e.kind === "offline") {
        version++;
        set(undefined);
        fail("引擎离线，权限状态未知");
      }
    });
    return () => {
      live = false;
      off();
    };
  }, [rev]);
  const { list, providers = [], folders = [] } = info ?? {};
  const thread = list?.threads.find((t) => t.id === selected);
  const projectId = selected.startsWith("new:")
    ? selected.slice(4)
    : (thread?.projectId ?? undefined);
  const project = folders.find((p) => p.id === projectId);
  const primary = project?.folders.find((f) => f.id === project.primaryFolderId);
  const key = thread ? conversationDraftKey(thread.id, projectId) : "new:" + (projectId ?? "");
  const draft = chatSession.drafts.get(key);
  const running = !!thread && list?.running.includes(thread.id);
  const useDraft = !!draft?.choice && !running && !thread?.archived;
  const eligible = providers.filter((p) => !projectId || p.allowProjects !== false);
  const saved = useDraft ? draft.choice : (thread?.choice ?? defaultModel(eligible));
  const provider = usable(eligible, saved);
  const catalog =
    provider?.protocol === "codex" && chatSession.catalog?.key === catalogKey(provider)
      ? chatSession.catalog
      : undefined;
  const choice =
    running || thread?.archived
      ? saved
      : resolvedChoice(
          saved,
          catalog?.models.find((m) => m.model === saved?.model),
        );
  const account = state.codexAccounts?.find((a) => a.id === choice?.codexAuthId);
  const local = choice?.protocol === "codex";
  const grant = list?.readAccess?.find((a) => a.id === thread?.id && a.projectId === projectId);
  const prior = thread?.snapshot;
  const plain = thread?.plainChat || chatSession.plainDrafts?.has(key);
  const next = suggestedDirect(
    primary?.id,
    thread,
    choice,
    draft,
    !!grant ||
      !!plain ||
      !provider ||
      running ||
      !!thread?.archived ||
      !!list?.meta.find((m) => m.id === thread?.id)?.queued,
  );
  return (
    <>
      <div className="pref-toolbar">
        <NativeSelect
          aria-label="查看对话配置"
          value={selected}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">新建独立对话</option>
          {folders.map((p) => (
            <option key={p.id} value={"new:" + p.id}>
              {p.name} · 新对话
            </option>
          ))}
          {list?.threads.map((t) => (
            <option key={t.id} value={t.id}>
              {t.archived ? "已归档 · " : ""}
              {t.title}
            </option>
          ))}
        </NativeSelect>
        <button className="btn" onClick={() => reload((n) => n + 1)}>
          <RefreshCw size={14} />
          刷新
        </button>
      </div>
      {error ? (
        <p className="danger">{error}</p>
      ) : !info ? (
        <PageLoading variant="section" label="正在读取会话配置" />
      ) : selected && !thread && !project ? (
        <p>目标已移除，请重新选择。</p>
      ) : (
        <>
          <div className="pref-section">
            <h3>{thread?.title ?? project?.name ?? "新建独立对话"}</h3>
            <p className="note">
              {running
                ? "本轮正在生成"
                : thread?.archived
                  ? "只读归档"
                  : useDraft
                    ? "本窗口草稿选择"
                    : thread
                      ? "会话保存的选择"
                      : "来自新对话默认模型"}{" "}
              · 只展示本机状态，发送前仍会重新校验。
            </p>
            {thread && (
              <button className="link" onClick={() => openChat(thread.id)}>
                打开此对话
              </button>
            )}
          </div>
          <Option
            title="供应商与模型"
            hint={
              choice
                ? choice.model +
                  " · " +
                  choice.protocol +
                  " · 推理 " +
                  (choice.effort === "auto" ? "跟随默认" : choice.effort)
                : "未选择模型"
            }
          >
            {provider?.name ?? (choice ? "原配置不可用" : "未设置")}
            <button className="link" onClick={() => openSection("models")}>
              配置模型
            </button>
          </Option>
          <Option title="接收方" hint={choice ? modelDestination(choice.host) : "未知"}>
            {provider && usesModelProxy(provider, choice?.model) && info.proxy
              ? "使用模型代理"
              : "沿用连接环境"}
          </Option>
          <Option
            title="认证方式"
            hint={
              local
                ? account
                  ? account.name + " · " + account.status
                  : choice.codexAuthId
                    ? "原认证不可用"
                    : "本机默认身份"
                : provider && choice
                  ? modelRoute(provider, choice.model).auth
                  : "未知"
            }
          >
            {local
              ? account?.source === "managed"
                ? "独立登录"
                : account || !choice?.codexAuthId
                  ? "本机关联"
                  : "未知"
              : "模型接口"}
            <button className="link" onClick={() => openSection(local ? "services" : "models")}>
              管理认证
            </button>
          </Option>
          <Option
            title="工作目录"
            hint={grant?.path ?? (next ? primary?.path : "暂无有效的项目目录授权")}
          >
            {grant?.worktree
              ? "独立工作树"
              : grant
                ? "项目目录"
                : next
                  ? primary?.available
                    ? "主目录 · 发送时校验"
                    : "主目录不可用"
                  : "未授权"}
            <button
              className="link"
              onClick={() => openSection(grant?.worktree ? "trees" : "resources")}
            >
              管理目录
            </button>
          </Option>
          <Option
            title="读写范围"
            hint={
              grant
                ? "来自当前会话授权"
                : next
                  ? "来自项目主目录设置，尚未取得本轮授权"
                  : prior
                    ? "历史权限已失效，需重新授权"
                    : "不会自动读取项目目录"
            }
          >
            {grant
              ? accessLabels[accessMode(grant)]
              : next
                ? primary?.available
                  ? "待确认直接开发"
                  : "未授权"
                : thread?.archived
                  ? "归档只读"
                  : "无项目授权"}
          </Option>
          <Option
            title="审批方式"
            hint={
              grant?.direct
                ? "来自当前开发授权"
                : next
                  ? "来自项目草稿或默认值"
                  : "外部工具另按调用权限确认"
            }
          >
            {grant?.direct
              ? approvalLabels[grant.direct]
              : next
                ? approvalLabels[prior?.direct ?? draft?.approval ?? "auto_review"] + " · 预选"
                : "不适用"}
          </Option>
          <Option
            title="插件与工具"
            hint={
              draft?.tool
                ? "草稿选定 " + draft.tool.label + " · " + draft.tool.name
                : "查看各来源限制与会话授权"
            }
          >
            <button className="link" onClick={() => openSection("plugins")}>
              管理权限
            </button>
          </Option>
          <ConfigurationPreferences
            key={selected + "-" + (choice?.codexAuthId ?? "local")}
            accounts={state.codexAccounts}
            id={choice?.codexAuthId}
            project={project?.name}
            base={defaultModel(eligible)?.model}
            model={choice?.model}
            draft={useDraft}
            files={
              grant ? accessLabels[accessMode(grant)] : thread?.archived ? "归档只读" : "无项目授权"
            }
            approval={grant?.direct ? approvalLabels[grant.direct] : undefined}
            current={!!thread}
            provider={!!provider && local}
          />
        </>
      )}
    </>
  );
}

/** 只比较已完成轮次中的证据，不能从名称猜测模型能力或把过去的授权沿用到现在。 */
export function ModelMatrix({ openSection, chatSession, services: { state } }: Scope) {
  const [data, show] = useState<{
    providers: ModelProvider[];
    rows: ModelEvidence[];
    list: ChatReplies["chatList"];
  }>();
  const [error, fail] = useState("");
  const [query, filter] = useState("");
  const [catalogs, save] = useState<Record<string, ChatReplies["chatCodexEfforts"]>>({});
  const [busy, wait] = useState(false);
  useEffect(() => {
    let live = true;
    void Promise.all([
      loadModelProviders(),
      call({ op: "modelEvidence" }),
      call({ op: "chatList" }),
    ]).then(
      ([providers, rows, list]) => {
        if (live) show({ providers, rows, list });
      },
      () => {
        if (live) fail("无法读取模型能力记录");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  /** 只有主动检查才请求本机模型目录，不发送探测提问或业务内容。 */
  async function catalog(id: string) {
    wait(true);
    fail("");
    try {
      const models = await call({ op: "chatCodexEfforts", id });
      save((v) => ({ ...v, [id]: models }));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const thread = data?.list.threads.find((t) => t.id === chatSession.active);
  const projectId = thread ? thread.projectId : chatSession.project;
  const draft = chatSession.drafts.get(
    thread ? conversationDraftKey(thread.id, projectId) : "new:" + (projectId ?? ""),
  );
  const active = thread && data?.list.running.includes(thread.id);
  const draftChoice = !active && !thread?.archived ? draft?.choice : undefined;
  const eligible = data?.providers.filter((p) => !projectId || p.allowProjects !== false) ?? [];
  const choice = draftChoice ?? thread?.choice ?? defaultModel(eligible);
  const selected = usable(eligible, choice);
  const rows =
    data?.providers
      .flatMap((p) => p.models.map((id) => ({ p, id })))
      .filter(({ p, id }) =>
        [p.name, modelRoute(p, id).name, id]
          .join(" ")
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      ) ?? [];
  return (
    <>
      <div className="pref-toolbar">
        <input
          className="input"
          type="search"
          aria-label="搜索模型能力"
          placeholder="供应商或模型名称"
          value={query}
          onChange={(e) => filter(e.target.value)}
        />
        <button className="btn" onClick={() => openSection("models")}>
          管理供应商
        </button>
      </div>
      {data && (
        <Option
          title={
            active ? "当前生成" : draftChoice ? "草稿选择" : thread ? "会话模型" : "新对话默认模型"
          }
          hint={
            choice
              ? (selected?.name ?? "原供应商不可用") +
                " · " +
                choice.model +
                " · " +
                modelDestination(choice.host)
              : "未选择模型"
          }
        >
          <button className="link" onClick={() => openSection("effective")}>
            当前配置
          </button>
        </Option>
      )}
      <p className="note">
        “已验证”表示同一供应商、接口和账号绑定下，已完成的轮次中出现过相应能力。项目列只核对当时授予的工作方式，不证明读写过具体文件。目录声明与历史证据均不保证当前授权或服务状态。
      </p>
      {data?.providers
        .filter((p) => p.protocol === "codex" && p.enabled)
        .map((p) => (
          <button className="btn" key={p.id} onClick={() => void catalog(p.id)} disabled={busy}>
            读取 {p.name} 目录
          </button>
        ))}
      {error && (
        <p className="danger" role="alert">
          {error}
        </p>
      )}
      {!data && !error ? (
        <PageLoading variant="section" label="核对本机使用记录" />
      ) : !rows.length ? (
        <p>没有匹配的模型</p>
      ) : (
        <div className="model-evidence">
          {rows.map(({ p, id }) => {
            const route = modelRoute(p, id);
            const recorded = data?.rows.find(
              (r) =>
                r.provider === p.id &&
                r.model === id &&
                r.account === p.codexAuthId &&
                r.host === p.host &&
                r.protocol === route.protocol,
            );
            const local = p.protocol === "codex";
            const catalog =
              catalogs[p.id] ??
              (local && catalogKey(p) === chatSession.catalog?.key
                ? chatSession.catalog?.models
                : undefined);
            const declared = catalog?.find((m) => m.model === id);
            const allowed =
              p.allowProjects !== false &&
              local &&
              state.codexAccounts?.some(
                (a) => a.id === p.codexAuthId && a.source === "managed" && a.status === "已登录",
              );
            return (
              <section key={p.id + ":" + id} className="pref-detail">
                <div className="between">
                  <b>
                    {p.name} · {route.name}
                  </b>
                  <Badge tone={p.enabled && enabledModels(p).includes(id) ? "green" : ""}>
                    {!p.enabled || !enabledModels(p).includes(id)
                      ? "已停用"
                      : p.preferred === id
                        ? "默认模型"
                        : "已启用"}
                  </Badge>
                </div>
                <small>
                  {id} · {route.protocol} ·{" "}
                  {recorded
                    ? "最近完成 " + new Date(recorded.time).toLocaleString()
                    : "无已完成记录"}
                </small>
                <div className="capability-list">
                  <span>
                    图片输入<b>{recorded?.image ? "已验证" : "未知"}</b>
                  </span>
                  <span>
                    推理
                    <b>
                      {recorded?.reasoning
                        ? "已验证"
                        : declared?.efforts.length
                          ? "目录声明"
                          : "未知"}
                    </b>
                  </span>
                  <span>
                    工具调用<b>{recorded?.tool ? "已验证" : "未知"}</b>
                  </span>
                  <span>
                    项目访问
                    <b>
                      {recorded?.read
                        ? "已验证"
                        : allowed
                          ? "待授权"
                          : p.allowProjects === false || !local
                            ? "未开放"
                            : "未知"}
                    </b>
                  </span>
                  <span>
                    开发模式
                    <b>
                      {recorded?.edit
                        ? "已验证"
                        : allowed
                          ? "待授权"
                          : p.allowProjects === false || !local
                            ? "未开放"
                            : "未知"}
                    </b>
                  </span>
                </div>
                {declared ? (
                  <small>
                    目录档位 · {declared.efforts.join(" / ") || "未声明"}
                    {declared.fastTier && " · 支持快速模式"}
                  </small>
                ) : (
                  catalogs[p.id] && <small>本次目录未返回此模型</small>
                )}
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

/** 只展示本机发现状态、最近一次主动连接和已授予范围，查看时不自动连接任何提供方。 */
export function ToolOverview({
  prefs,
  entries,
  inspect,
}: {
  prefs: Prefs;
  entries: CodexEntry[];
  inspect: (entry: CodexEntry) => void;
}) {
  const [data, show] = useState<{
    items: ToolPermissions[];
    threads: ChatReplies["chatList"]["threads"];
  }>();
  const [error, fail] = useState("");
  const [rev, reload] = useState(0);
  const [pending, confirm] = useState<string>();
  useEffect(() => {
    let live = true;
    void Promise.all([call({ op: "toolPermissions" }), call({ op: "chatList" })]).then(
      ([items, list]) => {
        if (live) show({ items, threads: list.threads });
      },
      () => {
        if (live) fail("无法读取工具授权");
      },
    );
    return () => {
      live = false;
    };
  }, [rev, prefs.codexItems, prefs.codexToolRules, prefs.codexReadOnly]);
  /** 撤销整项来源前说明对正在生成对话的影响。 */
  async function revoke(source: string) {
    try {
      await call({ op: "chatToolRevoke", source });
      confirm(undefined);
      reload((v) => v + 1);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const tools = entries.filter((e) => e.kind === "MCP" || e.kind === "应用");
  const sources = new Set([
    ...tools.map((t) => t.key),
    ...(data?.items.filter((x) => x.sessions.length).map((x) => x.source) ?? []),
  ]);
  return (
    <section>
      <div className="pref-toolbar">
        <b>应用与 MCP 权限总览</b>
        <span className="flex" />
        <button className="btn" onClick={() => reload((v) => v + 1)}>
          刷新授权
        </button>
      </div>
      <p>
        直接调用仅在面板显示结果。对话调用会把定义和批准后的结果交给模型。会话授权只覆盖相同工具和认证，参数可不同，撤销、改权或重启即失效。
      </p>
      {error && (
        <p className="danger" role="alert">
          {error}
        </p>
      )}
      {!data && !error ? (
        <PageLoading variant="section" label="正在核对授权" />
      ) : !sources.size ? (
        <p>当前没有发现应用或 MCP 来源。</p>
      ) : (
        [...sources].map((key) => {
          const tool = tools.find((e) => e.key === key);
          const entry = data?.items.find((t) => t.source === key);
          const probe = entry?.probe;
          const rules = Object.values(prefs.codexToolRules?.[key] ?? {});
          const state = tool && codexEnabled(tool, prefs.codexItems);
          const status = !tool
            ? "目录中未找到"
            : !tool.available
              ? "不可用"
              : state
                ? "已添加 · 已启用"
                : prefs.codexItems?.[key] === "off"
                  ? "已添加 · 已停用"
                  : "已发现 · 未添加";
          return (
            <div className="pref-detail" key={key}>
              <div className="between">
                <b>{tool ? tool.kind + " · " + tool.name : "原来源 " + key.slice(0, 8)}</b>
                <Badge tone={state ? "green" : ""}>{status}</Badge>
              </div>
              <p>
                {tool?.source} · {prefs.codexReadOnly?.[key] ? "仅限标注只读" : "按工具规则"} ·
                逐次确认 {rules.filter((v) => v === "ask").length} · 禁止{" "}
                {rules.filter((v) => v === "deny").length}
              </p>
              <small>
                {probe
                  ? "最近连接 " +
                    new Date(probe.time).toLocaleString() +
                    " · " +
                    (probe.failed ? "读取失败" : "读取 " + probe.count + " 个工具")
                  : "本次运行尚未连接"}{" "}
                · 按需短连接
              </small>
              {entry?.sessions.map((row) => (
                <p key={row.thread}>
                  已授权 {row.tools} 项 ·{" "}
                  {data?.threads.find((t) => t.id === row.thread)?.title ?? "会话已移除"}
                </p>
              ))}
              <div className="pref-toolbar">
                {tool && (
                  <button className="btn" onClick={() => inspect(tool)}>
                    查看来源
                  </button>
                )}
                {!!entry?.sessions.length && pending !== key && (
                  <button className="link" onClick={() => confirm(key)}>
                    撤销会话授权
                  </button>
                )}
                {pending === key && (
                  <>
                    <span>撤销将停止此来源正在生成的对话，已提交的操作无法撤回。</span>
                    <button className="btn" onClick={() => confirm(undefined)}>
                      取消
                    </button>
                    <button className="btn" onClick={() => void revoke(key)}>
                      确认撤销
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })
      )}
    </section>
  );
}
