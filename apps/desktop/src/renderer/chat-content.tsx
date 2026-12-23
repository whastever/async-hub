import {
  MentionPreview,
  mentionIcon,
  mentionTitle,
  questionText,
} from "./chat-mentions";
import { BriefContext } from "./brief-context";
import { TurnStats } from "./chat-stats";
import { streamBlocks, streamEnd } from "./chat-stream";
import { fileSummary } from "./chat-attachments";
import { useContext } from "react";
import { parseSeed } from "../../../../packages/protocol/src";
import {
  memo,
  useCallback,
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
  GitBranch,
  Pencil,
  RefreshCw,
  Wrench,
  LoaderCircle,
  Clock3,
  Layers,
} from "lucide-react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import gfm from "remark-gfm";
import {
  label,
  type ChatFile,
  type ChatTurn,
  type ChatStats,
} from "../../../../packages/protocol/src";
import { Icon, Sheet } from "./components";

/** 只在用户点击时写入剪贴板。失败时提示手动复制，不在错误消息中拼接原文。 */
export function CopyButton({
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

/** 高亮常见代码标记。只生成 React 文本节点，未知语言保持原文。 */
function codeTokens(text: string, language?: string) {
  if (!language ||
      !/^(?:js|jsx|ts|tsx|javascript|typescript|json|py|python|bash|sh|shell|zsh|sql|java|go|rust|css)$/i.test(language)) return text;
  const tokens = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`\n]*`|\/\/[^\n]*|#[^\n]*|-- [^\n]*|\b(?:const|let|var|function|class|import|export|from|as|return|if|else|for|while|in|of|async|await|new|throw|try|catch|def|fn|func|public|static|void|select|where|order|by|insert|into|update|and|or|node|npm|pnpm|echo|cd|true|false|null|none|\d+(?:\.\d+)?)\b)/gi;
  return text.split(tokens).map((part, i) => {
    if (!(i % 2)) return part;
    const kind = /^(?:#|\/\/|-- )/.test(part) ? "comment"
      : /^["'`]/.test(part) ? "string" : "keyword";
    return <span className={"chat-token-" + kind} key={i}>{part}</span>;
  });
}

// 允许随消息到达的图片数据，绝不自动读取模型指定的网络或本地路径。
const embeddedImage = /^data:image\/(?:svg\+xml|png|jpeg|gif|webp|avif)(?:;(?:charset=utf-8|utf8))?(?:;base64)?,/i;

/** SVG 始终通过浏览器的图片解码器展示，不注入页面或在独立文档中执行。 */
function ReplyImage({src,alt}:{src?:string;alt:string}) {
  const [broken,fail]=useState(false);
  const [preview,open]=useState(false);
  if(!src || !embeddedImage.test(src) || broken) {
    return <span className="chat-image-note">{alt} · {broken?"图片数据无法解析":"未提供内嵌图片"}
      {src && /^https?:\/\//i.test(src) && <CopyButton text={src} label="复制图片链接"/>}
    </span>;
  }
  return <>
    <button type="button" className="chat-reply-image" aria-label={"放大查看 "+alt} onClick={()=>open(true)}>
      <img src={src} alt={alt} onError={()=>fail(true)}/>
    </button>
    {preview && <Sheet title={alt} center wide close={()=>open(false)}>
      <img className="chat-image-large" alt={alt} src={src}/>
    </Sheet>}
  </>;
}

/** 只在完整 SVG 到达后提供预览，避免流式片段反复触发解码错误。 */
function svgSource(text:string) {
  const source=text.trim();
  if(!/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(source)||!/<\/svg>$/i.test(source))return;
  const normalized=source.replace(/<svg(?=[\s>])([^>]*)>/i,(tag:string,attrs:string)=>
    /\sxmlns\s*=/.test(attrs)?tag:'<svg xmlns="http://www.w3.org/2000/svg"'+attrs+'>');
  return "data:image/svg+xml;charset=utf-8,"+encodeURIComponent(normalized.replace(/[\uD800-\uDFFF]/gu,"�"));
}

/** 保留原始代码换行，按块复制时不带语言、行号和控制按钮。 */
function CodeBlock({ className, children }: ComponentProps<"code">) {
  const language = className?.match(/language-(\S+)/)?.[1];
  if (!language && !String(children).endsWith("\n"))
    return <code>{children}</code>;
  const svg=(!language||/^(svg|xml)$/i.test(language))?svgSource(String(children)):undefined;
  const code = (
    <div className="chat-code">
      <div className="between">
        <span>{language || "代码"}</span>
        <CopyButton
          text={String(children).replace(/\n$/, "")}
          label="复制代码"
        />
      </div>
      <pre>
        <code>{codeTokens(String(children), language)}</code>
      </pre>
    </div>
  );
  return svg ? <>
    <ReplyImage key={svg} src={svg} alt="SVG 插图"/>
    <details className="chat-svg-source"><summary>查看 SVG 源码</summary>{code}</details>
  </> : code;
}

// 不解析原始 HTML，不从模型输出加载外链或图片。链接可复制到用户选定的浏览器。
const components: Components = {
  pre: ({ children }) => <>{children}</>,
  code: CodeBlock,
  img: ({ src,alt }) => <ReplyImage key={src} src={src} alt={alt||"图片"}/>,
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
/** 已稳定的段落沿用上次解析结果，尾段继续使用相同的 GFM 和链接安全策略。 */
const MarkdownBlock = memo(function MarkdownBlock({ text }: { text: string }) {
  return (
    <Markdown
      skipHtml
      remarkPlugins={[gfm]}
      components={components}
      urlTransform={(url, key, node) =>
        key === "src" && node.tagName === "img" && embeddedImage.test(url)
          ? url
          : defaultUrlTransform(url)
      }
    >
      {text}
    </Markdown>
  );
});

/** 定稿始终整篇解析，保留跨段引用及完整 SVG 的原有语义。 */
export const Answer = memo(function Answer({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const svg = /^\s*<svg[\s>]/i.test(text) && /<\/svg>\s*$/i.test(text);
  const source = svg ? "~~~~svg\n" + text + "\n~~~~" : text;
  // GFM 会为缺失的列补空单元格，正文行无需等到换行才展示。
  const blocks = streaming ? streamBlocks(source) : [source];
  return (
    <div className="chat-answer">
      {blocks.map((block, i) => (
        <MarkdownBlock key={i} text={block} />
      ))}
    </div>
  );
});

/** 首包和切回会话时直接展示已有内容。随后只平滑追加，不重播历史。 */
function StreamAnswer({ text, running }: { text: string; running: boolean }) {
  const [visible, show] = useState(text);
  // 新一批到达时，从上一帧实际送出的进度继续，避免重启动画时回退。
  const cursor = useRef(text);
  useLayoutEffect(() => {
    if (!running || cursor.current === text) return;
    const start = cursor.current.length;
    if (
      !text.startsWith(cursor.current) ||
      streamEnd(text, start, 0) === text.length ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      cursor.current = text;
      show(text);
      return;
    }
    const began = performance.now();
    let frame: number;
    let painted = 0;
    /** 短批次分帧呈现，限制高刷屏上 Markdown 重排次数。 */
    function advance(now: number) {
      if (now - painted >= 24) {
        const end = streamEnd(text, start, now - began);
        if (end > cursor.current.length) {
          cursor.current = text.slice(0, end);
          show(cursor.current);
          painted = now;
        }
      }
      if (cursor.current.length < text.length)
        frame = requestAnimationFrame(advance);
    }
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [running, text]);
  return (
    <Answer
      text={running && text.startsWith(visible) ? visible : text}
      streaming={running}
    />
  );
}

/** 计时组件独立刷新，长回答无需每秒重新渲染 Markdown。 */
function TurnTime({ start, title }: { start: number; title: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.floor(Math.max(0, now - start) / 1000);
  return (
    <span className="chat-elapsed" title={title}>
      {seconds >= 60 ? Math.floor(seconds / 60) + " 分 " : ""}
      {seconds % 60} 秒
    </span>
  );
}

/** 只展示公开事件。生成期间允许主动收起，进入终态时自动折叠并停止计时。 */
const Activity = memo(function Activity({
  turn,
  recovered,
}: {
  turn: ChatTurn;
  recovered?: ChatStats;
}) {
  const stats = turn.stats ?? recovered;
  const running = turn.status === "生成中";
  const [expanded, expand] = useState(running);
  const progress = turn.progress;
  const writing = !!turn.reply && (!progress || progress.stage === "生成回复");
  // 部分网关只返回摘要和正文，没有阶段事件。首段绘制前收起，避免定稿时整段上移。
  useLayoutEffect(() => {
    if (!running || writing) expand(false);
  }, [running, writing]);
  const lines = turn.activity ?? [];
  const reasoning = progress?.reasoningMs ?? 0;
  if (!running && !lines.length && !progress && turn.elapsedMs === undefined)
    return null;
  const latest = lines.at(-1)?.trim().split("\n", 1)[0].replace(/\*\*/g, "");
  const stage = progress?.stage;
  const label = turn.imageGeneration
    ? "正在生成图片"
    : writing
      ? "正在生成回复"
      : stage === "联网搜索"
        ? "正在搜索网页"
        : stage === "准备上下文"
          ? "正在准备上下文"
          : stage === "等待响应"
            ? "等待模型响应"
            : "思考中";
  const header = !running ? (
    <>
      <Layers size={14} />
      <span>
        {stats?.toolCalls ? stats.toolCalls + " 项操作" : "过程摘要"}
      </span>
    </>
  ) : (
    <>
      {!writing ? (
        <LoaderCircle size={15} className="chat-spinner" />
      ) : (
        <Clock3 size={14} />
      )}
      <span>{label}</span>
      <TurnTime
        start={progress?.since ?? turn.time}
        title={progress ? "当前阶段用时" : "从发送到现在的用时"}
      />
      {reasoning > 0 && stage !== "推理中" && (
        <span className="chat-duration">
          推理 {(reasoning / 1000).toFixed(1)} 秒
        </span>
      )}
    </>
  );
  if (running && !lines.length)
    return (
      <div className="chat-generating" role="status">
        {header}
      </div>
    );
  const activity = lines.length ? (
    <details
      className="chat-activity"
      data-running={running}
      open={expanded}
      onToggle={(e) => expand(e.currentTarget.open)}
    >
      <summary>
        {header}
        <ChevronRight size={14} />
        {!expanded && running && (
          <span className="chat-latest" role="status">
            {latest}
          </span>
        )}
      </summary>
      <ol>
        {lines.map((line, index) => {
          const tool = index === turn.toolActivity;
          const current = running && index === lines.length - 1 && !turn.reply;
          return (
            <li
              key={index}
              data-current={current}
              data-tool={tool}
              role={current ? "status" : undefined}
            >
              {tool && <Wrench size={13} />}
              {tool && !running && line.startsWith("正在调用工具 · ")
                ? line.replace("正在调用工具 · ", "工具未返回 · ")
                : line.trim().replace(/\*\*/g, "")}
            </li>
          );
        })}
      </ol>
    </details>
  ) : null;
  if (running) return activity;
  return (
    <div className="chat-receipt">
      {activity}
      <TurnStats turn={turn} recovered={recovered} />
    </div>
  );
});

/** 仅展示用户亲自选取的文件，图片预览直接来自选中的内嵌数据。 */
export function Attachments({
  persistent = false,
  files,
  remove,
}: {
  files: ChatFile[];
  persistent?: boolean;
  remove?: (index: number) => ReactNode;
}) {
  const [view, inspect] = useState<ChatFile>();
  const strip = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);
  const pinned = useRef(true);
  // 浏览器可能在换行完成后才投递上一次自动滚动的事件，不能把旧位置当成用户上翻。
  const autoTop = useRef<number | undefined>(undefined);
  const editing = !!remove;
  /** 只调整附件区，避免连带移动会话和输入框。 */
  const follow = useCallback(() => {
    const row = strip.current;
    if (editing && pinned.current && row) {
      row.scrollTop = row.scrollHeight;
      autoTop.current = row.scrollTop;
    }
  }, [editing]);
  useLayoutEffect(() => {
    // 追加后跟随末项。用户回看时，窗口变窄或图片加载引起的换行不能抢走滚动位置。
    if (files.length > lastCount.current) pinned.current = true;
    lastCount.current = files.length;
    const row = strip.current;
    if (!editing || !row) return;
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(row);
    return () => observer.disconnect();
  }, [files.length, editing, follow]);
  if (!files.length) return null;
  const multiple = files.filter((f) => f.slot).length > 1;
  return (
    <div
      className="chat-files"
      ref={strip}
      onScroll={(e) => {
        const row = e.currentTarget;
        if (row.scrollTop === autoTop.current) return;
        autoTop.current = undefined;
        pinned.current = row.scrollHeight - row.scrollTop - row.clientHeight < 2;
      }}
    >
      {files.map((f, i) => {
        const Source = mentionIcon(f);
        const title = mentionTitle(f);
        const hint = f.slot
          ? (f.mention?.source.kind ?? "文件") + " · " + title + (persistent ? " · 当前对话可继续使用" : " · 仅本轮发送")
          : title;
        return (
          <div
            key={i}
            data-reference={!!f.slot}
            title={f.type === "file" ? hint + " · " + fileSummary(f) : hint}
          >
            <button
              type="button"
              className="mention-label"
              aria-label={"预览 " + f.name}
              onClick={() => inspect(f)}
            >
              {f.type === "text" || f.type === "file" ? (
                <Source size={15} />
              ) : (
                <img
                  alt={title}
                  src={"data:" + f.type + ";base64," + f.data}
                  onLoad={follow}
                />
              )}
              {multiple && f.slot && <small>{f.slot}</small>}
              <span>{title}</span>
            </button>
            {remove?.(i)}
          </div>
        );
      })}
      {view && files.includes(view) && (
        <MentionPreview persistent={persistent} file={view} close={() => inspect(undefined)} />
      )}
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
  // 时间线按会话挂载，异步补读不阻塞首屏，也不将历史统计带入后续模型请求。
  const [history, setHistory] = useState<Map<string, ChatStats>>();
  const missing = turns.some(
    (t) => !t.stats && t.status === "已完成" && t.choice.protocol === "codex",
  );
  useEffect(() => {
    if (!thread || !missing) return;
    let current = true;
    void window.hub
      .call({ op: "chatHistoryStats", id: thread })
      .then((rows) => {
        if (current) setHistory(new Map(rows.map((row) => [row.id, row.stats])));
      })
      .catch(() => {
        // 本机文件不可用时保留原有计时。
      });
    return () => {
      current = false;
    };
  }, [thread, missing]);
  const edit = useContext(BriefContext);
  const scroll = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const last = turns.at(-1);
  // 浏览器延迟派发滚动事件。记录实际写入位置，避免大段追加后把自动跟随误判为上翻。
  const autoTop = useRef(0);
  useLayoutEffect(() => {
    setAway(false);
  }, [last?.id]);
  useLayoutEffect(() => {
    if (away) return;
    const el = scroll.current!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let previous = 0;
    /** 只平滑短距离增量。首屏、切换轮次和大量追赶直接定位，避免长时间滚动。 */
    function follow(now: number) {
      frame = 0;
      const bottom = el.scrollHeight - el.clientHeight;
      const gap = bottom - el.scrollTop;
      // 上翻可能先于 scroll 事件到达，不能用待执行的动画覆盖用户操作。
      if (el.scrollTop < autoTop.current && gap > 1) {
        setAway(true);
        return;
      }
      const elapsed = now - previous;
      previous = now;
      if (gap <= 1 || gap >= el.clientHeight || reduced.matches) {
        el.scrollTop = bottom;
      } else {
        el.scrollTop += Math.max(1, gap * (1 - Math.exp(-elapsed / 48)));
        frame = requestAnimationFrame(follow);
      }
      autoTop.current = el.scrollTop;
    }
    // 图片、窗口和输入框尺寸变化共用一个跟随循环，不因连续追加反复重启动画。
    const observer = new ResizeObserver(() => {
      if (frame) return;
      previous = performance.now();
      frame = requestAnimationFrame(follow);
    });
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    el.scrollTop = el.scrollHeight;
    autoTop.current = el.scrollTop;
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [away, last?.id]);
  return (
    <div className="chat-timeline">
      <div
        className="chat-transcript"
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (!away && el.scrollTop === autoTop.current) return;
          setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
        }}
      >
        <div className="chat-width">
          {turns.map((t) => (
            <section key={t.id} className="chat-turn" aria-label="对话轮次">
              <div className="chat-question">
                <div className="chat-bubble">
                  <Attachments files={t.input.files} persistent={t.retainedReferences} />
                  {t.input.tool && (
                    <small>
                      所选工具 · {t.input.tool.label} / {t.input.tool.name}
                      <br />
                    </small>
                  )}
                  {questionText(t.input)}
                </div>
                <div className="chat-message-tools">
                  {t.choice.mode === "plan" && (
                    <span>
                      <ClipboardList size={12} />
                      计划
                    </span>
                  )}
                  <time>{label(t.time)}</time>
                  {questionText(t.input).trim() && (
                    <CopyButton text={questionText(t.input)} label="复制提问" />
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
              <Activity turn={t} recovered={history?.get(t.id)} />
              {t.reply && <StreamAnswer text={t.reply} running={t.status==="生成中"} />}
              {t.generatedImages?.map((src,i) => <ReplyImage key={i} src={src} alt={`生成图片 ${i+1}`}/>)}
              {t.status !== "生成中" && (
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
