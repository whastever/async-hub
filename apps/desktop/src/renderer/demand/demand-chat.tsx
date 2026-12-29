import { Loading } from "../shared/loading";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronDown, CircleCheck, Ellipsis, FileSearch, Link2, LocateFixed, Unlink } from "lucide-react";
import { label, sameDestination, type ChatChoice, type DemandTurn, type ModelProvider } from "@orbit/protocol";
import { Icon } from "../shared/components";
import { Answer, CopyButton } from "../chat/chat-content";
import { MessageInput, SendControl } from "../chat/composer/chat-input";
import { defaultModel, ModelSelect, usable } from "../settings/models/model-settings";

export type Consultation = {
  canvas: string;
  room: string;
  requestId: string;
  question: string;
};

/** 增量回复只在原讨论显示，不提供引用、采纳或恢复入口。 */
export function StreamingTurn({ job }: { job: Consultation }) {
  const [text, render] = useState("");
  const row = useRef<HTMLElement>(null);
  useEffect(() => {
    const { canvas, room, requestId } = job;
    let active = true;
    let timer: number;
    /** 串行读取，慢调用不能覆盖下一次或切换后的消息。 */
    async function read() {
      try {
        const reply = await window.hub.call({
          op: "demandProgress",
          canvas,
          room,
          requestId,
        });
        if (!active || reply === null) return;
        render(reply);
        timer = window.setTimeout(read, 180);
      } catch {
        if (active) render("");
      }
    }
    timer = window.setTimeout(read, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [job]);
  useLayoutEffect(() => {
    const el = row.current!;
    const log = el.parentElement!;
    let following = true;
    /** 向上翻阅时保留阅读位置，回到末尾再继续跟随。 */
    function track() {
      following = log.scrollHeight - log.scrollTop - log.clientHeight <= 70;
    }
    const resize = new ResizeObserver(() => {
      if (following) log.scrollTop = log.scrollHeight;
    });
    resize.observe(el);
    log.addEventListener("scroll", track);
    return () => {
      resize.disconnect();
      log.removeEventListener("scroll", track);
    };
  }, []);
  return (
    <article ref={row} className="dm-stream">
      <div className="chat-question">
        <div className="chat-bubble">{job.question}</div>
      </div>
      {text && <Answer text={text} streaming />}
      <div className="chat-generating" role="status">
        <Loading size={18} />
        {text ? "正在生成回复…" : "正在等待模型回复…"}
      </div>
    </article>
  );
}

/** 提问和普通对话共用气泡。角色只供读屏和定位使用，复制时始终使用提问原文。 */
export function DiscussionQuestion({ text, selected, select, room, turn }: MessageProps) {
  return (
    <div className="chat-question dm-question">
      <CopyButton text={text} label="复制提问" />
      <button className="dm-quote chat-bubble" data-part="提问" data-turn={turn} data-room={room}
        aria-label={"提问 · " + text} aria-pressed={selected} data-selected={selected} onClick={select}>
        {selected ? <mark>{text}</mark> : text}
      </button>
    </div>
  );
}

type MessageProps = {
  text: string;
  outline?: boolean;
  selected: boolean;
  select: () => void;
  room: string;
  turn: string;
};

/** 选中标记放在正文外，保留原话定位，也允许用键盘选中回复。 */
export function DiscussionReply({
  text,
  outline,
  selected,
  select,
  room,
  turn,
}: MessageProps) {
  return (
    <div
      className="dm-quote"
      data-part="回复"
      data-turn={turn}
      data-room={room}
      data-selected={selected}
      onClick={(e) => {
        if (
          !(e.target as Element).closest("button,summary,dialog,a,input") &&
          window.getSelection()?.isCollapsed
        )
          select();
      }}
    >
      <button className="dm-pick-reply" aria-label="选中回复" title={selected ? "已选中回复" : "选中回复"}
        aria-pressed={selected} onClick={select}>
        {selected ? <mark><CircleCheck size={15}/></mark> : <CircleCheck size={15}/>}
      </button>
      {outline ? <div className="chat-answer dm-outline-reply">{text}</div> : <Answer text={text} />}
    </div>
  );
}

/** 将轮次、用量和来源收在消息尾部，来源失效等影响阅读的状态仍由上层直接展示。 */
export function DiscussionTools({ message, ordinal, actions, children, detach }: {
  message: DemandTurn;
  ordinal: number;
  actions?: ReactNode;
  children?: ReactNode;
  detach: () => void;
}) {
  const [expanded, expand] = useState(false);
  const { answer, question, source, model, usage, archived, revision, time } = message;
  return (
    <>
      <div className="chat-message-tools dm-turn-tools">
        {answer && <CopyButton text={answer} label="复制回复" />}
        {actions || <span className="dm-turn-origin">{model || (source ? "来自对话" : "本机记录")}</span>}
        <button className="dm-turn-toggle" aria-label={`第 ${ordinal} 轮详情与更多操作`}
          title="本轮详情与更多操作" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {source && <Link2 size={13}/>}第 {ordinal} 轮<ChevronDown size={13}/>
        </button>
      </div>
      {expanded && <div className="dm-turn-info">
        <div>
          <span>{model || (source ? "原对话 · " + source.thread.slice(0, 8) : "本机记录")}</span>
          <span>修订 {revision}</span><time>{label(time)}</time>
          {usage && <span>输入 {usage.input} · 输出 {usage.output} tokens · 费用待核实</span>}
        </div>
        {children}
        {source && question && !archived && (
          <button className="dm-detach" onClick={detach}><Unlink size={13}/>解除关联</button>
        )}
      </div>}
    </>
  );
}

/** 对话菜单只展示引擎准入且仍匹配当前供应商、认证和协议的画布模型。 */
export function discussionCatalog(providers: ModelProvider[], choices: ChatChoice[]) {
  const project = providers.filter(p => p.allowProjects !== false);
  const available = choices.filter(c => usable(project, c));
  const preferred = defaultModel(project);
  return {
    providers: project.map(p => ({
      ...p,
      models: available.filter(c => c.providerId === p.id).map(c => c.model),
    })).filter(p => p.models.length),
    preferred: available.length === 1 ? available[0] : available.find(c =>
      preferred && c.model === preferred.model && sameDestination(c, preferred)),
  };
}

/** 复用聊天输入与发送控件，模型仅来自画布已验证的接收方，辅助操作不随回车触发。 */
export function DiscussionComposer({
  text,
  update,
  choice,
  providers,
  choose,
  disabled,
  sending,
  stop,
  send,
  action,
  editable,
  preview,
  locate,
  children,
}: {
  text: string;
  update: (value: string) => void;
  choice?: ChatChoice;
  providers: ModelProvider[];
  choose: (value: ChatChoice) => void;
  disabled: boolean;
  sending: boolean;
  stop?: () => void;
  send: () => void;
  action?: string;
  editable: boolean;
  preview: () => void;
  locate: () => void;
  children: ReactNode;
}) {
  const [menu, toggle] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const target = usable(providers, choice);
  const ready = Boolean(text.trim() && (action || target) && !disabled && !sending);
  // 生成结束后仅恢复闲置焦点，不打断其他面板的编辑。
  const last = useRef(sending);
  useLayoutEffect(() => {
    if (
      last.current &&
      !sending &&
      editor.current?.offsetParent &&
      document.activeElement === document.body
    )
      editor.current.focus({ preventScroll: true });
    last.current = sending;
  }, [sending]);
  return (
    <div className="dm-composer">
      <div className="chat-composer">
        <MessageInput
          aria-label="讨论输入"
          ref={editor}
          maxLength={4000}
          placeholder={sending ? "可以先写下下一条消息…" : editable ? "继续讨论，或描述你想怎样调整画布…" : "继续讨论…"}
          value={text}
          onChange={(e) => update(e.target.value)}
          submit={() => {
            if (ready) send();
          }}
          stop={stop}
          onKeyDown={(e) => {
            if (e.key === "Escape" && menu) {
              e.preventDefault();
              toggle(false);
            }
          }}
        />
        <div className="chat-controls">
          <Icon
            i={Ellipsis}
            label="更多操作"
            aria-expanded={menu}
            onClick={() => toggle(!menu)}
          />
          <Icon i={LocateFixed} label="定位任务" onClick={locate} />
          <span className="flex" />
          {providers.length ? (
            <ModelSelect label="咨询接收方" providers={providers} choice={choice} select={choose} disabled={sending} />
          ) : <span>暂无可用模型</span>}
          <Icon
            i={FileSearch}
            label="预览本轮依据"
            disabled={!ready || !!action}
            onClick={preview}
          />
          <SendControl send={send} stop={stop} disabled={!ready} />
        </div>
      </div>
      <div className="chat-hint">
        {action ? "Enter 本机"+action+" · 不发送给模型" : !providers.length
          ? "暂无模型 · 输入文字后可在本机记录"
          : !target
            ? choice ? "原模型不可用，请重新选择讨论模型" : "选择模型后即可发送"
            : (target.codexAuthName ? target.codexAuthName + " · " : "") +
              (editable ? "可调整画布" : "仅讨论") + " · Enter 发送 · Shift Enter 换行"}
      </div>
      {menu && (
        <div
          className="dm-extra"
          onClick={(e) => {
            if ((e.target as Element).closest("[data-discussion-action]"))
              toggle(false);
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}
