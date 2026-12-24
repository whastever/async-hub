import { Loading } from "./loading";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Ellipsis, FileSearch, LocateFixed } from "lucide-react";
import { sameDestination, type ChatChoice, type ModelProvider } from "../../../../packages/protocol/src";
import { Icon } from "./components";
import { Answer, CopyButton } from "./chat-content";
import { MessageInput, SendControl } from "./chat-input";
import { defaultModel, ModelSelect, usable } from "./model-settings";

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

/** 复制按钮不触发画布定位，选中回复仍使用原来的轮次与原始正文。 */
export function DiscussionReply({
  text,
  selected,
  select,
  room,
  turn,
}: {
  text: string;
  selected: boolean;
  select: () => void;
  room: string;
  turn: string;
}) {
  return (
    <div
      className="dm-quote"
      data-part="回复"
      data-turn={turn}
      data-room={room}
      data-selected={selected}
      onClick={(e) => {
        if (
          !(e.target as Element).closest("button,summary,dialog") &&
          window.getSelection()?.isCollapsed
        )
          select();
      }}
    >
      <div className="chat-message-tools">
        <button className="link" aria-pressed={selected} onClick={select}>
          {selected ? <mark>回复</mark> : "回复"}
        </button>
        <CopyButton text={text} label="复制回复" />
      </div>
      <Answer text={text} />
    </div>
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
          placeholder={sending ? "可以先写下下一条消息…" : "继续讨论，或输入「拆成空状态和筛选」…"}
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
              "Enter 发送 · Shift Enter 换行"}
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
