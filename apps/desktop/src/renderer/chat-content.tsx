import { BriefContext } from "./brief-context";
import { useContext } from "react";
import { parseSeed } from "../../../../packages/protocol/src";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  Check,
  ChevronRight,
  ClipboardList,
  Copy,
  FileText,
  GitBranch,
  Pencil,
  RefreshCw,
  SquareTerminal,
} from "lucide-react";
import Markdown, { type Components } from "react-markdown";
import gfm from "remark-gfm";
import {
  label,
  type ChatFile,
  type ChatTurn,
} from "../../../../packages/protocol/src";
import { Icon } from "./components";

/** 只在用户点击时写入剪贴板。失败时提示手动复制，不在错误消息中拼接原文。 */
function CopyButton({
  text,
  label = "复制消息",
}: {
  text: string;
  label?: string;
}) {
  const [state, set] = useState("");
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => set(""), 1800);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <Icon
      i={state === "已复制" ? Check : Copy}
      label={state || label}
      size={14}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          set("已复制");
        } catch {
          set("请手动复制");
        }
      }}
    >
      {state === "请手动复制" && <span role="alert">{state}</span>}
    </Icon>
  );
}

/** 保留原始代码换行，按块复制时不带语言、行号和控制按钮。 */
function CodeBlock({ className, children }: ComponentProps<"code">) {
  const language = className?.match(/language-(\S+)/)?.[1];
  if (!language && !String(children).endsWith("\n"))
    return <code>{children}</code>;
  return (
    <div className="chat-code">
      <div className="between">
        <span>{language || "代码"}</span>
        <CopyButton
          text={String(children).replace(/\n$/, "")}
          label="复制代码"
        />
      </div>
      <pre>
        <code>{children}</code>
      </pre>
    </div>
  );
}

// 不解析原始 HTML，不从模型输出加载外链或图片。链接可复制到用户选定的浏览器。
const components: Components = {
  pre: ({ children }) => <>{children}</>,
  code: CodeBlock,
  img: ({ alt }) => <span>〔图片{alt ? " · " + alt : ""}〕</span>,
  a: ({ href, children }) => (
    <span className="chat-url" title={href}>
      {children}
      {href && <CopyButton text={href} label="复制链接" />}
    </span>
  ),
  table: ({ children }) => (
    <div className="chat-table">
      <table>{children}</table>
    </div>
  ),
};
/** 输入新问题时复用已完成回复的渲染结果。 */
const Answer = memo(function Answer({ text }: { text: string }) {
  return (
    <div className="chat-answer">
      <Markdown skipHtml remarkPlugins={[gfm]} components={components}>
        {text}
      </Markdown>
    </div>
  );
});

/** 生成时显示最新公开步骤，结束后可展开回看。纯文本展示，避免把工具或模型说明当作可执行内容。 */
const Activity = memo(function Activity({ turn }: { turn: ChatTurn }) {
  const running = turn.status === "生成中" && !turn.reply;
  const lines = turn.activity;
  if (!lines?.length) return null;
  const latest = lines.at(-1)!.trim().split("\n", 1)[0].replace(/\*\*/g, "");
  return (
    <details className="chat-activity" data-running={running}>
      <summary>
        <SquareTerminal size={15} />
        <span role={running ? "status" : undefined}>
          {running ? latest || "正在生成摘要…" : "过程摘要 · " + lines.length}
        </span>
        <ChevronRight size={14} />
      </summary>
      <ol>
        {lines.map((line, index) => (
          <li key={index}>{line.trim().replace(/\*\*/g, "")}</li>
        ))}
      </ol>
    </details>
  );
});

/** 仅展示用户亲自选取的文件，图片预览直接来自选中的内嵌数据。 */
export function Attachments({
  files,
  remove,
}: {
  files: ChatFile[];
  remove?: (index: number) => ReactNode;
}) {
  if (!files.length) return null;
  return (
    <div className="chat-files">
      {files.map((f, i) => (
        <div key={i} title={f.name}>
          {f.type === "text" ? (
            <FileText size={16} />
          ) : (
            <img alt={f.name} src={"data:" + f.type + ";base64," + f.data} />
          )}
          <span>{f.name}</span>
          {remove?.(i)}
        </div>
      ))}
    </div>
  );
}

type Props = {
  thread?: string;
  turns: ChatTurn[];
  archived: boolean;
  fork: (t: ChatTurn, edit: boolean) => void;
  retry: (t: ChatTurn) => void;
  adopt: () => void;
};

/** 跟随新消息到底部，用户向上翻阅期间保持阅读位置。 */
export function Timeline({
  thread,
  turns,
  archived,
  fork,
  retry,
  adopt,
}: Props) {
  const edit = useContext(BriefContext);
  const scroll = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const last = turns.at(-1);
  useLayoutEffect(() => {
    const el = scroll.current!;
    if (away) return;
    // 输入框增高、窗口缩放和图片加载都会改变可见范围，即使没有新消息。
    const follow = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight;
    });
    follow.observe(el);
    follow.observe(el.firstElementChild!);
    el.scrollTop = el.scrollHeight;
    return () => follow.disconnect();
  }, [away]);
  useLayoutEffect(() => {
    setAway(false);
  }, [last?.id]);
  return (
    <div className="chat-timeline">
      <div
        className="chat-transcript"
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget;
          setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 70);
        }}
      >
        <div className="chat-width">
          {turns.map((t) => (
            <section key={t.id} className="chat-turn" aria-label="对话轮次">
              <div className="chat-question">
                <div className="chat-bubble">
                  <Attachments files={t.input.files} />
                  {t.input.tool && (
                    <small>
                      所选工具 · {t.input.tool.label} / {t.input.tool.name}
                      <br />
                    </small>
                  )}
                  {t.input.text}
                </div>
                <div className="chat-message-tools">
                  {t.choice.mode === "plan" && (
                    <span>
                      <ClipboardList size={12} />
                      计划
                    </span>
                  )}
                  <time>{label(t.time)}</time>
                  {t.input.text && (
                    <CopyButton text={t.input.text} label="复制提问" />
                  )}
                  {!archived && (
                    <Icon
                      i={Pencil}
                      size={14}
                      label="编辑并创建分支"
                      onClick={() => fork(t, true)}
                    />
                  )}
                </div>
              </div>
              <Activity turn={t} />
              {t.reply && <Answer text={t.reply} />}
              {t.status === "生成中" ? (
                (!t.activity?.length || t.reply) && (
                  <div className="chat-generating" role="status">
                    <SquareTerminal size={15} />
                    {t.reply ? "正在生成回复…" : "正在等待模型回复…"}
                  </div>
                )
              ) : (
                <>
                  {t.status !== "已完成" && (
                    <p role="status" className={t.error ? "danger" : ""}>
                      {t.error || "已停止生成"}
                    </p>
                  )}
                  <div className="chat-message-tools">
                    {t.reply && <CopyButton text={t.reply} />}
                    <Icon
                      i={GitBranch}
                      size={14}
                      label="从这里创建分支"
                      onClick={() => fork(t, false)}
                    />
                    {last === t && !archived && (
                      <Icon
                        i={RefreshCw}
                        size={14}
                        label={
                          t.status === "已完成" ? "在分支中重新生成" : "重试"
                        }
                        onClick={() => retry(t)}
                      />
                    )}
                    <span title={t.providerName + " · " + t.choice.model}>
                      {t.providerName} · {t.choice.model}
                    </span>
                  </div>
                  {t.status === "已完成" && t.choice.mode === "plan" && (
                    <button
                      className="btn chat-adopt"
                      onClick={() =>
                        edit({
                          seed: {
                            id: crypto.randomUUID(),
                            thread,
                            turn: t.id,
                            time: Date.now(),
                            ...parseSeed(t.input.text, t.reply),
                          },
                        })
                      }
                    >
                      转为任务草稿
                    </button>
                  )}
                  {t.status === "已完成" &&
                    t.choice.mode === "plan" &&
                    last === t &&
                    !archived && (
                      <button className="btn chat-adopt" onClick={adopt}>
                        <Check size={14} />
                        按此计划继续
                      </button>
                    )}
                </>
              )}
            </section>
          ))}
        </div>
      </div>
      {away && (
        <Icon
          i={ArrowDown}
          cls="chat-bottom"
          label="滚动到底部"
          onClick={() => setAway(false)}
        />
      )}
    </div>
  );
}
