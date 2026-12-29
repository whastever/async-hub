import { useContext, useLayoutEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  MessageCircleQuestion,
  Mic,
  Pencil,
  X,
} from "lucide-react";
import {
  listsAllChoices,
  questionChoiceText,
  questionLabel,
  sameQuestions,
  type ChatQuestion,
  type ChatTurn,
} from "@orbit/protocol";
import { MessageInput } from "./composer/chat-input";
import { DesktopPrefs } from "../settings/desktop-preferences";
import { Icon } from "../shared/components";
import { DictationButton } from "../settings/voice/voice-settings";

type Reply = { option: number } | { text: string };

// 未提交答案只保留在当前窗口。原轮次已自然结束时，允许用户主动取回未发文字。
export type QuestionDrafts = Map<
  string,
  {
    id: string;
    turnId: string;
    questions: ChatQuestion["questions"];
    index: number;
    answers: Record<number, Reply>;
    collapsed: boolean;
  }
>;

/** 仅原窗口连续看到同一问题时留住编辑器。切换轮次、撤回、停止和失败都不能复用旧请求。 */
export function useQuestionCard(
  id: string | undefined,
  turn: ChatTurn | undefined,
  live: ChatQuestion | undefined,
  recovery: QuestionRecovery | undefined,
) {
  const [last, keep] = useState<{ id: string; request: ChatQuestion }>();
  const groups = turn?.awaitingReply;
  const group = !live && recovery && groups && last && last.id === id &&
    last.request.turnId === turn.id && (turn.status === "生成中" || turn.status === "已完成")
    ? groups.findIndex(q => sameQuestions(q, last.request.questions)) : -1;
  useLayoutEffect(() => {
    if (live && id) {
      keep(previous => previous?.id === id && previous.request.nonce === live.nonce
        ? previous : { id, request: live });
    } else if (group < 0) keep(undefined);
  }, [live, id, group]);
  if (group < 0 || !last || !groups || !recovery)
    return { request: live, handoff: undefined };
  // 完成通知可能先于本机落库。此时保留同一 DOM 和输入法状态，禁止再向旧轮发送。
  const offset = groups.slice(0, group).reduce((sum, g) => sum + g.length, 0);
  return {
    request: { ...last.request, questions: groups[group] },
    handoff: {
      ...recovery, group, offset, numbered: groups.length > 1 || groups[group].length > 1,
      close: () => keep(undefined),
    },
  };
}

/** 保留自填原文。转为下一轮草稿时，选项只填选择意向，多题按公开顺序编号。 */
function draftLine(value: string, index: number, numbered: boolean) {
  return numbered ? index + 1 + ". " + value : value;
}

/** 原生提问与下条消息分开编辑。选择或输入都需要明确提交，折叠卡片不会代替回答。 */
export function QuestionCard({
  id,
  request,
  pending,
  drafts,
  handoff,
  voiceSettings,
}: {
  drafts: QuestionDrafts;
  id: string;
  request: ChatQuestion;
  pending: number;
  handoff?: ReturnType<typeof useQuestionCard>["handoff"];
  voiceSettings: () => void;
}) {
  const { voiceInput } = useContext(DesktopPrefs);
  const { nonce, turnId, questions, blocking } = request;
  const [draft, setDraft] = useState(
    () =>
      drafts.get(nonce) ?? {
        id,
        turnId,
        questions,
        index: 0,
        answers: {} as Record<number, Reply>,
        collapsed: false,
      },
  );
  const { index, answers, collapsed } = draft;
  const [submitting, send] = useState(false);
  const sending = !handoff && (submitting || !!request.sending);
  const [error, fail] = useState("");
  // 关闭仅隐藏当前卡片，保留找回入口，不等同于向模型发出跳过指令。
  const [closed, setClosed] = useState(false);
  const heading = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const current = questions[index];
  const answer = answers[index];
  const text = answer && "text" in answer ? answer.text : "";
  const next = index + 1 < questions.length;
  const ready = answer && ("option" in answer || !!text.trim());

  // 仅从空的主编辑器接管键盘，保留用户正在输入的下一条消息、其他会话和系统弹窗的焦点。
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (
      active instanceof HTMLTextAreaElement &&
      !active.value &&
      active.matches(".chat-composer > textarea")
    ) {
      heading.current?.focus({ preventScroll: true });
    }
  }, [nonce]);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [index]);
  useLayoutEffect(() => {
    if (closed && handoff) handoff.close();
  }, [closed, handoff]);

  /** 切换页面或优先展示另一组阻塞问题时，记住本组的编辑位置。 */
  function change(value: Partial<typeof draft>) {
    if (sending) return;
    const nextDraft = { ...draft, questions, ...value };
    drafts.set(nonce, nextDraft);
    setDraft(nextDraft);
    fail("");
  }

  /** 同一个问题的自由输入与选项互斥，避免在后台附加默认答案。 */
  function choose(value: Reply) {
    change({ answers: { ...answers, [index]: value } });
  }

  /** 关闭、重开都留在当前问题，原轮已结束时由正文承接未发回答。 */
  function toggleCard() {
    if (sending) return;
    if (handoff) return handoff.close();
    if (closed) change({ collapsed: false });
    setClosed(!closed);
    requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
  }

  /** 只将用户核对过的文字插入当前题的选区，不改下一轮草稿或自动提交。 */
  function insertDictation(value: string) {
    const field = editor.current;
    if (!field || sending) return;
    const { selectionStart, selectionEnd } = field;
    const updated = text.slice(0, selectionStart) + value + text.slice(selectionEnd);
    if (updated.length > field.maxLength) return fail("回答过长，请缩短文字。");
    choose({ text: updated });
    requestAnimationFrame(() => {
      if (editor.current !== field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(selectionStart + value.length, selectionStart + value.length);
    });
  }

  /** 整组一次回传，陈旧或已关闭的请求不能转成新的用户消息。 */
  async function submit(skip = false) {
    if (sending || (!skip && !ready)) return;
    if (handoff && skip) return handoff.close();
    if (!skip && next) return change({ index: index + 1 });
    const values = questions.map((_, i) => answers[i]);
    const missing = values.findIndex(
      (v) => !v || ("text" in v && !v.text.trim()),
    );
    if (!skip && missing >= 0) return change({ index: missing });
    if (handoff) {
      if (handoff.disabled) return;
      const value = values.map((v, i) => draftLine(
        "text" in v ? v.text : questionChoiceText(questions[i].options, v.option),
        handoff.offset + i, handoff.numbered,
      )).join("\n");
      if (value.length > handoff.space) return fail("当前草稿空间不足，请先缩短主输入框中的内容。");
      handoff.insert(value);
      drafts.delete(nonce);
      handoff.close();
      return;
    }
    send(true);
    try {
      await window.hub.call({
        op: "chatAnswer",
        id,
        turnId,
        nonce,
        answers: skip ? [] : values,
      });
      drafts.delete(nonce);
    } catch (e) {
      fail((e as Error).message);
      send(false);
    }
  }

  if (closed)
    return (
      <div className="chat-width chat-inquiry-return">
        <button type="button" ref={heading} className="chat-inquiry-top" onClick={toggleCard}>
          <MessageCircleQuestion size={15} />
          重新打开本轮问题
          <small>{blocking ? "需要回答后继续" : "待答"}</small>
        </button>
      </div>
    );
  return (
    <section
      className="chat-width chat-inquiry"
      aria-label={handoff ? "待确认草稿" : "本轮问题"}
      data-mode={handoff ? "draft" : "live"}
      onKeyDown={(e) => {
        if (
          !e.currentTarget.contains(e.target as Node) ||
          e.nativeEvent.isComposing ||
          e.repeat ||
          e.ctrlKey ||
          e.metaKey ||
          e.altKey
        )
          return;
        if (e.key === "Escape") {
          e.stopPropagation();
          heading.current?.focus({ preventScroll: true });
          change({ collapsed: true });
        } else if (
          !collapsed &&
          !(e.target instanceof HTMLTextAreaElement) &&
          /^[1-9]$/.test(e.key) &&
          current.options[Number(e.key) - 1]
        ) {
          e.preventDefault();
          choose({ option: Number(e.key) - 1 });
        }
      }}
    >
      <div className="chat-inquiry-header">
        <button
          type="button"
          ref={heading}
          className="chat-inquiry-top"
          aria-expanded={!collapsed}
          onClick={() => change({ collapsed: !collapsed })}
        >
          <MessageCircleQuestion size={15} />
          <span>
            {collapsed ? current.question : current.header || "问题"}
            {questions.length > 1 &&
              " · " + (index + 1) + " / " + questions.length}
          </span>
          {pending > 1 && <small>另有 {pending - 1} 组</small>}
          <small>
            {handoff ? "本轮已结束 · 仅填入草稿" : sending ? "正在发送回答" : blocking ? "需要回答后继续" : "待答"}
          </small>
          {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
        <Icon i={X} size={15} label="关闭问题卡片" title={handoff ? "收起到正文" : "关闭卡片，保留待答问题"}
          disabled={sending} onClick={toggleCard} />
      </div>
      {!collapsed && (
        <>
          <div className="chat-inquiry-body" ref={body} key={index}>
            <p aria-live="polite">{current.question}</p>
            {current.options.map(({ label, description }, i) => {
              const selected =
                !!answer && "option" in answer && answer.option === i;
              return (
                <button
                  key={i}
                  type="button"
                  className="chat-inquiry-option"
                  aria-pressed={selected}
                  disabled={sending}
                  onClick={() => choose({ option: i })}
                >
                  <kbd>{i + 1}</kbd>
                  <span>
                    {questionLabel(label)}
                    {description && <small>{questionLabel(description)}</small>}
                  </span>
                  {selected && <Check size={16} />}
                </button>
              );
            })}
          </div>
          {error && (
            <p role="alert" className="danger">
              {error}
            </p>
          )}
          <div className="chat-inquiry-actions">
            <Pencil size={14} />
            <MessageInput
              ref={editor}
              aria-label="自填回答"
              rows={1}
              maxLength={8000}
              placeholder={
                current.options.length ? "或自行撰写回复" : "撰写回复"
              }
              value={text}
              readOnly={sending}
              submit={handoff ? undefined : () => void submit()}
              onChange={(e) => choose({ text: e.target.value })}
            />
            {voiceInput ? (
              <DictationButton key={index} answer disabled={sending}
                space={8000 - text.length} insert={insertDictation} />
            ) : (
              <Icon i={Mic} size={16} label="打开听写设置" title="在语音设置中开启听写"
                disabled={sending} onClick={voiceSettings} />
            )}
            {index > 0 && (
              <button
                type="button"
                disabled={sending}
                onClick={() => change({ index: index - 1 })}
              >
                上一题
              </button>
            )}
            <button
              type="button"
              disabled={sending}
              onClick={() => void submit(true)}
            >
              {handoff ? "收起到正文" : questions.length > 1 ? "跳过全部" : "跳过"}
            </button>
            <button
              type="button"
              disabled={sending || !ready || handoff?.disabled}
              onClick={() => void submit()}
            >
              {next ? "下一题" : handoff ? "填入草稿" : "发送"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

// 只给当前会话最后一轮传入可用的草稿入口，历史问题没有回传能力。
export type QuestionRecovery = {
  drafts: QuestionDrafts;
  id: string;
  insert: (value: string) => void;
  disabled: boolean;
  space: number;
  // 当前还在原位编辑的组不再在正文出现一份。
  editingGroup?: number;
};

/** 服务已收尾，选择随原轮次保留，只有当前对话最后一轮允许手动填入草稿。 */
export function QuestionRecap({
  groups,
  turnId,
  reply,
  recovery,
}: {
  groups: ChatQuestion["questions"][];
  turnId: string;
  reply: string;
  recovery?: QuestionRecovery;
}) {
  const panel = useRef<HTMLDetailsElement>(null);
  // 题面和原始选项相同才允许取回本窗口的回答，避免将另一组选择套在新问题上。
  const saved = recovery
    ? [...recovery.drafts.values()].filter(
        (d) => d.id === recovery.id && d.turnId === turnId,
      )
    : [];
  const rows = groups.flatMap((group, groupIndex) => {
    const draft = saved.find((d) => sameQuestions(d.questions, group));
    return group.map((q, index) => ({ q, groupIndex, answer: draft?.answers[index] }));
  });
  const unsent = rows.some(
    ({ answer }) => answer && ("option" in answer || answer.text.trim()),
  );
  // 原生异步卡片可能仅出现几秒。模型没列出选项或用户还在编辑时，收尾后仍直接可见。
  const [expanded, expand] = useState(() => {
    if (!recovery) return false;
    if (unsent) return true;
    return !listsAllChoices(reply, groups);
  });
  if (groups.length === 1 && recovery?.editingGroup === 0) return null;
  /** 只在用户明确点击时填入，保留已有主草稿，多个问题用序号区分。 */
  function choice(label: string, index: number, description?: string, option?: number) {
    const content = option === undefined ? label : questionChoiceText(rows[index].q.options, option);
    const value = draftLine(content, index, rows.length > 1);
    if (!recovery)
      return (
        <div className="chat-inquiry-option">
          <span>
            {label}
            {description && <small>{description}</small>}
          </span>
        </div>
      );
    const { disabled, space, insert } = recovery;
    return (
      <button
        type="button"
        className="chat-inquiry-option"
        disabled={disabled || value.length > space}
        title={value.length > space ? "当前草稿空间不足" : "填入下一轮草稿"}
        onClick={() => {
          if (panel.current) panel.current.open = false;
          insert(value);
        }}
      >
        <Pencil size={13} />
        <span>
          {label}
          {description && <small>{description}</small>}
        </span>
      </button>
    );
  }
  return (
    <details
      className="chat-recap"
      ref={panel}
      open={expanded}
      onToggle={(e) => expand(e.currentTarget.open)}
    >
      <summary>
        {!recovery
          ? "当时的待确认问题"
          : unsent
            ? "有未发送的回答 · 查看并填入草稿"
            : "待你确认 · " +
              (!expanded
                ? "查看上一轮问题"
                : rows.some(({ q }) => q.options.length)
                  ? "选择后填入草稿"
                  : "在下方回复")}
      </summary>
      <div className="chat-inquiry-body">
        {rows.map(({ q, answer, groupIndex }, i) => groupIndex !== recovery?.editingGroup && (
          <div key={i}>
            <p>
              {rows.length > 1 && i + 1 + ". "}
              {q.question}
            </p>
            {recovery &&
              answer &&
              "text" in answer &&
              answer.text.trim() &&
              choice(answer.text, i, "你未发送的回答")}
            {q.options.map((o, j) => (
              <div key={j}>
                {choice(
                  questionLabel(o.label),
                  i,
                  [
                    answer && "option" in answer && answer.option === j
                      ? "上次选中，尚未发送"
                      : "",
                    questionLabel(o.description),
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  j,
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </details>
  );
}
