import { useRef, useState } from "react";
import {
  ArrowUp,
  ClipboardList,
  Paperclip,
  Settings2,
  Square,
  X,
} from "lucide-react";
import {
  httpEfforts,
  mentionsSkill,
  enabledModels,
  modelDestination,
  attachmentLimit,
  type ModelProvider,
  type CodexModel,
  type ChatFile,
  type ChatChoice,
  type PromptInput,
} from "../../../../packages/protocol/src";
import { Icon, NativeSelect } from "./components";
import { useSuggestions } from "./chat-suggestions";
import { Attachments } from "./chat-content";
import { ModelSelect, usable } from "./model-settings";

export type ChatDraft = PromptInput & { choice?: ChatChoice };
type Props = {
  draft: ChatDraft;
  suggestion?: string;
  turnId?: string;
  codexModel?: CodexModel;
  models?: CodexModel[];
  catalogError?: string;
  reloadCatalog: () => void;
  providers: ModelProvider[];
  projectRestricted: boolean;
  busy: boolean;
  running: boolean;
  update: (draft: ChatDraft) => void;
  settings: () => void;
  send: () => void;
  stop: () => void;
  start: () => void;
};

// 仅翻译显示名称，档位的存在、顺序和默认值都由本机目录决定，新增标识原样显示。
const effortLabels = new Map(
  Object.entries({
    ...httpEfforts,
    persistent: "持续",
    max: "Max",
    ultra: "Ultra",
  }),
);

/** 只读取文件选择器、拖放或粘贴显式交付的内容，不保存本机文件路径。 */
async function read(file: File): Promise<ChatFile> {
  if (!file.size || file.size > attachmentLimit)
    throw Error("附件为空或超过大小限制");
  if (
    ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(file.type)
  ) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(Error("读取图片失败"));
      reader.readAsDataURL(file);
    });
    return { name: file.name, type: file.type as ChatFile["type"], data };
  }
  try {
    const data = new TextDecoder("utf-8", { fatal: true }).decode(
      await file.arrayBuffer(),
    );
    if (!data || data.includes("\0")) throw Error();
    return { name: file.name, type: "text", data };
  } catch {
    throw Error("请选择 UTF-8 文本或 PNG、JPEG、GIF、WebP 图片");
  }
}

/** 新对话居中显示，续聊固定在底部。计划开关和推理强度都随本次请求提交。 */
export function Composer({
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
  running,
  update,
  settings,
  send,
  stop,
  start,
}: Props) {
  const { text, files, choice } = draft;
  const target = usable(providers, choice);
  const input = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [loading, load] = useState(false);
  const [error, fail] = useState("");
  const [dismissed, dismiss] = useState<string>();
  const plan = choice?.mode === "plan";
  const enabled = providers.some((p) => p.enabled && enabledModels(p).length);
  const local = target?.protocol === "codex";
  const waiting = local && !codexModel;
  const suggestions = useSuggestions({
    editor,
    draft,
    models,
    update,
    start,
    attach: () => input.current?.click(),
    settings,
    running,
  });
  const options = local
    ? (codexModel?.efforts ?? [])
    : Object.keys(httpEfforts);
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
      if (batch.length + files.length > 8) throw Error("每轮最多添加 8 个附件");
      const next = [...files];
      let size = files.reduce((n, f) => n + f.data.length, 0);
      for (const file of batch) {
        const item = await read(file);
        size += item.data.length;
        if (size > attachmentLimit)
          throw Error("单轮附件编码后合计不能超过 5 MiB");
        next.push(item);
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
    if (!target || !choice || busy || running || loading) return;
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
          remove={(i) => (
            <Icon
              label={"移除 " + files[i].name}
              disabled={loading || busy}
              i={X}
              size={13}
              onClick={() =>
                update({ ...draft, files: files.filter((_, k) => i !== k) })
              }
            />
          )}
        />
        <textarea
          aria-label="输入消息"
          aria-autocomplete="list"
          aria-controls={suggestions.menuId}
          aria-activedescendant={suggestions.activeId}
          aria-keyshortcuts={preview ? "Tab Escape" : undefined}
          aria-description={
            preview ? "按 Tab 填入建议，按 Esc 忽略" : undefined
          }
          ref={editor}
          rows={2}
          autoFocus
          readOnly={loading || busy}
          placeholder={
            preview ??
            (plan
              ? "描述目标，先一起制定计划…"
              : running
                ? "可以先写下下一条消息…"
                : local
                  ? "输入消息，/ 查看命令，$ 选择本机技能"
                  : "输入消息，/ 查看命令")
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
            if (e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat)
              return;
            if (suggestions.keydown(e)) {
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
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
            if (e.key === "Escape" && running) {
              e.preventDefault();
              stop();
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
            label="添加附件"
            title="添加文本或图片，也可拖入或粘贴"
            disabled={loading || busy}
            onClick={() => input.current?.click()}
          />
          <button
            className="chat-plan"
            title="计划模式 · 先讨论计划，输入 /chat 返回普通对话"
            aria-pressed={plan}
            disabled={!!draft.tool || !target || loading || busy}
            onClick={toggle}
          >
            <ClipboardList size={15} />
            计划
          </button>
          <span className="flex" />
          {enabled ? (
            <ModelSelect
              choice={choice}
              label="对话模型"
              providers={providers}
              disabled={busy || loading}
              select={(choice) => {
                if (
                  (draft.skills?.length || draft.tool) &&
                  choice.protocol !== "codex"
                ) {
                  fail("请先移除本机技能标记或工具，再切换到其他供应商");
                  return;
                }
                update({
                  ...draft,
                  choice,
                  codexMode:
                    choice.protocol === "codex" ? draft.codexMode : undefined,
                });
              }}
            />
          ) : (
            <button className="link" onClick={settings}>
              <Settings2 size={15} />
              配置模型
            </button>
          )}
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
                disabled={busy || loading}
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
                    {effortLabels.get(v) ?? v}
                    {v === codexModel?.defaultEffort ? "（默认）" : ""}
                  </option>
                ))}
              </NativeSelect>
            )}
          {running ? (
            <Icon
              cls="chat-send stop"
              i={Square}
              label="停止生成"
              size={13}
              onClick={stop}
            />
          ) : (
            <Icon
              cls="chat-send"
              i={ArrowUp}
              label="发送消息"
              size={19}
              disabled={
                busy ||
                loading ||
                waiting ||
                !target ||
                (!text.trim() && !files.length)
              }
              onMouseDown={(e) => {
                if (suggestions.menuId) e.preventDefault();
              }}
              onClick={() => {
                if (!suggestions.accept()) submit();
              }}
            />
          )}
        </div>
      </div>
      <div className="chat-hint">
        {target ? (
          <span title={modelDestination(target.host)}>
            {plan ? "计划模式 · " : ""}
            {waiting && !catalogError
              ? "正在读取本机 Codex 推理强度…"
              : local
                ? draft.tool
                  ? "工具定义和调用结果会发送给 OpenAI"
                  : draft.skills?.length
                    ? "将发送所选 SKILL.md 正文给 OpenAI · 无终端、项目文件或 MCP 权限"
                    : "通过本机 Codex 将对话和附件发送给 OpenAI"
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
        <span>Enter 发送 · Shift Enter 换行</span>
      </div>
    </div>
  );
}
