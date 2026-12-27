import { PageLoading } from "./loading";
import { useRef, useState, type KeyboardEvent } from "react";
import {
  AtSign,
  ClipboardList,
  Paperclip,
  Settings2,
  X,
} from "lucide-react";
import {
  httpEfforts,
  codexEffortLabels,
  mentionsSkill,
  enabledModels,
  modelDestination,
  attachmentIssue,
  snapshotBytes,
  snapshotExceeded,
  snapshotSize,
  type ModelProvider,
  type CodexModel,
  sameDestination,
  type ChatStats,
  type ChatChoice,
  type ChatTurn,
  type PromptInput,
} from "../../../../packages/protocol/src";
import { Icon, NativeSelect } from "./components";
import { useSuggestions } from "./chat-suggestions";
import { MessageInput, SendControl } from "./chat-input";
import { questionText } from "./chat-mentions";
import { ContextMeter } from "./chat-stats";
import { Attachments } from "./chat-content";
import { readAttachment } from "./chat-attachments";
import { ModelSelect, usable } from "./model-settings";

export type ChatDraft = PromptInput & {
  choice?: ChatChoice;
  // 跟随会话草稿保存浏览位置，切换对话后仍能找回原输入。发送时只取协议字段。
  recall?: { index: number; original: ChatDraft };
};
type Props = {
  turns: ChatTurn[];
  history?: Map<string, ChatStats>;
  projectId?: string;
  draft: ChatDraft;
  suggestion?: string;
  turnId?: string;
  codexModel?: CodexModel;
  models?: CodexModel[];
  catalogError?: string;
  reloadCatalog: () => void;
  providers: ModelProvider[];
  projectRestricted: boolean;
  queue?: React.ReactNode;
  permissions?: React.ReactNode;
  suspended?: boolean;
  projectRead?: boolean;
  busy: boolean;
  running: boolean;
  preparing?: boolean;
  update: (draft: ChatDraft) => void;
  settings: () => void;
  send: () => void;
  stop: () => void;
  start: () => void;
};

/** 主输入框与图片预览复用目标、上下文用量、推理档位和切换校验。 */
export function ChatModelControls({
  draft, providers, update, turns, history, codexModel, busy, settings, fail,
}: Pick<Props,"draft" | "providers" | "update" | "turns" | "history" | "codexModel" | "busy"> & {
  settings?: () => void;
  fail: (message:string) => void;
}) {
  const { choice, files } = draft;
  const target = usable(providers, choice);
  const local = target?.protocol === "codex";
  const enabled = providers.some((p) => p.enabled && enabledModels(p).length);
  const lastComplete = turns.findLast(t => t.status === "已完成");
  const measured = choice && lastComplete && choice.model === lastComplete.choice.model &&
    sameDestination(choice, lastComplete.choice) ? lastComplete : undefined;
  const options = local
    ? (codexModel?.efforts ?? [])
    : Object.keys(httpEfforts);
  return <>
          {choice && <ContextMeter turn={measured} recovered={measured && history?.get(measured.id)} />}
          {enabled ? (
            <ModelSelect
              choice={choice}
              label="对话模型"
              providers={providers}
              disabled={busy}
              select={(choice) => {
                const issue = attachmentIssue(files, choice.protocol === "codex");
                if (issue) return fail(issue);
                if (
                  (draft.skills?.length || draft.tool) &&
                  choice.protocol !== "codex"
                ) {
                  fail("请先移除本机技能标记或工具，再切换到其他供应商");
                  return;
                }
                fail("");
                update({
                  ...draft,
                  choice,
                  codexMode:
                    choice.protocol === "codex" ? draft.codexMode : undefined,
                });
              }}
            />
          ) : settings ? (
            <button className="link" onClick={settings}>
              <Settings2 size={15} />
              配置模型
            </button>
          ) : <span>尚未配置模型</span>}
          {target &&
            choice &&
            choice.protocol !== "messages" &&
            options.length > 0 && (
              <NativeSelect
                className="chat-effort"
                aria-label="推理强度"
                title={
                  local
                    ? "Codex 推理强度 · " + choice.effort
                    : "推理强度 · 自动使用模型默认值"
                }
                disabled={busy}
                value={choice.effort}
                onChange={(e) =>
                  update({
                    ...draft,
                    choice: { ...choice, effort: e.target.value },
                  })
                }
              >
                {codexModel &&
                  !codexModel.defaultEffort &&
                  !options.includes("auto") && (
                    <option value="auto">自动</option>
                  )}
                {options.map((v) => (
                  <option key={v} value={v} title={local ? v : undefined}>
                    {codexEffortLabels.get(v) ?? v}
                    {v === codexModel?.defaultEffort ? "（默认）" : ""}
                  </option>
                ))}
              </NativeSelect>
            )}
  </>;
}

/** 新对话居中显示，续聊固定在底部。计划开关和推理强度都随本次请求提交。 */
export function Composer({
  turns,
  history,
  projectId,
  draft,
  suggestion,
  turnId,
  codexModel,
  models,
  catalogError,
  reloadCatalog,
  providers,
  projectRestricted,
  busy,
  queue,
  permissions,
  suspended,
  projectRead,
  running,
  preparing,
  update,
  settings,
  send,
  stop,
  start,
}: Props) {
  const { text, files, choice } = draft;
  /** 菜单优先处理方向键。浏览只取提问文字，避免意外重发旧附件、技能或工具。 */
  function recallInput(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (busy || loading || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey ||
        (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return false;
    const older = e.key === "ArrowUp";
    const { selectionStart, selectionEnd } = e.currentTarget;
    if (selectionStart !== selectionEnd || (!older && !draft.recall)) return false;
    // 多行正文先允许在行间移动，抵达首行或末行才切换。
    if (older ? text.slice(0, selectionStart).includes("\n") : text.slice(selectionEnd).includes("\n"))
      return false;
    const step = older ? -1 : 1;
    let index = (draft.recall?.index ?? turns.length) + step;
    for (; index >= 0 && index < turns.length; index += step) {
      const value = questionText(turns[index].input);
      if (!value.trim()) continue;
      update({
        text: value,
        files: [],
        choice,
        recall: { index, original: draft.recall?.original ?? draft },
      });
      return true;
    }
    if (!older && draft.recall) {
      update(draft.recall.original);
      return true;
    }
    return false;
  }
  const target = usable(providers, choice);
  const input = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [loading, load] = useState(false);
  const [error, fail] = useState("");
  const [dismissed, dismiss] = useState<string>();
  const plan = choice?.mode === "plan";
  const enabled = providers.some((p) => p.enabled && enabledModels(p).length);
  const local = target?.protocol === "codex";
  /** 普通附件与引用都按当前接收方识别文件。 */
  const read = (file: File) => readAttachment(file, local);
  const waiting = local && !codexModel;
  const suggestions = useSuggestions({
    projectId,
    projectRead,
    read,
    editor,
    draft,
    models,
    update,
    start,
    attach: () => input.current?.click(),
    settings,
    running,
  });
  // 草稿和显式选择优先。只在确实显示建议时接管 Tab，Esc 可恢复焦点导航。
  const preview =
    target &&
    !busy &&
    !running &&
    !loading &&
    !waiting &&
    !text &&
    !files.length &&
    !draft.tool &&
    !draft.skills?.length &&
    !suggestions.menuId &&
    dismissed !== turnId
      ? suggestion
      : undefined;

  /** 采纳只写入当前会话的草稿，保留模型与模式，发送依旧需要用户操作。 */
  function fillSuggestion() {
    if (!preview) return;
    update({ ...draft, text: preview });
    editor.current?.focus();
  }

  /** 控制附件总量，整次选择成功后才加入草稿。 */
  async function attach(list: FileList) {
    const batch = Array.from(list);
    if (!batch.length || loading) return;
    load(true);
    fail("");
    try {
      const next = [...files];
      // 逐个扣减本轮剩余空间，批量加入时不重复编码前面的长文本。
      let remaining = snapshotBytes - files.reduce((n, f) => n + snapshotSize(f), 0);
      for (const file of batch) {
        const item = await read(file);
        next.push(item);
        remaining -= snapshotSize(item);
        const issue = local ? remaining < 0 && snapshotExceeded : attachmentIssue(next, false);
        if (issue) throw Error(issue);
      }
      update({ ...draft, files: next });
      editor.current?.focus();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      load(false);
    }
  }

  /** 回车单独输入斜杠命令时只修改本地模式，不发送给供应商。 */
  function submit() {
    if (!target || !choice || busy || loading) return;
    const command = text.trim();
    if (command === "/new") {
      update({ ...draft, text: "" });
      start();
      return;
    }
    if (command === "/plan" || command === "/chat") {
      update({
        ...draft,
        text: "",
        codexMode: undefined,
        choice: { ...choice, mode: command === "/plan" ? "plan" : "chat" },
      });
      return;
    }
    if (!waiting && (command || files.length)) send();
  }

  /** 引用独立于正文，移除时保留问题及其他引用的顺序。 */
  function removeFile(index: number) {
    update({ ...draft, files: files.filter((_, i) => i !== index) });
    editor.current?.focus();
  }

  /** 切换模式保留尚未提交的输入和附件。 */
  function toggle() {
    if (choice)
      update({
        ...draft,
        codexMode: undefined,
        choice: { ...choice, mode: plan ? "chat" : "plan" },
      });
    editor.current?.focus();
  }
  return (
    <div className="chat-width chat-compose-wrap">
      {queue}
      {suggestions.mentions}
      {suggestions.detail}
      {draft.tool && (
        <div className="chat-warning">
          本轮工具 · {draft.tool.label} / {draft.tool.name}
          <button
            className="link"
            onClick={() => update({ ...draft, tool: undefined })}
          >
            移除工具
          </button>
        </div>
      )}
      {catalogError && (
        <div role="alert" className="chat-warning">
          {catalogError}
          <button className="link" onClick={reloadCatalog}>
            重新读取
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="chat-warning">
          {error}
          <Icon label="关闭附件提示" i={X} size={14} onClick={() => fail("")} />
        </div>
      )}
      <div
        className="chat-composer"
        data-plan={plan}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (!busy) void attach(e.dataTransfer.files);
        }}
      >
        {suggestions.menu}
        <Attachments
          files={files}
          persistent={local && !plan && !draft.skills?.length && !draft.tool && !draft.codexMode}
          remove={(i) => (
            <Icon
              label={"移除 " + files[i].name}
              disabled={loading || busy}
              i={X}
              size={13}
              onClick={() => removeFile(i)}
            />
          )}
        />
        <MessageInput
          submit={submit}
          stop={running ? stop : undefined}
          aria-label="输入消息"
          aria-autocomplete="list"
          aria-controls={suggestions.menuId}
          aria-activedescendant={suggestions.activeId}
          aria-keyshortcuts={preview ? "Tab Escape" : undefined}
          aria-description={
            preview ? "按 Tab 填入建议，按 Esc 忽略" : undefined
          }
          ref={editor}
          autoFocus
          readOnly={loading || busy}
          placeholder={
            preparing ? "" : preview ??
            (files.some((file) => file.slot) && !plan && !running
              ? "想针对这些资料问什么？"
              : plan
                ? "描述目标，先一起制定计划…"
                : running
                  ? "输入下一条消息，按 Enter 排队…"
                  : local
                    ? "输入消息，@ 引用资料，/ 查看命令，$ 选择本机技能"
                    : "输入消息，@ 引用资料，/ 查看命令")
          }
          value={text}
          maxLength={100000}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              if (!busy) void attach(e.clipboardData.files);
            }
          }}
          onKeyDown={(e) => {
            // 空正文退格移除最后一个引用，普通附件仍由关闭按钮移除。
            if (!busy && !loading && !text && e.key === "Backspace") {
              const last = files.findLastIndex((file) => !!file.slot);
              if (last >= 0) {
                e.preventDefault();
                removeFile(last);
                return;
              }
            }
            if (suggestions.keydown(e) || recallInput(e)) {
              e.preventDefault();
              return;
            }
            if (
              preview &&
              !e.shiftKey &&
              !e.altKey &&
              !e.ctrlKey &&
              !e.metaKey
            ) {
              if (e.key === "Tab") {
                e.preventDefault();
                fillSuggestion();
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                dismiss(turnId);
                return;
              }
            }
          }}
          onBlur={suggestions.close}
          onClick={suggestions.close}
          onKeyUp={(e) => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key))
              suggestions.close();
          }}
          onChange={(e) => {
            const text = e.target.value;
            if (target) suggestions.changed(e.currentTarget);
            update({
              ...draft,
              text,
              skills: draft.skills?.filter((s) => mentionsSkill(text, s.name)),
            });
          }}
        />
        {preview && (
          <button
            className="chat-followup"
            aria-label="填入下一步建议"
            title="Tab 填入建议 · Esc 忽略"
            onClick={fillSuggestion}
          >
            <kbd>Tab</kbd> 填入
          </button>
        )}
        <div className="chat-controls">
          <input
            type="file"
            ref={input}
            multiple
            hidden
            aria-label="选择附件"
            onChange={(e) => {
              if (e.target.files) void attach(e.target.files);
              e.target.value = "";
            }}
          />
          <Icon
            i={Paperclip}
            loading={loading}
            label="添加附件"
            title={local ? "添加文件，也可拖入或粘贴" : "添加文本或图片，也可拖入或粘贴"}
            disabled={loading || busy}
            onClick={() => input.current?.click()}
          />
          <Icon
            i={AtSign}
            label="引用资料"
            title="引用文件、对话、知识、画布、任务或 Bug"
            disabled={!target || busy || loading || text.length > 99996}
            onClick={() => {
              const area = editor.current;
              if (!area) return;
              const start = area.selectionStart;
              const left = text.slice(0, start),
                right = text.slice(start);
              const before = left + (left && !/\s$/.test(left) ? " @" : "@");
              update({
                ...draft,
                text: before + (right && !/^\s/.test(right) ? " " : "") + right,
              });
              requestAnimationFrame(() => {
                area.focus();
                area.setSelectionRange(before.length, before.length);
                suggestions.changed(area);
              });
            }}
          />
          <button
            className="chat-plan"
            title={projectRead ? "只读分析与计划 · 输入 /chat 退出计划并保持只读" : "计划模式 · 先讨论计划，输入 /chat 返回普通对话"}
            aria-pressed={plan}
            disabled={!!draft.tool || !target || loading || busy}
            onClick={toggle}
          >
            <ClipboardList size={15} />
            计划
          </button>
          {permissions}
          <span className="flex" />
          <ChatModelControls
            {...{draft, providers, update, turns, history, codexModel, settings, fail}}
            busy={busy || loading}
          />
          {running && !preparing && (text.trim() || files.length > 0) && (
            <button className="chat-enqueue" onMouseDown={e => e.preventDefault()} disabled={busy || loading || waiting || !target}
              onClick={() => { if (!suggestions.accept()) submit(); }}>排队</button>
          )}
          <SendControl
            stop={running ? stop : undefined}
            disabled={suspended || busy || loading || waiting || !target || (!text.trim() && !files.length)}
            onMouseDown={(e) => {
              // 点击发送后保留编辑器焦点，准备和生成阶段都能直接按 Esc。
              e.preventDefault();
              editor.current?.focus();
            }}
            send={() => {
              if (!suggestions.accept()) submit();
            }}
          />
        </div>
      </div>
      <div className="chat-hint">
        {target ? (
          <span title={modelDestination(target.host)}>
            {target.codexAuthName && target.codexAuthName + " · "}
            {plan ? "计划模式 · " : ""}
            {waiting && !catalogError
              ? <PageLoading variant="inline" label="正在读取本机 Codex 推理强度" />
              : local
                ? draft.tool
                  ? "工具定义和调用结果会发送给 OpenAI"
                  : draft.skills?.length
                    ? "将发送所选 SKILL.md 正文给 OpenAI · 无终端、项目文件或 MCP 权限"
                     : plan || draft.codexMode
                      ? "通过本机 Codex App Server 将对话和附件发送给 OpenAI"
                      : "本地 Codex · 按需联网、生图 · 当前对话和引用会发送给 OpenAI"
                : "仅发送本对话内容和附件给 " + target.name}
          </span>
        ) : (
          <span>
            {enabled
              ? choice
                ? "原模型不可用，请重新选择对话模型"
                : "请选择本项目可用的对话模型"
              : projectRestricted
                ? "请在「模型与集成」为可用供应商勾选「允许项目使用此供应商」"
                : "请先在「设置 → 模型与集成」添加或启用供应商"}
          </span>
        )}
        {preparing ? <span>Esc 停止</span> : <span>Enter {running ? "排队" : "发送"} · Shift Enter 换行</span>}
      </div>
    </div>
  );
}
