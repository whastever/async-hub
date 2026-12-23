import {Gallery} from "./demand-gallery";
import {ArrowLeft,ArrowUp,MessagesSquare,Play,SlidersHorizontal,Orbit,Network,ListChecks,Columns2,MessageCircle,RefreshCw,Undo2,Circle,CheckCircle2} from "lucide-react";
import {MetricsPanel} from "./demand-metrics";
import {PatternPanel} from "./demand-pattern";
import {TrialPanel} from "./demand-trial";
import { useState, useEffect, useRef, useLayoutEffect } from "react";
import {
  demandIntent,mergeDemandDelta,
  demandKinds,
  layoutOf,
  freePlan,
  newNode,
  tileSize,
  flowTools,
  type Recipe,
  type ChatTurn,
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
} from "../../../../packages/protocol/src";
import { Sheet } from "./components";
import { ReadingPicker, blankReading, type ReadingDraft } from "./knowledge";
import { reason } from "./auth";
import { exchange } from "../../../../packages/protocol/src/blocks";
import { outputs } from "../../../../packages/protocol/src/routing";
import { WorkPanel } from "./demand-work";
import { discussionSteps,PlanPanel } from "./demand-plan";
import { CoveragePanel } from "./demand-coverage";
import { visibleTasks } from "./demand-filter";
import {DiscussionPanel} from "./discussion";
import "./demands.css";
const { call } = window.hub;
type Entry = {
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
type Card = { request: DemandChange; data: DemandPreview };
type Draft = {
  question: string;
  answer: string;
  reading: ReadingDraft;
  model: string;
  omit: string[];
};
const blank: Draft = {
  question: "",
  answer: "",
  model: "",
  reading: blankReading,
  omit: [],
};
/** 各业务页只提供入口依据，本窗口保留未发送草稿。 */
export function openDemands(detail: Entry) {
  window.dispatchEvent(new CustomEvent("orbit-demand", { detail }));
}
/** 独立于页面路由，卸载时移除入口监听。 */
export function DemandCenter({visible}:{visible:(on:boolean)=>void}) {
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
  const content=<Studio key={entry.thread} entry={entry} drafts={drafts.current} exit={leave} nested={nested}/>;
  return nested?<Sheet title="需求画布" wide center close={leave}>{content}</Sheet>:<main className="dm-page">{content}</main>;
}
/** 共用一份快照。浏览节点、输入房间与历史定位分开保存。 */
function Studio({
  entry,
  nested,
  drafts,
  exit,
}: {
  entry: Entry;
  nested:boolean;
  drafts: Map<string, Draft>;
  exit: () => void;
}) {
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
  useEffect(()=>{void call({op:"demandMode"}).then(enable,()=>enable(false))},[]);
  const [index, list] = useState<DemandReplies["demandIndex"]>([]),
    [kb, knowledge] = useState<KnowledgeReplies["knowledgeIndex"]>(),
    [discussions,recipients]=useState<ChatChoice[]>([]),
    [models, choices] = useState<ChatChoice[]>([]),
    [recipes, templates] = useState<Recipe[]>([]);
  const [goal, target] = useState(
      entry.goal ?? (intent.kind === "新建" ? intent.value : ""),
    ),
    [scope, limit] = useState(entry.scope??entry.plan?.scope ?? ""),
    [project, bind] = useState(""),
    [selected, select] = useState<string[]>([]),
    [ranges, clip] = useState<Record<string, DemandExcerpt>>({}),
    [planning, displayPlan] = useState(false),
    [coverage, displayCoverage] = useState(false),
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
    [removal, confirmRemoval] = useState<(DemandReplies["demandRemoval"] & {canvas:string;revision:number})>(),
    [query, search] = useState(""),
    [outputHit, reveal] = useState<{canvas:string;node:string;version:number;revision:number}>();
  const current = useRef<DemandView | undefined>(undefined),
    serial = useRef(0),
    queue = useRef(Promise.resolve()),
    epoch = useRef(0),
    // 独立序号防止切换对话后，较慢的接收方核验把旧预览重新显示。
    previewNo = useRef(0),
    log = useRef<HTMLDivElement>(null),
    map = useRef<HTMLDivElement>(null),
    panel = useRef<HTMLDivElement>(null),
    [tick, refresh] = useState(0);
  useEffect(()=>{
    if(note!=="已采纳"&&note!=="已拒绝")return;
    const timer=window.setTimeout(()=>notice(""),3500);
    return ()=>window.clearTimeout(timer);
  },[note]);
  /** 定位任务只改变画布，显式切换讨论才改变输入目标。 */
  function locateWork(id:string, plan=false) {
    reveal(undefined);
    displayPlan(plan);
    displayCoverage(false);
    displayWork(!plan);
    filterGraph("");
    move({focus:id,fold:[],view:"分屏"});
    requestAnimationFrame(()=>map.current?.querySelector(".dm-tile.chosen,.dm-list-item[aria-pressed=true]")?.scrollIntoView({block:"nearest",inline:"nearest"}));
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
  /** 首次打开与跨区间定位使用完整快照。 */
  async function open(
    canvas: string,
    room?: string,
    turn?: string,
    part: DemandPosition["part"] = "提问",
    preserve = false,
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
    paint(b);
    show(undefined);
    search("");
    if (room && !preserve) {
      const r = b.rooms.find((x) => x.id === room) ?? b.rooms[0];
      move({
        room: r.id,
        focus: r.node,
        view: b.position.view === "画布" ? "分屏" : b.position.view,
        turn: r.turns.includes(turn ?? "") ? turn : undefined,
        part,
        scroll: 0,
        fold: [],
      });
    }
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
      epoch.current++;
    };
  }, []);
  useEffect(() => {
    void run(async () => {
      const [i, k, r, l] = await Promise.all([
        call({ op: "demandIndex" }),
        call({ op: "knowledgeIndex" }),
        call({ op: "recipeIndex" }),
        call({ op: "reviewList" }),
      ]);
      list(i);
      knowledge(k);
      templates(r);
      choices(l.choices);
      recipients(l.discussions);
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
  const recommended = v?.nodes.find(x=>x.id===v.progress.recommendation?.node);
  const executing = v?.nodes.filter(n=>v.work?.attempts.some(a=>a.node===n.id&&!a.invalid&&["运行","排队","等待输入"].includes(a.state)))??[];
  const draft = (room && drafts.get(room.id)) || blank;
  /** 草稿地址固定在发起时的房间，异步附件读取也按原房间写回。 */
  function write(d: Partial<Draft>) {
    if (!room) return;
    drafts.set(room.id, { ...(drafts.get(room.id) ?? blank), ...d });
    previewNo.current++;
    if (card?.request.action.kind === "咨询" && !busy) show(undefined);
    refreshDraft((x) => x + 1);
  }
  const [, refreshDraft] = useState(0);
  useLayoutEffect(() => {
    if (!pos) return;
    if (log.current) {
      log.current.scrollTop = pos.scroll;
      const anchor = log.current.querySelector("mark");
      if (anchor && !pos.scroll) anchor.scrollIntoView({ block: "center" });
    }
    if (map.current) map.current.scrollTo(pos.x, pos.y);
  }, [tick, pos?.view]);
  /** 所有按钮和自然语言共用预览，未采纳时不会创建正式记录。 */
  function preview(action: DemandAction) {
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
      show({ request, data });
      panel.current?.scrollTo(0, 0);
    });
  }
  /** 模型等待期间允许查看别处，回复不会强迫用户切换位置。 */
  function decide(accept: boolean) {
    if (!card || busy) return;
    lock(true);
    previewNo.current++;
    const { request } = card,
      a = request.action,
      old = current.current,
      from = room?.id;
    void run(async () => {
      const result = await call({
        ...request,
        op: "demandDecide",
        ticket: card.data.ticket,
        accept,
      });
      show(undefined);
      notice(result.status);
      if (!accept) return;
      if (a.kind === "咨询" || a.kind === "记录")
        if (drafts.get(a.room) === draft) drafts.delete(a.room);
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
      if (
        a.kind === "咨询" &&
        current.current?.position.turn !== old?.position.turn
      )
        return;
      if (a.kind === "推进任务" && old && result.canvas === old.id && from) {
        // 手动验收只移动查看位置，保留原会话、轮次和未发送草稿。
        if (current.current?.position.focus !== old.position.focus) return;
        await open(result.canvas, from, old.position.turn, old.position.part, true);
        const fresh = current.current;
        if (!fresh || fresh.id !== old.id || fresh.position.room !== from) return;
        const accepted = fresh.progress.states.find(x=>x.id===a.node)?.passed;
        const advance = (a.move.op==="验收" || a.move.op==="签收") && accepted;
        const next = advance && fresh.progress.recommendation?.node;
        if (next) locateWork(next);
        else if (a.move.op==="改选") locateWork(a.node);
        return;
      }
      if(a.kind==="提取路径"){notice("已保存路径 "+request.requestId.slice(0,8)+" v1，可在目标需求选择模板");return}
      await open(result.canvas, result.room, result.turn);
      if(a.kind==="改计划")displayPlan(false);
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
    }).finally(() => lock(false));
  }
  /** 同名需求同时显示所属资料范围和稳定标识，失效项目不会降级显示为本机需求。 */
  function projectLabel(key?: string) {
    if (!key) return "独立本机需求";
    const project = kb?.projects.find((x) => x.key === key);
    return (project?.name ?? "资料项目失效") + " · " + key.slice(0, 8);
  }
  /** 强制明确来源，禁止默认搬运全部聊天。 */
  function create() {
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
  const views=v&&(<div className="dm-segments" aria-label="视图">
              {(["对话","分屏","画布","清单"] as const).map(view=>{
                const Icon={"清单":ListChecks,"对话":MessageCircle,"分屏":Columns2,"画布":Network}[view];
                return <button key={view} aria-pressed={(asList&&v.position.view==="分屏"?"清单":v.position.view)===view} onClick={()=>{
                  if(view==="画布")displayWork(false);
                  changeLayout(view==="清单");
                  move({view:view==="清单"?"分屏":view});
                }}><Icon size={14}/>{view}</button>
              })}
              </div>);
  return (
    <div role="region" aria-label="需求画布" className={"demand"+(!v?" dm-landing":"")} ref={panel}>
        {!nested&&<header className="dm-top">
          <button className="icon" aria-label="关闭" title="返回来源页" onClick={exit}><ArrowLeft size={18}/></button>
          <h1>需求画布</h1>
          {v&&<><span>/</span><nav className="dm-breadcrumb"><strong>{v.nodes[0].name} · r{v.revision}</strong></nav>
          {!!v.coverage.total&&<span className="dm-meter"><progress max={v.coverage.total} value={v.coverage.completed}/>{v.coverage.completed} / {v.coverage.total}</span>}{views}</>}
        </header>}
        {error && (
          <p role="alert" className="warn">
            {error}
          </p>
        )}
        {note && <small className="dm-feedback" role="status">{note}</small>}
        {enabled===false&&<p role="status">画布已停用 · 仅可查阅。再次开启不会恢复后台授权。</p>}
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
        {card && (
          <CardPanel
            key={card.data.ticket}
            {...card}
            {...{ busy, v, decide, preview }}
            edit={() => show(undefined)}
          />
        )}
        {!v || !pos || !room || !node || !focus ? (
          <section className={"dm-start"+(entry.thread?" dm-import":"")}>
            <div className="dm-intro">
              <div className="dm-emblem"><Orbit size={34} strokeWidth={1.65}/></div>
              <h2>{entry.plan?"另存为需求画布":entry.thread?"从对话整理需求":"想解决什么问题？"}</h2>
              {entry.thread&&<p>勾选要保留的问答，可直接建立需求，也可以先生成草稿。</p>}
            </div>
            <div className="dm-origin">
              {entry.thread&&<div className="dm-turns"><h3>选择讨论 <small>已选 {selected.length} 轮</small></h3>
              {entry.thread &&
                entry.turns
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
                        第 {i + 1} 轮 · {x.input.text.slice(0, 90)}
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
                <select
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
                </select>
              )}
              <div className="dm-prompt">
              {!existing && (
                <>
                  <textarea
                    aria-label="需求目标"
                    placeholder={entry.thread?"用一句话概括需求目标…":"描述你的需求，例如，给消息中心增加未读提醒…"}
                    onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&e.key==="Enter"&&!e.nativeEvent.isComposing&&goal.trim()&&!busy&&enabled&&!card)create()}}
                    value={goal}
                    onChange={(e) => target(e.target.value)}
                  />
                  <div className="dm-context" hidden={!expanded}>
                  <textarea
                    aria-label="需求限制"
                    placeholder="范围与限制（选填）"
                    value={scope}
                    onChange={(e) => limit(e.target.value)}
                  />
                  <select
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
                  </select>
                  </div>
                </>
              )}
              <nav>
              {!existing&&<button className="dm-quiet" aria-expanded={expanded} onClick={()=>expand(!expanded)}><SlidersHorizontal size={15}/>{project?projectLabel(project):scope?"已补充范围":"范围与资料"}</button>}
              <button className="btn primary" disabled={!enabled||busy||(existing?!selected.length:!goal.trim())} onClick={create}>
                {existing ? "预览关联" : "预览建立"} <ArrowUp size={16}/>
              </button>
              </nav></div>
              {!entry.thread&&!entry.plan&&<>
                <nav className="dm-shortcuts">
                <button className="dm-quiet" aria-expanded={!!threads} onClick={()=>void run(pickThread)}><MessagesSquare size={16}/>从对话整理</button>
                <button className="dm-quiet" aria-label="预览消息中心示例" disabled={!enabled} onClick={()=>preview({kind:"新建",sample:"消息中心",goal:"消息中心示例",scope:"仅本机合成数据"})}><Play size={15}/>体验示例</button>
                </nav>
                {threads&&<div className="dm-turns">{!threads.length&&<small>还没有可用的对话，请先到「对话」完成一轮问答。</small>}{threads.map(t=><button key={t.id} className="dm-result" onClick={()=>void run(async()=>{
                  const data=await call({op:"chatRead",id:t.id});
                  if(!data.turns.some(x=>x.status==="已完成"))return fail("该对话暂无已完成的问答");
                  openDemands({thread:t.id,turns:data.turns,goal,scope,project});
                })}>{t.title}</button>)}</div>}
              </>}
            </div>
            {entry.thread&&<div className="dm-extract">
              {entry.thread&&<DiscussionPanel
                selection={{thread:entry.thread,parts:selected.map(turn=>ranges[turn]??{turn,side:"问答",files:[]})}}
                models={models} recipient={entry.turns?.at(-1)?.choice} goal={goal}
                project={existing?index.find(x=>x.id===existing)?.project:project||undefined}
                canvas={existing||undefined} base={index.find(x=>x.id===existing)?.revision}
                preview={preview} disabled={busy||!enabled||!!card}
              />}
            </div>}
            {!!index.length&&enabled&&<details className="dm-options">
              <summary>管理需求与删除记录</summary>
              {index.map(row=><p key={row.id}>{row.goal} · {row.id.slice(0,8)} · r{row.revision}{" "}
                <button className="link" onClick={()=>void run(async()=>{
                  const args={canvas:row.id,revision:row.revision};
                  const data=await call({op:"demandRemoval",...args});
                  confirmRemoval({...args,...data});panel.current?.scrollTo(0,0);
                })}>查看删除影响</button></p>)}
            </details>}
            <Gallery rows={index} label={projectLabel} open={id=>void run(()=>open(id))}/>
            <div className="dm-options">
              {enabled!==undefined&&<details><summary>画布能力 · {enabled?"已开启":"已停用"}</summary>
              <p>停用将撤销画布触发规则与预览，停止新的派发并取消协作队列。保留历史和原有独立工作流。已发送的内容不能撤回。</p>
              {enabled&&<label><input type="checkbox" checked={stopping} onChange={e=>confirmStop(e.target.checked)}/>确认停止画布派发</label>}
              <button className="btn" disabled={enabled&&!stopping} onClick={()=>void run(async()=>{enable(await call({op:"demandMode",enabled:!enabled}));confirmStop(false)})}>{enabled?"停用画布":"重新开启画布"}</button></details>}
              <MetricsPanel open={x=>void run(()=>open(x.canvas!,x.node,x.turn))}/>
            </div>
          </section>
        ) : (
          <>
            <nav className="dm-tools">
              <button
                className="link"
                onClick={() => {
                  epoch.current++;
                  changeLayout(false);
                  displayWork(false);
                  displayCoverage(false);
                  displayPlan(false);
                  showPatterns(false);
                  debug(false);
                  paint();
                  notice("");
                  show(undefined);
                }}
              >
                全部需求
              </button>
              {nested&&<><strong>{v.nodes[0].name} · r{v.revision}</strong>{views}</>}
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
                  debug(false);showPatterns(false);displayCoverage(!coverage);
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
                onClick={() => preview({ kind: "撤销" })}
              >
                <Undo2 size={16}/>
              </button>
            </nav>
            {!card&&<nav aria-label="推进建议">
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
            <details key={v.id+"-trace"}>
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
            {patterns&&!card&&<PatternPanel key={v.id+":"+v.revision} v={v} preview={preview}/>}
            {debugging && !card && <TrialPanel key={v.id+":"+v.revision} v={v} close={()=>debug(false)}/>}
            {coverage && (
              <CoveragePanel
                key={v.id + ":" + v.revision + ":" + requirement}
                initial={requirement}
                v={v}
                preview={preview}
                locate={(id) => {
                  displayCoverage(false);
                  move({ focus: id, fold: [], view: "分屏" });
                }}
              />
            )}
            <details>
              <summary>
                主线 v{v.main} · {v.nodes.length - 1} 项任务 · {v.issues.length}{" "}
                项缺口 · {v.work?.phase ?? "未启动"}
              </summary>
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
              {v.events.map((e) => (
                <button
                  key={e.revision}
                  className="link"
                  onClick={() => void run(() => open(v.id, e.room, e.turn))}
                >
                  r{e.revision} {e.operation??e.kind}{e.decision&&" · "+e.decision+" · "+e.requestId.slice(0,8)}
                </button>
              ))}
            </details>
            <nav>
              <label>
                正在与
                <select
                  aria-label="讨论位置"
                  value={room.id}
                  onChange={(e) => void run(() => open(v.id, e.target.value))}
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
                </select>
                讨论
              </label>
              <input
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
                        if(current.current?.id!==canvas||current.current.position.room!==h.room)return;
                        if(h.requirement){highlightRequirement(h.requirement);displayCoverage(true)}
                        if(h.version){
                          if(!current.current.work?.outputs.some(x=>x.node===h.room&&x.version===h.version)){
                            notice("该版本已不可用，请重新查找");return;
                          }
                          debug(false);showPatterns(false);locateWork(h.room);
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
            <div className="dm-panes" data-view={working&&pos.view==="画布"?"分屏":pos.view}>
              <section className="dm-conversation" hidden={pos.view === "画布"&&!working}>
                <div className="dm-rail-title"><MessageCircle size={17}/> <b>{node.name}</b><small>{room.turns.length} 轮讨论</small>
                  {focus.id!==room.node&&<button className="link" onClick={()=>void run(()=>open(v.id,focus.id))}>切换到所选任务</button>}
                </div>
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
                  {room.turns.length>0&&<b>{[room.fork?.goal||node.goal||node.name,room.fork?.scope??node.scope].filter(Boolean).join(" · ")}</b>}
                  {room.fork && (
                    <p>
                      出发 r{room.fork.at} · {room.fork.goal} / 当前主线 v
                      {v.main} · {node.goal || node.name} · 未采纳内容留在旁支
                    </p>
                  )}
                  {!room.turns.length&&<div className="dm-empty-chat"><MessagesSquare size={24}/><b>开始讨论</b><span>{node.goal||"在下方写下想法，或补充这个任务的目标。"}</span></div>}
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
                    return (
                      <article key={id}>
                        <small>
                          第 {i + 1} 轮 · r{x.revision} ·{" "}
                          {x.model ?? x.source?.thread.slice(0, 8) ?? "本机"}{" "}
                          {room.path && !room.path.active.includes(id)
                            ? "仅历史 · "
                            : ""}{" "}
                          {x.usage &&
                            "讨论 " +
                              x.usage.input +
                              " / " +
                              x.usage.output +
                              " tokens · 费用待核实"}{" "}
                          {x.archived ? "归档只读" : ""} {x.gap}
                        </small>
                        {x.source && x.question && !x.archived && (
                          <button
                            className="link"
                            onClick={() =>
                              preview({
                                kind: "解除关联",
                                room: room.id,
                                turn: id,
                              })
                            }
                          >
                            解除关联
                          </button>
                        )}
                        {(["提问", "回复"] as const).map((part) => {
                          const content =
                            part === "提问" ? x.question : x.answer;
                          if (!content) return null;
                          const body = (
                            <>
                              {part} · {content}
                            </>
                          );
                          return (
                            <button
                              className="dm-quote" data-part={part} data-room={room.id} data-turn={id}
                              key={part}
                              onClick={() =>
                                move({
                                  turn: id,
                                  part,
                                  focus: room.node,
                                  view: "分屏",
                                  fold: [],
                                })
                              }
                            >
                              {pos.turn === id && pos.part === part ? (
                                <mark>{body}</mark>
                              ) : (
                                body
                              )}
                            </button>
                          );
                        })}
                        {pos.turn === id && x.question && !x.archived && (
                          <nav>
                            <button
                              className="link"
                              onClick={() => restore(id)}
                            >
                              恢复主线
                            </button>
                            <button
                              className="link"
                              onClick={() => decision(id, pos.part ?? "提问")}
                            >
                              记为决定
                            </button>
                            <button
                              className="link"
                              onClick={() =>
                                preview({
                                  kind: "探索",
                                  room: room.id,
                                  turn: id,
                                  name: "从第 " + (i + 1) + " 轮继续",
                                  before: false,
                                })
                              }
                            >
                              从这里探索
                            </button>
                            <button
                              className="link"
                              onClick={() =>
                                preview({
                                  kind: "探索",
                                  room: room.id,
                                  turn: id,
                                  name: "重问第 " + (i + 1) + " 轮",
                                  before: true,
                                })
                              }
                            >
                              编辑本轮提问
                            </button>
                            <button
                              className="link"
                              onClick={() =>
                                preview({
                                  kind: "成果",
                                  room: room.id,
                                  turn: id,
                                  part: pos.part ?? "提问",
                                  name: "第 " + (i + 1) + " 轮成果",
                                })
                              }
                            >
                              整理成果
                            </button>
                            <button
                              className="link"
                              onClick={() =>
                                preview({
                                  kind: "另建",
                                  room: room.id,
                                  turn: id,
                                  name: "待讨论任务",
                                })
                              }
                            >
                              另建草稿
                            </button>
                            {room.fork && x.room === room.id && (
                              <button
                                className="link"
                                onClick={() =>
                                  preview({
                                    kind: "采纳",
                                    room: room.id,
                                    turn: id,
                                    part: pos.part ?? "提问",
                                  })
                                }
                              >
                                比较并采纳
                              </button>
                            )}
                          </nav>
                        )}
                      </article>
                    );
                  })}
                </div>
                <div className="dm-compose">
                  <textarea
                    aria-label="讨论输入"
                    placeholder="输入想法或操作，例如「从这里探索」"
                    value={draft.question}
                    onChange={(e) => write({ question: e.target.value })}
                  />
                  <nav>
                    <button
                      className="btn"
                      onClick={() =>
                        preview({
                          kind: "记录",
                          room: room.id,
                          question: draft.question,
                          answer: draft.answer,
                        })
                      }
                    >
                      本机记录
                    </button>
                    <button className="btn" onClick={parse}>
                      识别操作
                    </button>
                    <button
                      className="link"
                      onClick={() =>
                        move({ view: "分屏", focus: node.id, fold: [] })
                      }
                    >
                      定位任务
                    </button>
                    {v.pending.includes(room.id) && <span>等待咨询回复</span>}
                  </nav>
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
                  <details key={room.id}>
                    <summary>补充答复或咨询模型</summary>
                    <textarea
                      aria-label="人工答复"
                      placeholder="仅本机记录使用"
                      value={draft.answer}
                      onChange={(e) => write({ answer: e.target.value })}
                    />
                    <select
                      aria-label="咨询接收方"
                      value={draft.model}
                      onChange={(e) =>
                        write({ model: e.target.value, omit: [] })
                      }
                    >
                      <option value="">选择已验证容量的接收方</option>
                      {discussions.map((c) => (
                        <option
                          key={JSON.stringify(c)}
                          value={JSON.stringify(c)}
                        >
                          {c.model} · {c.host==="codex://local"?"本机 Codex":c.host} {models.filter(x=>x.host===c.host&&x.model===c.model).length>1?c.providerId.slice(0,6):""}{!models.some(m=>JSON.stringify(m)===JSON.stringify(c))&&" · 仅讨论"}
                        </option>
                      ))}
                    </select>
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
                    <button
                      className="btn"
                      disabled={!models.some(m=>JSON.stringify(m)===draft.model)}
                      onClick={() =>
                        preview({
                          kind: "咨询",
                          purpose: "拆解建议",
                          choice: JSON.parse(draft.model),
                          question: draft.question,
                          room: room.id,
                          library: {
                            ...draft.reading.scope,
                            project: v.project,
                          },
                          files: draft.reading.files,
                          omit: draft.omit,
                        })
                      }
                    >
                      预览拆解咨询
                    </button>
                    <button
                      className="btn"
                      disabled={!draft.model}
                      onClick={() =>
                        preview({
                          kind: "咨询",
                          choice: JSON.parse(draft.model),
                          question: draft.question,
                          room: room.id,
                          library: {
                            ...draft.reading.scope,
                            project: v.project,
                          },
                          files: draft.reading.files,
                          omit: draft.omit,
                        })
                      }
                    >
                      预览本轮依据
                    </button>
                  </details>
                </div>
              </section>
              <section className="dm-visual" hidden={pos.view === "对话"}>
                <nav>
                  <label hidden={asList}>
                    缩放
                    <input
                      type="range"
                      min=".5"
                      max="2"
                      step=".1"
                      value={pos.zoom}
                      onChange={(e) => move({ zoom: Number(e.target.value) })}
                    />
                  </label>
                  <button
                    className="btn"
                    onClick={() => void run(() => open(v.id, focus.id))}
                  >
                    在此讨论
                  </button>
                  <select
                    aria-label="筛选节点"
                    value={filter}
                    onChange={(e) => {
                      filterGraph(e.target.value);
                      move({ fold: [], x: 0, y: 0 });
                    }}
                  >
                    <option value="">完整需求</option>
                    {[
                      "当前路径",
                      "待处理",
                      "决策历史",
                      ...demandKinds,
                      "缺验收",
                      "有成果",
                      "有探索",
                    ].map((x) => (
                      <option key={x}>{x}</option>
                    ))}
                  </select>
                </nav>
                <div
                  ref={map}
                  className={"dm-map"+(asList?" dm-list":"")}
                  onScroll={(e) =>
                    move(
                      {
                        x: e.currentTarget.scrollLeft,
                        y: e.currentTarget.scrollTop,
                      },
                      false,
                    )
                  }
                  onMouseLeave={() => move({})}
                >
                  {asList?<TaskList v={v} filter={filter} select={id=>move({focus:id})}/>:<Graph {...{ v, move, filter }} />}
                </div>
                <div className="dm-work">
                  <nav><b>{focus.name}</b><small>{focus.kind} · r{focus.revision}</small></nav>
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
                            <select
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
                            </select>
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
              </section>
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
      <strong>操作预览 · {request.canvas.slice(0, 8)}</strong>
      <pre>{data.summary.join("\n")}</pre>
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
          <select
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
          </select>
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
          <select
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
          </select>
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
          <b>
            {data.input.recipient} · {data.input.used} tokens
          </b>
          <pre>
            {data.input.instructions}
            {"\n"}
            {data.input.text}
          </pre>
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
            {data.input ? "确认本轮发送" : "采纳"}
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

/** 清单与图共享筛选和焦点。查看任一节点都不切换输入房间。 */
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
/** 使用已有节点分层和尺寸，实线显示任务树，虚线显示依赖。 */
function Graph({
  v,
  move,
  filter,
}: {
  filter: string;
  v: DemandView;
  move: (p: Partial<DemandPosition>) => void;
}) {
  const { fold, zoom, focus } = v.position;
  const nodes = visibleTasks(v, filter),
    points = layoutOf({
      ...freePlan(),
      layout: [],
      nodes: nodes.map((n) =>
        newNode(
          n.id,
          "补充验证",
          "",
          "人工举证",
          n.parent ? [n.parent] : [],
          n.name,
        ),
      ),
    });
  const {width,height}=tileSize;
  // 自动适配只在默认缩放时生效；手动缩放后仍可滚动到大图边缘。
  const bounds={width:Math.max(0,...Array.from(points.values(),p=>p.x))+width,height:Math.max(0,...Array.from(points.values(),p=>p.y))+height};
  const box=useRef<HTMLDivElement>(null);
  const [fit,measure]=useState(1);
  useLayoutEffect(()=>{
    const el=box.current?.parentElement;
    if(!el)return;
    const observer=new ResizeObserver(([entry])=>{
      const {width:w,height:h}=entry.contentRect;
      if(w&&h)measure(Math.max(.68,Math.min(1,w/bounds.width,h/bounds.height)));
    });
    observer.observe(el);
    return ()=>observer.disconnect();
  },[bounds.width,bounds.height]);
  return (
    <div ref={box}
      style={{
        zoom:zoom*fit,
        position: "relative",
        ...bounds,
      }}
    >
      <svg width="100%" height="100%" style={{overflow:"visible"}} aria-hidden="true">
        <defs><marker id="dm-arrow" markerWidth="6" markerHeight="6" refX="6" refY="3" orient="auto"><path d="M0 0 6 3 0 6Z" fill="var(--accent)"/></marker></defs>
        {nodes.flatMap((n) =>
          [n.parent, ...n.deps].map((id, i) => {
            const p = id && points.get(id),
              q = points.get(n.id)!;
            return p ? (
              <path
                key={n.id + i}
                markerEnd={i?"url(#dm-arrow)":undefined}
                d={p.x===q.x
                  ? Math.abs(q.y-p.y)===tileSize.dy
                    ? `M${p.x+width/2} ${p.y<q.y?p.y+height:p.y} V${p.y<q.y?q.y:q.y+height}`
                    : `M${p.x+width} ${p.y+height/2} h15 V${q.y+height/2} H${q.x+width}`
                  : `M${p.x+width} ${p.y+height/2} C${p.x+width+36} ${p.y+height/2},${q.x-36} ${q.y+height/2},${q.x} ${q.y+height/2}`}
                fill="none" strokeWidth={1.6} stroke={i ? "var(--accent)" : "var(--hint)"}
                strokeDasharray={i ? "5 4" : undefined}
              />
            ) : null;
          }),
        )}
      </svg>
      {nodes.map((n) => {
        const p = points.get(n.id)!;
        const state = v.progress?.states.find((s) => s.id === n.id);
        const attempt =
          state?.attempt &&
          v.work?.attempts.find((x) => x.id === state.attempt);
        return (
          <div
            key={n.id}
            data-done={state?.passed}
            className={"dm-tile " + (focus === n.id ? "chosen" : "")}
            style={{ left: p.x, top: p.y, width, height }}
          >
            <button className="link" onClick={() => move({ focus: n.id })}>
              {state?.passed?<CheckCircle2 size={15}/>:<Circle size={15}/>}<span>{n.name}</span>
            </button>
            <small>
              {state?.passed?"已通过":n.kind} · {state?.review} ·{" "}
              {attempt
                ? "第 " + attempt.generation + " 代 · " + attempt.state
                : !n.check
                  ? "缺验收"
                  : state?.ready
                    ? "待开始"
                    : state?.blocked.length
                      ? "待处理"
                      : "待讨论"}{" "}
              {n.when && " · 条件 " + n.when.grade} ·{" "}
              {v.rooms.find((r) => r.id === n.id)?.turns.length} 轮
            </small>
            {v.nodes.some((x) => x.parent === n.id) && (
              <button
                className="link"
                onClick={() =>
                  move({
                    fold: fold.includes(n.id)
                      ? fold.filter((x) => x !== n.id)
                      : [...fold, n.id],
                    focus: n.id,
                  })
                }
              >
                {fold.includes(n.id) ? "展开" : "收起"}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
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
        <select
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
        </select>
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
          <select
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
          </select>
        </label>
        {d.kind === "工具" && (
          <select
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
          </select>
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
            <select value={owner} onChange={(e) => assign(e.target.value)}>
              {others.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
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
          <select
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
          </select>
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
      <summary>问答范围与附件 · 已选 {value.files.length} 个</summary>
      <select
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
      </select>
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
            disabled={x.type !== "text"}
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
          {x.type !== "text" ? " · 仅支持文本" : ""}
        </label>
      ))}
    </details>
  );
}
