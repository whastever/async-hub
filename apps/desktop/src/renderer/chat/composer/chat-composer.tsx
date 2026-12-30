import { DictationButton } from "../../settings/voice/voice-settings";
import { InstructionPicker } from "../../settings/data/instruction-import";
import { PageLoading } from "../../shared/loading";
import { useContext, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  AtSign,ClipboardList,
  Paperclip,
  Settings2,
  X,
} from "lucide-react";
import {
  mentionsSkill,
  enabledModels,
  modelDestination,
  attachmentIssue,attachmentLimit,
  snapshotBytes,
  snapshotExceeded,
  snapshotSize,
  type ModelProvider,
  type CodexModel,
  sameDestination,
  compatibleSteer,
  type ChatStats,
  type ChatChoice,
  type ChatTurn,
  type PromptInput,
} from "@orbit/protocol";
import { Icon, NativeSelect } from "../../shared/components";
import { useSuggestions } from "./chat-suggestions";
import { DesktopPrefs, keyLabel } from "../../settings/desktop-preferences";
import { useConfetti } from "../../shared/confetti";
import { MessageInput, SendControl, useModifiedSend } from "./chat-input";
import { readPart } from "../chat-parts";
import { questionText } from "./chat-mentions";
import { ContextMeter } from "../chat-stats";
import { Attachments } from "../chat-content";
import { readAttachment } from "./chat-attachments";
import { ChatModelPicker } from "./chat-model-picker";
import { usable } from "../../settings/models/model-settings";

export type ChatDraft = PromptInput & {
  // 首次发送时才校验主目录，完全访问不能通过草稿预选。
  approval?: "user" | "auto_review";
  // 绑定接收方和模型，历史记录和重试不能恢复追加请求的同意。
  continueWith?: string;
  extraTurns?: 3 | 5;
  choice?: ChatChoice;
  // 跟随会话草稿保存浏览位置，切换对话后仍能找回原输入。发送时只取协议字段。
  recall?: { turn: string; original: ChatDraft };
};
// 选区只随当前窗口的草稿对象存活，不进入历史、模型请求或磁盘。
const positions = new WeakMap<ChatDraft, [number, number]>();
type Props = {
  threadId?: string;
  hasEarlier?: boolean;
  turns: ChatTurn[];
  history?: Map<string, ChatStats>;
  projectId?: string;
  draft: ChatDraft;
  // 展示用的 draft 合并了临时模型选择，选区需绑定会话原始草稿。
  sourceDraft: ChatDraft;
  suggestion?: string;
  turnId?: string;
  codexModel?: CodexModel;
  capabilities?: import("@orbit/protocol").ModelCapabilities;
  models?: CodexModel[];
  catalogError?: string;
  reloadCatalog: () => void;
  providers: ModelProvider[];
  projectRestricted: boolean;
  queue?: React.ReactNode;
  permissions?: React.ReactNode;
  suspended?: boolean;
  projectRead?: boolean;
  // 只在当前模型与项目授权匹配时显示授权账号详情。
  accessAccount?: string;
  busy: boolean;
  running: boolean;
  answering?: boolean;
  preparing?: boolean;
  steerReady?: boolean;
  update: (draft: ChatDraft) => void;
  settings: () => void;
  inspectMaterials:()=>void;
  send: (reverse?:boolean) => void;
  stop: () => void;
  start: () => void;
};

/** 主输入框与图片预览复用目标、上下文用量、推理档位和切换校验。 */
export function ChatModelControls({
  threadId, draft, providers, update, turns, history, codexModel, capabilities, reloadCatalog, busy, settings, fail,
}: Pick<Props,"threadId" | "draft" | "providers" | "update" | "turns" | "history" | "codexModel" | "capabilities" | "reloadCatalog" | "busy"> & {
  settings?: () => void;
  fail: (message:string) => void;
}) {
  const { contextUsage, contextByChat } = useContext(DesktopPrefs);
  const showUsage = (threadId ? contextByChat?.[threadId] : undefined) ?? contextUsage ?? true;
  const { choice, files } = draft;
  const target = usable(providers, choice);
  const local = target?.protocol === "codex";
  const enabled = providers.some((p) => p.enabled && enabledModels(p).length);
  const lastComplete = turns.findLast(t => t.status === "已完成");
  const measured = choice && lastComplete && choice.model === lastComplete.choice.model &&
    sameDestination(choice, lastComplete.choice) ? lastComplete : undefined;
  return <>
          {showUsage && choice && <ContextMeter turn={measured} recovered={measured && history?.get(measured.id)} />}
          {enabled ? (
            <ChatModelPicker
              choice={choice}
              codexModel={codexModel}
              capabilities={capabilities} refresh={reloadCatalog}
              settings={settings}
              tune={(choice) => update({ ...draft, choice })}
              hint={local ? capabilities?.session.reason : undefined}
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
  </>;
}

/** 新对话居中显示，续聊固定在底部。计划开关和推理强度都随本次请求提交。 */
export function Composer({
  threadId,
  hasEarlier,
  turns,
  history,
  projectId,
  draft,
  sourceDraft,
  suggestion,
  turnId,
  codexModel,
  models,
  capabilities,
  catalogError,
  reloadCatalog,
  providers,
  projectRestricted,
  busy,
  queue,
  permissions,
  suspended,
  projectRead,
  accessAccount,
  running,
  answering = false,
  preparing,
  steerReady,
  update,
  settings,
  inspectMaterials,
  send,
  stop,
  start,
}: Props) {
  const { text, files, choice } = draft;
  const prefs = useContext(DesktopPrefs);
  const { followUpMode, voiceInput, plainText, editorTips } = prefs;
  const confetti = useConfetti(prefs);
  const confettiCommand = text.trim().toLowerCase() === "/confetti";
  // 旧页提问可能晚于用户的新输入返回，用当前草稿身份保护编辑和切换会话。
  const historyRequest = useRef(0);
  useLayoutEffect(()=>()=>{ historyRequest.current++; },[threadId,sourceDraft]);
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
    const position = draft.recall ? turns.findIndex(t=>t.id===draft.recall?.turn) : turns.length;
    let index = position + step;
    for (; position>=0 && index >= 0 && index < turns.length; index += step) {
      const candidate=turns[index];
      const part=candidate.content?.find(r=>r.kind==="question");
      if(threadId&&part){
        const request=++historyRequest.current;
        void readPart(threadId,candidate.id,part).then(text=>{
          if(request===historyRequest.current)update({text:questionText({...candidate.input,text}),files:[],choice,
            approval:draft.approval,recall:{turn:candidate.id,original:draft.recall?.original??draft}});
        }).catch(error=>{if(request===historyRequest.current)fail(error.message)});
        return true;
      }
      const value = questionText(candidate.input);
      if (!value.trim()) continue;
      update({
        text: value,
        files: [],
        choice,
        approval: draft.approval,
        recall: { turn:turns[index].id, original: draft.recall?.original ?? draft },
      });
      return true;
    }
    const boundary = position<0 ? draft.recall?.turn : older && hasEarlier ? turns[0]?.id : undefined;
    if (threadId && boundary) {
      const request=++historyRequest.current;
      void window.hub.call({op:"chatRecall",id:threadId,turn:boundary,older}).then(result=>{
        if(request!==historyRequest.current)return;
        if(result)update({text:result.text,files:[],choice,approval:draft.approval,
          recall:{turn:result.turn,original:draft.recall?.original??draft}});
        else if(!older&&draft.recall)update({...draft.recall.original,approval:draft.approval});
      }).catch(error=>{if(request===historyRequest.current)fail(error.message)});
      return true;
    }
    if (!older && draft.recall) {
      update({ ...draft.recall.original, approval: draft.approval });
      return true;
    }
    return false;
  }
  const target = usable(providers, choice);
  const input = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const area = editor.current;
    if (!area) return;
    const position = positions.get(sourceDraft);
    if (position) area.setSelectionRange(...position);
    // 切换设置时输入框可能直接卸载，没有 blur 事件。只保存仍与此草稿一致的选区。
    return () => {
      if (area.value === sourceDraft.text)
        positions.set(sourceDraft, [area.selectionStart, area.selectionEnd]);
    };
  }, [sourceDraft]);
  const [loading, load] = useState(false);
  const [error, fail] = useState("");
  const [dismissed, dismiss] = useState<string>();
  const plan = choice?.mode === "plan";
  const enabled = providers.some((p) => p.enabled && enabledModels(p).length);
  const local = target?.protocol === "codex";
  /** 普通附件与引用都按当前接收方识别文件。 */
  const read = (file: File) => readAttachment(file, local);
  const waiting = local && !codexModel;
  // 首次发送时若目录尚未就绪，提示保留草稿，加载完成后不自动补发。
  const [unsent, markUnsent] = useState<string>();
  /** 显式命令不会发起模型调用或丢弃附件，禁用动效时保留草稿。 */
  function celebrate() {
    if (!confetti.play) {
      fail(confetti.reduced ? "已减少动态效果，暂停播放。" : "可在「通用」中开启彩纸效果。");
      return;
    }
    fail("");
    update({ ...draft, text: "" });
    confetti.play();
  }
  const suggestions = useSuggestions({
    celebrate: confetti.play ? celebrate : undefined,
    projectId,
    projectRead,
    // 引用预览允许从超出 HTTP 内联上限的文本中主动选区，不增加实际可发送的预算。
    read: async (file)=>{
      if(local || file.size<=attachmentLimit)return read(file);
      const text=await readAttachment(file,true);
      if(text.type!=="text")throw Error("图片或二进制文件超出当前接口限制，请缩小文件或切换本机 Codex");
      return text;
    },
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
    !plainText &&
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


  /** 预览确认后只附加正文，不替换原有文字、附件和模型选择。 */
  function appendText(content: string, manualPreference = false) {
    update({ ...draft, ...(manualPreference && { skipPreference: true }), text: text ? text + "\n\n" + content : content });
    requestAnimationFrame(() => editor.current?.focus());
  }
  const insertion = {
    disabled: busy || loading,
    space: 100000 - text.length - (text ? 2 : 0),
    insert: appendText,
  };
  const voiceLevel = ({低:"low",中:"medium",高:"high",极高:"xhigh"} as Record<string,string>)[String(prefs.appliedPreferences?.voiceDepth)];
  const voiceEffort = choice?.protocol==="codex" && codexModel?.model===choice.model &&
    codexModel.efforts.includes(voiceLevel) && !prefs.hiddenEfforts?.includes(voiceLevel) ? voiceLevel:undefined;
  const normalSend = useModifiedSend(text) ? "Mod+Enter" : "Enter";
  const sendLabel = keyLabel(prefs.desktopKeys?.发送消息 || normalSend);
  const last = turns.at(-1);
  const nextAction =
    running &&
    !answering &&
    steerReady &&
    local &&
    choice &&
    last &&
    followUpMode === "steer" &&
    compatibleSteer(last, choice, draft)
      ? "优先引导"
      : "排队";

  /** 回车单独输入斜杠命令时只修改本地模式，不发送给供应商。 */
  function submit(explicitQueue = false, reverse=false) {
    if (busy || loading) return;
    // 主编辑器的回车不能被误当成问题答案或静默排队。主动点击排队仍保留原有能力。
    if (answering && !explicitQueue) {
      editor.current?.closest(".chat-compose-wrap")?.parentElement
        ?.querySelector<HTMLButtonElement>(".chat-inquiry-top")?.focus({ preventScroll: true });
      return;
    }
    if (confettiCommand) return celebrate();
    if (!target || !choice) return;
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
    if (!command && !files.length) return;
    if (waiting) return markUnsent(choice.providerId);
    markUnsent(undefined);
    send(reverse);
  }

  /** 引用独立于正文，移除时保留问题及其他引用的顺序。 */
  function removeFile(index: number) {
    update({ ...draft, files: files.filter((_, i) => i !== index) });
    editor.current?.focus();
  }

  return (
    <div className="chat-width chat-compose-wrap" data-answering={answering}
      data-compact={answering && !text && !files.length && !draft.tool}>
      {queue}
      {confetti.layer}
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
      {unsent === choice?.providerId && unsent && !catalogError && (
        <div role="status" className="chat-warning">
          {waiting ? "模型信息还在加载，消息尚未发送。" : "模型已就绪，按 " + sendLabel + " 发送保留的草稿。"}
          <Icon label="关闭未发送提示" i={X} size={14} onClick={() => markUnsent(undefined)} />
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
          submit={() => submit()}
          rows={answering ? 1 : 2}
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
            preparing ? "" : answering ? "下一条消息 · 请在上方回答本轮问题" :
            !running && last?.awaitingReply ? "回复上一轮的待确认问题…" : preview ??
            (files.some((file) => file.slot) && !plan && !running
              ? "想针对这些资料问什么？"
              : plan
                ? "描述目标，先一起制定计划…"
                : running
                  ? "输入下一条消息，按 "+sendLabel+" "+nextAction+"…"
                  : plainText || editorTips === false ? "输入消息" : local
                    ? "输入消息，@ 引用资料，/ 命令，$ 技能"
                    : "输入消息，@ 引用资料，/ 命令")
          }
          value={text}
          maxLength={100000}
          onPaste={(e) => {
            if (plainText && e.clipboardData.getData("text/plain")) return;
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
            if (running && e.key==="Enter" && e.altKey && !e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.nativeEvent.isComposing){
              e.preventDefault(); if(!e.repeat)submit(false,true);return;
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
            markUnsent(undefined);
            if (target && !plainText) suggestions.changed(e.currentTarget);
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
          {prefs.appliedPreferences?.persistent&&local&&!plan&&!running&&!projectId&&!draft.codexMode&&!draft.tool&&!draft.skills?.length&&
            <label title="仅对当前模型的本次计划生效。每轮可能额外消耗额度，计划完成、等待回答、手动停止或发送新消息后结束。">
              未完成时
              <NativeSelect aria-label="自动续跑上限"
                value={choice && draft.continueWith === JSON.stringify(choice) ? draft.extraTurns ?? 1 : 0}
                onChange={(e) => {
                  const limit = Number(e.target.value);
                  update({ ...draft, continueWith: limit && choice ? JSON.stringify(choice) : undefined,
                    extraTurns: limit === 3 || limit === 5 ? limit : undefined });
                }}>
                <option value="0">不续跑</option>
                {[1, 3, 5].map((n) => <option key={n} value={n}>最多续跑 {n} 轮</option>)}
              </NativeSelect>
            </label>}
          {!running&&<Icon i={ClipboardList} label="查看本轮材料" title="核对本轮接收方、历史与引用" disabled={!target||busy||loading||(!text.trim()&&!files.length)} onClick={inspectMaterials}/>}
          <InstructionPicker
            projectId={projectId}
            {...insertion}
            memoryValue={draft.memory} onMemory={(memory)=>update({...draft,memory})}
            skip={draft.skipPreference}
            memory={choice?.protocol === "codex" ? (turns.length ? "started" : "new") : undefined}
            onSkip={(skip) => update({ ...draft, skipPreference: skip || undefined })}
          />
          {voiceInput && <DictationButton {...insertion} effort={voiceEffort} insert={content=>{
            if(!voiceEffort||!choice)return appendText(content);
            update({...draft,choice:{...choice,effort:voiceEffort},text:text?text+"\n\n"+content:content});
            requestAnimationFrame(()=>editor.current?.focus());
          }}/>}
          {permissions}
          <span className="flex" />
          <ChatModelControls
            {...{threadId, draft, providers, update, turns, history, codexModel, capabilities, reloadCatalog, settings, fail}}
            busy={busy || loading}
          />
          {running && !preparing && (text.trim() || files.length > 0) && (
            <button
              className="chat-enqueue"
              onMouseDown={(e) => e.preventDefault()}
              disabled={busy || loading || waiting || !target}
              onClick={() => {
                if (!suggestions.accept()) submit(true);
              }}
              title={(nextAction === "优先引导" ? "当前轮无法引导或已有待发消息时排队。" : "")+"待发消息及附件保存在本机，重启暂停"}
            >
              {nextAction}
            </button>
          )}
          <SendControl
            stop={running ? stop : undefined}
            disabled={suspended || busy || loading || waiting || (!target && !confettiCommand) || (!text.trim() && !files.length)}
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
            {target.codexAuthName && <><span title={accessAccount}>{target.codexAuthName}</span> · </>}
            {plan ? "计划模式 · " : ""}
            {waiting && !catalogError
              ? <PageLoading variant="inline" label="正在读取本机 Codex 推理强度" />
              : local
                ? draft.tool
                  ? "工具定义和调用结果会发送给 OpenAI"
                  : draft.skills?.length
                    ? "将发送所选 SKILL.md 正文给 OpenAI · 无终端、项目文件或 MCP 权限"
                     : plan || draft.codexMode
                      ? "对话和附件将发送至 OpenAI"
                      : "对话和引用将发送至 OpenAI"
                : "对话和附件将发送至 " + target.name}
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
        {running && !preparing && <span title="待发消息和附件保存在本机，重启后暂停">排队内容和附件存本机</span>}
        {preparing ? (
          <span>Esc 停止</span>
        ) : answering ? (
          <span>在上方回答本轮问题，另发消息请点排队</span>
        ) : editorTips === false ? null : (
          <span>
            {sendLabel} {running ? nextAction : "发送"} · {keyLabel(prefs.desktopKeys?.插入换行 || "Shift+Enter")} 换行
          </span>
        )}
      </div>
    </div>
  );
}
