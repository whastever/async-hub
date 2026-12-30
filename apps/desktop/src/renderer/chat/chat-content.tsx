import {UsageButton} from "../settings/models/request-usage";
import {TurnDiff} from "../development/turn-diff";
import {ContentButton,ContentImage,ContentThread,expandedTurn} from "./chat-parts";
import { Loading } from "../shared/loading";
import { QuestionRecap, type QuestionRecovery } from "./chat-question";
import {
  MentionPreview,
  mentionIcon,
  mentionTitle,
  questionText,
} from "./composer/chat-mentions";
import { accessLabels, accessMode } from "./project/chat-access-mode";
import { BriefContext } from "../brief/brief-context";
import { ChatIssue } from "./chat-issue";
import { ActivityLines, useDisclosure } from "./chat-activity-lines";
import { activityText, turnActivity, type TurnWait } from "./chat-progress";
import { TurnStats } from "./chat-stats";
import { streamEnd } from "./chat-stream";
import { fileSummary } from "./composer/chat-attachments";
import { useContext } from "react";
import { approvalLabels, parseSeed, publicChatReply, type ChatImageTiming } from "@orbit/protocol";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  Check,
  ChevronRight,
  ClipboardList,
  GitBranch,
  Pencil,
  RefreshCw,
  ImageIcon,
} from "lucide-react";
import { Answer } from "./reply/reply-markdown";
import { ReadAloud } from "./reply/reply-read-aloud";
import { CopyButton, ReplyImage } from "./reply/reply-tools";
import {
  label,

  type ChatContentRef,
  type ChatFile,
  type ChatTurn,
  type ChatStats,
} from "@orbit/protocol";
import { Icon } from "../shared/components";
export { Answer, CopyButton };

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

/** 复制和朗读共用屏幕上的公开答案，不依赖问题区是否展开。 */
function ReplyActions({ turn }: { turn: ChatTurn }) {
  const text = publicChatReply(turn);
  return text ? <><CopyButton text={text} /><ReadAloud text={text} /></> : null;
}

/** 执行中和结束时均从发送开始计时，避免准备阶段切换时反复归零。 */
function turnDuration(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return seconds + " 秒";
  return Math.floor(seconds / 60) + " 分钟" + (seconds % 60 ? " " + seconds % 60 + " 秒" : "");
}

/** 计时组件独立刷新，长回答无需每秒重新渲染 Markdown。 */
function TurnTime({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span className="chat-elapsed" title="从发送到现在的用时">
      {turnDuration(now - start)}
    </span>
  );
}

/** 只刷新占位文字。达到参考时长时显示约 90%，留出慢请求的余量。 */
function ImageEstimate({ timing }: { timing: ChatImageTiming }) {
  const [now, setNow] = useState(Date.now);
  const percent = Math.min(95, Math.floor(Math.max(0, now - timing.since) * 90 / timing.estimateMs));
  const waiting = percent < 95;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [waiting]);
  return <span className="chat-image-estimate" aria-live="off"
    title={(timing.historical ? "按近期生图耗时估算" : "暂无历史样本，按默认时长估算") + "，实际进度以成图为准"}>
    · 约 {percent}%
  </span>;
}

/** 中间帧与估算分别来自实际图片和耗时。历史图片不重播完成提示。 */
function TurnImages({ turn }: { turn: ChatTurn }) {
  const ready = turn.generatedImages ?? [];
  const [initialCount] = useState(ready.length);
  const slots =
    turn.imageSlots ?? (turn.imageGeneration ? [null] : ready.map((_, i) => i));
  if (!slots.length) return null;
  return (
    <div className="chat-turn-images">
      {slots.map((slot, index) =>
        typeof slot === "number" ? (
          <ReplyImage
            key={index}
            src={ready[slot]}
            showCompletion={slot >= initialCount}
            alt={`生成图片 ${index + 1}`}
          />
        ) : (
          <div className="chat-drawing" key={index} role="status">
            {slot ? (
              <img src={slot} alt="生成中的预览" />
            ) : (
              <ImageIcon size={36} strokeWidth={1.4} />
            )}
            <span>
              <Loading size={18} />
              正在生成图片{slots.length > 1 && " " + (index + 1)}
              {turn.imageTimings?.[index] && <ImageEstimate key={turn.imageTimings[index].since} timing={turn.imageTimings[index]} />}
            </span>
          </div>
        ),
      )}
    </div>
  );
}

/** 默认只呈现当前状态，结束后用总耗时展开真实的过程记录。 */
const Activity = memo(function Activity({
  turn,
  recovered,
  more,
  waiting,
  watch,
  memory,
}: {
  turn: ChatTurn;
  memory: Map<string,boolean>;
  waiting?: TurnWait;
  watch?: (node: HTMLSpanElement | null) => void;
  recovered?: ChatStats;
  more?:ReactNode;
}) {
  const thread=useContext(ContentThread);
  const state = turnActivity(turn, waiting);
  const { active: running, writing, label, resting } = state;
  const lines = turn.activity ?? [];
  const [expanded, expand] = useDisclosure(memory,turn.id,running &&
    (!state.final || !!state.running || !!waiting?.question || !!waiting?.approval));
  if (!running && !lines.length && !turn.progress && turn.elapsedMs === undefined && !turn.stats && !recovered && !turn.truncated)
    return null;
  const latest = turn.operations?.[lines.length - 1]?.kind && turn.operations[lines.length - 1].kind !== "note"
    ? "" : activityText(turn,lines.length-1).split("\n",1)[0].replace(/\*\*/g,"");
  const header = !running ? (
    <span className="chat-total" ref={watch}>
      {label} · {turn.elapsedMs === undefined ? "过程摘要" :
        turn.elapsedMs < 1000 ? "用时不到 1 秒" : "用时 " + turnDuration(turn.elapsedMs)}
    </span>
  ) : (
    <>
      {!resting && <Loading size={18} />}
      <span className="chat-stage-label" ref={watch} role="status">{label}</span>
      {!resting && <TurnTime start={turn.time} />}
    </>
  );
  // 只有绘图卡片时不提供空的折叠区。
  const drawingOnly = running && turn.imageGeneration &&
    lines.every((_, i) => turn.operations?.[i]?.kind === "draw" && turn.operations[i].state !== "failed");
  const activity = !drawingOnly && lines.length > 0 ? (
    <details
      className="chat-activity"
      data-running={running && !writing}
      open={expanded}
      onClickCapture={e => {
        const trigger = (e.target as Element).closest("summary");
        if (trigger && trigger.parentElement !== e.currentTarget) expand(true);
      }}
    >
      <summary onClick={e => { e.preventDefault(); expand(!expanded); }}>
        {header}
        {running && state.done > 0 && !drawingOnly && <span className="chat-action-count">已完成 {state.done} 项操作</span>}
        {state.issues && <span className="chat-operation-issues">{state.issues}</span>}
        <ChevronRight size={14} />
        {!expanded && running && latest && (
          <span className="chat-latest" role="status">
            {latest}
          </span>
        )}
      </summary>
      {expanded && <>{more}<ActivityLines turn={turn} memory={memory} /></>}
    </details>
  ) : null;
  return (
    <div className={running ? "chat-live-receipt" : "chat-receipt"}>
      {activity ?? (running ? <div className="chat-generating">{header}</div> : turn.elapsedMs !== undefined && header)}
      {!running && <TurnStats turn={turn} recovered={recovered} />}
      {!running && thread && <UsageButton scope={{thread,turn:turn.id}}/>}
      {running && waiting && !waiting.offline && (waiting.approval || waiting.question) && (
        <button type="button" className="link chat-wait-link" onClick={() => {
          const target = document.querySelector<HTMLElement>(
            waiting.approval === "原生审批" ? ".chat-native" :
              waiting.approval ? 'dialog[aria-label="允许调用工具？"]' : ".chat-inquiry-top");
          // 只定位，不代替用户点选、提交或授予权限。
          if (!target) return;
          if (waiting.approval) target.tabIndex = -1;
          target.focus({preventScroll:true});
          target.scrollIntoView({block:"nearest"});
        }}>{waiting.approval ? "定位审批" : "定位问题"}</button>
      )}
    </div>
  );
});

/** 仅展示用户亲自选取的文件，图片预览直接来自选中的内嵌数据。 */
export function Attachments({
  persistent = false,
  deferred,
  files,
  remove,
}: {
  files: ChatFile[];
  deferred?: ChatTurn;
  persistent?: boolean;
  remove?: (index: number) => ReactNode;
}) {
  const [view, inspect] = useState<ChatFile>();
  const [loaded, preview] = useState<{key:string;file:ChatFile}>();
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
        const part=deferred?.content?.find(ref=>ref.kind==="file"&&ref.index===i);
        const hint = f.slot
          ? (f.mention?.source.kind ?? "文件") + " · " + title + (persistent ? " · 当前对话可继续使用" : " · 仅本轮发送")
          : title;
        return (
          <div
            key={i}
            data-reference={!!f.slot}
            title={f.type === "file" && !part ? hint + " · " + fileSummary(f) : hint}
          >
            {part && deferred ? <ContentButton className="mention-label" part={part} turn={deferred.id}
              label={"预览 "+f.name} apply={data=>preview({key:part.key,file:{...f,data}})}>
              {f.type.startsWith("image/")?<ImageIcon size={15}/>:<Source size={15}/>}
              {multiple && f.slot && <small>{f.slot}</small>}
              <span>{title}</span>
            </ContentButton> : <button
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
            </button>}
            {remove?.(i)}
          </div>
        );
      })}
      {loaded && deferred?.content?.some(ref=>ref.key===loaded.key) &&
        <MentionPreview persistent={persistent} file={loaded.file} close={()=>preview(undefined)}/>}
      {view && files.includes(view) && (
        <MentionPreview persistent={persistent} file={view} close={() => inspect(undefined)} />
      )}
    </div>
  );
}

/** 直接开发仅在开头和权限变化时标注，停止或失败时仍提醒修改不会回滚。 */
function DirectSegment({ turn, previous }: { turn: ChatTurn; previous?: ChatTurn }) {
  const scope = turn.snapshot;
  if (!scope?.direct) return null;
  const changed = previous && turn.segment !== previous.segment;
  const interrupted = turn.status === "已停止" || turn.status === "失败";
  const parts = [];
  if (!previous || changed || previous.snapshot?.direct !== scope.direct) {
    parts.push(scope.name);
    parts.push(accessLabels.direct);
    parts.push(approvalLabels[scope.direct]);
    if (changed) parts.push("不带上文");
  }
  if (interrupted) parts.push("修改不会回滚");
  if (!parts.length) return null;
  return (
    <div className="chat-segment" title={scope.worktree ? "修改保留在工作树" : "直接修改原文件"}>
      {parts.join(" · ")}
    </div>
  );
}

/** 只保存本窗口内的阅读位置，回到会话时优先定位原轮次。 */
export type ReadingPosition = { turn: string; offset: number; top: number; loaded:number };

type Props = {
  access?:import("@orbit/protocol").ChatReadAccess;
  memory: Map<string,boolean>;
  reading: Map<string,ReadingPosition>;
  earlier?: ()=>Promise<void>;
  loading?: boolean;
  jump?: {thread:string; turn:string};
  submission: number;
  preparingId?: string;
  waitingFor?: TurnWait;
  recovery?: QuestionRecovery;
  thread?: string;
  history?: Map<string, ChatStats>;
  turns: ChatTurn[];
  archived: boolean;
  fork: (t: ChatTurn, edit: boolean) => void;
  retry: (t: ChatTurn) => void;
  adopt: () => void;
};

/** 只观察末轮原状态行。流式长文越过视口或上翻时，沿用同一份公开计算，不改动滚动位置。 */
function useOutsideReceipt(node: HTMLSpanElement | null) {
  const [side, setSide] = useState<"above" | "below">();
  useLayoutEffect(() => {
    setSide(undefined);
    const viewport = node?.closest(".chat-transcript");
    if (!node || !viewport) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!node.isConnected || !entry.rootBounds) return;
      const line = entry.boundingClientRect;
      const box = entry.rootBounds;
      setSide(line.top < box.top - 1 ? "above" : line.bottom > box.bottom + 1 ? "below" : undefined);
    }, { root: viewport, threshold: [0, 1] });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return side;
}

/** 跟随新消息到底部，用户向上翻阅期间保持阅读位置。 */
export function Timeline({
  access,
  memory,
  reading,
  earlier,
  loading,
  jump,
  submission,
  preparingId,
  waitingFor,
  recovery,
  thread,
  history,
  turns: sourceTurns,
  archived,
  fork,
  retry,
  adopt,
}: Props) {
  const edit = useContext(BriefContext);
  const [parts,showParts]=useState(()=>new Map<string,string>());
  const turns=sourceTurns.map(turn=>expandedTurn(turn,parts));
  /** 仅替换被用户点开的公开字段，不把预览副本写回历史或模型上下文。 */
  function expandPart(turn:ChatTurn,kind:ChatContentRef["kind"],label:string) {
    const part=turn.content?.find(ref=>ref.kind===kind);
    if(!part)return null;
    return <ContentButton part={part} turn={turn.id} label={label} apply={text=>{
      const el=scroll.current;
      if(el){
        remember(el);
        const row=document.getElementById("chat-turn-"+turn.id);
        const node=row?.querySelector(kind==="receipt"?".chat-recovered-reply":kind==="reply"?".chat-content-preview":kind==="question"?".chat-bubble":".chat-activity");
        // 耗时读取期间如果用户移走了视线，不再抢回展开处。
        if(node && node.getBoundingClientRect().bottom>el.getBoundingClientRect().top &&
           node.getBoundingClientRect().top<el.getBoundingClientRect().bottom){
          expanding.current={id:turn.id,kind};
        }
        setAway(true);
      }
      showParts(prev=>new Map(prev).set(part.key,text));
    }}/>;
  }
  // 浏览器可能将被替换段落之后的按钮选为滚动锚点。恢复可见内容时校正这次自动移动。
  const expanding=useRef<{id:string;kind:ChatContentRef["kind"]}|undefined>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(() => !!thread && reading.has(thread));
  const previousSubmission = useRef(submission);
  useLayoutEffect(() => {
    if (previousSubmission.current === submission) return;
    previousSubmission.current = submission;
    setAway(false);
  }, [submission]);
  const anchor = useRef<{element:Element;top:number} | null>(null);
  const last = turns.at(-1);
  const [receipt, watch] = useState<HTMLSpanElement | null>(null);
  const outside = useOutsideReceipt(receipt);
  // 贴底动画短暂滞后时不在下方重复标题。历史阅读与正文持续输出不会隐藏在途状态。
  const pinned = last && (outside === "above" || (outside === "below" && away))
    ? turnActivity(last, waitingFor) : undefined;
  // 浏览器延迟派发滚动事件。记录实际写入位置，避免大段追加后把自动跟随误判为上翻。
  const autoTop = useRef(0);
  // 过程首行淘汰时同轮次高度可能不变，单靠轮次顶部不能保持正在阅读的操作位置。
  const readingOperation=useRef<{element:Element;offset:number;omitted:number} | null>(null);
  /** 从可见轮次取相对位置，新消息改变总高度时不以离底距离倒推。 */
  function remember(el: HTMLDivElement) {
    if (!thread) return;
    const box=el.getBoundingClientRect();
    const top=box.top;
    readingOperation.current=null;
    if(last?.status==="生成中" && last.activityEntries?.length){
      // 只在可见区取样，避免每次滚动遍历所有历史过程行。
      for(const ratio of [0.5,0.25,0.75]){
        const element=document.elementFromPoint(box.left+box.width/2,top+box.height*ratio)?.closest("[data-activity-order]");
        if(element?.closest(".chat-turn")?.id==="chat-turn-"+last.id){
          readingOperation.current={element,offset:element.getBoundingClientRect().top-top,omitted:last.omittedActivity?.lines??0};
          break;
        }
      }
    }
    const row = Array.from(el.querySelectorAll(".chat-turn")).find(item => item.getBoundingClientRect().bottom > top);
    if (row) reading.set(thread,{ turn:row.id, offset:row.getBoundingClientRect().top-top, top:el.scrollTop, loaded:turns.length });
  }
  useLayoutEffect(() => {
    const el = scroll.current!;
    const saved = thread && reading.get(thread);
    if (!saved) return;
    const target = document.getElementById(saved.turn);
    el.scrollTop = target && el.contains(target)
      ? el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset
      : saved.top;
    const change=expanding.current;
    expanding.current=undefined;
    if(change){
      const row=document.getElementById("chat-turn-"+change.id);
      const node=row?.querySelector(change.kind==="receipt"?".chat-recovered-reply":change.kind==="reply"?".chat-answer":change.kind==="question"?".chat-bubble":".chat-activity");
      if(node)el.scrollTop+=Math.min(0,node.getBoundingClientRect().top-el.getBoundingClientRect().top);
    }
  },[thread,reading,turns[0]?.id,parts]);
  useLayoutEffect(()=>{
    const point=readingOperation.current;
    const el=scroll.current;
    const omitted=last?.omittedActivity?.lines??0;
    if(!away || !el || !point || point.omitted===omitted || anchor.current || !el.contains(point.element))return;
    point.omitted=omitted;
    const shift=point.element.getBoundingClientRect().top-el.getBoundingClientRect().top-point.offset;
    if(Math.abs(shift)>0.5)el.scrollTop+=shift;
  },[away,last?.omittedActivity?.lines]);
  useLayoutEffect(() => {
    if (away) return;
    readingOperation.current=null;
    if (thread) reading.delete(thread);
    const el = scroll.current!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let previous = 0;
    /** 只平滑短距离增量。首屏、切换轮次和大量追赶直接定位，避免长时间滚动。 */
    function follow(now: number) {
      frame = 0;
      if (anchor.current) return;
      const bottom = el.scrollHeight - el.clientHeight;
      const gap = bottom - el.scrollTop;
      // 上翻可能先于 scroll 事件到达，不能用待执行的动画覆盖用户操作。
      if (el.scrollTop < autoTop.current - 1 && gap > 1) {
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
      // 明细收起后浏览器会先把滚动位置钳制到新底部，不能将这次回退判作主动上翻。
      autoTop.current = Math.min(autoTop.current, el.scrollHeight - el.clientHeight);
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
  }, [away, thread, reading]);
  useLayoutEffect(()=>{
    if(!jump || jump.thread!==thread)return;
    const el=scroll.current!;
    const row=document.getElementById("chat-turn-"+jump.turn);
    if(!row||!el.contains(row))return;
    el.scrollTop+=row.getBoundingClientRect().top-el.getBoundingClientRect().top;
    remember(el);
    setAway(el.scrollHeight-el.scrollTop-el.clientHeight>1);
  },[thread,jump]);
  return (
    <div className="chat-timeline">
      <div
        className="chat-transcript"
        style={{ overflowAnchor: away ? "auto" : "none" }}
        ref={scroll}
        onClickCapture={e => {
          if ((e.target as Element).closest(".chat-content-open")) {
            // 展开正文会显著增加总高度，让正文开头留在用户点击的位置附近。
            remember(e.currentTarget);
            setAway(true);
            return;
          }
          const trigger = (e.target as Element).closest(".chat-activity summary, .chat-operation-row");
          if (!trigger) return;
          const el = e.currentTarget;
          const point = anchor.current = {element:trigger,top:trigger.getBoundingClientRect().top};
          // 贴底时小幅变化继续跟随。展开长明细会挤出所点行时，固定该行供用户阅读。
          requestAnimationFrame(() => {
            if (anchor.current !== point) return;
            anchor.current = null;
            if (!trigger.isConnected) return;
            el.scrollTop += trigger.getBoundingClientRect().top - point.top;
            autoTop.current = el.scrollTop;
            const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (gap <= 1) setAway(false);
            else if (away || point.top - gap < el.getBoundingClientRect().top) {
              remember(el);
              setAway(true);
            } else {
              el.scrollTop = el.scrollHeight;
              autoTop.current = el.scrollTop;
            }
          });
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          // Retina 下 scrollTop 可有半像素，scrollHeight 却按整像素返回。
          if (!away && Math.abs(el.scrollTop - autoTop.current) <= 1) return;
          const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
          if (atEnd) autoTop.current = el.scrollTop;
          else remember(el);
          setAway(!atEnd);
        }}
      >
        <div className="chat-width">
          <ContentThread.Provider value={thread}>
          {earlier && <div className="chat-history-page">
            <button className="link" disabled={loading} onClick={()=>{
              remember(scroll.current!);
              setAway(true);
              void earlier();
            }}>{loading?"正在加载…":"加载更早的消息"}</button>
          </div>}
          {turns.map((t, index) => (
            <section key={t.id} id={"chat-turn-" + t.id} className="chat-turn" aria-label="对话轮次">
              {t.snapshot?.direct ? (
                <DirectSegment turn={t} previous={turns[index - 1]} />
              ) : t.segment !== turns[index - 1]?.segment && (
                <div className="chat-segment">
                  {t.snapshot?.development
                    ? accessLabels[accessMode(t.snapshot)] + " · " + t.snapshot.name
                    : t.snapshot
                      ? accessLabels.read + " · " + t.snapshot.name + " · " +
                        new Date(t.snapshot.captured).toLocaleString() + " 快照"
                      : t.handoff!==undefined?"文字交接 · 已核对 "+t.handoff+" 项":"普通对话"}
                  {" · 本段不自动携带上文"}
                </div>
              )}
              {t.snapshot?.development && (
                <div className="chat-segment">
                  {t.snapshot.development.kind === "verify"
                    ? "临时验证 · 变更不保留"
                    : t.snapshot.development.kind === "review"
                      ? accessLabels.review
                      : t.status === "生成中"
                        ? "正在副本中开发"
                        : t.status === "已完成" ? "本机开发副本 · 未回写" : "本轮未完成，执行结果请核对已保存版本"}
                  {" · v" + t.snapshot.development.revision}
                </div>
              )}
              {!!t.nativeDecisions?.length && (
                <details className="chat-decisions">
                  <summary>
                    原生审批 {t.nativeDecisions.length} ·{" "}
                    {t.nativeDecisions.at(-1)?.decision}
                  </summary>
                  {t.nativeDecisions.map((item, i) => (
                    <div key={i}>
                      {new Date(item.time).toLocaleTimeString()} · {item.kind} ·{" "}
                      {item.decision}
                      {item.resolved
                        ? " · 请求已结束"
                        : item.decision === "已失效"
                          ? ""
                          : t.status === "生成中"
                            ? " · 已答复，等待回执"
                            : " · 未确认回执"}
                    </div>
                  ))}
                  <small>
                    审批仅记录权限决定，执行结果请查看工具状态。{t.snapshot?.direct ? "评审未完成时可切换至请求批准。" : "整条命令提权、联网和扩大写入范围均不开放。"}
                  </small>
                </details>
              )}
              <div className="chat-question">
                <div className="chat-bubble">
                  <Attachments files={t.input.files} persistent={t.retainedReferences} deferred={t} />
                  {t.input.tool && (
                    <small>
                      所选工具 · {t.input.tool.label} / {t.input.tool.name}
                      <br />
                    </small>
                  )}
                  {questionText(t.input)}
                  {expandPart(t,"question","展开完整提问")}
                </div>
                <div className="chat-message-tools">
                  {t.choice.mode === "plan" && (
                    <span>
                      <ClipboardList size={12} />
                      计划
                    </span>
                  )}
                  <time>{label(t.time)}</time>
                  {!t.content?.some(ref=>ref.kind==="question") && questionText(t.input).trim() && (
                    <CopyButton text={questionText(t.input)} label="复制提问" />
                  )}
                  {!archived && t.id !== preparingId && (
                    <Icon
                      i={Pencil}
                      size={14}
                      label="编辑并创建分支"
                      onClick={() => fork(t, true)}
                    />
                  )}
                </div>
              </div>
              <Activity turn={t} watch={t === last ? watch : undefined} more={expandPart(t,"process","查看完整操作记录")} memory={memory} recovered={history?.get(t.id)} waiting={t === last ? waitingFor : undefined} />
              {t.imageError && t.imageError !== t.error &&
                !Object.values(t.operations ?? {}).some(op => op.error === t.imageError) && (
                <ChatIssue detail={t.imageError} prefix="此前生成图片失败 · " />
              )}
              {t.content?.some(ref=>ref.kind==="reply")
                ? <div className="chat-content-preview">{t.reply}{expandPart(t,"reply","展开完整回复")}</div>
                : t.reply && <StreamAnswer text={t.reply} running={t.status==="生成中"} />}
              {t.status === "已完成" && !!t.awaitingReply?.length && (
                <QuestionRecap groups={t.awaitingReply} turnId={t.id} reply={t.reply}
                  recovery={t === last ? recovery : undefined} />
              )}
              <TurnImages turn={t} />
              {t.changes && <TurnDiff key={access?.version??"closed"} turn={t} counts={t.changes} access={access}/>}
              {t.content?.filter(ref=>ref.kind==="image").map(ref=>
                <ContentImage key={ref.key} part={ref} turn={t.id} label={"生成图片 "+((ref.index??0)+1)}/> )}
              {expandPart(t,"error","展开完整报错")}
              {t.status !== "生成中" && (
                <>
                  {t.status !== "已完成" && (
                    t.error ? <ChatIssue
                      prefix={t.progress ? "最后阶段 · " + t.progress.stage + "　" : ""}
                      detail={Object.values(t.operations ?? {}).some(op => op.error === t.error)
                        ? "本轮未完成，请展开失败的操作查看详情" : t.error} />
                    : !t.delivery && <p role="status">{t.status === "失败" ? "生成失败" : "已停止生成"}</p>
                  )}
                  {t.receiptReply && <details className="chat-recovered-reply" open>
                    <summary>已从原账号找到本轮最终答复 · 仅供核对，不会续发</summary>
                    {t.content?.some(part=>part.kind==="receipt")
                      ? <div className="chat-content-preview">{t.receiptReply}{expandPart(t,"receipt","展开原生最终答复")}</div>
                      : <StreamAnswer text={t.receiptReply} running={false}/>}
                  </details>}
                  {t.delivery && !t.receiptReply && <p role="status" className="chat-delivery">
                    <strong>{t.delivery}</strong>
                    {t.delivery==="未发送" || t.delivery==="服务拒绝"
                      ? " · 请核对原输入和模型配置后重试"
                      : " · 请先在原账号核对执行结果。重试会发起新请求，可能重复执行或计费。"}
                  </p>}
                  <div className="chat-message-tools">
                    {t === last && outside === "above" && pinned && !pinned.active && (
                      <span className="chat-end-status">
                        {pinned.label}{pinned.issues && " · " + pinned.issues}
                      </span>
                    )}
                    {!t.content?.some(ref=>ref.kind==="reply") && <ReplyActions turn={t} />}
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
                  {t.status === "已完成" && t.choice.mode === "plan" && !t.content?.some(ref=>ref.kind==="question"||ref.kind==="reply") && (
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
          </ContentThread.Provider>
        </div>
      </div>
      {pinned?.active && (
        <div className="chat-width chat-running-status" aria-hidden="true">
          <span>{pinned.label}</span>
          {pinned.done > 0 && <small>已完成 {pinned.done} 项操作</small>}
          {pinned.issues && <small className="chat-operation-issues">{pinned.issues}</small>}
        </div>
      )}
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
