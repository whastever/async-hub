import {MaterialRows} from "../chat/composer/chat-materials";
import { Suggestions, useSuggestions } from "./demand-suggestions";
import { Loading } from "../shared/loading";
import { BookmarkPlus, FilePlus2, GitBranch, GitMerge, PackageCheck, PencilLine } from "lucide-react";
import { SearchInput } from "../shared/search-input";
import {Gallery} from "./demand-gallery";
import {ChartColumn,Compass,Settings,FileText,Maximize2,Minimize2,X,ArrowLeft,ArrowUp,MessagesSquare,Play,SlidersHorizontal,Orbit,Network,ListChecks,Columns2,MessageCircle,RefreshCw,Undo2,Circle,CheckCircle2} from "lucide-react";
import {MetricsPanel} from "./demand-metrics";
import {PatternPanel} from "./demand-pattern";
import {TrialPanel} from "./demand-trial";
import { useState, useEffect, useRef, useLayoutEffect, type ReactNode } from "react";
import {
  demandIntent,mergeDemandDelta,sameDestination,
  demandKinds,
  flowTools,
  type Recipe,
  type ChatTurn,
  type ChatFile,
  type FlowPlan,
  type DemandPosition,
  type DemandDetails,
  type DemandNode,
  type DemandAction,
  type DemandChange,
  type DemandView,
  type DemandExcerpt,
  type DemandReplies,
  type DemandPreview,
  type ChatChoice,
  type KnowledgeReplies,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { ReadingPicker, blankReading, type ReadingDraft } from "../skills/knowledge";
import { reason } from "../connections/auth";
import { exchange } from "@orbit/protocol/flow/blocks";
import { outputs } from "@orbit/protocol/flow/routing";
import { WorkPanel } from "./demand-work";
import { discussionSteps,PlanPanel } from "./demand-plan";
import { CoveragePanel } from "./demand-coverage";
import { visibleTasks } from "./demand-filter";
import {DiscussionPanel, DraftSteps} from "../discussion/discussion";
import { DiscussionComposer, discussionCatalog, DiscussionQuestion, DiscussionReply, DiscussionTools, StreamingTurn, type Consultation } from "./demand-chat";
import { MessageInput } from "../chat/composer/chat-input";
import { ModelSelect, usable } from "../settings/models/model-settings";
import {canvasChildren} from "@orbit/protocol/flow/canvas-intent";
import type { Density } from "./demand-layout";
import {DemandMap, dropAction, needsReview, trail} from "./demand-map";
import { DocumentPane, type DocumentPage } from "./demand-document";
import { DemandWriter, type Writing } from "./demand-writer";
import { inheritedScopes, missingClauses, openQuestions } from "@orbit/protocol/demand/demand-manuscript";
import { FilePenLine, MessageSquarePlus, Sparkles } from "lucide-react";
import {ChevronRight,History,Search,Ellipsis,Clock3,GitFork,Layers3,PanelRightClose,PanelRightOpen,ArrowRight} from "lucide-react";
import "./demands.css";
import "./demand-map.css";
import "./demand-document.css";
import "./demand-studio.css";
const { call } = window.hub;
type Entry = {
  room?:string;
  note?: {node:string;annotation:string};
  canvas?: string;
  fromChat?: {
    room: string; question: string; choice?: ChatChoice; projectId?: string;
    mention: NonNullable<ChatFile["mention"]>;
  };
  trace?:DemandReplies['demandTrace'];
  thread?: string;
  turns?: ChatTurn[];
  goal?: string;
  scope?:string;
  project?:string;
  plan?: FlowPlan;
  space?: string;
  text?: string;
};
type Card = { request: DemandChange; data: DemandPreview; moveDraft?: { room: string; value: Draft } };
type Draft = {
  question: string;
  answer: string;
  reading: ReadingDraft;
  model?: ChatChoice;
  omit: string[];
  targets?: string[];
};
const blank: Draft = {
  question: "",
  answer: "",
  reading: blankReading,
  omit: [],
};
// 子页共用画布索引，切换时保留尚未提交的探索内容。
const canvasPages = [
  ["需求探索", Compass],
  ["需求管理", ListChecks],
  ["运行统计", ChartColumn],
  ["画布设置", Settings],
] as const;
type CanvasPage = typeof canvasPages[number][0];

/** 各业务页只提供入口依据，本窗口保留未发送草稿。 */
export function openDemands(detail: Entry) {
  window.dispatchEvent(new CustomEvent("orbit-demand", { detail }));
}
/** 独立于页面路由，卸载时移除入口监听。 */
export function DemandCenter({
  visible,
  settingsButton,
}: {
  visible: (on: boolean) => void;
  settingsButton: ReactNode;
}) {
  const [entry,set]=useState<Entry>(),[nested,embed]=useState(false);
  const drafts=useRef(new Map<string,Draft>());
  /** 从编辑器另存时保留原生对话框及其草稿，普通入口直接使用应用正文。 */
  function leave(){set(undefined);visible(false)}
  useEffect(()=>{
    /** 每次显式打开才装载来源，不默认勾选任何对话。 */
    function show(e:Event){
      const data=(e as CustomEvent<Entry>).detail;
      const overlay=!!document.querySelector("dialog[open]");
      embed(overlay);
      visible(!overlay);
      set(data.turns?.some(x=>x.status==="已完成")?data:{...data,thread:undefined});
    }
    window.addEventListener("orbit-demand",show);
    window.addEventListener("orbit-demand-leave",leave);
    return ()=>{
      window.removeEventListener("orbit-demand",show);
      window.removeEventListener("orbit-demand-leave",leave);
    }
  },[visible]);
  if(!entry)return null;
  const content = (
    <Studio
      key={entry.thread}
      entry={entry}
      drafts={drafts.current}
      exit={leave}
      nested={nested}
      settingsButton={settingsButton}
    />
  );
  return nested?<Sheet title="需求画布" wide center close={leave}>{content}</Sheet>:<main className="dm-page">{content}</main>;
}
type Dock = {
  host: HTMLDivElement | null;
  turns: ChatTurn[];
  recipient?: ChatChoice;
  expand: () => void;
};

/** 面板只绑定当前会话。调整宽度或收到新消息时保留选区和草稿修订。 */
export function ChatDemandDock({thread,turns,recipient,host,close}: Omit<Dock,"expand"> & {thread:string;close:()=>void}) {
  const [entry] = useState<Entry>({thread});
  const drafts = useRef(new Map<string,Draft>());
  const [wide, maximize] = useState(false);
  const [width, resize] = useState(44);
  // 单栏时把草稿输入放回可见面板，避免键盘焦点留在被隐藏的聊天栏。
  const container = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(()=>{
    const observer = new ResizeObserver(([box])=>setNarrow(box.contentRect.width < 700));
    observer.observe(container.current!.parentElement!);
    return ()=>observer.disconnect();
  },[]);
  return <div ref={container} className="chat-demand dm-page" data-wide={wide||narrow} style={{flexBasis:width+"%"}}>
    {!wide && !narrow && <div className="draft-divider" role="separator" aria-label="调整需求面板宽度"
      aria-orientation="vertical" tabIndex={0} aria-valuenow={width} aria-valuemin={30} aria-valuemax={65}
      onKeyDown={e=>{
        if(e.key==="ArrowLeft"||e.key==="ArrowRight"){
          e.preventDefault();
          resize(Math.min(65,Math.max(30,width+(e.key==="ArrowLeft"?2:-2))));
        }
      }}
      onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={e=>{
        if(!e.currentTarget.hasPointerCapture(e.pointerId))return;
        const box=e.currentTarget.parentElement!.parentElement!.getBoundingClientRect();
        resize(Math.min(65,Math.max(30,Math.round((box.right-e.clientX)*100/box.width))));
      }}/>}
    <div className="draft-bar">
      <FileText size={18}/><strong>需求草稿</strong><strong>需求画布</strong>
      {!narrow && <button className="icon" aria-label={wide?"恢复分屏":"展开需求面板"} onClick={()=>maximize(!wide)}>
        {wide?<Minimize2 size={16}/>:<Maximize2 size={16}/>}
      </button>}
      <button className="icon" aria-label="关闭" onClick={close}><X size={18}/></button>
    </div>
    <Studio entry={entry} exit={close} nested={false} drafts={drafts.current}
      dock={{turns,recipient,host:wide||narrow?null:host,expand:()=>maximize(true)}}/>
  </div>
}

/** 共用一份快照。浏览节点、输入房间与历史定位分开保存。 */
function Studio({
  dock,
  entry,
  nested,
  settingsButton,
  drafts,
  exit,
}: {
  dock?: Dock;
  entry: Entry;
  nested:boolean;
  settingsButton?: ReactNode;
  drafts: Map<string, Draft>;
  exit: () => void;
}) {
  const [tray,displayTray]=useState<"工具"|"历史"|"定位"|"进度"|"节点">();
  const [pageView, readPage] = useState<DocumentPage>();
  const [writing, startWriting] = useState<Writing>();
  // 仅在本窗口保留尚未确认的文案。候选不随普通对话或批注自动发送。
  const writerOpen = useRef(false);
  /** 预览期间锁定编辑对象；取消时作废尚未返回的卡片。 */
  function writer(next?: Writing) {
    if (busy || (next && (writerOpen.current || card))) return;
    writerOpen.current = !!next;
    previewNo.current++;
    show(undefined);
    fail("");
    startWriting(next);
  }
  /** 文稿是同一画布的阅读方式。历史阅读不改变输入房间或恢复主线。 */
  function documentPage(next?: DocumentPage) {
    displayTray(undefined);
    displayWork(false);
    displayPlan(false);
    displayCoverage(false);
    showPatterns(false);
    debug(false);
    search("");
    changeLayout(false);
    talk(false);
    readPage(next);
    if (current.current?.position.view === "对话") move({view:"分屏"});
  }
  const [links,displayLinks]=useState(false);
  const [density,displayDensity]=useState<Density>();
  const [split,resize]=useState(63);
  const [compact,condense]=useState(false);
  const [mobileChat,talk]=useState(false);
  const [undo,offerUndo]=useState<{canvas:string;revision:number;label:string}>();
  const [asList,changeLayout]=useState(false),[expanded,expand]=useState(!!entry.plan||!!entry.scope||!!entry.project),
    [threads,chooseThreads]=useState<{id:string;title:string}[]>();
  /** 仅在选择从对话整理时读取普通会话目录，由用户决定具体范围。 */
  async function pickThread(){
    if(threads)return chooseThreads(undefined);
    const data=await call({op:"chatList"});
    chooseThreads(data.threads.filter(t=>!t.archived));
  }
  const intent = demandIntent(entry.text ?? "");
  const [enabled,enable]=useState<boolean>(),[stopping,confirmStop]=useState(false);
  // 首页临时改选只随首问进入根讨论，其他节点仍按各自草稿和可用默认项选择。
  const [initialModel, selectInitialModel] = useState<ChatChoice>();
  const [{providers: discussions, preferred}, setCatalog] = useState(() => discussionCatalog([], []));
  // 首页提交和普通对话的显式投递各触发一次。重新打开、切换节点和同步画布都不能重发。
  const firstTurn = useRef<{canvas: string; room: string; draft: Draft} | undefined>(undefined);
  const creating = useRef(false);
  useEffect(()=>{void call({op:"demandMode"}).then(enable,()=>enable(false))},[]);
  const [index, list] = useState<DemandReplies["demandIndex"]>([]),
    [kb, knowledge] = useState<KnowledgeReplies["knowledgeIndex"]>(),
    [models, choices] = useState<ChatChoice[]>([]),
    [recipes, templates] = useState<Recipe[]>([]);
  const [goal, target] = useState(
      entry.goal ?? (intent.kind === "新建" ? intent.value : ""),
    ),
    [scope, limit] = useState(entry.scope??entry.plan?.scope ?? ""),
    [project, bind] = useState(""),
    [selected, select] = useState<string[]>(()=>dock?.turns.filter(t=>t.status==="已完成").slice(-1).map(t=>t.id)??[]),
    [ranges, clip] = useState<Record<string, DemandExcerpt>>({}),
    [planning, displayPlan] = useState(false),
    [coverage, displayCoverage] = useState(false),
    [coverageNode, assignCoverage] = useState<string>(),
    [requirement, highlightRequirement] = useState(""),
    [filter, filterGraph] = useState(""),
    [existing, link] = useState("");
  const [v, render] = useState<DemandView>(),
    [card, show] = useState<Card>(),
    [error, fail] = useState(""),
    [note, notice] = useState(""),
    [patterns,showPatterns]=useState(false),
    [debugging,debug]=useState(false),
    [working, displayWork] = useState(false),
    [busy, lock] = useState(false),
    [canvasPage, setCanvasPage] = useState<CanvasPage>("需求探索"),
    [removal, confirmRemoval] = useState<(DemandReplies["demandRemoval"] & {canvas:string;revision:number})>(),
    [query, search] = useState(""),
    [outputHit, reveal] = useState<{canvas:string;node:string;version:number;revision:number}>();
  // 额外材料的确认仅在本次打开的画布内沿用，普通问答无需预先授权。
  const approved = useRef(new Map<string, string>());
  const current = useRef<DemandView | undefined>(undefined),
    serial = useRef(0),
    queue = useRef(Promise.resolve()),
    epoch = useRef(0),
    // 独立序号防止切换对话后，较慢的接收方核验把旧预览重新显示。
    previewNo = useRef(0),
    // 只有本窗口刚收到的新回复需要跟到末尾，查看原话仍按已保存的位置恢复。
    followEnd = useRef(false),
    log = useRef<HTMLDivElement>(null),
    map = useRef<HTMLDivElement>(null),
    // 画布可以定位尚未挂载的节点，清单仍使用原生滚动。
    locateMap = useRef<((id: string) => void) | null>(null),
    panel = useRef<HTMLDivElement>(null),
    [tick, refresh] = useState(0);
  useEffect(()=>{
    if(!note)return;
    const timer=window.setTimeout(()=>notice(""),3500);
    return ()=>window.clearTimeout(timer);
  },[note]);
  useLayoutEffect(()=>{
    const observer=new ResizeObserver(([entry])=>condense(entry.contentRect.width<740));
    observer.observe(panel.current!);
    return ()=>observer.disconnect();
  },[]);
  /** 定位任务只改变画布，显式切换讨论才改变输入目标。 */
  function locateWork(id:string, plan=false) {
    reveal(undefined);
    displayTray(undefined);
    talk(true);
    displayPlan(plan);
    displayCoverage(false);
    displayWork(!plan);
    filterGraph("");
    move({focus:id,fold:[],view:"分屏"});
    requestAnimationFrame(() => {
      if (current.current?.position.focus !== id) return;
      locateMap.current?.(id);
      map.current?.querySelector(".dm-list-item[aria-pressed=true]")?.scrollIntoView({block:"nearest"});
    });
  }
  /** 统一显示协议拒绝，保留用户输入以便修订。 */
  async function run(fn: () => Promise<void>) {
    try {
      fail("");
      await fn();
    } catch (e) {
      fail(reason(e));
    }
  }
  /** 同步本窗口的选择，不用迟到的读取结果改写正在输入的房间。 */
  function paint(next?: DemandView) {
    if (current.current?.id !== next?.id) {
      readPage(undefined);
      displayDensity(undefined);
      startWriting(undefined);
      writerOpen.current = false;
      approved.current.clear();
      displayTray(undefined);
      offerUndo(undefined);
      talk(false);
      filterGraph("");
    }
    current.current = next;
    render(next);
  }
  /** 位置保存按顺序提交，旧修订只可重读。 */
  function move(change: Partial<DemandPosition>, save = true) {
    const b = current.current;
    if (!b) return;
    const position = { ...b.position, ...change };
    // 修订不变时也可能已换到另一条原话。已打开及在途卡片都不能借用新选择。
    if (
      !busy &&
      (["room", "focus", "turn", "part"] as const).some(
        (key) => position[key] !== b.position[key],
      )
    ) {
      previewNo.current++;
      show(undefined);
    }
    paint({ ...b, position });
    if (save)
      queue.current = queue.current
        .then(async () => {
          if (current.current?.id !== b.id) return;
          serial.current = await call({
            op: "demandPosition",
            canvas: b.id,
            revision: b.revision,
            position,
            serial: serial.current,
          });
        })
        .catch((e) => fail(reason(e)));
  }
  /** 画布卸载也会保存最后一次平移，不能写到刚打开的另一张画布。 */
  function moveMap(change: Partial<DemandPosition>) {
    if (current.current?.id === v?.id) move(change);
  }
  /** 首次打开与跨区间定位使用完整快照。 */
  async function open(
    canvas: string,
    room?: string,
    turn?: string,
    part: DemandPosition["part"] = "提问",
    preserve = false,
    followReply = false,
  ) {
    previewNo.current++;
    const t = ++epoch.current,
      old = current.current;
    await queue.current;
    // 同一画布的定位、编辑和推进共享当前基准。首次进入及跨画布读取完整窗口。
    let b:DemandView;
    if(old?.id===canvas && old.cursor && room){
      const patch=await call({op:"demandSync",canvas,room,around:turn,since:old.revision,known:old.cursor});
      b=mergeDemandDelta(old,patch);
      if(!b.events.length || b.events[0].revision===old.revision+1)b.events=[...old.events,...b.events].slice(-80);
    } else b = await call({ op: "demandRead", canvas, room, around: turn,windowed:true,withCursor:true });
    if (t !== epoch.current) return;
    reveal(undefined);
    confirmRemoval(undefined);
    if (turn && !preserve) {
      const m=b.messages.find(x=>x.id===turn);
      if(!m || m.gap || m.archived || !(part==="提问"?m.question:m.answer)) {
        search("");
        throw new Error("该侧原话已失效，请重新查找");
      }
    }
    if(!old&&b.serial===0)b.position.view="分屏";
    serial.current = b.serial;
    if (old?.id === canvas && room) b.position = old.position;
    setCanvasPage("需求探索");
    confirmStop(false);
    paint(b);
    show(undefined);
    search("");
    if (room && !preserve) {
      const r = b.rooms.find((x) => x.id === room) ?? b.rooms[0];
      move({
        room: r.id,
        focus: r.node,
        view: b.position.view === "画布" ? "分屏" : b.position.view,
        turn: !followReply && r.turns.includes(turn ?? "") ? turn : undefined,
        part,
        scroll: 0,
        fold: b.position.fold.filter(id=>!trail(b,r.node).some(n=>n.id===id)),
      });
    }
    followEnd.current = followReply;
    refresh((x) => x + 1);
  }
  /** 补读序号缺口。刷新撤权与删除的原话，即使画布本身没有新修订。 */
  useEffect(() => {
    let active = true,
      reading = false;
    // 基准摘要随已绘制快照保存，位置变化不会重复发送全部成果。
    const timer = setInterval(async () => {
      const b = current.current;
      if (!b || reading) return;
      reading = true;
      try {
        const delta = await call({
          op: "demandSync",
          canvas: b.id,
          known:b.cursor??{},
          since: b.revision,
          room: b.position.room,
          around: b.position.turn,
        });
        const next=mergeDemandDelta(b,delta);
        if (!active || current.current !== b || next.revision < b.revision)
          return;
        if (
          !next.rooms.some((r) => r.id === b.position.room) ||
          !next.nodes.some((n) => n.id === b.position.focus) ||
          (b.position.turn &&
            !next.rooms
              .find((r) => r.id === b.position.room)
              ?.turns.includes(b.position.turn))
        ) {
          serial.current = next.serial;
          paint(next);
          show(undefined);
          notice("选中项已被撤销，已返回可用位置");
          return;
        }
        if (
          next.messages.some(
            (m) =>
              !m.question &&
              b.messages.some((x) => x.id === m.id && x.question),
          )
        ) {
          show(undefined);
          search("");
          notice("部分来源已失效，请重新预览");
        }
        if (next.events.length) notice("已同步至 r" + next.revision);
        const synced={
          ...next,
          position: b.position,
          events: next.events.length&&next.events[0].revision>b.revision+1?next.events:[...b.events, ...next.events].slice(-80),
        };
        paint(synced);
      } catch(e) {
        if(active&&current.current===b&&reason(e).includes("该需求已删除")){
          paint();show(undefined);search("");notice("该需求已删除");list(await call({op:"demandIndex"}));
        }else if(active&&current.current===b&&reason(e).includes("讨论来源失效")){
          paint();show(undefined);search("");notice("讨论来源失效，已关闭相关画布");
        }else if (active && current.current === b) notice("同步中断，请刷新画布");
      } finally {
        reading = false;
      }
    }, 2500);
    return () => {
      active = false;
      clearInterval(timer);
      previewNo.current++;
      epoch.current++;
    };
  }, []);
  useEffect(() => {
    void run(async () => {
      const [i, k, r, l, providers] = await Promise.all([
        call({ op: "demandIndex" }),
        call({ op: "knowledgeIndex" }),
        call({ op: "recipeIndex" }),
        call({ op: "reviewList" }),
        call({ op: "chatProviders" }),
      ]);
      list(i);
      knowledge(k);
      templates(r);
      choices(l.choices);
      const catalog = discussionCatalog(providers, l.discussions);
      setCatalog(catalog);
      selectInitialModel(catalog.preferred);
      if(entry.canvas) await open(entry.canvas, entry.fromChat?.room??entry.note?.node??entry.room);
      if(entry.canvas&&current.current?.id===entry.canvas&&entry.note)documentPage(entry.note);
      if (entry.canvas && entry.fromChat) {
        const { room, question, choice, projectId, mention } = entry.fromChat;
        const ref = await call({ op: "chatMentionRead", projectId, source: mention.source });
        if (current.current?.id !== entry.canvas || current.current.position.room !== room) return;
        if (ref.mention?.version !== mention.version)
          throw new Error("引用的画布已有变化，未发送。请核对后重新引用");
        if (mention.start !== ref.mention.start || mention.end !== ref.mention.end)
          throw new Error("所选片段仅供引用。要操作画布，请在节点讨论中发送");
        const prior = drafts.get(room);
        if (prior && (prior.question || prior.answer || prior.reading !== blankReading || prior.omit.length))
          throw new Error("当前节点已有草稿，未覆盖。待发文字仍在普通对话中");
        const first = { ...blank, question, model: choice };
        drafts.set(room, first);
        refreshDraft(x => x + 1);
        if (choice?.mode === "chat" && usable(catalog.providers, choice) &&
            l.choices.some(m => m.model === choice.model && sameDestination(m, choice))) {
          firstTurn.current = { canvas: entry.canvas, room, draft: first };
        } else notice("原模型无法调整画布，请选择支持调整的模型再发送");
      }
      if(entry.trace){
        const x=entry.trace;
        const source=await call({op:"demandRead",canvas:x.canvas,windowed:true});
        const live=source.nodes.some(n=>n.id===x.node);
        await open(x.canvas,x.room??(live?x.node:x.canvas),x.turn,x.part);
        if(live){move({focus:x.node,view:"分屏",fold:[]});displayWork(true)}
        notice("原尝试 r"+x.revision+" · 第 "+x.generation+" 代 · "+(x.gap??"已定位关联原话"));
      }
      bind(
        entry.project??k.projects.find((p) => p.space && p.space === entry.space)?.key ?? "",
      );
    });
  }, [entry]);
  const pos = v?.position,
    room = v?.rooms.find((x) => x.id === pos?.room),
    focus = v?.nodes.find((x) => x.id === pos?.focus),
    node = v?.nodes.find((x) => x.id === room?.node);
  const suggestions = useSuggestions(v,v?.messages.find(x=>x.revision===v.revision && x.room===room?.id &&
    x.canvas?.kind==="待确认" && !x.archived && !x.gap && x.question && !room?.fork));
  const recommended = v?.nodes.find(x=>x.id===v.progress.recommendation?.node);
  const executing = v?.nodes.filter(n=>v.work?.attempts.some(a=>a.node===n.id&&!a.invalid&&["运行","排队","等待输入"].includes(a.state)))??[];
  const draft = (room && drafts.get(room.id)) || blank;
  // 每个房间只占用自己的输入框，后台讨论不锁住其他节点的操作。
  const [streams, setStreams] = useState<Consultation[]>([]);
  const inRoom = streams.find(job=>job.canvas===v?.id&&job.room===room?.id);
  const consulting = v?.rooms.filter(r=>v.pending.includes(r.id)||streams.some(job=>job.canvas===v.id&&job.room===r.id))??[];
  // 保留失效的选择供菜单提示重选，不能将待发草稿自动转给其他账号。
  const model = draft.model ?? preferred;
  const recipient = usable(discussions, model) ? model : undefined;
  const editable = !!recipient && !room?.fork &&
    models.some(m => m.model === recipient.model && sameDestination(m, recipient));
  /** 将所选节点绑定到主线草稿，用户确认输入后才发送。已有文字和附加材料保留。 */
  function askSelected(ids:string[],prompt:string) {
    if(!v||!ids.length||ids.length>60)return;
    const id=ids.includes(v.position.room)?v.position.room:ids[0];
    const prior=drafts.get(id)??blank;
    const question=[prior.question,prompt].filter(Boolean).join("\n");
    if(question.length>4000)return fail("合并后超过 4000 字，请先精简草稿");
    drafts.set(id,{...prior,model:prior.model??preferred,question,targets:ids});
    talk(true); move({view:"分屏"});
    void run(async()=>{
      await open(v.id,id,undefined,"提问",false,true);
      if(current.current?.position.room!==id)return;
      requestAnimationFrame(()=>log.current?.parentElement?.querySelector<HTMLElement>('[aria-label="讨论输入"]')?.focus());
    });
  }
  /** 普通发送由引擎核对实际材料，手动预览和拆解咨询始终展示确认卡。 */
  function consult(mode: "发送" | "预览" | "拆解" | "只讨论" | "梳理" | "核对") {
    const question = mode === "核对"
      ? "请核对当前需求的完整性，给出可逐项采纳的建议。先检查目标、范围、交付、可观察的验收，再检查冲突、遗漏的异常路径、决定依据和验证证据。按最新正式条款补齐有依据的缺口，不要重复建图或改写已完整的字段。无法确定的内容请按节点提出待澄清问题。"+(draft.question.trim()?"我的补充："+draft.question:"")
      : mode === "梳理" && !draft.question.trim()
      ? "请根据当前目标和讨论，梳理已明确的需求、可执行子项和待澄清问题。" : draft.question;
    if (!v || !room || !recipient || !question.trim() || busy || card || inRoom || v.pending.includes(room.id)) return;
    preview({
      kind: "咨询",
      targets: draft.targets,
      purpose: mode === "核对" ? "核对需求" : mode === "梳理" ? "梳理文稿" : mode === "拆解" ? "拆解建议" : editable && mode !== "只讨论" ? "画布" : "讨论",
      room: room.id,
      question,
      choice: recipient,
      library: { ...draft.reading.scope, project: v.project },
      files: draft.reading.files,
      omit: draft.omit,
    }, mode === "发送" || mode === "只讨论" || mode === "梳理" || mode === "核对");
  }
  // 等根讨论挂载后沿用普通发送，资料核对、流式输出、停止和失败恢复只有一套逻辑。
  useLayoutEffect(() => {
    const pending = firstTurn.current;
    if (!pending || busy || enabled === undefined) return;
    firstTurn.current = undefined;
    if (!enabled || pending.canvas !== v?.id || pending.room !== room?.id || pending.draft !== draft) return;
    consult("发送");
  }, [busy, v, room, draft, enabled]);
  /** 停止仅针对当前在途请求，切换房间不会中断原讨论。 */
  function stopConsultation() {
    if (!inRoom) return;
    const { canvas, room, requestId } = inRoom;
    void run(async () => { await call({ op: "demandStop", canvas, room, requestId }); });
  }
  /** 草稿地址固定在发起时的房间，异步附件读取也按原房间写回。 */
  function write(d: Partial<Draft>) {
    if (!room) return;
    const previous = drafts.get(room.id) ?? blank;
    drafts.set(room.id, { ...previous, model: previous.model ?? preferred, ...d });
    previewNo.current++;
    if (card?.request.action.kind === "咨询" && !busy) show(undefined);
    refreshDraft((x) => x + 1);
  }
  const [, refreshDraft] = useState(0);
  useLayoutEffect(() => {
    if (!pos) return;
    if (log.current) {
      log.current.scrollTop = followEnd.current ? log.current.scrollHeight : pos.scroll;
      followEnd.current = false;
      const anchor = log.current.querySelector("mark");
      if (anchor && !pos.scroll) anchor.scrollIntoView({ block: "center" });
    }
  }, [tick, pos?.view]);
  useLayoutEffect(() => {
    if (asList && pos && map.current) map.current.scrollTop = pos.listScroll ?? 0;
  }, [asList, tick, pos?.view, filter]);
  /** 所有按钮和自然语言共用预览，未采纳时不会创建正式记录。 */
  function preview(action: DemandAction, send = false, immediate = false, moveDraft?: Card["moveDraft"]) {
    if (busy) return;
    const attempt = ++previewNo.current;
    const item = index.find((x) => x.id === existing);
    const request: DemandChange = {
      op: "demandPreview",
      canvas:
        action.kind === "新建"
          ? crypto.randomUUID()
          : (v?.id ?? item?.id ?? ""),
      revision:
        action.kind === "新建" ? 0 : (v?.revision ?? item?.revision ?? 0),
      requestId: crypto.randomUUID(),
      action,
    };
    void run(async () => {
      const data = await call(request);
      if (attempt !== previewNo.current || current.current?.id !== v?.id)
        return;
      // 仅本人明确发起、可撤销且无执行影响的局部编辑可跳过二次点击。
      if (immediate && v && !data.previewOnly && current.current?.revision===request.revision &&
          (action.kind==="拆解" || action.kind==="编辑" || action.kind==="改计划" || action.kind==="撤销" || action.kind==="重做" || action.kind==="批注")) {
        decide(true,{request,data},true);
        return;
      }
      if (send && action.kind === "咨询" && action.purpose !== "拆解建议" &&
          data.scopeKey && !data.previewOnly &&
          (data.input?.materials?.length === 0 || approved.current.get(action.room) === data.scopeKey) &&
          current.current?.position.room === action.room &&
          current.current.revision === request.revision) {
        decide(true, { request, data });
        return;
      }
      show({ request, data, moveDraft });
      panel.current?.scrollTo(0, 0);
    });
  }
  /** 模型等待期间允许查看别处，回复不会强迫用户切换位置。 */
  function decide(accept: boolean, selected = card, immediate = false) {
    if (!selected || busy) return;
    const sequence=++previewNo.current;
    const { request } = selected,
      a = request.action,
      old = current.current,
      from = room?.id;
    const sending = accept && a.kind === "咨询";
    if(!sending)lock(true);
    // 发送后留出下一条输入，失败时仅在没有新输入的情况下恢复原稿。
    const nextDraft = sending ? { ...blank, model: a.choice } : undefined;
    if (sending && nextDraft) {
      approved.current.delete(a.room);
      drafts.set(a.room, nextDraft);
      show(undefined);
      setStreams(jobs=>[...jobs,{ canvas: request.canvas, requestId: request.requestId, room: a.room, question: a.question }]);
    }
    let completed = false;
    void run(async () => {
      const result = await call({
        ...request,
        op: "demandDecide",
        ticket: selected.data.ticket,
        accept,
      });
      if(!sending){
        show(undefined);
        startWriting(undefined);
        writerOpen.current = false;
      }
      if(result.status!=="已采纳" || (!sending && writing?.mode!=="文案" && writing?.mode!=="编辑"))
        notice(result.status);
      if (!accept) return;
      if (a.kind === "新建" && a.outline) {target("");limit("");bind("");expand(false);}
      if (a.kind === "咨询") {
        if (result.status !== "已采纳") return;
        completed = true;
        if (result.nextScopeKey && a.purpose !== "拆解建议" && current.current?.id === request.canvas && current.current.revision<=result.revision)
          approved.current.set(a.room, result.nextScopeKey);
      }
      if (a.kind==="拆解" && a.question && drafts.get(a.parent)===draft)
        drafts.set(a.parent,{...blank,model:draft.model});
      // 拖动和文字移动共用编辑卡片，只清理已确认且尚未改写的文字指令。
      const moveDraft = selected.moveDraft;
      if (result.status === "已采纳" && moveDraft && drafts.get(moveDraft.room) === moveDraft.value)
        drafts.set(moveDraft.room, { ...blank, model: moveDraft.value.model });
      if(a.kind==="记录" && a.decision) displayTray(undefined);
      if (a.kind === "记录" && !writing && drafts.get(a.room) === draft)
        drafts.set(a.room, { ...blank, model: draft.model });
      list(await call({ op: "demandIndex" }));
      if (result.status === "已撤销") {
        paint();
        link("");
        return;
      }
      if (
        old?.id !== current.current?.id ||
        from !== current.current?.position.room
      )
        return;
      if (sending && (current.current?.position.turn !== old?.position.turn ||
          previewNo.current!==sequence && current.current?.position.focus!==old?.position.focus))
        return;
      if (old && from && a.kind === "记录" && writing?.mode === "决定") {
        await open(old.id,from,old.position.turn,old.position.part,true);
        if (current.current?.id === old.id && pageView) readPage({node:a.room});
        return;
      }
      if (old && from && (a.kind === "批注" || a.kind === "整理文稿" || (a.kind === "编辑" && writing))) {
        await open(old.id,from,old.position.turn,old.position.part,true);
        const fresh = current.current;
        if (fresh?.id !== old.id || fresh.revision !== result.revision) return;
        if (a.kind === "批注") {
          notice("已保存到「" + fresh.nodes.find(n => n.id===a.node)?.name + "」");
          if (pageView) {
            if (pageView.revision) notice("已为此版本保存批注，可回到最新文稿查看");
            else readPage({node:a.node,annotation:request.requestId});
          }
        } else {
          filterGraph("");
          move({fold:fresh.position.fold.filter(id=>!trail(fresh,a.node).some(n=>n.id===id))});
          if (pageView) readPage({node:a.node});
          if (!fresh.work?.attempts.length && !fresh.pending.length && !fresh.nodes.some(n=>n.binding)) {
            notice("");
            offerUndo({canvas:old.id,revision:result.revision,label:"已更新需求文稿与画布"});
          } else notice("已更新需求文稿与画布");
        }
        return;
      }
      if (old && from && (immediate || a.kind==="拆解" && a.question)) {
        const keep=old.position;
        if(a.kind==="撤销"||a.kind==="重做"){
          // 被撤销的可能正是用户刚点开的节点。重新读取引擎选出的有效房间和消息窗口。
          await open(old.id);
          offerUndo(undefined);
          notice(a.kind==="重做"?"已重做":"已撤销");
          return;
        }
        const created=a.kind==="改计划"&&a.changes.length===1&&a.changes[0].op==="新增"?a.changes[0]:undefined;
        if(created){
          filterGraph("");
          await open(old.id,created.id,undefined,"提问",false,true);
          if(current.current?.revision===result.revision){
            move({view:keep.view});
            offerUndo({canvas:old.id,revision:result.revision,label:"已新增 "+created.name});
            requestAnimationFrame(()=>map.current?.focus({preventScroll:true}));
          }
          return;
        }
        await open(old.id,from,undefined,"提问",true);
        const fresh=current.current;
        if(!fresh || fresh.id!==old.id || fresh.position.room!==from)return;
        if (fresh.revision===result.revision) {
          const label=a.kind==="拆解"?"新增 "+a.names.join("、"):a.kind==="编辑"?"已更新 "+a.details.name:"已调整顺序";
          offerUndo({canvas:old.id,revision:result.revision,label});
          notice("");
          if (a.kind==="拆解") {
            filterGraph("");
            move({turn:undefined,part:undefined,fold:keep.fold.filter(id=>id!==a.parent)});
            requestAnimationFrame(()=>{if(log.current)log.current.scrollTop=log.current.scrollHeight});
          }
        }
        return;
      }
      if(a.kind==="探索"&&draft.question.trim()&&
          (branch?.[1]===a.name||draft.question.trim()===a.name)&&drafts.get(a.room)===draft) {
        drafts.set(a.room,{...blank,model:draft.model});
        drafts.set(result.room,{...blank,model:draft.model,question:a.name});
        displayTray(undefined);
      }
      if (a.kind === "推进任务" && old && result.canvas === old.id && from) {
        // 手动验收只移动查看位置，保留原会话、轮次和未发送草稿。
        if (current.current?.position.focus !== old.position.focus) return;
        await open(result.canvas, from, old.position.turn, old.position.part, true);
        const fresh = current.current;
        if (!fresh || fresh.id !== old.id || fresh.position.room !== from) return;
        const accepted = fresh.progress.states.find(x=>x.id===a.node)?.passed;
        const advance = (a.move.op==="验收" || a.move.op==="签收") && accepted;
        const next = advance && fresh.progress.recommendation?.node;
        if (next) {
          displayWork(false);
          notice("已通过 · 可选择下一项");
        }
        else if (a.move.op==="改选") locateWork(a.node);
        return;
      }
      if(a.kind==="提取路径"){notice("已保存路径 "+request.requestId.slice(0,8)+" v1，可在目标需求选择模板");return}
      if(dock && !old) dock.expand();
      await open(result.canvas, result.room, result.turn, sending ? "回复" : "提问",
        false, sending && a.purpose !== "拆解建议");
      const fresh = current.current;
      if (sending && a.purpose === "梳理文稿" && fresh?.id === result.canvas && fresh.revision === result.revision &&
          fresh.position.room === a.room && !writerOpen.current && previewNo.current <= sequence+2) {
        const turn = fresh.messages.find(x=>x.id===result.turn);
        const targetNode = fresh.nodes.find(n=>n.id===a.room);
        if (targetNode && turn?.outline && turn.answer && !turn.gap)
          writer({mode:"文案",node:targetNode,text:turn.answer,source:{room:a.room,turn:turn.id,part:"回复"}});
      }
      if (a.kind === "新建" && a.outline) {talk(false);move({view:"分屏"});}
      if (sending && fresh?.id === result.canvas && fresh.revision === result.revision &&
          fresh.position.room === result.room &&
          fresh.messages.find(x => x.id === result.turn)?.canvas?.kind === "已调整") {
        offerUndo({canvas: fresh.id, revision: fresh.revision, label: "已按对话调整画布"});
        filterGraph("");
        const parents = fresh.changes?.filter(x => x.revision === fresh.revision && x.op === "新增")
          .flatMap(x => trail(fresh, x.from[0]).map(n => n.id)) ?? [];
        if (parents.length) move({fold: fresh.position.fold.filter(id => !parents.includes(id))});
      }
      if(a.kind==="改计划"){
        displayPlan(false);
        if(a.review && fresh && fresh.revision===result.revision && fresh.id===result.canvas){
          filterGraph("");
          const parents=a.changes.flatMap(s=>s.op==="新增"?trail(fresh,s.parent).map(n=>n.id):[]);
          if(parents.length)move({fold:fresh.position.fold.filter(id=>!parents.includes(id))});
          if(!a.review.decision?.previous&&!fresh.work?.attempts.length&&!fresh.pending.length&&!fresh.nodes.some(n=>n.binding))
            offerUndo({canvas:fresh.id,revision:fresh.revision,label:"已更新需求与讨论记录"});
        }
      }
      if((a.kind==="记录"&&discussionSteps(a.question,a.room).length)||(a.kind==="咨询"&&a.purpose==="拆解建议")){
        displayPlan(true);displayCoverage(false);panel.current?.scrollTo(0,0)
      }
      if (a.kind === "探索" && a.before && old) {
        const q = old.messages.find((x) => x.id === a.turn);
        if (q) {
          drafts.set(result.room, { ...blank, question: q.question });
          refreshDraft((x) => x + 1);
        }
      }
    }).finally(() => {
      if (sending) {
        if (!completed && drafts.get(a.room) === nextDraft)
          drafts.set(a.room, { ...draft, question: a.question, omit: a.omit });
        setStreams(jobs=>jobs.filter(job=>job.requestId!==request.requestId));
      } else lock(false);
    });
  }
  /** 同名需求同时显示所属资料范围和稳定标识，失效项目不会降级显示为本机需求。 */
  function projectLabel(key?: string) {
    if (!key) return "独立本机需求";
    const project = kb?.projects.find((x) => x.key === key);
    return (project?.name ?? "资料项目失效") + " · " + key.slice(0, 8);
  }
  const directStart = !entry.thread && !entry.plan && !existing && !dock;
  const initialTarget = usable(discussions, initialModel);
  const canCreate = !!enabled && !busy && !card && (existing ? !!selected.length : !!goal.trim())
    && (!directStart || (!!kb && (!discussions.length || !!initialTarget)));
  /** 首页只建立本人输入的目标。提交成功后再发起咨询，发送失败时沿用已建立的根节点。 */
  async function startDiscussion() {
    if (creating.current || !directStart || !canCreate) return;
    creating.current = true;
    lock(true);
    const attempt = ++previewNo.current;
    const question = goal.trim();
    const request = {
      canvas: crypto.randomUUID(), revision: 0, requestId: crypto.randomUUID(),
      action: {kind: "新建" as const, goal: question, scope, project: project || undefined},
    };
    try {
      const data = await call({...request, op: "demandPreview"});
      if (attempt !== previewNo.current) return;
      if (data.previewOnly) throw new Error(data.previewOnly);
      const result = await call({...request, op: "demandDecide", ticket: data.ticket, accept: true});
      if (result.status !== "已采纳") throw new Error(result.status);
      const first = {...blank, model: initialModel, question};
      if (initialModel) drafts.set(result.room, first);
      target("");
      limit("");
      bind("");
      expand(false);
      void run(async () => list(await call({ op: "demandIndex" })));
      if (attempt !== previewNo.current) return;
      await open(result.canvas, result.room);
      if (current.current?.id !== result.canvas) return;
      talk(true);
      if (initialModel) firstTurn.current = {canvas: result.canvas, room: result.room, draft: first};
      else notice("已建立本机画布，暂无可用模型，未发送");
    } finally {
      creating.current = false;
      lock(false);
    }
  }
  /** 导入和关联时先核对明确选择的来源，禁止默认搬运全部聊天。 */
  function create() {
    if (!canCreate) return;
    if (directStart) return void run(startDiscussion);
    const source =
      entry.thread && selected.length
        ? {
            thread: entry.thread,
            turns: selected,
            excerpts: selected.flatMap((id) =>
              ranges[id] ? [ranges[id]] : [],
            ),
          }
        : undefined;
    if (existing) {
      if (!source) return fail("请选择要关联的轮次");
      preview({ kind: "关联", source });
    } else
      preview({
        kind: "新建",
        goal,
        scope,
        project: project || undefined,
        source,
        plan: entry.plan,
      });
  }
  const [wideCanvas,widen]=useState("");
  const projectWide=!!v&&wideCanvas===v.id;
  const [hits, results] = useState<DemandReplies["demandSearch"]>(),
    [page, paginate] = useState(0);
  useEffect(() => paginate(0), [query,projectWide]);
  useEffect(() => {
    const canvas = v?.id;
    results(undefined);
    if (!canvas || !query) return;
    let live = true;
    const timer = setTimeout(
      () =>
        void run(async () => {
          const data = await call({
            op: "demandSearch",
            canvas,
            query,
            projectWide,offset: page,
          });
          if (live) results(data);
        }),
      120,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [v?.id, v?.revision, query, page,projectWide]);
  /** 恢复是独立卡片，单纯定位或采纳结论不切换有效路径。 */
  function restore(turn: string) {
    if (v && room)
      preview({
        kind: "恢复主线",
        room: room.id,
        turn,
        path: v.rooms.find((r) => r.id === room.node)?.path?.revision ?? 0,
      });
  }
  const [guide,guideTo]=useState<{key:string;kind:string;target?:string}>();
  // 操作建议只在原修订、原讨论和原输入上可用，切换后不再借用旧列表。
  const guideKey=JSON.stringify([v?.id,v?.revision,room?.id,pos?.turn,draft.question]);
  const activeGuide=guide?.key===guideKey?guide:undefined;
  const marked = pos?.turn && v?.messages.find((x) => x.id === pos.turn);
  /** 文本仅用于提出操作，模型输出不会进入本入口。 */
  function parse() {
    const x = demandIntent(draft.question);
    if (!room || !pos) return;
    if(!room.fork&&discussionSteps(draft.question,room.id).length){
      preview({kind:"记录",room:room.id,question:draft.question,answer:draft.answer});
      return
    }
    if(v&&/^(第二个再拆一下|第二项再拆开)[。]?$/.test(draft.question.trim())){
      guideTo({key:guideKey,kind:"拆第二项"});return
    }
    if(v&&x.kind&&["待办","拆第二项","改方向","核验","下一步"].includes(x.kind)){
      guideTo({key:guideKey,kind:x.kind});
      return;
    }
    if (x.kind === "新建") {
      paint();
      target(x.value);
      select([]);
      link("");
      limit("");
      bind("");
      return;
    }
    if (x.kind === "任务操作") {
      if (!focus || room.fork || room.node !== focus.id)
        return fail(
          "正在讨论和正在查看的任务不一致，请先在正式任务中选择「在此讨论」",
        );
      if (
        (x.op === "开始" || x.op === "重试") &&
        !["人工", "审批"].includes(focus.kind)
      )
        return fail("请在任务推进中选择具体工作流或评审版本，再预览开始");
      preview({ kind: "推进任务", node: focus.id, move: { op: x.op } });
      return;
    }
    if (x.kind === "改计划") {
      displayPlan(true);
      displayCoverage(false);
      panel.current?.scrollTo(0, 0);
      return;
    }
    if (x.kind === "覆盖") {
      assignCoverage(undefined);
      displayPlan(false);
      displayCoverage(true);
      panel.current?.scrollTo(0, 0);
      return;
    }
    if (x.kind === "进度" && v) {
      const current = v.progress.states.find((x) => x.id === room.node);
      if (current)
        notice(
          [node?.name, current.stage, ...current.blocked, current.review].join(
            " · ",
          ),
        );
      return;
    }
    if (x.kind === "定位") {
      search(x.value);
      return;
    }
    if (!marked || !x.kind) return fail(x.hint ?? "请先定位一条原话");
    if (x.kind === "恢复主线") restore(marked.id);
    if (x.kind === "探索")
      preview({
        kind: "探索",
        name: x.value || "新方向",
        room: room.id,
        turn: marked.id,
        before: false,
      });
    if (x.kind === "决定") decision(marked.id, pos.part ?? "提问");
  }
  /** 短答默认关联上一轮选项，卡片可改选。 */
  function decision(turn: string, part: "提问" | "回复") {
    if (!room) return;
    const path = room.path?.active.includes(turn)
      ? room.path.active
      : room.turns;
    const ix = path.indexOf(turn);
    preview({
      kind: "决定",
      room: room.id,
      turn,
      part,
      question: part === "提问" && ix > 0 ? path[ix - 1] : turn,
      reason: "",
    });
  }
  /** 关联到实际原话所属分支，跨房间不得复用同号消息。 */
  function jump(id: string, part: DemandPosition["part"]) {
    const msg = v?.messages.find((m) => m.id === id);
    if (msg && v) void run(() => open(v.id, msg.room, id, part));
  }
  /** 单击同步输入目标，未发送文字按房间保存。仅查阅历史不会执行任务。 */
  function enter(id:string,turn?:string,part:DemandPosition["part"]="提问",edit=false){
    if(!v)return;
    displayTray(edit?"节点":undefined);
    displayWork(false);
    displayPlan(false);
    displayCoverage(false);
    showPatterns(false);
    debug(false);
    if(!edit)talk(true);
    void run(async()=>{
      await open(v.id,id,turn,part,false,!turn);
      if(current.current?.position.room!==id)return;
      requestAnimationFrame(()=>map.current?.querySelector(".dm-list-item[aria-pressed=true]")?.scrollIntoView({block:"nearest"}));
    });
  }
  /** 图上查看保留节点讨论的草稿，定位时展开祖先并清空筛选。 */
  function revealNode(id: string) {
    if (!v) return;
    documentPage();
    filterGraph("");
    void run(async()=>{
      await open(v.id,id,undefined,"提问",false,true);
      if (current.current?.position.room !== id) return;
      requestAnimationFrame(()=>locateMap.current?.(id));
    });
  }
  /** 批注仅应本人选择进入输入框，不覆盖已有草稿，也不自动提交。 */
  function bringNote(id:string,text:string) {
    const prior = drafts.get(id) ?? blank;
    const question = [prior.question,text].filter(Boolean).join("\n");
    if (question.length > 4000) return fail("合并后超过 4000 字，请先精简输入或分段复制批注");
    drafts.set(id,{...prior,model:prior.model??preferred,question});
    enter(id);
    notice("已带入节点输入框，核对后再发送");
  }
  /** 快速编辑仍需通过引擎票据，执行中、已有验收或存在绑定时必须查看实际影响。 */
  function changeMap(a:DemandAction){
    if(!v||!enabled||busy||card)return;
    const local=!v.work?.attempts.length&&!v.pending.length&&!v.nodes.some(n=>n.binding)
      && (a.kind==="拆解"||a.kind==="编辑"&&v.nodes.find(n=>n.id===a.node)?.parent===a.parent
        ||a.kind==="改计划"&&!a.source&&a.changes.length===1&&["排序","新增"].includes(a.changes[0].op)
        ||a.kind==="批注" || a.kind==="重做"&&!!v.history?.future.length
        ||a.kind==="撤销"&&!!v.history?.past.length);
    preview(a,false,local);
  }
  const plain=!draft.answer&&!draft.reading.files.length&&!draft.reading.scope.picks.length&&!draft.reading.scope.directions.length;
  const offline = !draft.targets && !discussions.length && !model && plain;
  const names=offline&&!room?.fork&&canvasChildren(draft.question);
  const branch=offline?draft.question.trim().match(/^(?:从这里)?探索[：: ]?([^？?。！!\n]{1,60})[。]?$/):null;
  const relocate=offline&&!room?.fork?draft.question.trim().match(/^把(.{1,80}?)(?:移动到|移到|放到)(.{1,80}?)(?:下面|下)[。]?$/):null;
  const anchor=pos?.turn??(room?.path?.active??room?.turns)?.at(-1);
  const changing=offline&&!room?.fork && /^(?:改成|改用|换成|替换为)[^?？\n]{1,120}$/.test(draft.question.trim());
  const localAction=names?"拆解":relocate?"预览移动":branch&&anchor?"探索":changing?"比较方案":
    offline&&draft.question.trim()?"预览记录":"";
  /** 没有模型时才显示和处理原有的本机快捷操作。 */
  function submitLocal(){
    if(!offline||!room||!node||!v)return;
    if(names)changeMap({kind:"拆解",parent:room.node,names,chain:false,question:draft.question});
    else if(relocate){
      const from=v.nodes.filter(n=>n.name===relocate[1].trim());
      const to=v.nodes.filter(n=>n.name===relocate[2].trim());
      if(from.length!==1||to.length!==1)return fail("没有唯一匹配的两个节点，请在图上拖动指定任务");
      const action=dropAction(v,from[0].id,to[0],"inside");
      if(!action)return fail("归属未变化或会形成循环，请核对移动目标");
      preview(action, false, false, {room:room.id, value:draft});
    }
    else if(branch&&anchor) preview({kind:"探索",room:room.id,turn:anchor,name:branch[1],before:false});
    else if(changing) {move({focus:room.node});displayTray("节点")}
    else preview({kind:"记录",room:room.id,question:draft.question,answer:""});
  }
  const review=v?.progress.states.filter(needsReview)??[];
  const currentState=v?.progress.states.find(s=>s.id===room?.node);
  const unresolved = openQuestions(v?.annotations);
  const scopes = inheritedScopes(v?.nodes??[]);
  const gaps = v?.nodes.filter(n=>missingClauses(n,scopes.get(n.id)).length).length;
  const allowWriting = !!enabled && !busy && !card;
  const activeBoard = !v?.work || ["草稿","推进中"].includes(v.work.phase);
  const richMap = (!!v && v.nodes.length <= 8 && (!!v.annotations?.length || !!v.changes?.some(x=>x.why==="整理文稿")));
  const confirmation = card && <CardPanel key={card.data.ticket} {...card}
    {...{busy,v,decide,preview}} edit={()=>show(undefined)}/>;
  const views=v&&(<div className="dm-segments" aria-label="视图">
              {(["对话","分屏","画布","清单"] as const).map(view=>{
                const Icon={"清单":ListChecks,"对话":MessageCircle,"分屏":Columns2,"画布":Network}[view];
                return <button key={view} aria-pressed={(asList&&v.position.view==="分屏"?"清单":v.position.view)===view} onClick={()=>{
                  readPage(undefined);
                  if(view==="画布")displayWork(false);
                  changeLayout(view==="清单");
                  move({view:view==="清单"?"分屏":view});
                }}><Icon size={14}/>{view}</button>
              })}
              </div>);
  const selectionControls = !v && <>
              {entry.thread&&<div className="dm-turns"><h3>{dock?"讨论范围":"选择讨论"} <small>已选 {selected.length} 轮</small></h3>
              {entry.thread &&
                (dock?.turns??entry.turns)
                  ?.filter((x) => x.status === "已完成")
                  .map((x, i) => (
                    <div key={x.id}>
                      <label>
                        <input
                          type="checkbox"
                          checked={selected.includes(x.id)}
                          onChange={(e) =>
                            select(
                              e.target.checked
                                ? [...selected, x.id]
                                : selected.filter((id) => id !== x.id),
                            )
                          }
                        />
                        <span><b>第 {i + 1} 轮</b> · {x.input.text.slice(0, 90)}{x.input.text.length>90?"…":""}</span>
                      </label>
                      {selected.includes(x.id) && (
                        <SelectExcerpt
                          value={
                            ranges[x.id] ?? {
                              turn: x.id,
                              files: [],
                              side: "问答",
                            }
                          }
                          turn={x}
                          set={(p) => clip({ ...ranges, [x.id]: p })}
                        />
                      )}
                    </div>
                  ))}
              </div>}
              {entry.thread && (
                <label className="draft-option">{dock && "需求去向"}<NativeSelect
                  aria-label="关联已有需求"
                  value={existing}
                  onChange={(e) => link(e.target.value)}
                >
                  <option value="">新建独立需求</option>
                  {index.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.goal} · {projectLabel(b.project)} · {b.id.slice(0, 8)}
                    </option>
                  ))}
                </NativeSelect></label>
              )}
  </>;
  /** 离开管理或设置时清除确认状态，防止下次进入沿用上一次授权。 */
  function switchCanvasPage(next: CanvasPage) {
    if (next === canvasPage) return;
    // 切换子页后不再展示上个页面迟到的打开结果和删除预览。
    epoch.current++;
    confirmRemoval(undefined);
    confirmStop(false);
    setCanvasPage(next);
    panel.current?.scrollTo(0, 0);
  }
  const discussion = !v && <>
              {entry.thread&&<DiscussionPanel
                selection={{thread:entry.thread,parts:(dock?.turns??entry.turns??[]).filter(t=>t.status==="已完成"&&selected.includes(t.id)).map(({id:turn})=>ranges[turn]??{turn,side:"问答",files:[]})}}
                models={models} recipient={dock?.recipient??entry.turns?.at(-1)?.choice} goal={goal}
                project={existing?index.find(x=>x.id===existing)?.project:project||undefined}
                canvas={existing||undefined} base={index.find(x=>x.id===existing)?.revision}
                dock={dock && {host:dock.host, selection:selectionControls, setGoal:target,
                  target:index.find(x=>x.id===existing)?.goal, link, confirming:!!card}}
                preview={preview} disabled={busy||!enabled||!!card}
              />}
  </>;
  return (
    <div role="region" aria-label="需求画布" className={"demand"+(!v?" dm-landing":" orbit-board")} ref={panel}>
        {!v&&!nested&&!dock&&<header className="dm-top">
          <button className="icon" aria-label="关闭" title="返回来源页" onClick={exit}><ArrowLeft size={18}/></button>
          <h1 className="flex">需求画布</h1>
          {settingsButton}
        </header>}
        {v&&<header className="dm-top orbit-head">
          <button className="icon" aria-label="全部需求" title="全部需求" onClick={()=>{
            epoch.current++;changeLayout(false);displayWork(false);displayCoverage(false);displayPlan(false);
            showPatterns(false);debug(false);paint();notice("");show(undefined);fail("");search("");
          }}><ArrowLeft size={17}/><span className="orbit-access">全部需求</span></button>
          <nav className="orbit-identity" aria-label="画布修订"><strong>
            <button className="orbit-goal" title={v.original} onClick={()=>enter(v.id)}>{v.nodes[0].name}</button>
            <small>r{v.revision}</small>
          </strong></nav>
          <span className="flex"/>
          <button className="dm-quiet" aria-label="查看任务进度" aria-expanded={tray==="进度"} onClick={()=>displayTray(tray==="进度"?undefined:"进度")}>
            <Loading size={18} />{executing.length+consulting.length} 项进行中
            <Clock3 size={15}/>{review.length} 项待确认
          </button>
          <button className="icon" title="查找节点或原话" aria-label="查找节点或原话" onClick={()=>{displayTray(tray==="定位"?undefined:"定位");requestAnimationFrame(()=>panel.current?.querySelector<HTMLInputElement>('[aria-label="查找位置"]')?.focus())}}><Search size={16}/></button>
          <button className="icon" title="历史" aria-label="历史" onClick={()=>displayTray(tray==="历史"?undefined:"历史")}><History size={16}/></button>
          <button className="icon" title="画布工具" aria-label="画布工具" onClick={()=>displayTray(tray==="工具"?undefined:"工具")}><Ellipsis size={18}/></button>
          {settingsButton}
          {!nested&&!dock&&<button className="icon" aria-label="关闭" title="返回来源页" onClick={exit}><X size={17}/></button>}
        </header>}
        {error && !writing && (
          <p role="alert" className="warn">
            {error}
          </p>
        )}
        {note && <small className="dm-feedback" role="status">{note}</small>}
        {v&&undo?.canvas===v.id&&undo.revision===v.revision&&!card&&<div className="orbit-undo" role="status">
          <span>{undo.label}</span><button className="link" disabled={busy} onClick={()=>changeMap({kind:"撤销"})}><Undo2 size={13}/>撤销</button>
          <button className="icon" aria-label="关闭修改提示" onClick={()=>offerUndo(undefined)}><X size={14}/></button>
        </div>}
        {enabled===false&&<p role="status">画布已停用 · 仅可查阅。再次开启不会恢复后台授权。</p>}
        {dock && !v && card && <DraftSteps step={3} updating={card.request.action.kind!=="新建"}/>}
        {writing ? <DemandWriter writing={writing} v={v} scope={scope} project={project||undefined}
          card={confirmation} error={error} disabled={!allowWriting} close={()=>writer()}
          preview={(action,immediate)=>preview(action,false,immediate)}/> : confirmation}
        {dock && !v ? discussion : !v || !pos || !room || !node || !focus ? (
          <div className="dm-home" inert={busy}>
          {canvasPage!=="需求探索" ? (
            <section className="dm-subpage" aria-label={canvasPage}>
              <button className="dm-quiet" disabled={busy} onClick={()=>switchCanvasPage("需求探索")}>
                <ArrowLeft size={16}/>返回需求探索
              </button>
              <h2>{canvasPage}</h2>
              {canvasPage==="运行统计" ? (
                <MetricsPanel open={x=>void run(()=>open(x.canvas!,x.node,x.turn))}/>
              ) : canvasPage==="画布设置" ? (
                enabled!==undefined&&<article className="dm-settings">
                  <h3>画布能力 · {enabled?"已开启":"已停用"}</h3>
                  <p>{enabled
                    ?"停用将撤销画布触发规则与预览，停止新的派发并取消协作队列。保留历史和原有独立工作流。已发送的内容不能撤回。"
                    :"重新开启后可以创建和编辑需求。原有触发规则需要重新授权。"}</p>
                  {enabled&&<label><input type="checkbox" disabled={busy} checked={stopping} onChange={e=>confirmStop(e.target.checked)}/>确认停止画布派发</label>}
                  <button className="btn" disabled={busy||(enabled&&!stopping)} onClick={()=>void run(async()=>{
                    enable(await call({op:"demandMode",enabled:!enabled}));
                    confirmStop(false);
                  })}>{enabled?"停用画布":"重新开启画布"}</button>
                </article>
              ) : <div className="dm-management">
                {removal && <section className="dm-coverage" role="alert" aria-label="删除影响">
                  {removal.summary.map(x=><p key={x}>{x}</p>)}
                  {removal.holds.map(x=><p key={x}>{x}</p>)}
                  <button className="link" onClick={()=>confirmRemoval(undefined)}>取消删除</button>
                  {!removal.holds.length&&<button className="btn" onClick={()=>void run(async()=>{
                    const {canvas,revision,ticket}=removal;
                    confirmRemoval(undefined);
                    await call({op:"demandRemove",canvas,revision,ticket,confirm:true});
                    if(current.current?.id===canvas){paint();show(undefined);search("")}
                    list(await call({op:"demandIndex"}));notice("需求已删除");
                  })}>确认永久删除此需求</button>}
                </section>}
                {!index.length&&<p>暂无需求</p>}
                {index.map(row=><article key={row.id}>
                  <div>
                    <b>{row.goal}</b>
                    <small>{projectLabel(row.project)} · {row.phase} · {row.count} 项任务 · r{row.revision} · {row.id.slice(0,8)}</small>
                  </div>
                  <button className="btn" disabled={busy} onClick={()=>void run(()=>open(row.id))}>打开画布</button>
                  {enabled&&<button className="link" disabled={busy||!!removal} onClick={()=>void run(async()=>{
                    const args={canvas:row.id,revision:row.revision};
                    const request=++epoch.current;
                    const data=await call({op:"demandRemoval",...args});
                    if(request!==epoch.current)return;
                    confirmRemoval({...args,...data});panel.current?.scrollTo(0,0);
                  })}>查看删除影响</button>}
                </article>)}
              </div>}
            </section>
          ) : <section className={"dm-start"+(entry.thread?" dm-import":"")}>
            <div className="dm-intro">
              <div className="dm-emblem"><Orbit size={34} strokeWidth={1.65}/></div>
              <h2>{entry.plan?"另存为需求画布":entry.thread?"从对话整理需求":"想解决什么问题？"}</h2>
              {directStart && <p className="dm-idea-path">从一句想法开始讨论，或把已有文案变成可编辑的需求图。</p>}
              {entry.thread&&<p>勾选要保留的问答，可直接建立需求，也可以先生成草稿。</p>}
            </div>
            <div className="dm-origin">
              {selectionControls}
              <div className="dm-prompt">
              {!existing && (
                <>
                  {directStart ? <MessageInput
                    aria-label="需求目标"
                    placeholder="描述你的需求，例如，给消息中心增加未读提醒…"
                    maxLength={4000}
                    value={goal}
                    onChange={e => target(e.target.value)}
                    submit={create}
                  /> : <textarea
                    aria-label="需求目标"
                    placeholder={entry.thread?"用一句话概括需求目标…":"描述你的需求，例如，给消息中心增加未读提醒…"}
                    onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&e.key==="Enter"&&!e.nativeEvent.isComposing){e.preventDefault();create()}}}
                    value={goal}
                    onChange={(e) => target(e.target.value)}
                  />}
                  <div className="dm-context" hidden={!expanded}>
                  <textarea
                    aria-label="需求限制"
                    placeholder="范围与限制（选填）"
                    value={scope}
                    onChange={(e) => limit(e.target.value)}
                  />
                  <NativeSelect
                    aria-label="绑定资料项目"
                    value={project}
                    onChange={(e) => bind(e.target.value)}
                  >
                    <option value="">独立本机需求</option>
                    {kb?.projects.map((x) => (
                      <option key={x.key} value={x.key}>
                        {x.name} · {x.key.slice(0, 8)}
                      </option>
                    ))}
                  </NativeSelect>
                  </div>
                </>
              )}
              <nav>
              {!existing&&<button className="dm-quiet" aria-expanded={expanded} onClick={()=>expand(!expanded)}><SlidersHorizontal size={15}/>{project?projectLabel(project):scope?"已补充范围":"范围与资料"}</button>}
              {directStart && !!discussions.length && <ModelSelect
                label="首轮讨论模型" providers={discussions} choice={initialModel} select={selectInitialModel} disabled={busy}
              />}
              <button className="btn primary" disabled={!canCreate} onClick={create}>
                {directStart ? (kb && !discussions.length ? "建立画布" : "发送") : existing ? "预览关联" : "预览建立"} <ArrowUp size={16}/>
              </button>
              </nav></div>
              {!entry.thread&&!entry.plan&&<>
                <div>
                {kb && <small className="dm-start-hint">
                  {initialTarget?.codexAuthName && initialTarget.codexAuthName + " · "}
                  {!discussions.length ? "暂无可用模型 · 仅在本机建立画布" : !initialTarget ? "选择模型后即可发送" : "Enter 发送并建立画布 · Shift Enter 换行"}
                </small>}
                <nav className="dm-shortcuts">
                <button data-document-new className="dm-quiet" disabled={!allowWriting} onClick={()=>writer({mode:"文案",text:goal})}><Network size={16}/>文案建图</button>
                <button className="dm-quiet" aria-expanded={!!threads} onClick={()=>void run(pickThread)}><MessagesSquare size={16}/>从对话整理</button>
                <button className="dm-quiet" aria-label="预览消息中心示例" disabled={!enabled} onClick={()=>preview({kind:"新建",sample:"消息中心",goal:"消息中心示例",scope:"仅本机合成数据"})}><Play size={15}/>体验示例</button>
                </nav>
                </div>
                {threads&&<div className="dm-turns">{!threads.length&&<small>还没有可用的对话，请先到「对话」完成一轮问答。</small>}{threads.map(t=><button key={t.id} className="dm-result" onClick={()=>void run(async()=>{
                  const data=await call({op:"chatRead",id:t.id});
                  if(!data.turns.some(x=>x.status==="已完成"))return fail("该对话暂无已完成的问答");
                  openDemands({thread:t.id,turns:data.turns,goal,scope,project});
                })}>{t.title}</button>)}</div>}
              </>}
            </div>
            {entry.thread&&<div className="dm-extract">
              {discussion}
            </div>}
          </section>
          }
          <aside className="dm-directory" aria-label="画布目录">
            <nav aria-label="画布子页面">
              {canvasPages.map(([name, Icon])=>(
                <button key={name} aria-current={canvasPage===name?"page":undefined}
                  disabled={busy||!!card} onClick={()=>switchCanvasPage(name)}>
                  <Icon size={17}/>{name}
                </button>
              ))}
            </nav>
            <Gallery rows={index} label={projectLabel} open={id=>void run(()=>open(id))}/>
          </aside>
          </div>
        ) : (
          <>
            <div className="orbit-shelf" hidden={!tray||tray==="节点"||!!card}>
              <button className="icon" aria-label="收起工具" onClick={()=>{displayTray(undefined);search("")}}><X size={16}/></button>
            <nav className="dm-tools" hidden={tray!=="工具"}>
              {views}
              <button
                className="btn"
                aria-expanded={working}
                onClick={() => {
                  displayCoverage(false);
                  displayPlan(false);
                  debug(false);showPatterns(false);
                  if(!working&&pos.view==="画布") move({view:"分屏"});
                  displayWork(!working);
                }}
              >
                任务推进
              </button>
              <button
                className="btn"
                aria-expanded={coverage}
                onClick={() => {
                  displayPlan(false);
                  debug(false);showPatterns(false);assignCoverage(undefined);displayCoverage(!coverage);
                }}
              >
                要求覆盖
              </button>
              <button
                className="btn"
                aria-expanded={planning}
                onClick={() => {
                  displayCoverage(false);
                  debug(false);showPatterns(false);displayPlan(!planning);
                }}
              >
                调整计划
              </button>
              <button className="btn" aria-expanded={debugging} onClick={()=>{displayCoverage(false);displayPlan(false);showPatterns(false);debug(!debugging)}}>画布试跑</button>
              <button className="btn" aria-expanded={patterns} onClick={()=>{displayCoverage(false);displayPlan(false);debug(false);showPatterns(!patterns)}}>路径模板</button>{v.suggestions?.some(x=>x.state==="待处理")&&<small>规则建议 {v.suggestions.filter(x=>x.state==="待处理").length} 项</small>}
              <button
                className="icon" title="刷新" aria-label="刷新"
                onClick={() => void run(() => open(v.id))}
              >
                <RefreshCw size={16}/>
              </button>
              <button
                className="icon" title="撤销上次修改" aria-label="撤销上次修改"
                disabled={!v.history?.past.length && !!v.history?.future.length} onClick={() => preview({ kind: "撤销" })}
              >
                <Undo2 size={16}/>
              </button>
            </nav>
            {tray==="进度"&&<nav aria-label="推进建议">
              {[...executing,...v.nodes.filter(n=>review.some(s=>s.id===n.id))].map(n=><button key={n.id} className="btn" onClick={()=>locateWork(n.id)}>{n.name} · {v.progress.states.find(s=>s.id===n.id)?.stage}</button>)}
              {consulting.map(r=><button className="btn" key={r.id} onClick={()=>enter(r.id)}>
                {r.fork?.name??v.nodes.find(n=>n.id===r.node)?.name} · 正在讨论
              </button>)}
              {!executing.length&&!review.length&&!consulting.length&&<small>暂无进行中或待确认的任务</small>}
              {executing.length>0&&<small>当前执行 · {executing.map(x=>x.name).join("、")}</small>}
              {recommended&&v.progress.recommendation?<><small>建议下一步 · {v.progress.recommendation.reason} · r{v.progress.recommendation.revision}</small>
              <button className="link" onClick={()=>locateWork(recommended.id)}>定位 · {recommended.name}</button>
              <button className="link" onClick={()=>locateWork(recommended.id,true)}>调整建议</button>
              {v.progress.states.some(x=>x.id===recommended.id&&x.ready)&&<button className="link" onClick={()=>preview({kind:"推进任务",node:recommended.id,move:{op:"暂缓"}})}>暂缓建议</button>}
              </>:v.work&&<small>{v.work.phase!=="推进中"?v.work.phase:v.coverage.releasable?"已满足交付条件，请核对交付":v.progress.states.some(x=>x.review==="待签收")?"待本人签收":v.coverage.gaps[0]??"暂无可开始项，请核对前置、验收或计划"}</small>}
              {v.nodes.filter(x=>v.work?.deferred.includes(x.id)).map(n=><button key={n.id} className="link" onClick={()=>locateWork(n.id)}>已暂缓 · {n.name}</button>)}
            </nav>}
            {!card&&v.work?.teams?.map(t=>{
              const state=v.progress.states.find(x=>x.id===t.node);
              if(!state?.output||v.work?.attempts.findLast(a=>a.node===t.node)?.id!==t.attempt)return null;
              const checks=t.children.map(c=>({c,q:t.checks?.findLast(q=>q.child===c.id&&q.version===state.output)}));
              const clash=checks.some(({c,q})=>q?.result==="冲突"||q?.result==="不通过"&&checks.some(x=>x.q?.result==="通过"&&x.c.acceptance.some(k=>c.acceptance.includes(k))));
              return clash?<button className="link" key={t.attempt} onClick={()=>locateWork(t.node)}>协作证据冲突 · 查看{v.nodes.find(n=>n.id===t.node)?.name}</button>:null
            })}
            <details hidden={tray!=="历史"} key={v.id+"-trace"}>
              <summary>决定、探索与验收影响</summary>
              {v.marks.filter(m=>!m.name).map((m,i)=><button key={m.id} className="link" onClick={()=>void run(()=>open(v.id,m.room,m.turn,m.part))}>D{i+1} · r{m.revision} · {m.part} · {m.reason||"查看原话"}</button>)}
              {v.rooms.filter(r=>r.fork).map(r=><button key={r.id} className="link" onClick={()=>void run(()=>open(v.id,r.id))}>探索 · {r.fork?.name}</button>)}
              {v.progress.states.map(s=>{
                const task=v.nodes.find(n=>n.id===s.id)!;
                const attempt=v.work?.attempts.find(a=>a.id===s.attempt);
                const checks=v.work?.checks.filter(c=>c.node===s.id)??[];
                return <div key={s.id}><button className="link" onClick={()=>locateWork(s.id)}>{task.name} · {s.stage} · {s.review}</button>
                {attempt?.invalid} {s.blocked.join("、")}
                {checks.map(c=><small key={c.revision}> V{c.version} · r{c.revision} · {c.result} {c.signed?"已签收":""}</small>)}
                </div>
              })}
            </details>
            </div>
            {patterns&&!card&&<PatternPanel key={v.id+":"+v.revision} v={v} preview={preview}/>}
            {debugging && !card && <TrialPanel key={v.id+":"+v.revision} v={v} close={()=>debug(false)}/>}
            {coverage && (
              <CoveragePanel
                key={v.id + ":" + v.revision + ":" + requirement + ":" + coverageNode}
                initial={requirement}
                target={v.nodes.find(n=>n.id===coverageNode)}
                close={()=>{displayCoverage(false);assignCoverage(undefined)}}
                v={v}
                preview={preview}
                locate={(id) => {
                  displayCoverage(false);
                  move({ focus: id, fold: [], view: "分屏" });
                }}
              />
            )}
            {tray==="历史"&&!card&&<details className="orbit-history" open>
              <summary>
                主线 v{v.main} · {v.nodes.length - 1} 项任务 · {v.issues.length}{" "}
                项缺口 · {v.work?.phase ?? "未启动"}
              </summary>
              <button className="link" onClick={()=>documentPage({revision:v.revision})}><History size={14}/>逐版回看文稿与变化</button>
              <p>
                {v.original} · {v.nodes[0].scope}
              </p>
              <p>
                上次保存 r{v.lastSeen} ·{" "}
                {v.rooms.find((r) => r.id === v.position.room)?.fork?.name ??
                  node.name}{" "}
                · {v.revision - v.lastSeen} 项后续变化
              </p>
              <p>
                当前依据 · {room.path?.active.length ?? room.turns.length} 轮 ·
                已排除{" "}
                {room.turns.length -
                  (room.path?.active.length ?? room.turns.length)}{" "}
                轮 · 路径 r{room.path?.revision ?? 0}
              </p>
              <button
                className="link"
                onClick={() => void run(() => open(v.id, room.node))}
              >
                返回当前主线
              </button>
              {v.marks
                .filter(
                  (m) =>
                    !m.name &&
                    m.room === room.node &&
                    !v.work?.replaced.some((x) => x.previous === m.id),
                )
                .map((m) => {
                  const x = v.messages.find((k) => k.id === m.turn);
                  return (
                    <button
                      className="link"
                      key={m.id}
                      onClick={() => jump(m.turn, m.part)}
                    >
                      决定 r{m.revision} ·{" "}
                      {(m.part === "提问" ? x?.question : x?.answer) ||
                        "来源缺失，待核实"}
                    </button>
                  );
                })}
              <p>建议 · {v.issues[0] ?? "继续讨论当前目标"}，不会自动启动。</p>
              {v.issues.map((x, i) => (
                <small key={i}>{x}　</small>
              ))}
              {v.lastSeen > 0 && v.lastSeen < v.revision && (
                <p>
                  上次离开后 ·{" "}
                  {v.events
                    .filter((e) => e.revision > v.lastSeen)
                    .map((e) => "r" + e.revision + " " + e.kind)
                    .join("、")}
                </p>
              )}
              {v.events[0]?.revision>1&&<button className="link" onClick={()=>void run(async()=>{
                const page=await call({op:"demandHistory",canvas:v.id,beforeRevision:v.events[0].revision});
                if(current.current===v&&page.revision===v.revision)paint({...v,events:[...page.events,...v.events]})
              })}>加载更早修订</button>}
              {v.events.slice().reverse().map(e=><div className="dm-event" key={e.revision}>
                <button className="link" onClick={()=>documentPage({revision:e.revision})}>
                  r{e.revision} {e.operation??e.kind} · 查看当时文稿
                </button>
                {v.rooms.some(r=>r.id===e.room && (!e.turn||r.turns.includes(e.turn))) &&
                  <button className="link" onClick={()=>enter(e.room,e.turn)}>{e.turn ? "定位原话" : "回到讨论"}</button>}
              </div>)}
            </details>}
            <div className="orbit-search" hidden={tray!=="定位"&&!query||!!card}>
            <nav>
              <label>
                正在与
                <NativeSelect
                  aria-label="讨论位置"
                  value={room.id}
                  onChange={(e) => {talk(true);void run(() => open(v.id, e.target.value))}}
                >
                  {v.rooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.fork
                        ? "探索 · " + r.fork.name
                        : r.id === v.id
                          ? "主对话"
                          : v.nodes.find((n) => n.id === r.node)?.name}{" "}
                      · {r.id.slice(0, 6)}
                    </option>
                  ))}
                </NativeSelect>
                讨论
              </label>
              <SearchInput
                aria-label="查找位置"
                placeholder="查找要求、任务或原话"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
              <label><input type="checkbox" checked={projectWide} onChange={e=>widen(e.target.checked?v.id:"")}/>同项目全部需求</label>
              <span>正在查看 · {focus.name}</span>
              {v.origins?.filter((o,i,rows)=>o.node===focus.id&&rows.findIndex(x=>x.node===o.node&&x.turn===o.turn)===i).map(o=>
                <button className="link" key={o.turn} onClick={()=>void run(()=>open(v.id,v.id,o.turn,o.part))}>来源 · 原聊天第 {o.ordinal} 轮 · r{o.revision}</button>
              )}
            </nav>
            {query && (
              <nav>
                {hits?.hits.map((h, i) => (
                  <button
                    className="link"
                    key={i}
                    onClick={() => {
                      void run(async()=>{
                        const canvas=h.canvas??v.id;
                        await open(canvas,h.room,h.turn,h.part);
                        talk(true);
                        if(current.current?.id!==canvas||current.current.position.room!==h.room)return;
                        if(h.annotation)documentPage({node:h.room,annotation:h.annotation});
                        if(h.requirement){assignCoverage(undefined);highlightRequirement(h.requirement);displayCoverage(true)}
                        if(h.version){
                          if(!current.current.work?.outputs.some(x=>x.node===h.room&&x.version===h.version)){
                            notice("该版本已不可用，请重新查找");return;
                          }
                          debug(false);showPatterns(false);locateWork(h.room);displayTray("定位");
                          reveal({canvas,node:h.room,version:h.version,revision:h.revision});
                          notice("已定位成果 V"+h.version+" · r"+h.revision)
                        }
                      })
                    }}
                  >
                    {h.label} · r{h.revision} ·{" "}
                    {h.time ? new Date(h.time).toLocaleString() : "任务"} ·{" "}
                    {h.excerpt}
                  </button>
                ))}
                {hits && !hits.total && (
                  <small>没有匹配原话，请调整关键词</small>
                )}
                {page > 0 && (
                  <button className="link" onClick={() => paginate(page - 30)}>
                    上一页
                  </button>
                )}
                {hits && page + 30 < hits.total && (
                  <button className="link" onClick={() => paginate(page + 30)}>
                    下一页
                  </button>
                )}
                <button className="btn" onClick={() => search("")}>
                  取消查找
                </button>
              </nav>
            )}
            </div>
            <div className="dm-panes"
              style={{"--orbit-split":split+"%"} as React.CSSProperties}
              data-view={compact?(mobileChat||working||planning||pos.view==="对话"?"对话":"画布"):working&&pos.view==="画布"?"分屏":pos.view}>
              <section className="dm-conversation" hidden={compact?!mobileChat&&!working&&!planning&&pos.view!=="对话":pos.view==="画布"&&!working}>
                <div className="dm-rail-title">
                  {compact&&<button className="icon" aria-label="返回画布" onClick={()=>{talk(false);displayWork(false);displayPlan(false);move({view:"分屏"})}}><ArrowLeft size={15}/></button>}
                  <nav aria-label="当前讨论路径">
                    {trail(v,node.id).map((n,i)=><span key={n.id}>{i>0&&<ChevronRight size={13}/>}
                      <button title={n.name} onClick={()=>enter(n.id)}>{n.name}</button></span>)}
                    {room.fork&&<span><GitFork size={14}/>{room.fork.name}</span>}
                  </nav>
                  <button className="icon" aria-label="节点操作" onClick={()=>displayTray(tray==="节点"?undefined:"节点")}><Ellipsis size={17}/></button>
                  {!compact&&<button className="icon" title={pos.view==="对话"?"恢复分屏":"专注对话"} aria-label={pos.view==="对话"?"恢复分屏":"专注对话"} onClick={()=>move({view:pos.view==="对话"?"分屏":"对话"})}>
                    {pos.view==="对话"?<PanelRightOpen size={16}/>:<PanelRightClose size={16}/>}
                  </button>}
                </div>
                {focus.id!==room.node&&<button className="link" onClick={()=>enter(focus.id)}>正在查看 {focus.name} · 切换到所选任务</button>}
                {v.annotations?.some(a=>a.node===node.id) && <button className="dm-note-link" onClick={()=>documentPage({node:node.id})}>
                    <MessageSquarePlus size={14}/>本节点批注 {v.annotations.filter(a=>a.node===node.id&&!a.replyTo).length} 条
                    {unresolved.some(q=>q.node===node.id) && " · 有待澄清问题"}
                </button>}
                <details className="orbit-context" key={room.id}>
                  <summary><Layers3 size={15}/> 已知背景 <span>{room.fork?.scope||node.scope||v.nodes[0].scope||v.original}</span></summary>
                  {!room.fork&&<p>讨论会按容量引用其他节点的正式条款，优先读取点名节点。可在发送预览中排除。其他节点的私聊和本机批注不会随条款发送。</p>}
                  {trail(v,node.id).map(n=><p key={n.id}><b>{n.name}</b>　{[n.goal,n.scope].filter(Boolean).join(" · ")}</p>)}
                  {node.check&&<p>验收 · {node.check}</p>}
                  {node.deps.map(id=><button className="link" key={id} onClick={()=>enter(id)}>前置 · {v.nodes.find(n=>n.id===id)?.name}</button>)}
                  {v.origins?.filter(o=>o.node===node.id).map((o,i)=><button className="link" key={i} onClick={()=>enter(v.id,o.turn,o.part)}>来源 · 原聊天第 {o.ordinal} 轮 · r{o.revision}</button>)}
                  {v.marks.filter(m=>(m.room===node.id||m.recipients.includes(node.id))&&!v.work?.replaced.some(r=>r.previous===m.id)).map(m=><button key={m.id} className="link" onClick={()=>enter(m.room,m.turn,m.part)}>{m.name||"决定"} · {m.reason||"回到原话"} · r{m.revision}</button>)}
                </details>
                {room.fork&&<button className="link" onClick={()=>enter(room.fork!.room,room.fork!.turn)}>返回出发点 · {room.fork.name}</button>}
            {working && !patterns && !debugging && !coverage && !planning && (
              <div hidden={!!card} className="dm-inspector">
                <WorkPanel
                  hit={outputHit?.canvas===v.id && outputHit.node===focus.id ? outputHit : undefined}
                  report={(mode,id)=>{exit();window.dispatchEvent(new CustomEvent("orbit-demand-run",{detail:{mode,id}}))}}
                  key={v.id + focus.id}
                  v={v}
                  preview={preview}
                  go={(id, turn, part) =>
                    !turn && v.work?.linked!==id ? locateWork(id) : void run(() =>
                      v.work?.linked === id
                        ? open(id)
                        : open(v.id, id, turn, part),
                    )
                  }
                />
              </div>
            )}
            {planning && (
              <div className="dm-planning" hidden={!!card}>
                <PlanPanel
                  interfaceFirst={activeGuide?.target===focus.id&&draft.question.includes("接口先做")}
                  key={[v.id, v.revision, focus.id, room.id, pos.turn,activeGuide?.target].join(
                    ":",
                  )}
                  v={v}
                  preview={preview}
                />
              </div>
            )}

                <div
                  className="dm-log"
                  ref={log}
                  onScroll={(e) =>
                    move({ scroll: e.currentTarget.scrollTop }, false)
                  }
                  onMouseLeave={() => move({})}
                >

                  {room.fork && (
                    <p>
                      出发 r{room.fork.at} · {room.fork.goal} / 当前主线 v
                      {v.main} · {node.goal || node.name} · 未采纳内容留在旁支
                    </p>
                  )}
                  {!room.turns.length&&<div className="dm-empty-chat"><MessagesSquare size={24}/><b>开始讨论</b><span>{node.goal||"在下方写下想法，或补充这个任务的目标。"}</span>
                    <button className="link" onClick={()=>documentPage({node:node.id})}>查看需求文稿</button>
                  </div>}
                  {room.turns.map((id, i) => {
                    const x = v.messages.find((m) => m.id === id);
                    if (!x)
                      return i === 0 ||
                        i === room.turns.length - 1 ||
                        v.messages.some(
                          (m) =>
                            m.id === room.turns[i - 1] ||
                            m.id === room.turns[i + 1],
                        ) ? (
                        <button
                          className="link"
                          key={id}
                          onClick={() =>
                            void run(() => open(v.id, room.id, id))
                          }
                        >
                          加载第 {i + 1} 轮附近
                        </button>
                      ) : null;
                    // 已经采纳过的草案直接回到当时文稿；选中原话仍可提炼其他内容。
                    const applied = x.outline && (v.changes?.findLast(c=>c.source?.turn===id && c.why==="整理文稿")?.revision ??
                      v.annotations?.findLast(c=>c.source?.turn===id && c.at===c.revision)?.revision);
                    return (
                      <article key={id} className="dm-turn" aria-label={`第 ${i + 1} 轮`}>
                        {(x.archived || x.gap || (room.path && !room.path.active.includes(id))) &&
                          <small className="dm-turn-notice">
                            {[room.path && !room.path.active.includes(id) && "仅历史", x.archived && "归档只读", x.gap].filter(Boolean).join(" · ")}
                          </small>}
                        {(["提问", "回复"] as const).map((part) => {
                          const content = part === "提问" ? x.question : x.answer;
                          if (!content) return null;
                          const Message = part === "提问" ? DiscussionQuestion : DiscussionReply;
                          return <Message key={part} text={content} room={room.id} turn={id} outline={x.outline}
                            selected={pos.turn === id && pos.part === part}
                            select={() => move({ turn: id, part, focus: room.node, view: "分屏", fold: [] })} />;
                        })}
                        {x.outline && x.answer && !x.archived && !x.gap && x.room===node.id && !room.fork &&
                          (applied ? <nav><button className="link" onClick={()=>documentPage({revision:applied})}>已整理到画布 · r{applied}</button></nav> :
                          activeBoard && (!room.path || room.path.active.includes(id)) &&
                          <nav><button className="btn" disabled={!allowWriting} onClick={()=>writer({mode:"文案",node,text:x.answer,
                            source:{room:room.id,turn:id,part:"回复"}})}><Network size={14}/>核对文稿并建图</button></nav>)}
                        {x.targets?.length && !x.gap && !x.archived ? <button className="link dm-range-link"
                          onClick={()=>documentPage({revision:x.revision-1,node:x.room})} title="回看发送前的文稿">
                          选区讨论 · {x.targets.length} 项 · r{x.revision-1}</button> : null}
                        {x.references?.length && !x.gap && !x.archived ? <details className="dm-references">
                          <summary>本轮提供的其他节点条款 · {x.references.length}</summary>
                          {x.references.map(ref=><button key={ref.node} className="link" onClick={()=>documentPage({revision:x.revision-1,node:ref.node})}>{ref.name} · r{ref.revision}</button>)}
                        </details>:null}
                        {x.canvas?.kind==="待确认" && x.question && !x.archived && !x.gap && x.room===room.id && !room.fork &&
                          (x.revision===v.revision && suggestions?.turn.id===x.id ? <Suggestions review={suggestions} disabled={!enabled||busy||!!card||!activeBoard}
                            onMap={()=>{documentPage();changeLayout(false);talk(false);move({view:"分屏"});suggestions.compare(0)}} preview={preview}/> :
                            v.changes?.some(change=>change.source?.turn===x.id&&change.revision===x.revision+1)||v.events.some(e=>e.turn===x.id&&e.kind==="改计划"&&e.revision===x.revision+1)?
                              <button className="link" onClick={()=>documentPage({revision:x.revision+1})}>回看采纳记录 · r{x.revision+1}</button>:
                              <small className="dm-turn-notice">已有新修订，可用「AI 核对」重新整理</small>)}
                        {x.question && x.canvas && x.canvas.kind!=="待确认" && !x.archived && x.revision === v.revision && (
                          <nav>
                            {x.canvas.kind === "任务" && <button className="btn"
                              onClick={() => x.canvas?.kind === "任务" && locateWork(x.canvas.node)}>查看任务并确认</button>}
                            {x.canvas.kind === "已调整" && (undo?.canvas !== v.id || undo.revision !== v.revision) &&
                              <button className="link" disabled={!enabled || busy || !!card || !!v.pending.length}
                                onClick={() => preview({ kind: "撤销" }, false, true)}>撤销本轮调整</button>}
                          </nav>
                        )}
                        <DiscussionTools message={x} ordinal={i + 1}
                          detach={() => preview({ kind: "解除关联", room: room.id, turn: id })}
                          actions={pos.turn === id && x.question && !x.archived && (
                            <nav aria-label={`选中${pos.part ?? "提问"}的操作`}>
                              {activeBoard && !room.fork && !x.gap && x.room===room.id && x.canvas?.kind!=="待确认" &&
                                (!room.path || room.path.active.includes(id)) &&
                                <button aria-label="整理到画布" title="整理到画布" disabled={!allowWriting}
                                  onClick={()=>writer({mode:"文案",node,text:pos.part==="回复"?x.answer:x.question,
                                    source:{room:room.id,turn:id,part:pos.part??"提问"}})}>
                                  <Network size={14}/><span>整理到画布</span>
                                </button>}
                              {!x.gap && x.room===room.id && <button aria-label="批注原话" title="批注原话" disabled={!allowWriting}
                                onClick={()=>writer({mode:"批注",node,at:x.revision,source:{room:room.id,turn:id,part:pos.part??"提问"}})}>
                                <MessageSquarePlus size={14}/><span>批注原话</span>
                              </button>}
                              <button onClick={() => decision(id, pos.part ?? "提问")} aria-label="记为决定" title="记为决定">
                                <BookmarkPlus size={14}/><span>记为决定</span>
                              </button>
                              <button aria-label="从这里探索" title="从这里探索" onClick={() => preview({
                                kind: "探索", room: room.id, turn: id,
                                name: "从第 " + (i + 1) + " 轮继续", before: false,
                              })}><GitBranch size={14}/><span>从这里探索</span></button>
                              <button aria-label="恢复主线" title="恢复主线" onClick={() => restore(id)}>
                                <History size={14}/><span>恢复主线</span>
                              </button>
                              {room.fork && x.room === room.id && (
                                <button aria-label="比较并采纳" title="比较并采纳" onClick={() => preview({
                                  kind: "采纳", room: room.id, turn: id, part: pos.part ?? "提问",
                                })}><GitMerge size={14}/><span>比较并采纳</span></button>
                              )}
                            </nav>
                          )}>
                          {pos.turn === id && x.question && !x.archived && (
                            <nav aria-label="更多原话操作">
                              <button onClick={() => preview({
                                kind: "探索", room: room.id, turn: id,
                                name: "重问第 " + (i + 1) + " 轮", before: true,
                              })}><PencilLine size={14}/>编辑本轮提问</button>
                              <button onClick={() => preview({
                                kind: "成果", room: room.id, turn: id, part: pos.part ?? "提问",
                                name: "第 " + (i + 1) + " 轮成果",
                              })}><PackageCheck size={14}/>整理成果</button>
                              <button onClick={() => preview({
                                kind: "另建", room: room.id, turn: id, name: "待讨论任务",
                              })}><FilePlus2 size={14}/>另建草稿</button>
                            </nav>
                          )}
                        </DiscussionTools>
                      </article>
                    );
                  })}
                  {inRoom && <StreamingTurn key={inRoom.requestId} job={inRoom} />}
                </div>
                <div className="dm-compose">
                  {draft.targets&&<div className="dm-targets">
                    <b>已选 {draft.targets.length} 项</b>
                    <span>{draft.targets.map(id=>v.nodes.find(n=>n.id===id)?.name??"已移除，请重选").join("、")}</span>
                    <button aria-label="清除讨论范围" onClick={()=>write({targets:undefined})}><X size={14}/></button>
                  </div>}
                  {recommended&&v.progress.recommendation&&<button className="orbit-next" onClick={()=>enter(recommended.id)}>
                    <ArrowRight size={14}/>建议下一步 · {recommended.name} · {v.progress.recommendation.reason}
                  </button>}
                  <nav className="orbit-chips">
                    {editable && activeBoard && <button disabled={!allowWriting || !!inRoom || v.pending.includes(room.id)}
                      title="将输入框和当前讨论发给所选模型，生成可编辑文稿" onClick={()=>consult("梳理")}><Sparkles size={13}/>AI 梳理</button>}
                    {editable && activeBoard && <button disabled={!allowWriting || !!inRoom || v.pending.includes(room.id)}
                      title="结合输入框核对交付、验收、相互冲突的条款及例外，生成可选建议" onClick={()=>consult("核对")}><ListChecks size={14}/>AI 核对{gaps?" · "+gaps+" 项待补":""}</button>}
                    <button disabled={!allowWriting} onClick={()=>writer({mode:"批注",node})}>补充想法</button>
                    <button aria-expanded={working} onClick={()=>{if(working)displayWork(false);else locateWork(node.id)}}>{currentState&&needsReview(currentState)?"查看成果并验收":"任务推进"}</button>
                    <button aria-expanded={planning} onClick={()=>{if(planning)displayPlan(false);else locateWork(node.id,true)}}>调整计划</button>
                    {!room.fork&&<button onClick={()=>{if(!draft.question)write({question:editable?"请把当前节点拆成可独立推进的子项，直接更新画布。":"拆成"});panel.current?.querySelector<HTMLTextAreaElement>('[aria-label="讨论输入"]')?.focus()}}>拆解子项</button>}
                    {anchor&&<button onClick={()=>preview({kind:"探索",room:room.id,turn:anchor,name:"探索 · "+node.name.slice(0,150),before:false})}>另开探索</button>}
                    {v.rooms.filter(r=>r.node===node.id&&r.fork&&r.id!==room.id).map(r=><button key={r.id} onClick={()=>enter(r.id)}><GitFork size={12}/>{r.fork!.name}</button>)}
                  </nav>
                  <DiscussionComposer
                    key={room.id}
                    text={draft.question}
                    update={(question) => write({ question })}
                    choice={model}
                    providers={discussions}
                    choose={(model) => {
                      approved.current.delete(room.id);
                      write({ model, omit: [] });
                    }}
                    disabled={busy || !enabled || !activeBoard || !!card || v.pending.includes(room.id)}
                    sending={!!inRoom}
                    stop={inRoom ? stopConsultation : undefined}
                    action={localAction}
                    editable={editable}
                    send={offline ? submitLocal : () => consult("发送")}
                    preview={() => consult("预览")}
                    locate={() => move({ view: "分屏", focus: node.id, fold: [] })}
                  >
                    <nav>
                      {editable && <button className="btn" data-discussion-action disabled={busy || !draft.question.trim()}
                        onClick={() => consult("只讨论")}>本轮只讨论</button>}
                      <button className="btn" data-discussion-action disabled={busy || !draft.question.trim()}
                        onClick={() => preview({kind:"记录",room:room.id,question:draft.question,answer:draft.answer})}>
                        本机记录
                      </button>
                      <button className="btn" data-discussion-action disabled={busy} onClick={parse}>
                        识别操作
                      </button>
                      <button className="btn" data-discussion-action
                        disabled={busy || !draft.question.trim() || !recipient ||
                          !models.some(m => m.model === recipient.model && sameDestination(m, recipient))}
                        onClick={() => consult("拆解")}>预览拆解咨询</button>
                    </nav>
                    <textarea aria-label="人工答复" placeholder="补充人工答复，仅本机记录使用"
                      value={draft.answer} onChange={(e) => write({ answer: e.target.value })} />
                    {kb && (
                      <ReadingPicker
                        value={{
                          ...draft.reading,
                          scope: { ...draft.reading.scope, project: v.project },
                        }}
                        set={(reading) => write({ reading })}
                        run={run}
                        index={{
                          ...kb,
                          projects: kb.projects.filter(
                            (x) => x.key === v.project,
                          ),
                        }}
                      />
                    )}
                  </DiscussionComposer>
                  {!inRoom && v.pending.includes(room.id) && <span>等待咨询回复</span>}
                  {activeGuide&&<section aria-label="操作建议">
                    {activeGuide.kind==="待办"&&<>
                      {v.progress.states.filter(s=>!s.passed).map(s=><div key={s.id}><button className="link" onClick={()=>locateWork(s.id)}>{v.nodes.find(n=>n.id===s.id)?.name} · {s.stage} · {s.review}</button> {s.blocked.join("、")} {recommended?.id===s.id&&"建议下一项"}</div>)}
                      {v.progress.states.every(s=>s.passed)&&"全部已通过"}
                    </>}
                    {activeGuide.kind==="下一步"&&(recommended?<><button className="link" onClick={()=>locateWork(recommended.id)}>查看下一步 · {recommended.name}</button> {v.progress.recommendation?.reason}　输入 · {recommended.inputs.map(x=>x.field).join("、")||recommended.scope||"暂无指定输入"}　前置 · {recommended.deps.map(id=>v.nodes.find(n=>n.id===id)?.name).join("、")||"无"}　验收 · {recommended.check||"待补充"}</>:"暂无可开始项，请先检查待办和验收缺口")}
                    {activeGuide.kind==="核验"&&<>{(()=>{const state=v.progress.states.find(s=>s.id===node.id);return state?.output?"成果 V"+state.output+" · "+(state.blocked.join("、")||state.review):"缺少已采纳的成果和验收证据，不能交付"})()}<button className="link" onClick={()=>locateWork(node.id)}>查看 {node.name} 的当前成果和验收依据 · {v.progress.states.find(s=>s.id===node.id)?.review||"待补充"}</button></>}
                    {activeGuide.kind==="改方向"&&<>
                      <button className="link" onClick={()=>locateWork(node.id)}>查看暂缓选项 · {node.name}</button>
                      <button className="link" onClick={()=>locateWork(node.id,true)}>调整或替换方案</button>
                    </>}
                    {activeGuide.kind==="拆第二项"&&<>
                      请核对列表和对象。{draft.question.includes("接口先做")?"接口优先，联调为可选建议。":"选择后可在调整计划中添加子项。"}
                      {v.nodes.map(p=>{
                        const second=v.nodes.filter(n=>n.parent===p.id)[1];
                        return second&&<button className="link" key={p.id} onClick={()=>{guideTo({...activeGuide,target:second.id});locateWork(second.id,true)}}>{p.name} · 第二项 {second.name} · {second.id.slice(0,6)}</button>
                      })}
                      {!v.nodes.some(p=>v.nodes.filter(n=>n.parent===p.id).length>1)&&"当前列表缺少第二项，请先选择任务"}
                    </>}
                    <button className="link" onClick={()=>guideTo(undefined)}>放弃本次建议</button>
                  </section>}
                </div>
              </section>
              <div className="orbit-divider" role="separator" aria-label="调整画布宽度" aria-orientation="vertical" tabIndex={0}
                aria-valuenow={split} aria-valuemin={35} aria-valuemax={75}
                onDoubleClick={()=>resize(63)} onKeyDown={e=>{if(["ArrowLeft","ArrowRight"].includes(e.key)){e.preventDefault();resize(Math.min(75,Math.max(35,split+(e.key==="ArrowRight"?2:-2))))}}}
                onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
                onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId)){
                  const b=e.currentTarget.parentElement!.getBoundingClientRect();
                  resize(Math.min(75,Math.max(35,Math.round(100*(e.clientX-b.left)/b.width))));
                }}}/>
              <section className="dm-visual" hidden={pos.view==="对话"||compact&&(mobileChat||working||planning)}>
                <nav className="orbit-actions">
                  <div className="dm-segments">
                    <button aria-pressed={!pageView&&!asList} onClick={()=>{readPage(undefined);changeLayout(false)}}><Network size={14}/>画布</button>
                    <button aria-pressed={!pageView&&asList} onClick={()=>{readPage(undefined);changeLayout(true)}}><ListChecks size={14}/>清单</button>
                    <button aria-pressed={!!pageView} onClick={()=>documentPage({})}><FileText size={14}/>需求文稿</button>
                  </div>
                  <span className="flex"/>
                  {!pageView && <NativeSelect
                    aria-label="筛选节点"
                    value={filter}
                    onChange={(e) => {
                      filterGraph(e.target.value);
                      move({ fold: [], x: 0, y: 0, listScroll: 0 });
                    }}
                  >
                    <option value="">完整需求</option>
                    {[
                      "当前路径",
                      "待处理",
                      "决策历史",
                      ...demandKinds,
                      "缺验收",
                      "待澄清",
                      "有成果",
                      "有探索",
                    ].map((x) => (
                      <option key={x}>{x}</option>
                    ))}
                  </NativeSelect>}
                  <button className="icon" title={pos.view==="画布"?"恢复分屏":"专注画布"} aria-label={pos.view==="画布"?"恢复分屏":"专注画布"}
                    onClick={()=>{if(compact)talk(true);move({view:pos.view==="画布"||compact?"分屏":"画布"})}}>
                    {pos.view==="画布"?<Minimize2 size={16}/>:<Maximize2 size={16}/>}
                  </button>
                </nav>
                {pageView ? <DocumentPane v={v} page={pageView} show={documentPage} write={writer}
                  discuss={enter} locate={revealNode} work={id=>locateWork(id)}
                  bring={bringNote}
                  coverage={id=>{assignCoverage(id);highlightRequirement("");displayCoverage(true);panel.current?.scrollTo(0,0)}}
                  disabled={!allowWriting}/> : <>
                {asList?<div ref={map} className="dm-map dm-list" onScroll={e=>move({listScroll:Math.max(0,e.currentTarget.scrollTop)},false)}>
                  <TaskList v={v} filter={filter} select={id=>enter(id)}/>
                </div>:<DemandMap key={v.id} locate={locateMap} move={moveMap} rich={richMap} density={density} display={displayDensity} {...{v,map,filter,links}}
                  clearFilter={()=>filterGraph("")} toggleLinks={()=>displayLinks(!links)}
                  select={id=>{if(pos.view==="画布"||compact)move({focus:id});else enter(id)}}
                  change={changeMap} edit={id=>enter(id,undefined,"提问",true)}
                  add={n=>writer({mode:"文案",node:n,text:"- "})}
                  disabled={!allowWriting||!activeBoard} review={suggestions}
                  coverage={()=>{assignCoverage(undefined);highlightRequirement("");displayCoverage(true);panel.current?.scrollTo(0,0)}}
                  ask={askSelected} preview={a=>{talk(true);move({view:"分屏"});preview(a)}}/>}
                <nav className="dm-map-context" aria-label="节点快捷操作">
                  <b title={focus.name}>{focus.name}</b>
                  {activeBoard && <>
                    <button disabled={!allowWriting || !!focus.binding} onClick={()=>writer({mode:"编辑",node:focus})}><FilePenLine size={14}/>编辑</button>
                    <button disabled={!allowWriting || !!focus.binding} onClick={()=>writer({mode:"文案",node:focus})}><Network size={14}/>文案建图</button>
                  </>}
                  <button disabled={!allowWriting} onClick={()=>writer({mode:"批注",node:focus})}><MessageSquarePlus size={14}/>补充</button>
                  <button onClick={()=>documentPage({node:focus.id})} title="查看节点文稿和依据">
                    <FileText size={14}/>{unresolved.some(n=>n.node===focus.id)?"待澄清":"查看依据"}
                  </button>
                </nav>
                </>}
              </section>
            </div>
                <div className="dm-work orbit-editor" hidden={tray!=="节点"||!!card}>
                  <nav><b>{focus.name}</b><small>{focus.kind} · r{focus.revision}</small>
                    <button className="icon" aria-label="关闭节点操作" onClick={()=>displayTray(undefined)}><X size={16}/></button>
                  </nav>
                  {changing&&<article><b>待讨论 · {draft.question}</b>
                    <p>当前范围 · {node.scope||node.goal||node.name}</p>
                    <p>直接依赖此项 · {v.nodes.filter(n=>n.deps.includes(node.id)).map(n=>n.name).join("、")||"无"}</p>
                    <p>选择要替代的决定，下一步会先预览实际影响。</p>
                    {v.marks.filter(m=>!m.name&&m.room===room.id&&!v.work?.replaced.some(r=>r.previous===m.id)).map(m=>{
                      const msg=v.messages.find(x=>x.id===m.turn);
                      const text=m.part==="回复"?msg?.answer:msg?.question;
                      return <button className="link" key={m.id} disabled={!text||msg?.archived}
                        onClick={()=>preview({kind:"记录",room:room.id,question:draft.question,answer:"",decision:{previous:m.id}})}>
                        比较替代 · r{m.revision} · {text||"原话不可用"}
                      </button>
                    })}
                    <button className="btn" onClick={()=>preview({kind:"记录",room:room.id,question:draft.question,answer:"",decision:{}})}>预览新增决定</button>
                    {anchor&&<button className="btn" onClick={()=>preview({kind:"探索",room:room.id,turn:anchor,name:draft.question.trim().slice(0,160),before:false})}>先探索</button>}
                    <button className="link" onClick={()=>{displayTray(undefined);write({question:""})}}>保持原方案</button>
                  </article>}
                  {v.rooms
                    .filter((r) => r.node === focus.id && r.fork)
                    .map((r) => (
                      <button
                        className="btn"
                        key={r.id}
                        onClick={() => void run(() => open(v.id, r.id))}
                      >
                        探索 · {r.fork?.name}
                      </button>
                    ))}
                  {v.marks
                    .filter(
                      (m) =>
                        v.rooms.find((r) => r.id === m.room)?.node ===
                          focus.id || m.recipients.includes(focus.id),
                    )
                    .map((m) => {
                      const msg = v.messages.find((x) => x.id === m.turn),
                        content =
                          m.part === "提问" ? msg?.question : msg?.answer;
                      return (
                        <article key={m.id}>
                          <small>
                            {m.room !== focus.id ? "旁支或交接" : "主线"} · r
                            {m.revision} · {m.by}
                          </small>
                          {m.question && (
                            <button
                              className="link"
                              onClick={() => jump(m.question!, "提问")}
                            >
                              问题与选项
                            </button>
                          )}
                          <button
                            className="dm-quote"
                            onClick={() => jump(m.turn, m.part)}
                          >
                            {m.name ? m.name + " · v1" : "决定"} ·{" "}
                            {content || "来源不可用"} {m.reason}
                          </button>
                          {content && !msg?.archived && (
                            <button
                              className="link"
                              onClick={() =>
                                preview({
                                  kind: "探索",
                                  mark: m.id,
                                  name: "沿用 r" + m.revision,
                                  room: m.from ?? m.room,
                                  turn: m.turn,
                                  before: false,
                                })
                              }
                            >
                              从采纳时点探索
                            </button>
                          )}
                          {m.name && m.room === focus.id && (
                            <NativeSelect
                              value=""
                              aria-label="交接成果"
                              onChange={(e) =>
                                preview({
                                  kind: "交接",
                                  artifact: m.id,
                                  to: e.target.value,
                                })
                              }
                            >
                              <option value="">仅交接本项至…</option>
                              {v.nodes
                                .filter(
                                  (n) =>
                                    n.id !== focus.id &&
                                    !m.recipients.includes(n.id),
                                )
                                .map((n) => (
                                  <option key={n.id} value={n.id}>
                                    {n.name} · {n.id.slice(0, 6)}
                                  </option>
                                ))}
                            </NativeSelect>
                          )}
                        </article>
                      );
                    })}
                  <details className="dm-node-editor"><summary>拆解与编辑任务</summary>
                  <NodeForm
                    key={focus.id + ":" + focus.revision}
                    {...{ focus, v, recipes, preview }}
                  /></details>
                </div>
          </>
        )}
      </div>
  );
}

/** 修改卡片参数必须重新计算差异，旧票据不能用于新载荷。 */
function CardPanel({
  request,
  data,
  busy,
  v,
  decide,
  edit,
  preview,
}: Card & {
  busy: boolean;
  v?: DemandView;
  decide: (x: boolean) => void;
  edit: () => void;
  preview: (a: DemandAction) => void;
}) {
  const [a, set] = useState(request.action),
    changed = a !== request.action;
  const sourceRoom =
    a.kind === "决定" ? v?.rooms.find((r) => r.id === a.room) : undefined;
  const choices =
    a.kind === "决定" && sourceRoom?.path?.active.includes(a.turn)
      ? sourceRoom.path.active
      : sourceRoom?.turns;
  const stale = v?.id === request.canvas && v.revision !== request.revision;
  return (
    <article className="dm-card">
      {a.kind === "咨询" && data.input ? (
        <>
          <strong>{a.purpose === "拆解建议" ? "拆解咨询" : "本轮发送内容"} · {a.choice.model} · {a.choice.host === "codex://local" ? "本机 Codex" : a.choice.host}</strong>
          <pre>{a.question}</pre>
          {data.input.materials?.map((label, index) => <p key={index}>{label}</p>)}
        </>
      ) : (
        <>
          <strong>{"discussion" in a && a.discussion ? (a.kind==="新建"?"最后一步 · 确认建立需求":"最后一步 · 确认更新需求") : "操作预览 · "+request.canvas.slice(0, 8)}</strong>
          <pre>{data.summary.join("\n")}</pre>
        </>
      )}
      {"name" in a && (
        <input
          aria-label="卡片名称"
          value={a.name}
          onChange={(e) => set({ ...a, name: e.target.value })}
        />
      )}
      {a.kind === "决定" && (
        <>
          <p>适用范围 · {v?.nodes.find(n=>n.id===sourceRoom?.node)?.name} · 追加决定，保留已有决定及原话</p>
          <NativeSelect
            aria-label="关联问题"
            value={a.question}
            onChange={(e) => set({ ...a, question: e.target.value })}
          >
            {choices?.slice(0, choices.indexOf(a.turn) + 1).map((id) => (
              <option key={id} value={id}>
                第 {(sourceRoom?.turns.indexOf(id) ?? 0) + 1} 轮 ·{" "}
                {v?.messages.find((m) => m.id === id)?.question.slice(0, 38)}
              </option>
            ))}
          </NativeSelect>
          <input
            placeholder="决定理由"
            value={a.reason}
            onChange={(e) => set({ ...a, reason: e.target.value })}
          />
        </>
      )}
      {a.kind === "采纳" && v && (
        <label>
          主线处理
          <NativeSelect
            value={a.previous ?? ""}
            onChange={(e) =>
              set({ ...a, previous: e.target.value || undefined })
            }
          >
            <option value="">追加为新决定</option>
            {v.marks
              .filter(
                (m) =>
                  m.room === v.rooms.find((r) => r.id === a.room)?.node &&
                  !m.name &&
                  !v.work?.replaced.some((x) => x.previous === m.id),
              )
              .map((m) => (
                <option key={m.id} value={m.id}>
                  替代 r{m.revision} ·{" "}
                  {v.messages
                    .find((x) => x.id === m.turn)
                    ?.question.slice(0, 60)}
                </option>
              ))}
          </NativeSelect>
        </label>
      )}
      {!!data.issues.length && (
        <details>
          <summary>草稿缺口 · {data.issues.length}</summary>
          {data.issues.join(" / ")}
        </details>
      )}
      {data.input && a.kind === "咨询" && (
        <>
          {data.input.rows&&<details>
            <summary>本轮发送材料 · {data.input.rows.filter(row=>row.state==="新增发送").length} 项</summary>
            <p>接收方 · {data.input.recipient}</p>
            <MaterialRows rows={data.input.rows}/>
          </details>}
          <details>
            <summary>查看发送原文和技术信息</summary>
            <p>{data.input.recipient} · {data.input.used} tokens</p>
            <pre>{data.summary.join("\n")}{"\n"}{data.input.instructions}{"\n"}{data.input.text}</pre>
          </details>
          {data.input.omitted.join("、")}
          {data.input.optional.map((k) => (
            <label key={k}>
              <input
                type="checkbox"
                checked={!a.omit.includes(k)}
                onChange={(e) =>
                  set({
                    ...a,
                    omit: e.target.checked
                      ? a.omit.filter((x) => x !== k)
                      : [...a.omit, k],
                  })
                }
              />
              {k}
            </label>
          ))}
        </>
      )}
      <nav>
        {data.previewOnly ? (
          <b>{data.previewOnly}</b>
        ) : stale ? (
          <b>已过期，请比较最新修订</b>
        ) : changed ? (
          <button className="btn" onClick={() => preview(a)}>
            更新预览
          </button>
        ) : (
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => decide(true)}
          >
            {data.input ? "确认本轮发送" : "discussion" in a && a.discussion ? (a.kind==="新建"?"确认建立需求":"确认更新需求") : "采纳"}
          </button>
        )}
        <button className="btn" disabled={busy} onClick={edit}>
          返回编辑
        </button>
        <button className="btn" disabled={busy} onClick={() => decide(false)}>
          拒绝
        </button>
      </nav>
    </article>
  );
}

/** 清单和导图共用筛选与切换讨论行为。 */
function TaskList({v,filter,select}:{v:DemandView;filter:string;select:(id:string)=>void}){
  const names=new Map(v.nodes.map(n=>[n.id,n.name]));
  const states=new Map(v.progress.states.map(x=>[x.id,x]));
  const rows=visibleTasks(v,filter);
  return <div aria-label="任务清单">
    {!rows.length&&<p>筛选范围内暂无任务</p>}
    {rows.map(n=>{
      const state=states.get(n.id);
      return <button className="dm-list-item" key={n.id} aria-pressed={v.position.focus===n.id} onClick={()=>select(n.id)}>
        {state?.passed?<CheckCircle2 size={17} color="var(--good)"/>:<Circle size={17}/>}
        <span><b>{n.name}</b><small>{n.deps.length?"前置 · "+n.deps.map(id=>names.get(id)).join("、"):n.parent?"上级 · "+names.get(n.parent):"根任务"}</small></span>
        <small>{state?.passed?"已通过":state?.stage} · {state?.review}</small>
      </button>
    })}
  </div>
}
/** 名称即可创建；任务配置与依赖均在明确采纳后生效。 */
function NodeForm({
  focus,
  v,
  recipes,
  preview,
}: {
  focus: DemandNode;
  v: DemandView;
  recipes: Recipe[];
  preview: (x: DemandAction) => void;
}) {
  const {
    id,
    parent,
    revision: _,
    origin: __,
    binding: ___,
    operation: _operation,
    requirements: _requirements,
    sign: _sign,
    verify: _verify,
    ...initial
  } = focus;
  const [names, set] = useState(""),
    [chain, serial] = useState(false),
    [d, update] = useState<DemandDetails>(initial),
    [owner, assign] = useState(parent);
  const others = v.nodes.filter((n) => n.id !== id);
  return (
    <>
      <textarea
        aria-label="子任务名称"
        placeholder="每行一个子任务，可只留名称"
        value={names}
        onChange={(e) => set(e.target.value)}
      />
      <nav>
        <label>
          <input
            type="checkbox"
            checked={chain}
            onChange={(e) => serial(e.target.checked)}
          />
          依次进行
        </label>
        <button
          className="btn"
          disabled={!names.trim()}
          onClick={() =>
            preview({
              kind: "拆解",
              parent: id,
              names: names.split("\n").filter((x) => x.trim()),
              chain,
            })
          }
        >
          预览拆解
        </button>
        <NativeSelect
          aria-label="放入子流程"
          value=""
          onChange={(e) => {
            const { id: ref, version } = recipes[Number(e.target.value)];
            preview({
              kind: "子流程",
              parent: id,
              recipe: { id: ref, version },
            });
          }}
        >
          <option value="">放入子流程</option>
          {recipes.map((r, i) => (
            <option key={i} value={i}>
              {r.title} v{r.version}
            </option>
          ))}
        </NativeSelect>
      </nav>
      <details>
        <summary>节点详情与前置条件</summary>
        <small>{focus.origin}</small>
        {(["name", "goal", "scope", "delivery", "check"] as const).map(
          (k, i) => (
            <label key={k}>
              {["名称", "目标", "限制", "交付", "验收"][i]}
              <textarea
                value={d[k]}
                onChange={(e) => update({ ...d, [k]: e.target.value })}
              />
            </label>
          ),
        )}
        <label>
          类型
          <NativeSelect
            value={d.kind}
            onChange={(e) =>
              update({
                ...d,
                kind: e.target.value as DemandDetails["kind"],
                tool: undefined,
                agent: undefined,
              })
            }
          >
            {demandKinds.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </NativeSelect>
        </label>
        {d.kind === "工具" && (
          <NativeSelect
            aria-label="所需工具"
            value={d.tool ?? ""}
            onChange={(e) =>
              update({ ...d, tool: e.target.value as DemandDetails["tool"] })
            }
          >
            <option value="">待绑定</option>
            {flowTools.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </NativeSelect>
        )}
        {d.kind === "智能体" && (
          <input
            placeholder="待绑定角色"
            value={d.agent ?? ""}
            onChange={(e) =>
              update({ ...d, agent: e.target.value || undefined })
            }
          />
        )}
        {parent && (
          <label>
            上级
            <NativeSelect value={owner} onChange={(e) => assign(e.target.value)}>
              {others.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <label>
          <input
            type="checkbox"
            checked={d.required}
            onChange={(e) =>
              update({ ...d, required: e.target.checked, when: undefined })
            }
          />
          必需
        </label>
        <p>前置任务</p>
        {others.map((n) => (
          <label key={n.id}>
            <input
              type="checkbox"
              checked={d.deps.includes(n.id)}
              onChange={(e) =>
                update({
                  ...d,
                  deps: e.target.checked
                    ? [...d.deps, n.id]
                    : d.deps.filter((id) => id !== n.id),
                  inputs: d.inputs.filter((x) => x.from !== n.id),
                  when: d.when?.from === n.id ? undefined : d.when,
                })
              }
            />
            {n.name}
          </label>
        ))}
        {others
          .filter((x) => d.deps.includes(x.id))
          .map((source) => (
            <details key={source.id}>
              <summary>{source.name} · 选择交接字段（不选则使用全文）</summary>
              {outputs(source.operation ?? "分析").map((field) => (
                <label key={field}>
                  <input
                    type="checkbox"
                    checked={d.inputs.some(
                      (x) => x.from === source.id && x.field === field,
                    )}
                    onChange={(e) =>
                      update({
                        ...d,
                        inputs: e.target.checked
                          ? [
                              ...d.inputs,
                              {
                                from: source.id,
                                field,
                                type: exchange[field][1],
                              },
                            ]
                          : d.inputs.filter(
                              (x) => x.from !== source.id || x.field !== field,
                            ),
                      })
                    }
                  />
                  {exchange[field][0]}
                </label>
              ))}
            </details>
          ))}
        {!d.required && (
          <NativeSelect
            aria-label="条件"
            value={d.when ? JSON.stringify(d.when) : ""}
            onChange={(e) =>
              update({
                ...d,
                when: e.target.value ? JSON.parse(e.target.value) : undefined,
              })
            }
          >
            <option value="">无条件</option>
            {others
              .filter((n) => d.deps.includes(n.id))
              .flatMap((n) =>
                ["通过", "不通过", "待验证"].map((grade) => (
                  <option
                    key={n.id + grade}
                    value={JSON.stringify({ from: n.id, grade })}
                  >
                    {n.name} · {grade}
                  </option>
                )),
              )}
          </NativeSelect>
        )}
        <button
          className="btn"
          onClick={() =>
            preview({ kind: "编辑", node: id, parent: owner, details: d })
          }
        >
          预览节点修改
        </button>
      </details>
    </>
  );
}
/** 只传递位置和附件序号。原文始终由引擎从授权会话解析。 */
function SelectExcerpt({
  turn,
  value,
  set,
}: {
  turn: ChatTurn;
  value: DemandExcerpt;
  set: (p: DemandExcerpt) => void;
}) {
  return (
    <details>
      <summary>问答范围与附件{value.files.length>0 && " · 已选 "+value.files.length+" 个"}</summary>
      <NativeSelect
        aria-label="引用侧"
        value={value.side}
        onChange={(e) =>
          set({
            ...value,
            side: e.target.value as DemandExcerpt["side"],
            start: undefined,
            end: undefined,
          })
        }
      >
        {["问答", "提问", "回复"].map((x) => (
          <option key={x}>{x}</option>
        ))}
      </NativeSelect>
      {value.side !== "问答" && (
        <>
          <textarea
            readOnly
            aria-label="框选原话"
            value={value.side === "提问" ? turn.input.text : turn.reply}
            onSelect={(e) => {
              const x = e.currentTarget;
              if (x.selectionEnd > x.selectionStart)
                set({ ...value, start: x.selectionStart, end: x.selectionEnd });
            }}
          />
          <button
            className="link"
            onClick={() => set({ ...value, start: undefined, end: undefined })}
          >
            {value.end ? value.start + "–" + value.end + " · 恢复整段" : "整段"}
          </button>
        </>
      )}
      {turn.input.files.map((x, i) => (
        <label key={i}>
          <input
            type="checkbox"
            disabled={x.type !== "text" || !!x.mention || !!x.slot}
            checked={value.files.includes(i)}
            onChange={(e) =>
              set({
                ...value,
                files: e.target.checked
                  ? [...value.files, i]
                  : value.files.filter((k) => k !== i),
              })
            }
          />
          {x.name}
          {x.mention || x.slot ? " · 仅供原轮引用" : x.type !== "text" ? " · 仅支持文本" : ""}
        </label>
      ))}
    </details>
  );
}
