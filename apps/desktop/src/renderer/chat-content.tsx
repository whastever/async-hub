import {
  MentionPreview,
  mentionIcon,
  mentionTitle,
  questionText,
} from "./chat-mentions";
import { BriefContext } from "./brief-context";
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
} from "lucide-react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import gfm from "remark-gfm";
import {
  label,
  type ChatFile,
  type ChatTurn,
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
/** 输入新问题时复用已完成回复的渲染结果。 */
export const Answer = memo(function Answer({ text }: { text: string }) {
  return (
    <div className="chat-answer">
      <Markdown skipHtml remarkPlugins={[gfm]} components={components}
        urlTransform={(url,key,node)=>key==="src" && node.tagName==="img" && embeddedImage.test(url)
          ? url : defaultUrlTransform(url)}>
        {/^\s*<svg[\s>]/i.test(text) && /<\/svg>\s*$/i.test(text) ? "~~~~svg\n"+text+"\n~~~~" : text}
      </Markdown>
    </div>
  );
});

/** 正文按帧追上增量，结束、回退和减少动态效果时直接使用完整原文。 */
function StreamAnswer({ text, running }: { text: string; running: boolean }) {
  const [visible, show] = useState(() => running ? "" : text);
  const target = useRef(text);
  useLayoutEffect(() => {
    target.current = text;
  }, [text]);
  useEffect(() => {
    if (!running || visible === text) return;
    if (!text.startsWith(visible) || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      show(text);
      return;
    }
    const frame = requestAnimationFrame(() => {
      const full = target.current;
      let end = visible.length + Math.max(2, Math.ceil((full.length - visible.length) / 4));
      if (/[\uD800-\uDBFF]/.test(full.charAt(end - 1))) end++;
      show(full.slice(0, end));
    });
    return () => cancelAnimationFrame(frame);
  }, [running, visible, text]);
  if (!running) return <Answer text={text} />;
  // 不把正在流入的一行表格当作完整行排版，避免列宽和标题来回跳动。
  const prefix = text.startsWith(visible) ? visible : text;
  const last = prefix.lastIndexOf("\n") + 1;
  const stable = /^\s*\|/.test(prefix.slice(last)) ? prefix.slice(0, last) : prefix;
  return stable ? <Answer text={stable} /> : null;
}

/** 计时组件独立刷新，长回答无需每秒重新渲染 Markdown。 */
function TurnTime({start, elapsed, title}: {start:number;elapsed?:number;title?:string}) {
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if(elapsed!==undefined)return;
    const timer=window.setInterval(()=>setNow(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[elapsed]);
  const seconds=Math.floor(Math.max(0,elapsed??(now-start))/1000);
  return <span className="chat-elapsed" title={title ?? "从发送到本轮结束，包含等待与生成时间"}>
    {seconds>=60?Math.floor(seconds/60)+" 分 ":""}{seconds%60} 秒
  </span>;
}

/** 只展示公开事件。生成期间允许主动收起，进入终态时自动折叠并停止计时。 */
const Activity = memo(function Activity({ turn }: { turn: ChatTurn }) {
  const running=turn.status==="生成中";
  const [expanded,expand]=useState(running);
  const progress = turn.progress;
  const writing = !!turn.reply && (!progress || progress.stage === "生成回复");
  useEffect(() => { if (!running || (writing && progress)) expand(false); }, [running, writing, !!progress]);
  const lines = turn.activity ?? [];
  const reasoning = progress?.reasoningMs ?? 0;
  if (!running && !lines.length && !progress) return null;
  const latest=lines.at(-1)?.trim().split("\n",1)[0].replace(/\*\*/g,"");
  const stage = progress?.stage;
  const label = !running ? lines.length ? "过程摘要" : "总用时"
    : turn.imageGeneration ? "正在生成图片"
    : writing ? "正在生成回复"
    : stage === "联网搜索" ? "正在搜索网页"
    : stage === "准备上下文" ? "正在准备上下文"
    : stage === "等待响应" ? "等待模型响应" : "思考中";
  const header = <>
    {running && !writing ? <LoaderCircle size={15} className="chat-spinner"/> : <Clock3 size={14}/>}
    <span>{label}</span>
    {(running || turn.elapsedMs !== undefined) &&
      <TurnTime start={running && progress ? progress.since : turn.time}
        elapsed={turn.elapsedMs} title={running && progress ? "当前阶段用时" : undefined}/>}
    {reasoning > 0 && stage !== "推理中" && <span className="chat-duration">推理 {(reasoning / 1000).toFixed(1)} 秒</span>}
    {!running && progress?.firstTextMs !== undefined && <span className="chat-duration">首字 {(progress.firstTextMs / 1000).toFixed(1)} 秒</span>}
  </>;
  if(!lines.length)return <div className="chat-generating" role="status">{header}</div>;
  return (
    <details className="chat-activity" data-running={running} open={expanded}
      onToggle={e=>expand(e.currentTarget.open)}>
      <summary>
        {header}
        <ChevronRight size={14}/>
        {!expanded&&running&&<span className="chat-latest" role="status">{latest}</span>}
      </summary>
      <ol>
        {lines.map((line,index)=>{
          const tool=index===turn.toolActivity;
          const current=running && index===lines.length-1 && !turn.reply;
          return <li key={index} data-current={current} data-tool={tool}
            role={current?"status":undefined}>
            {tool&&<Wrench size={13}/>}
            {tool && !running && line.startsWith("正在调用工具 · ") ?
              line.replace("正在调用工具 · ","工具未返回 · ") : line.trim().replace(/\*\*/g,"")}
          </li>;
        })}
      </ol>
    </details>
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
              <Activity turn={t} />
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
