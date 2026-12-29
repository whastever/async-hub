import {
  styleInstructions,
  styleKeys,
  type HostProfile,
  type HostProfileCommand,
  type StyleValues,
} from "../../../../packages/protocol/src";
import { Laptop, Info } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  ChatThread,
  CodexAccount,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option, Sheet, Toggle } from "./components";
import { Group, Pick, ScopeCheck } from "./preference-controls";

import { MemoryOptions, type MemoryChoice } from "./memory-options";
type Source = { file: File; text: string };
const limit = 32 * 1024;

/** 只预览用户明选的指令文件，优先非空覆盖文件，不将其正文写入偏好。 */
async function readInstructions(files: File[]): Promise<Source> {
  for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
    const file = files.find((f) => f.name === name);
    if (!file) continue;
    if (file.size > limit) throw Error(name + " 超出 32 KiB 的预览限制。");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      await file.arrayBuffer(),
    );
    if (text.trim() || name === "AGENTS.md") return { file, text };
  }
  throw Error(
    "没有可用的指令文件，请选择 AGENTS.md 或非空的 AGENTS.override.md。",
  );
}

/** 编辑与来源检查共用同一份本页草稿。读取失败或文件变化时保留输入，不能回写宿主。 */
function HostInstructions({
  host,
  path,
  profile,
  action,
  onDraft,
}: {
  host: string;
  path: string;
  profile?: HostProfile;
  action: (a: HostProfileCommand["action"]) => Promise<HostProfile | undefined>;
  onDraft: (text: string) => void;
}) {
  const [editor, open] = useState(false),
    [detail, inspect] = useState(false),
    [source, setSource] = useState<Source>(),
    [writing, focusDisk] = useState(false);
  const [draft, edit] = useState(""),
    [saved, remember] = useState<string>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const target = path + "/" + (source?.file.name ?? "AGENTS.md");
  /** 切换来源仅在草稿未修改时开放。 */
  async function load(files: File[]) {
    if (!files.length) return;
    wait(true);
    fail("");
    try {
      if (
        files.length > 2 ||
        new Set(files.map((f) => f.name)).size !== files.length
      )
        throw Error("同名文件只能选择一份。");
      const value = await readInstructions(files);
      setSource(value);
      edit(value.text);
      remember(undefined);
    } catch (e) {
      fail(
        e instanceof TypeError
          ? "无法读取 UTF-8 文件，请检查内容。"
          : (e as Error).message,
      );
    } finally {
      wait(false);
    }
  }
  /** 比较选择文件时的版本，冲突时禁止从旧内容生成新草稿。 */
  async function save() {
    wait(true);
    fail("");
    try {
      if (
        source &&
        (await readInstructions([source.file])).text !== source.text
      )
        throw Error();
      onDraft(draft);
      remember(draft);
      open(false);
    } catch {
      fail("原文件已更改或不可读。请保留编辑内容，重新选择文件后核对差异。");
    } finally {
      wait(false);
    }
  }
  const original = writing
    ? (profile?.source?.text ?? "")
    : (saved ?? source?.text ?? profile?.instructions ?? "");
  return (
    <Group
      title="自定义指令"
      note="保留后可在下方确认应用到 Orbit。外部文件需要单独读取和确认写入。"
    >
      <Option
        title="AGENTS.md"
        hint={
          "适用于" +
          host +
          "。代码仓库的指令也可能适用。" +
          (saved != null ? " · 本页有草稿" : "")
        }
      >
        <button
          className="btn"
          aria-label="编辑 AGENTS.md"
          onClick={() => {
            focusDisk(false);
            edit(saved ?? source?.text ?? profile?.instructions ?? "");
            fail("");
            open(true);
          }}
        >
          编辑
        </button>
      </Option>
      <Option
        title="当前本机指令来源"
        hint={
          profile?.source?.path ??
          (source ? "手动选择 · " + source.file.name : "尚未读取 · " + target)
        }
      >
        <button className="btn" onClick={() => inspect(true)}>
          查看来源
        </button>
      </Option>
      <Option
        title="主机指令文件"
        hint={
          profile?.source
            ? profile.source.path + (profile.source.exists ? "" : " · 尚未创建")
            : "只读取所选主机的 AGENTS.override.md 或 AGENTS.md"
        }
      >
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            const v = await action({ kind: "source" });
            if (v?.source) {
              setSource(undefined);
              focusDisk(true);
              edit(v.source.text);
              fail("");
              open(true);
            }
          }}
        >
          读取主机文件
        </button>
      </Option>
      {detail && (
        <ScopeCheck title="本机指令来源" close={() => inspect(false)}>
          <p>目标主机 · {host}</p>
          <code>{profile?.source?.path ?? target}</code>
          <p>
            优先使用非空的 AGENTS.override.md，其次为
            AGENTS.md。仓库内更接近工作目录的指令可进一步约束行为。
          </p>
          <p>
            {profile?.source
              ? profile.source.exists
                ? "已核对主机文件"
                : "主机尚未创建指令"
              : source
                ? "本次选择的文件 · " + source.file.name
                : "未读取主机文件。可在编辑时选取本机文件预览，无法据此判断实际加载的配置。"}
          </p>
        </ScopeCheck>
      )}
      {editor && (
        <Sheet
          center
          title="编辑 AGENTS.md"
          close={() => !busy && open(false)}
          dirty={draft !== original}
          foot={(close) => (
            <>
              {writing && profile?.source && (
                <button
                  className="btn"
                  disabled={busy || draft === profile.source.text}
                  onClick={async () => {
                    wait(true);
                    const v = await action({
                      kind: "write",
                      revision: profile.source!.revision,
                      text: draft,
                    });
                    wait(false);
                    if (v?.source) open(false);
                    else fail("未写入。请核对授权或重新读取当前版本。");
                  }}
                >
                  写入主机文件…
                </button>
              )}
              <button className="btn" disabled={busy} onClick={close}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy || draft === original}
                onClick={() => void save()}
              >
                保留本页草稿
              </button>
            </>
          )}
        >
          <div className="preference-form">
            <b>{host}</b>
            <p>{writing ? profile?.source?.path : target}</p>
            <p>
              选择文件仅用于预览。非空 AGENTS.override.md
              优先，文件变化会阻止覆盖草稿。
            </p>
            <input
              type="file"
              aria-label="选择指令来源"
              disabled={
                writing || busy || draft !== original || saved !== undefined
              }
              accept=".md"
              multiple
              onChange={(e) => {
                void load(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            <label>
              指令内容
              <textarea
                className="input"
                aria-label="AGENTS.md 内容"
                rows={9}
                disabled={busy}
                value={draft}
                onChange={(e) => edit(e.target.value)}
                maxLength={32768}
                placeholder="补充适用于这台主机的指令"
              />
            </label>
            {error && (
              <p role="alert" className="danger">
                {error}
              </p>
            )}
          </div>
        </Sheet>
      )}
    </Group>
  );
}

/** 逐条选择会话的读取和贡献策略，避免将草稿作用于其他对话。 */
function ConversationMemory({
  host,
  localId,
  close,
  profile,
  action,
}: {
  host: string;
  localId?: string;
  close: () => void;
  profile?: HostProfile;
  action: (a: HostProfileCommand["action"]) => Promise<HostProfile | undefined>;
}) {
  const [threads, set] = useState<ChatThread[]>(),
    [error, fail] = useState(false),
    [selected, pick] = useState("");
  const [items, change] = useState<Record<string, MemoryChoice>>({});
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "chatList" }).then(
      (v) => {
        if (live)
          set(
            v.threads.filter(
              (t) =>
                t.choice.protocol === "codex" &&
                ((t.choice.codexAuthId ?? "local") === host ||
                  (host === "local" &&
                    !!localId &&
                    t.choice.codexAuthId === localId)) &&
                !t.projectId &&
                !t.archived,
            ),
          );
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
    };
  }, [host, localId]);
  const data = items[selected] ??
    profile?.chats[selected] ?? {
      use: !!profile?.enabled,
      contribute: !!profile?.enabled,
    };
  return (
    <Sheet center title="单聊记忆" close={close}>
      <p>单独保存后用于后续轮次。主机未启用记忆时不读取或贡献内容。</p>
      <NativeSelect
        aria-label="选择记忆对话"
        value={selected}
        onChange={(e) => pick(e.target.value)}
      >
        <option value="">选择本机 Codex 对话</option>
        {threads?.map((t) => (
          <option key={t.id} value={t.id}>
            {t.title}
          </option>
        ))}
      </NativeSelect>
      {error ? (
        <p role="alert">暂时无法读取对话索引</p>
      ) : (
        threads?.length === 0 && <p>暂无可用的 Codex 对话</p>
      )}
      <MemoryOptions
        disabled={!selected}
        value={data}
        change={(next) => change({ ...items, [selected]: next })}
      />
      <button
        className="btn primary"
        disabled={!profile || !selected}
        onClick={async () => {
          if (
            profile &&
            (await action({
              kind: "policy",
              id: selected,
              revision: profile.revision,
              policy: data,
            }))
          )
            close();
        }}
      >
        保存单聊选择
      </button>
    </Sheet>
  );
}

// 按主机和登录身份对应的配置版本隔离非敏感预览。跨设置页保留，关闭窗口或版本变化即失效。
type Preview = Partial<StyleValues> & { enabled?: boolean; tools?: boolean };
const previews = new Map<string, Preview>();
/** 仅确认的位置可以使用记忆。主机间隔离草稿，账号记忆由官方服务管理。 */
export function PersonalizationSettings({
  accounts = [],
}: {
  accounts?: CodexAccount[];
}) {
  const [hostId, select] = useState(""),
    [clear, ask] = useState(false),
    [conversation, manage] = useState(false);
  const hosts = accounts.filter(
    (a) => a.source === "managed" && a.status === "已登录",
  );
  const account = hosts.find((a) => a.id === hostId);
  const host = account?.name ?? "本地主机";
  const key = account?.id ?? "local";
  const [pending, review] = useState(false),
    [msg, status] = useState(""),
    [content, stage] = useState<string>(),
    [send, allow] = useState<boolean>(),
    [record, showProfile] = useState<{ host: string; profile: HostProfile }>();
  const active = record?.host === key ? record.profile : undefined;
  const selectedHost = useRef(key);
  selectedHost.current = key;
  const [, redraw] = useState(0);
  const preview = active ? previews.get(active.revision) : undefined;
  /** 不在通用偏好中存储主机预览，更换登录目录时不继承其他身份的选择。 */
  function stagePreview(values: Preview) {
    if (!active) return;
    previews.set(active.revision, {
      ...previews.get(active.revision),
      ...values,
    });
    redraw((n) => n + 1);
  }
  const style = Object.fromEntries(
    styleKeys.map((k) => [k, preview?.[k] ?? active?.style[k] ?? "默认"]),
  ) as StyleValues;
  /** 与记忆开关共享同一确认范围，保存后以主机回读结果为准。 */
  function scoped(field: keyof StyleValues) {
    return {
      value: style[field],
      select: (v: string) => stagePreview({ [field]: v }),
    };
  }
  const instructions = content ?? active?.instructions ?? "";
  const sendInstructions = send ?? active?.sendInstructions ?? false;
  /** 切换主机时旧请求不能覆盖新主机的选择。 */
  async function action(a: HostProfileCommand["action"]) {
    try {
      const profile = await window.hub.call({
        op: "hostProfile",
        host: key,
        action: a,
      });
      if (key !== selectedHost.current) return;
      if (active && profile.revision !== active.revision) {
        if (a.kind !== "apply" && preview)
          previews.set(profile.revision, preview);
        previews.delete(active.revision);
      }
      showProfile({ host: key, profile });
      status(
        a.kind === "read" || a.kind === "source"
          ? ""
          : a.kind === "write"
            ? "已写入主机文件"
            : "已更新 " + host + " 的 Orbit 设置",
      );
      return profile;
    } catch (e) {
      if (key === selectedHost.current) status((e as Error).message);
    }
  }
  useEffect(() => {
    stage(undefined);
    review(false);
    manage(false);
    ask(false);
    allow(undefined);
    status("");
    showProfile(undefined);
    void action({ kind: "read" });
  }, [key]);
  const enabled = preview?.enabled ?? !!active?.enabled;
  const tools = preview?.tools ?? !!active?.tools;
  return (
    <div className="personalization-settings">
      <p>选择助手要记住的内容及其回复方式</p>
      <Group
        title="Codex 记忆"
        action={
          <label className="preference-actions">
            <Laptop size={15} />
            <NativeSelect
              aria-label="记忆主机"
              value={account?.id ?? ""}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">本地主机</option>
              {hosts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </NativeSelect>
          </label>
        }
        note={
          account
            ? "独立登录目录仅在本页预览，确认应用后独立生效。可在下方核对当前主机设置。"
            : "下方选择需确认应用。仅在 Orbit 的项目外 Codex 对话里记住你用「记住：」明确指定的偏好。"
        }
      >
        <Option
          title="启用 Codex 记忆功能"
          hint={
            "根据" + host + "上的聊天创建记忆，并在以后的聊天中提供个性化体验。"
          }
        >
          <Toggle
            label="启用 Codex 记忆功能"
            on={enabled}
            disabled={!active}
            change={(v) => stagePreview({ enabled: v })}
          />
        </Option>
        <Option
          title="允许从使用工具的聊天中生成记忆"
          hint="从使用过 MCP 工具或网页搜索的聊天生成记忆。"
        >
          <Toggle
            label="允许从使用工具的聊天中生成记忆"
            disabled={!enabled}
            on={enabled && tools}
            change={(v) => stagePreview({ tools: v })}
          />
        </Option>
        <Option
          title="删除 Codex 记忆"
          hint={"删除" + host + "上的全部 Codex 记忆。"}
        >
          <button
            className="btn preference-danger"
            aria-label="删除 Codex 记忆"
            onClick={() => ask(true)}
          >
            删除
          </button>
        </Option>
        <Option title="单聊记忆" hint="单独选择聊天是否可以使用或贡献记忆。">
          <button
            className="btn"
            disabled={!active}
            onClick={() => manage(true)}
          >
            管理单聊
          </button>
        </Option>
      </Group>
      {clear && (
        <ScopeCheck
          title="要删除全部 Codex 记忆吗？"
          close={() => ask(false)}
          reason={
            active?.entries.length ? undefined : "此主机没有可删除的 Orbit 记忆"
          }
          confirm={
            active?.entries.length
              ? async () => {
                  if (
                    await action({ kind: "clear", revision: active.revision })
                  )
                    ask(false);
                }
              : undefined
          }
          action="删除"
        >
          此操作将删除{host}的 {active?.entries.length ?? 0} 条 Orbit
          对话记忆，不包含 Codex 原生数据、项目记忆或其他登录目录。
        </ScopeCheck>
      )}
      {conversation && (
        <ConversationMemory
          host={key}
          localId={
            accounts.find((a) => a.source === "local" && a.status === "已登录")
              ?.id
          }
          profile={active}
          action={action}
          close={() => manage(false)}
        />
      )}
      <Group
        title="风格与语气"
        scope="local"
        note="确认应用后仅发送给所选主机的 Codex 对话。手写要求和项目模板优先，可在偏好与指令中跳过本轮。"
      >
        <Pick
          id="tone"
          disabled={!active}
          override={scoped("tone")}
          title="基础风格和语气"
          hint="选择回复的整体语气"
        />
        <Pick
          id="warmth"
          disabled={!active}
          override={scoped("warmth")}
          title="亲切程度"
          hint="选择回复语气的亲和友善程度"
        />
        <Pick
          id="enthusiasm"
          disabled={!active}
          override={scoped("enthusiasm")}
          title="热情程度"
          hint="选择回复语气的热情程度"
        />
        <Pick
          id="emoji"
          disabled={!active}
          override={scoped("emoji")}
          title="表情符号"
          hint="选择在回复中使用表情符号的频率"
        />
        <Pick
          id="visuals"
          disabled={!active}
          override={scoped("visuals")}
          title="可视化回答"
          hint="选择简洁或默认回答。模型不支持图表或交互时，仅调整文本表达。"
        />
        <Pick
          id="format"
          disabled={!active}
          override={scoped("format")}
          title="标题和列表"
          hint="选择回复中标题和列表的使用频率"
        />
      </Group>
      <HostInstructions
        key={account?.id ?? "local"}
        host={host}
        profile={active}
        action={action}
        onDraft={stage}
        path={account ? "独立登录目录 · " + account.name : "~/.codex"}
      />
      <Group
        title="应用范围"
        note={
          host +
          " · 已生效记忆" +
          (active?.enabled ? "已开启" : "已关闭") +
          " · " +
          (active?.entries.length ?? 0) +
          " 条"
        }
      >
        {active && (
          <details>
            <summary>查看当前主机已保存的设置和记忆</summary>
            <pre className="pref-text">
              {[
                styleInstructions(active.style),
                active.sendInstructions ? "附加主机指令" : "不附加主机指令",
                active.tools ? "允许工具聊天贡献" : "排除工具聊天",
                ...active.entries,
              ]
                .filter(Boolean)
                .join("\n")}
            </pre>
          </details>
        )}
        <Option
          title="发送 Orbit 主机指令"
          hint="仅使用上面保留的内容，不自动读取磁盘。"
        >
          <Toggle
            label="发送 Orbit 主机指令"
            on={sendInstructions}
            change={allow}
          />
        </Option>
        <button
          className="btn primary"
          disabled={!active}
          onClick={() => review(true)}
        >
          核对并应用到此主机
        </button>
        {msg && <p role="status">{msg}</p>}
      </Group>
      {pending && active && (
        <ScopeCheck
          title="确认个性化范围"
          action="确认应用"
          close={() => review(false)}
          confirm={async () => {
            if (
              await action({
                kind: "apply",
                revision: active.revision,
                enabled,
                tools,
                style,
                instructions,
                sendInstructions,
              })
            )
              review(false);
          }}
        >
          <p>
            {host} · 以下内容随以后的桌面对话发给本机
            Codex。可在输入框跳过本轮，或恢复默认并重新应用。原有对话上下文不会被清除。
          </p>
          <p>
            {enabled
              ? "启用项目外记忆，允许读取已有记忆和贡献明确指定的新内容。" +
                (tools ? "包含工具聊天。" : "排除工具聊天。")
              : "关闭记忆，不删除已存内容。"}
          </p>
          <pre className="pref-text">
            {[
              styleInstructions(style),
              sendInstructions ? instructions : "",
              ...(enabled ? active.entries : []),
            ]
              .filter(Boolean)
              .join("\n") || "没有额外指令"}
          </pre>
          {msg && <p role="status">{msg}</p>}
        </ScopeCheck>
      )}
      <h3 className="preference-actions">
        <Info size={15} /> Orbit 偏好模板
      </h3>
    </div>
  );
}
