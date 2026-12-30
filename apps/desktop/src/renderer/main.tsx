import {EngineCard,EngineNotice} from "./app/engine-status";
import {TerminalPanel} from "./app/terminal-panel";
import {useDesktopCommands} from "./app/desktop-commands";
import { WebDraft } from "./demand/demand-capture";
import { useBrowserDraft } from "./settings/browser/browser-draft";
import { useAppSnapshot } from "./settings/data/app-snapshot";
import { Loading, PageLoading } from "./shared/loading";
import { highlightMatch } from "./shared/search-match";
import { DemandCenter, openDemands } from "./demand/demands";
import { TraceButton } from "./automation/notice-trail";
import { DailyPanel } from "./workspace/daily";
import { FlowPage } from "./flow/flow-pages";
import { AutomationPage } from "./automation/automation";
import { ReviewCenter, openReviews } from "./review/reviews";
import { BriefContext, type Editor } from "./brief/brief-context";
import { AssistantPage, Editing } from "./brief/briefs";
import { NativeSelect } from "./shared/components";
import { SearchInput } from "./shared/search-input";
import { WorkspacePage, ReposPage, TodosPage } from "./workspace/workspace";
import { MrInspect } from "./workspace/inspectors";
import {
  categories,
  searchLimit,
  useCatalog,
  useMoreSearch,
  type DevProps,
  type SearchHit,
} from "./workspace/work-data";
import React, { useEffect, useRef, useState } from "react";
import { useHistory, useInspect } from "./app/history";
import {
  workView,
  viewNames,
  WorkRow,
  FollowEditor,
  Health,
  FocusStrip,
  DeskAlerts,
} from "./workspace/desk";
import { usePagination } from "./shared/pagination";
import { createRoot } from "react-dom/client";
import {
  Camera,
  Search,
  AlarmClock,
  AlarmClockOff,
  Sun,
  Moon,
  Plus,
  RefreshCw,
  ChevronRight,
  ArrowUpRight,
  ArrowRight,
  Inbox,
  CircleAlert,
  CheckCheck,
  X,
  Play,
  Pause,
  RotateCw,
  Bell,
  PauseCircle,
  Archive,
  PenLine,
  WifiOff,
  Ellipsis,
  TriangleAlert,
  ExternalLink,
} from "lucide-react";
import {
  Icon,
  PageBody,
  Mark,
  Badge,
  Seg,
  Toggle,
  Select,
  Sheet,
  KV,
  Kind,
  Empty,
  Trend,
  ChangeRow,
  Option,
  Wizard,
  period,
} from "./shared/components";
import {
  label as defaultLabel,
  providers,
  scopeSummary,
  week,
  backup,
  type Backup,
  type ImportPlan,
  type Snapshot,
  type Task,
  type Entry,
  type Connection,
  type Run,
  type Change,
  type Prefs,
  type Replies,
} from "@orbit/protocol";
import { AuthEditor, Connect, reason } from "./connections/auth";
import { Recent, RecentRail } from "./app/recent";
import { serviceFor, type ActivityRow } from "./app/activity";
import { Messages } from "./app/messages";
import { MiniStatus } from "./settings/status-settings";
import { desktopEvents, type DesktopEvent } from "@orbit/protocol";
import { notificationTone } from "./settings/voice/sound-settings";
import { useInterfaceStyle } from "./settings/appearance/interface-style";
import { DesktopPrefs, useShortcuts, keyLabel } from "./settings/desktop-preferences";
import { About, SettingsPage, type SettingsSection } from "./settings/settings";
import { BuildTasks, BuildHistory } from "./builds/builds";
import "./shared/ui.css";
import "./shared/select-menu.css";
import "./shared/scrollbars.css";
import { Sidebar, pages } from "./app/sidebar";
import {useStartup,HomeSuggestion} from "./app/startup";
import {displayLocale} from "../desktop-language";
import type { ChatSession } from "./chat/chat";

const { call } = window.hub;
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
type Panel = {
  kind:
    | "follow"
    | "wizard"
    | "task"
    | "item"
    | "log"
    | "overview"
    | "recent"
    | "delete"
    | "search"
    | "import"
    | "export"
    | "list"
    | "auth"
    | "deleteAuth"
    | "connect"
    | "about";
  id?: string;
  s?: number;
  reuse?: string;
  cb?: (c: Connection) => void;
};
/** 根据最近执行记录计算小图，不使用固定示例数据。 */
function bins(
  rows: { time: number }[],
  n: number,
  minutes: number,
  now: number,
) {
  const x = Array<number>(n).fill(0);
  for (const r of rows) {
    const i = n - 1 - Math.floor((now - r.time) / 60000 / minutes);
    if (i >= 0 && i < n) x[i]++;
  }
  return x;
}
/** 各页共用的查询清单，单击时仅传递记录 ID。 */
function Results({
  id,
  run,
}: {
  id: string;
  run: (action: () => Promise<unknown>) => void;
}) {
  const [rows, set] = useState<Entry[]>(),
    [error, setError] = useState(""),
    [query, setQuery] = useState("");
  useEffect(() => {
    call({ op: "list", id })
      .then(set)
      .catch((e) => setError(reason(e)));
  }, [id]);
  const matches = (rows ?? []).filter((x) =>
    (x.title + x.repo + x.code)
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const results = usePagination(matches.length, query);
  if (!rows)
    return error ? <p role="alert">{error}</p> : <PageLoading label="正在读取任务清单" />;
  return (
    <>
      <SearchInput
        aria-label="筛选单号、项目、标题"
        placeholder="筛选单号、项目、标题"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <p>
        最近成功清单 · {rows.length} 条{" "}
        {rows[0]?.s === 1 &&
          " · 激活 " +
            rows.filter((x) => x.status === "激活").length +
            " · 已解决 " +
            rows.filter((x) => x.status === "已解决").length}
      </p>
      {results.slice(matches).map((x) => (
        <button
          className="result"
          key={x.key}
          onClick={() =>
            run(() => call({ op: "open", change: false, id, key: x.key }))
          }
        >
          <div>
            <b>
              {x.title} <em>{x.code}</em>
            </b>
            <p>
              {x.repo} · {x.who} · {x.status}
            </p>
            <p>
              {x.s
                ? x.priority + " · 需求 " + (x.story || "—")
                : x.from +
                  " → " +
                  x.to +
                  " · " +
                  (x.sha?.slice(0, 8) || "版本未知")}
            </p>
            <p>{x.updated}</p>
          </div>
          <ExternalLink size={15} />
        </button>
      ))}
      {results.bar}
      {!matches.length && (
        <Empty title={query ? "没有符合条件的记录" : "完整检查未找到匹配项"} />
      )}
    </>
  );
}
/** 所有搜索来源共用图标、标题与类型列，跟进操作独立于打开原单。 */
function SearchResult({
  kind,
  name,
  hint,
  open,
  query,
  source,
  follow,
}: SearchHit & {
  query: string;
  source?: number;
  follow?: () => void;
}) {
  return (
    <div className="dev-hit">
      <button
        className="search-open"
        onClick={open}
        aria-label={kind + " · " + name}
        title={name + "\n" + hint}
      >
        {source === undefined ? (
          <Search size={17} />
        ) : (
          <Mark s={source} size={17} />
        )}
        <span>
          <strong>{highlightMatch(name, query)}</strong>
          <small>{highlightMatch(hint, query)}</small>
        </span>
      </button>
      {follow && (
        <button className="link" onClick={follow}>
          跟进
        </button>
      )}
      <b>{kind}</b>
      {follow ? <ExternalLink size={15} /> : <ChevronRight size={15} />}
    </div>
  );
}
/** 未收到首份快照时不挂载工作台，避免把未初始化的数据展示为空清单。 */
function App() {
  const [state, set] = useState<Snapshot>();
  const [now, setNow] = useState(Date.now);
  const [offline, setOffline] = useState("");
  // 通知可能在首屏就绪前到达，保留最近一次定位，待页面监听器装好后再交付。
  const [destination, route] = useState<{ id?: string }>();
  const syncVersion = useRef(0);

  /** 只接纳最新请求的结果，迟到的错误也不能盖住已恢复的页面。 */
  async function sync() {
    const version = ++syncVersion.current;
    try {
      const value = await call({ op: "state" });
      if (version !== syncVersion.current) return;
      set(value);
      setNow(Date.now());
      setOffline("");
    } catch (e) {
      if (version === syncVersion.current) setOffline(reason(e));
    }
  }
  React.useLayoutEffect(() => {
    const off = window.hub.listen((event) => {
      if (event.kind === "tone") return notificationTone(event.id);
      if (event.kind === "engineHealth" || event.kind === "hook" || event.kind === "chat" || event.kind === "chatProgress") return;
      if (event.kind === "offline") {
        ++syncVersion.current;
        setOffline("引擎离线，正在尝试恢复");
        return;
      }
      if (event.kind === "navigate") route(event);
      void sync();
    });
    void sync();
    const tick = setInterval(() => setNow(Date.now()), 15000);
    return () => {
      ++syncVersion.current;
      clearInterval(tick);
      off();
    };
  }, []);

  if (!state) {
    if (!offline)
      return (
        <div className="orbit-start" role="status" aria-label="正在启动 Orbit">
          <Loading size={92} />
          <EngineNotice/>
        </div>
      );
    return (
      <div className="orbit-start">
        <strong>暂时无法打开工作台</strong>
        <p role="alert">{offline}</p>
        <EngineNotice/>
        <button
          className="btn primary"
          onClick={() => {
            setOffline("");
            void sync();
          }}
        >
          重试
        </button>
      </div>
    );
  }
  return (
    <DesktopPrefs.Provider value={state.prefs}>
      <Desktop
        state={state}
        now={now}
        offline={offline}
        destination={destination}
        sync={sync}
      />
    </DesktopPrefs.Provider>
  );
}

/** 后台刷新和引擎重连时保留已挂载的页面、导航和草稿。 */
function Desktop({
  state,
  now,
  offline,
  destination,
  sync,
}: {
  state: Snapshot;
  now: number;
  offline: string;
  destination?: { id?: string };
  sync: () => Promise<void>;
}) {
  const [editor, editing] = useState<Editor>();
  const {
    tasks,
    items,
    pendingItems: allPending,
    logs,
    conns,
    auths,
    dwsAuths,
    prefs: pref,
  } = state;
  const { mode, pause, alerts } = pref;
  useInterfaceStyle(pref);
  // 画布独立占用正文，来源页留在原位以保留未发消息与编辑现场。
  const [canvasOpen, showCanvas] = useState(false);
  const [page, setPage] = useState(0),
    [stack, setStack] = useState<Panel[]>([]),
    [toast, setToast] = useState("");
  const [rowFocus, setRowFocus] = useState<string>();
  // 同一通知再次点击时也要重新定位，清掉上次的分页和筛选。
  const [navigation, navigate] = useState(0);
  const [buildFocus, focusBuild] = useState<string>();
  const [workFilter, setWorkFilter] = useState(0);
  const pendingItems = workView(allPending, workFilter, now);
  const [workbenchView, setWorkbenchView] = useState(0),
    [tab, setTab] = useState(0),
    [source, setSource] = useState(0),
    [term, setTerm] = useState(""),
    [filter, setFilter] = useState(0),
    [when, setWhen] = useState(0),
    [logTask, setLogTask] = useState(""),
    [query, setQuery] = useState("");
  const [restore, setRestore] = useState<ImportPlan & { data: Backup }>();
  const [rights, rightsSet] = useState<Replies["permission"]>();
  // 切换到设置和其他模块时保留各会话草稿，仅驻留当前窗口。
  const chat = useRef<ChatSession>({ drafts: new Map() });
  // 首次进入才读取对话分包。就绪后直接挂载，避免本地文件已读完仍停在 Suspense 占位页。
  const [ChatPage, setChatPage] = useState<
    typeof import("./chat/chat").default | "failed"
  >();
  useEffect(() => {
    if (page !== 3 || ChatPage) return;
    let active = true;
    void import("./chat/chat").then(
      ({ default: Page }) => {
        if (active) setChatPage(() => Page);
      },
      () => {
        if (active) setChatPage("failed");
      },
    );
    return () => {
      active = false;
    };
  }, [page, ChatPage]);
  // 仅注册离开确认，未保存的表单与密钥仍只属于供应商编辑区。
  const confirmModelExit = useRef<((next: () => void) => void) | null>(null);
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("general");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    main = useRef<HTMLElement>(null);
  const panel = stack.at(-1),
    id = panel?.id,
    kind = panel?.kind;
  const selected = tasks.find((t) => t.id === id);
  const { item, log, monitor } = useInspect(state, kind, id, say);
  const [workFilterState, setWorkFilterState] = useState({
    id: "",
    q: "",
    docs: "",
  });
  const [category, scopeSearch] = useState("全部");
  // 搜索仍保留详情返回路径，只有位于最上层时才展开候选列表。
  const searching = kind === "search";
  const searchRoot = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!searching) return;
    searchInput.current?.focus();
    /** 点击外部或用 Tab 离开时只移除搜索，保留新打开的详情。 */
    function dismiss(event: Event) {
      if (searchRoot.current?.contains(event.target as Node)) return;
      setStack((s) => s.at(-1)?.kind === "search" ? s.slice(0, -1) : s);
    }
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
    };
  }, [searching, canvasOpen]);
  const searchVisible = stack.some((p) => p.kind === "search");
  const data = useCatalog(
    state,
    page >= 7 || searchVisible || !!editor || kind === "follow",
  );
  const dev: DevProps = {
    gitTemplate: (repo) => go(4, "git", "repo:" + repo),
    state,
    data,
    go,
    act,
    follow: (key) => show("follow", key),
    target: rowFocus,
  };
  const tracking = state.checklist?.find((x) => x.identity === id);
  const dwsAuth = dwsAuths.find((a) => a.id === id),
    auth = auths.find((a) => a.id === id),
    connection = conns.find((c) => c.id === id),
    wizard = stack.find((p) => p.kind === "wizard");
  const active = tasks.filter((t) => !t.arch),
    problems = active.filter((t) => t.error && t.on);
  // 汇总和趋势共用本次快照的未读项，各栏目仍独立筛选和标记已读。
  const unreadChanges = state.summary?.unread ?? [0, 0, 0];
  const unreadMessages = state.dwsMessages.filter((m) => !m.read);
  const allUnread = unreadChanges[0] + unreadMessages.length;
  const trend = [
    ...(state.summary?.trend ?? []).map((time) => ({ time })),
    ...unreadMessages,
  ];
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const busy = new Set(state.summary?.busy ?? []);
  const enabled = active.filter((t) => t.on && bound(t));
  const unbound = active.filter((t) => !bound(t));
  const needsAttention = problems.length || unbound.length;
  // 角标优先显示异常或待绑定数量，检查中显示运行数，其余显示未归档任务总数。
  const taskCount = offline
    ? 0
    : needsAttention || (!pause && busy.size) || active.length;
  /** 为读屏保留完整的任务状态，顶栏只显示图标和角标。 */
  function healthLabel() {
    if (offline) return "引擎离线";
    if (problems.length) return problems.length + " 个任务异常";
    if (unbound.length) return unbound.length + " 个任务待绑定";
    if (pause) return "调度已暂停";
    if (!active.length) return "未设监控任务";
    if (busy.size) return busy.size + " 个任务检查中";
    if (!enabled.length) return "任务已暂停";
    if (enabled.some((t) => !t.last)) return "待首次检查";
    return enabled.length === active.length
      ? active.length + " 个任务正常"
      : "已启用 " + enabled.length + " / " + active.length;
  }
  useEffect(() => {
    /** 需求详情只负责定位原运行，所有审批仍由原页面处理。 */
    function openBoundRun(e:Event){
      const {mode,id}=(e as CustomEvent<{mode:string;id:string}>).detail;
      if(mode==="固定工作流")go(14,undefined,id);
      if(mode==="智能体")openReviews({source:"direct",id});
    }
    /** 时间线只能跳回原编号，不重新发起检查、构建、通知或草稿生成。 */
    function openNoticeTarget(e:Event){
      const {mode,id}=(e as CustomEvent<{mode:string;id:string}>).detail;
      if(mode==="构建")go(6,undefined,id);
      if(mode==="工作区")go(7,undefined,id);
      if(mode==="草稿")go(10,undefined,id);
      if(mode==="检查")show("log",id);
    }
    window.addEventListener("orbit-notice-target",openNoticeTarget);
    window.addEventListener("orbit-demand-run",openBoundRun);
    return () => {
      window.removeEventListener("orbit-demand-run",openBoundRun);
      window.removeEventListener("orbit-notice-target",openNoticeTarget);
    };
  }, []);
  useEffect(() => {
    if (!destination) return;
    const { id } = destination;
    if (id?.startsWith("chat:")) go(3, undefined, id.slice(5));
    else if (id === "mini:home") go(0);
    else if (id === "mini:snapshot") go(3,3);
    else if(id?.startsWith("desk:key:")){
      const command=id.slice(9);
      if(command==="准备听写"){
        if(!document.querySelector(".dictation-trigger"))go(3);
        say("请在当前对话重新按住快捷键开始听写，松开即停止。");
      }else if(command==="全局听写"||command==="全局唤起语音聊天"){
        if(document.querySelector(".dictation-trigger")) window.dispatchEvent(new Event("orbit:voice-key"));
        else {go(3);say("请在目标对话中再次按快捷键或点击麦克风开始。")}
      }else void snapshot.capture?.(command);
    }
    else if (id?.startsWith("mini:task:")) show("task", id.slice("mini:task:".length));
    else if (id?.startsWith("review:")) openReviews({ source: "direct", id: id.slice(7) });
    else if (id === "desk:palette") {
      if (!document.querySelector("dialog[open]")) openSearch();
    } else if (id?.startsWith("desk:digest:")) {
      setStack([{ kind: "log", id: id.slice("desk:digest:".length) }]);
    } else if (id?.startsWith("desk:rule:")) {
      go(11, undefined, id.slice("desk:rule:".length));
    } else if (id === "desk:todos" || id?.startsWith("desk:todos:")) {
      go(8);
    } else if (id?.startsWith("desk:")) {
      go(0);
    } else if (id?.startsWith("ci:")) {
      go(6, undefined, id.slice(3));
    } else if (id?.startsWith("dws:")) {
      go(0, 2, id.slice(4));
    } else setStack([{ kind: "log", id }]);
  }, [destination]);
  React.useLayoutEffect(() => {
    document.documentElement.dataset.theme = ["auto", "light", "dark"][mode];
  }, [mode]);
  useEffect(() => {
    if (page !== 4) return;
    /** 从系统设置回到应用时更新授权结果。 */
    function inspect() {
      void call({ op: "permission" })
        .then(rightsSet)
        .catch((e) => say(reason(e)));
    }
    inspect();
    window.addEventListener("focus", inspect);
    return () => window.removeEventListener("focus", inspect);
  }, [page, pref.auto]);
  useEffect(
    () =>
      window.hub.listen((event) => {
        if (event.kind === "hook" && event.id && Object.hasOwn(desktopEvents, event.id))
          say(desktopEvents[event.id as DesktopEvent]);
      }),
    [],
  );
  const webDraft=useBrowserDraft(chat.current,()=>go(3,3),say);
  const snapshot = useAppSnapshot(
    pref,
    chat.current,
    [navigation, page, canvasOpen, settingsSection].join("/"),
    (independent) => go(3, independent ? 3 : undefined),
    say,
  );
  const locale=displayLocale(pref.appliedPreferences?.language,navigator.language);
  /** 仅展示本地化日期，不改变任务调度、时间戳及跨进程校验。 */
  function label(time?:number|null){
    if(locale==="zh-CN"||!time)return defaultLabel(time);
    const when=new Date(time);
    return when.toLocaleString(locale,{...(when.toDateString()!==new Date(now).toDateString()&&{month:"numeric",day:"numeric"}),hour:"2-digit",minute:"2-digit"});
  }
  const translate=useStartup(pref,!!destination||navigation>0||page!==0,go,say);
  useDesktopCommands(pref, page, id => go(3, id ? undefined : 3, id || undefined), () => openReviews({ source: "direct" }), say);
  const keys = useShortcuts({
    snapshot: snapshot.capture,
    search: openSearch,
    settings: () => go(4),
    mini: () => void call({ op: "miniWindow", action: "toggle" }).catch((e) => say(reason(e))),
  });
  /** 切换页面时重置局部筛选。存在未保存的模型配置时，连同通知定位目标一起等待确认。 */
  function go(index: number, view?: number | SettingsSection, target?: string, archived?: boolean) {
    // 重按顶栏「设置」保留当前模块，离开设置再回来默认进入通用。
    const section = typeof view === "string" ? view : settingsSection;
    if ((index !== 4 || section !== settingsSection) && confirmModelExit.current) {
      confirmModelExit.current(() => go(index, view, target, archived));
      return;
    }
    if (index === 17) {
      if (!canvasOpen) openDemands({});
      return;
    }
    window.dispatchEvent(new Event("orbit-demand-leave"));
    if (index === 7 && target)
      setWorkFilterState({ id: target, q: "", docs: "" });
    if (index === 3 && target) {
      // 项目详情与项目内新草稿是两个独立目的地，均不复用其他会话的授权。
      const projectTarget = view === 2 || view === 4;
      chat.current.projectView = view === 4 ? target : undefined;
      chat.current.project = projectTarget ? target : undefined;
      chat.current.active = projectTarget ? undefined : target;
      chat.current.archive =
        !projectTarget && (archived ?? data.threads.some((t) => t.id === target && t.archived));
    }
    if (index === 3 && view === 3) {
      chat.current.projectView = undefined;
      chat.current.active = undefined;
      chat.current.archive = false;
      chat.current.project = undefined;
    }
    if (index === 3 && view === 1) {
      chat.current.projectView = undefined;
      chat.current.archive = true;
      chat.current.active = undefined;
    }
    setSettingsSection(index === 4 ? section : "general");
    focusBuild(index === 6 ? target : undefined);
    setRowFocus(index === 6 ? undefined : target);
    navigate((v) => v + 1);
    setStack([]);
    setToast("");
    setPage(index);
    setWorkFilter(0);
    setTerm("");
    setFilter(0);
    setLogTask("");
    setWhen(0);
    setWorkbenchView(index === 0 && typeof view === "number" ? view : 0);
    main.current?.scrollTo(0, 0);
    main.current?.querySelector(".content")?.scrollTo(0, 0);
  }
  /** 所有第三方认证入口都进入设置，可直接定位到指定服务。 */
  function openServices(target?: string) {
    go(4, "services", target);
  }
  /** 切换工作台栏目时重置列表分页。 */
  function selectWorkbenchView(view: number) {
    setRowFocus(undefined);
    setWorkbenchView(view);
    inbox.reset();
  }
  /** 如果只有钉钉未读，直接打开消息栏目。 */
  function showUnread() {
    go(0, unreadMessages.length && !unreadChanges[0] ? 2 : 1);
    setSource(0);
    setTab(1);
  }
  /** 快捷键重复唤起时保留已输入的关键词。 */
  function openSearch() {
    if (searchRoot.current?.dataset.expanded === "true") {
      searchInput.current?.focus();
    } else {
      show("search");
    }
  }
  /** 在详情之间保存返回路径。 */
  function show(kind: Panel["kind"], id?: string, extras: Partial<Panel> = {}) {
    if (kind === "search") {
      setQuery("");
      scopeSearch("全部");
    }
    // 连续添加服务时释放上一次定位，保存后分页才能跳到新机器人所在页。
    if (kind === "auth" && !id && settingsSection === "services")
      setRowFocus(undefined);
    setToast("");
    setStack((p) => [...p, { kind, id, ...extras }]);
  }
  /** 返回上一层。 */
  function back() {
    setStack((s) => s.slice(0, -1));
  }
  /** 回到原列表。 */
  function close() {
    setStack([]);
  }
  /** 异常提示保留在当前弹层附近。 */
  function say(t: string) {
    clearTimeout(timer.current);
    setToast(t);
    timer.current = setTimeout(() => setToast(""), 3500);
  }
  /** 把受控异常反馈给界面，成功后按需关闭面板。 */
  async function act(action: () => Promise<unknown>, ok = "", exit = false) {
    try {
      await action();
      if (exit) close();
      if (ok) say(ok);
      await sync();
    } catch (e) {
      say(reason(e));
    }
  }
  /** 偏好写入失败时通知编辑器保留预览，允许重试。 */
  async function preference(data: Partial<Prefs>) {
    try {
      await call({ op: "pref", data });
      await sync();
      return true;
    } catch (e) {
      say(reason(e));
      return false;
    }
  }
  /** 在最新任务上仅修改选中的偏好字段。 */
  function update(t: Task, o: Partial<Task>) {
    void act(() => call({ op: "save", id: t.id, data: { ...t, ...o } }));
  }
  /** 新建向导与表格共用执行入口。 */
  function trigger(t: Task, retry?: string) {
    void act(() => call({ op: "run", id: t.id, retry }), "已提交检查", true);
  }
  /** 批量检查仅涉及启用任务。 */
  function all() {
    void act(async () => {
      const n = await call({ op: "all" });
      say(n ? "已提交 " + n + " 个任务" : "请先启用任务");
    });
  }
  /** 打开变化后同步本地已读状态。 */
  function open(x: Change) {
    if (!x.read) void act(() => call({ op: "read", id: x.id, value: true }));
    show("item", x.id);
  }
  /** 单次添加服务后，任务向导自动选择新连接，保留原来的任务草稿。 */
  async function serviceSaved(c: Connection) {
    await sync();
    panel?.cb?.(c);
    back();
    if (!wizard) say("服务已保存");
  }
  /** 新机器人保存后定位到对应的服务行，便于核对目标和设置独立权限。 */
  async function authSaved(botId?: string) {
    await sync();
    openServices(botId);
    say("服务已保存");
  }
  /** 是否已有可用的连接。 */
  function bound(t: Task) {
    return conns.some((c) => c.id === t.conn && c.s === t.s && c.active);
  }
  /** 展示失败、数据过期以及未绑定、运行中等互斥状态。 */
  function status(t: Task) {
    return t.arch
      ? "已归档"
      : !bound(t)
        ? "待绑定"
        : busy.has(t.id)
          ? <Loading>检查中</Loading>
          : !t.on
            ? "已暂停"
            : pause
              ? "调度暂停"
              : t.error
                ? "检查失败"
                : !t.last
                  ? "待首次检查"
                  : "正常";
  }
  /** 计划暂停时不展示已失效的时间。 */
  function due(t: Task) {
    return !bound(t) || pause || !t.on
      ? "—"
      : t.freq === 3
        ? "仅手动"
        : label(t.due);
  }
  /** 生成白名单配置备份，由浏览器下载到用户选择的位置。 */
  async function exportData() {
    const value = await call({ op: "export" });
    const a = document.createElement("a");
    a.download = "orbit-" + Date.now() + ".json";
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
    );
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  /** 导入只读本机选中的配置，解析和去重在提交前完成。 */
  async function importData(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (!f) return;
    try {
      if (f.size > 5 * 1024 * 1024) throw Error();
      const parsed = backup.safeParse(JSON.parse(await f.text()));
      if (!parsed.success) {
        const issue = parsed.error.issues.find(
          (item) => item.code === "custom",
        );
        say(
          issue
            ? "导入失败，" + issue.message
            : "导入失败，请检查备份版本和内容",
        );
        return;
      }
      const data = parsed.data;
      const stats = await call({ op: "import", data, commit: false });
      setRestore({ data, ...stats });
      show("import");
    } catch {
      say("导入失败，请检查文件大小、版本和内容");
    }
  }
  /** 按任务名称或来源查找。 */
  const matches = (str: string) =>
    str.toLowerCase().includes(term.trim().toLowerCase());
  const taskList = tasks.filter(
    (t) =>
      (filter === 3
        ? t.arch
        : !t.arch && (!filter || (filter === 1 ? t.on : !t.on))) &&
      matches(t.name + providers[t.s]),
  );
  const history = useHistory(
    state,
    page === 2,
    {
      kind: "logs",
      needle: term,
      task: logTask || undefined,
      status: filter,
      since: when ? now - [0, 3600000, 86400000, 604800000][when] : undefined,
    },
    0,
    String(navigation),
    say,
  );
  const logList = history.logs;
  const searchBox = (
    <SearchInput
      placeholder="搜索任务"
      aria-label="搜索任务"
      value={term}
      onChange={(e) => setTerm(e.target.value)}
    />
  );
  /** 跳转前按最新快照确认对象仍存在。已删除的记录回到所属模块，不自动重做操作。 */
  function visit(row: ActivityRow) {
    const { id, target } = row;
    switch (target) {
      case "plan":
      case "flow":
      case "agent":
      case "skill":
      case "recipe": {
        const index = { plan: 12, flow: 14, agent: 13, skill: 16, recipe: 15 }[
          target
        ];
        go(index, undefined, id && target !== "flow" ? "locate:" + id : id);
        break;
      }
      case "build":
        go(6);
        focusBuild(id);
        break;
      case "log":
        if (logs.some((r) => r.id === id)) show("log", id);
        else go(2);
        break;
      case "task":
        if (id && tasksById.has(id)) show("task", id);
        else go(1);
        break;
      case "tasks":
        go(1);
        break;
      case "settings":
        go(4);
        break;
      case "service":
        openServices(serviceFor(state, id)?.id);
        break;
      case "messages":
        go(0, 2);
        setRowFocus(id);
        break;
      case "change":
        go(0, 1);
        setTab(0);
        setSource(0);
        if (id) show("item", id);
        break;
      case "pending":
        go(0);
        if (id && tasksById.has(id)) show("list", id);
        break;
    }
  }
  /** 标注结束耗时，排队时间单独展示。 */
  function duration(r: Run) {
    return r.started && r.end
      ? ((r.end - r.started) / 1000).toFixed(2) + " s"
      : "—";
  }
  /** 成功和故障之外的状态使用普通文字。 */
  function tone(r: Run) {
    return r.result === "成功" ? "green" : r.result === "失败" ? "orange" : "";
  }
  /** 每格直接定位到该次执行。 */
  function strip(t: Task) {
    const rows = (monitor?.logs ?? logs)
      .filter((r) => r.task === t.id)
      .slice(0, 24)
      .reverse();
    return (
      <div className="strip">
        {Array.from({ length: 24 - rows.length }, (_, i) => (
          <i key={i} />
        ))}
        {rows.map((r) => (
          <button
            key={r.id}
            title={label(r.time) + " · " + r.result}
            aria-label={t.name + label(r.time) + " 执行详情"}
            className={
              r.result === "成功" ? "ok" : r.result === "失败" ? "err" : ""
            }
            onClick={() => show("log", r.id)}
          />
        ))}
      </div>
    );
  }
  const q = query.trim().toLowerCase();
  const more = useMoreSearch(dev, searchVisible, q, category, () => {
    close();
    all();
  });
  const live = [];
  let remaining = searchLimit - more.hits.length;
  if (searchVisible && q && ["全部", "清单"].includes(category)) {
    for (const x of state.checklist ?? []) {
      if (!remaining) break;
      if (
        [x.repo, x.title, x.account, x.code, x.from, x.to]
          .join(" ")
          .toLowerCase()
          .includes(q)
      ) {
        live.push(x);
        remaining--;
      }
    }
  }
  const searchTasks = [];
  if (searchVisible && ["全部", "检查任务"].includes(category)) {
    for (const task of active) {
      if (!remaining) break;
      if ((task.name + providers[task.s]).toLowerCase().includes(q)) {
        searchTasks.push(task);
        remaining--;
      }
    }
  }
  const found = useHistory(
    state,
    searchVisible &&
      !more.pending &&
      remaining > 0 &&
      ["全部", "动态"].includes(category),
    { kind: "changes", needle: q, topOnly: true },
    remaining,
    "search" + category + q,
    say,
  );
  const searchCount = searchLimit - remaining + found.items.length;
  const tasksPager = usePagination(
    taskList.length,
    JSON.stringify([navigation, page, filter, term]),
  );
  const table = page === 2 ? history.pager : tasksPager;
  const dynamic = useHistory(
    state,
    page === 0 && workbenchView === 1,
    { kind: "changes", source, unread: !!tab },
    0,
    String(navigation),
    say,
  );
  const feed = dynamic.items;
  const pendingPager = usePagination(
    pendingItems.length,
    JSON.stringify([navigation, workFilter]),
  );
  const inbox = workbenchView === 0 ? pendingPager : dynamic.pager;
  const overview = usePagination(active.length, kind === "overview" ? 1 : 0);
  const changes = useHistory(
    state,
    kind === "log" && !!log,
    { kind: "changes", run: log?.id },
    0,
    "run",
    say,
  );
  const t = selected,
    r = log,
    x = item;
  const detail = { close, back: stack.length > 1 ? back : null };
  const related = tasks.find((t) => t.id === (r?.task || x?.task));
  const feedback = toast && (
    <div role="status" className="toast">
      {toast}
    </div>
  );
  // 独立画布会替换主标题栏，两处复用同一个设置入口和页面跳转逻辑。
  const settingsButton = (
    <Icon
      i={pages[4].icon}
      label={translate(pages[4].label)}
      aria-current={!canvasOpen && page === 4 ? "page" : undefined}
      onClick={() => go(4)}
    />
  );
  const globalSearch = (
    <div
      className="global-search"
      role="search"
      ref={searchRoot}
      data-expanded={searching}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || !searching)
          return;
        event.stopPropagation();
        searchInput.current?.blur();
        back();
      }}
    >
      <SearchInput
        ref={searchInput}
        aria-label="搜索任务、动态"
        maxLength={200}
        placeholder={searching ? "任务名称、动态标题、单号" : "搜索任务、动态"}
        value={searching ? query : ""}
        onFocus={() => {
          if (!stack.length) show("search");
        }}
        onChange={(event) => setQuery(event.target.value)}
      />
      {!searching && (
        <kbd>{keyLabel(keys.search)}</kbd>
      )}
      {searching && (
        <div className="search-dropdown">
          {(more.error || data.error) && (
            <p className="warn">{more.error || data.error}</p>
          )}
          <div className="search-summary" role="status">
            <NativeSelect
              aria-label="搜索分类"
              value={category}
              onChange={(e) => scopeSearch(e.target.value)}
            >
              {categories.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </NativeSelect>
            <span>{q ? "搜索结果" : "快捷入口"}</span>
            <span>
              {more.pending || found.pending
                ? <PageLoading variant="inline" label="正在搜索" />
                : searchCount === searchLimit
                  ? "仅显示前 10 项"
                  : `共 ${searchCount} 项`}
            </span>
          </div>
          <div className="search-results" key={JSON.stringify([category, q])}>
            {!searchCount &&
              !more.pending &&
              !found.pending &&
              !more.error &&
              !data.error && (
                <div className="search-empty">
                  <Search size={26} />
                  {q
                    ? "没有匹配结果，试试其他关键词或分类"
                    : "输入关键词开始搜索"}
                </div>
              )}
            {more.hits.map((hit, i) => (
              <SearchResult key={hit.kind + i} {...hit} query={q} />
            ))}
            {live.map((x) => (
              <SearchResult
                key={x.identity}
                kind="清单"
                source={x.s}
                query={q}
                name={x.title + " " + x.code}
                hint={[
                  x.sources.some((id) => tasks.find((t) => t.id === id)?.error) &&
                    "上次检查失败",
                  x.follow?.pinned && "已置顶",
                  x.follow?.status,
                  x.follow?.until &&
                    x.follow.until > now &&
                    "暂缓至 " + label(x.follow.until),
                  x.repo,
                  x.status,
                  x.s
                    ? x.priority
                    : x.reviewRequested
                      ? "待我审核"
                      : x.assigned
                        ? "指派给我"
                        : "项目关注",
                  x.who,
                  x.account !== x.who && x.account,
                  x.from && x.from + " → " + (x.to ?? ""),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                open={() =>
                  act(() =>
                    call({ op: "open", change: false, id: x.task, key: x.key }),
                  )
                }
                follow={() => show("follow", x.identity)}
              />
            ))}
            {searchTasks.map((t) => (
              <SearchResult
                key={t.id}
                kind="检查任务"
                source={t.s}
                query={q}
                name={t.name}
                hint={providers[t.s]}
                open={() => show("task", t.id)}
              />
            ))}
            {found.items.map((x) => (
              <SearchResult
                key={x.id}
                kind="动态"
                source={x.s}
                query={q}
                name={x.title + " " + x.code}
                hint={[!x.read && "未读", x.type, x.repo, x.who, label(x.time)]
                  .filter(Boolean)
                  .join(" · ")}
                open={() => open(x)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
  return (
    <BriefContext.Provider value={editing}>
      <ReviewCenter />
      {snapshot.preview}
      {webDraft.capture&&<WebDraft note={webDraft.capture} close={webDraft.dismiss} say={say}/>}
      <div className="app">
        <Sidebar
          page={canvasOpen ? 17 : page}
          unread={allUnread}
          pins={active.filter((t) => t.star)}
          go={go}
          openTask={(id) => show("task", id)}
        />
        <DemandCenter
          visible={showCanvas}
          settingsButton={canvasOpen && settingsButton}
        />
        {/* 需求画布隐藏了主标题栏，快捷键仍可在右上方直接输入。 */}
        {canvasOpen && searching && globalSearch}
        <main
          hidden={canvasOpen}
          ref={main}
          className={
            page === 3 ? "chat-page" : page === 0 ? "workbench" : undefined
          }
        >
          <header>
            {pages[page].parent && (
              <span className="page-parent">
                {translate(pages[page].parent.label)}
                <ChevronRight size={15} aria-hidden="true" />
              </span>
            )}
            <h1>{translate(pages[page].label)}</h1>
            {page === 3 && (offline ? (
              <button type="button" className="engine-brief" onClick={() => show("overview")}>
                <WifiOff size={15} />
                <span role="alert">{offline}</span>
              </button>
            ) : <EngineNotice compact open={() => show("overview")} />)}
            {page < 2 && (
              <div
                className="actions"
                role="group"
                aria-label={pages[page].label + "操作"}
              >
                {page === 0 && (
                  <Icon
                    i={RefreshCw}
                    loading={!!busy.size}
                    label={busy.size ? "检查中" : "全部检查"}
                    onClick={all}
                    disabled={!active.some((t) => t.on) || !!busy.size}
                  />
                )}
                {page === 1 && (
                  <button
                    className="link"
                    onClick={() =>
                      openReviews({ source: "direct", history: true })
                    }
                  >
                    智能体任务
                  </button>
                )}
                {page === 1 && (
                  <>
                    <Icon
                      i={pause ? Play : Pause}
                      label={pause ? "恢复调度" : "暂停调度"}
                      onClick={() => preference({ pause: !pause })}
                    />
                    <Icon
                      i={Plus}
                      cls="create"
                      size={19}
                      label="新建任务"
                      onClick={() => show("wizard")}
                    />
                  </>
                )}
              </div>
            )}
            <div className="tools">
              {!canvasOpen && globalSearch}
              {snapshot.capture && (
                <Icon
                  i={Camera}
                  label="截取 Orbit 页面"
                  title={"截取当前页面 · " + keyLabel(keys.snapshot)}
                  onClick={() => void snapshot.capture?.()}
                />
              )}
              <button
                className={
                  "icon task-status " +
                  (needsAttention || offline
                    ? "attention"
                    : pause || !enabled.length
                      ? "idle"
                      : "")
                }
                onClick={() => show("overview")}
                onContextMenu={(event) => {
                  event.preventDefault();
                  void call({ op: "scheduleMenu" }).catch((e) =>
                    say(reason(e)),
                  );
                }}
                aria-label={"查看任务概览 · " + healthLabel()}
                aria-description="右键可立即检查全部启用任务或切换全局调度"
                aria-haspopup="dialog"
                aria-expanded={kind === "overview"}
              >
                {pause && !offline ? (
                  <AlarmClockOff size={18} />
                ) : needsAttention || offline ? (
                  <TriangleAlert size={18} />
                ) : busy.size ? (
                  <Loading size={18} />
                ) : !enabled.length ? (
                  <PauseCircle size={18} />
                ) : (
                  <AlarmClock size={18} />
                )}
                {taskCount > 0 && (
                  <span aria-hidden="true">
                    {taskCount > 99 ? "99+" : taskCount}
                  </span>
                )}
              </button>
              <i aria-hidden="true" />
              {!canvasOpen && settingsButton}
              <Icon
                i={mode === 2 ? Sun : Moon}
                label="切换主题"
                onClick={() =>
                  preference({
                    mode:
                      mode === 2 ||
                      (!mode &&
                        matchMedia("(prefers-color-scheme: dark)").matches)
                        ? 1
                        : 2,
                  })
                }
              />
              <Icon i={Bell} label="查看未读" onClick={showUnread}>
                {allUnread > 0 && <i />}
              </Icon>
              <button
                className="avatar"
                title="关于 Orbit"
                aria-label="关于 Orbit"
                onClick={() => show("about")}
              >
                A
              </button>
            </div>
          </header>
          <PageBody className="content" key={page}>
            {offline && page !== 3 && (
              <div className="warn">
                <WifiOff size={16} />
                {offline}
              </div>
            )}
            {page !== 3 && <EngineNotice open={()=>show("overview")}/>}
            {pause && page < 2 && (
              <div className="warn">
                <PauseCircle size={16} />
                全局调度已暂停，仍可手动执行
                <button
                  className="link"
                  onClick={() => preference({ pause: false })}
                >
                  恢复调度
                </button>
              </div>
            )}
            {!page && (
              <>
                {pref.appliedPreferences?.suggestions&&!offline&&<HomeSuggestion go={go} locale={locale} />}
                {!active.length &&
                  !state.flowHome?.total &&
                  !state.daily?.count &&
                  !state.builds.length &&
                  !offline &&
                  workbenchView !== 2 && (
                    <div className="welcome">
                      <div className="line">
                        <Mark s={0} size={32} />
                        <Mark s={1} size={32} />
                      </div>
                      <div>
                        <h2>
                          {conns.length
                            ? "创建第一个检查任务"
                            : "连接你的开发工具"}
                        </h2>
                        <p>
                          {conns.length
                            ? "选择范围和工作时段，试查后保存任务。"
                            : "添加 GitLab 或禅道连接，集中查看待审核的 MR 和指派给你的 Bug。"}
                        </p>
                      </div>
                      <button
                        className="btn primary"
                        onClick={() =>
                          show(conns.some((c) => c.active) ? "wizard" : "auth")
                        }
                      >
                        {conns.some((c) => c.active) ? "创建任务" : "添加服务"}
                        <ArrowRight size={15} />
                      </button>
                    </div>
                  )}
                {(active.length > 0 ||
                  state.builds.length > 0 ||
                  !!state.flowHome?.total ||
                  !!state.daily?.count) && (
                  <>
                    <div className="brief-links">
                      <button
                        className="link"
                        onClick={() => editing({ kind: "今日重点" })}
                      >
                        整理今日重点
                      </button>
                      <button
                        className="link"
                        onClick={() => editing({ kind: "日报" })}
                      >
                        起草日报
                      </button>
                    </div>
                    <FocusStrip
                      state={state}
                      now={now}
                      select={(v) => {
                        selectWorkbenchView(0);
                        setWorkFilter(v);
                      }}
                      failed={() => go(6, undefined, "failed")}
                    />
                  </>
                )}
                <article className="panel feed">
                  <button
                    className="metric blue"
                    onClick={showUnread}
                    title="近 160 分钟收到且仍未读的动态和钉钉消息"
                  >
                    <span className="metricLabel">
                      <Inbox size={18} />
                      未读总数
                    </span>
                    <span className="number">
                      {allUnread}
                      <small>{`动态 ${unreadChanges[0]} · 钉钉 ${unreadMessages.length}`}</small>
                    </span>
                    <Trend data={bins(trend, 16, 10, now)} id={0} />
                  </button>
                  <div className="between panelhead">
                    <Seg
                      list={[
                        "MR 与 Bug " + allPending.length + " 条",
                        "最新动态",
                        "钉钉消息" +
                          (unreadMessages.length
                            ? " " + unreadMessages.length
                            : ""),
                      ]}
                      hints={[
                        "点击打开原单",
                        "点击查看变化",
                        "已读状态同步自钉钉",
                      ]}
                      v={workbenchView}
                      set={selectWorkbenchView}
                    />
                    {workbenchView === 1 && (
                      <div className="desk-actions">
                        <button
                          className="link"
                          disabled={!unreadChanges[source]}
                          onClick={() =>
                            act(
                              () =>
                                call({
                                  op: "readScope",
                                  source,
                                  through: dynamic.through,
                                }),
                              source ? "当前来源已读" : "所有动态已读",
                            )
                          }
                        >
                          <CheckCheck size={16} />
                          {source ? "当前筛选已读" : "全部已读"}（
                          {unreadChanges[source]}）
                        </button>
                        {!!source && (
                          <button
                            className="link muted"
                            disabled={!unreadChanges[0]}
                            onClick={() =>
                              act(
                                () =>
                                  call({
                                    op: "readScope",
                                    source: 0,
                                    through: state.summary?.changeMax ?? 0,
                                  }),
                                "所有动态已读",
                              )
                            }
                          >
                            所有来源已读（{unreadChanges[0]}）
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  {workbenchView === 2 ? (
                    <Messages
                      key={navigation}
                      focus={rowFocus}
                      state={state}
                      manage={() =>
                        dwsAuths.length
                          ? openServices()
                          : show("auth", undefined, { s: 2 })
                      }
                      read={(id, ids) =>
                        act(() => call({ op: "readDws", id, ids }))
                      }
                    />
                  ) : workbenchView === 0 ? (
                    <section aria-label="待处理事项">
                      <DailyPanel dev={dev} />
                      <div className="between bar">
                        <Select
                          label="待办范围"
                          options={viewNames}
                          v={workFilter}
                          set={setWorkFilter}
                        />
                        <small>MR 与 Bug · {pendingItems.length} 条</small>
                      </div>
                      {inbox.slice(pendingItems).map((x) => (
                        <WorkRow
                          key={x.identity}
                          x={x}
                          state={state}
                          now={now}
                          act={act}
                          edit={() => show("follow", x.identity)}
                        />
                      ))}
                      {inbox.bar}
                      {!pendingItems.length &&
                        (active.length > 0 ||
                          (!state.flowHome?.total && !state.daily?.count)) && (
                          <Empty
                            title={
                              active.some((t) => t.last !== undefined)
                                ? "此筛选下没有 MR 或 Bug"
                                : "监控任务首次检查成功后会显示 MR 与 Bug"
                            }
                          />
                        )}
                    </section>
                  ) : (
                    <>
                      <div className="between bar">
                        <Seg
                          list={["全部", "未读 " + unreadChanges[0]]}
                          v={tab}
                          set={setTab}
                        />
                        <Select
                          label="来源"
                          options={["全部来源", ...providers]}
                          v={source}
                          set={setSource}
                        />
                      </div>
                      {feed.map((x) => (
                        <ChangeRow key={x.id} x={x} open={open} />
                      ))}
                      {inbox.bar}
                      {!feed.length && (
                        <Empty
                          title={
                            items.length
                              ? "暂无匹配动态"
                              : "首次检查建立基准，之后的变化会显示在这里"
                          }
                          reset={
                            items.length
                              ? () => {
                                  setSource(0);
                                  setTab(0);
                                }
                              : undefined
                          }
                        />
                      )}
                    </>
                  )}
                </article>
              </>
            )}

            {(page === 1 || page === 2) && (
              <article className="panel task-table">
                <div className="between filters">
                  <Seg
                    v={filter}
                    set={setFilter}
                    hints={
                      page === 1
                        ? [
                            "不含已归档任务",
                            "受全局调度开关控制",
                            "已绑定任务仍可手动执行",
                            "可在详情中恢复",
                          ]
                        : [
                            "点击记录查看详情",
                            "点击查看检查结果",
                            "含已中断的检查",
                            "检查尚未结束",
                          ]
                    }
                    list={
                      page === 1
                        ? ["全部", "已启用", "已暂停", "已归档"]
                        : ["全部", "成功", "失败", "进行中"]
                    }
                  />
                  <div className="line">
                    {page === 2 && (
                      <Select
                        options={[
                          "不限时间",
                          "最近 1 小时",
                          "最近 24 小时",
                          "最近 7 天",
                        ]}
                        label="执行时间"
                        v={when}
                        set={setWhen}
                      />
                    )}
                    {searchBox}
                  </div>
                </div>
                {!!logTask && page === 2 && (
                  <button className="link reset" onClick={() => setLogTask("")}>
                    {tasks.find((t) => t.id === logTask)?.name} <X size={14} />
                  </button>
                )}
                {page === 1 ? (
                  <>
                    <div className="tr th">
                      <span>任务名称</span>
                      <span>执行计划</span>
                      <span>下次执行</span>
                      <span>状态</span>
                      <span>操作</span>
                    </div>
                    {table.slice(taskList).map((t) => (
                      <div className="tr" key={t.id}>
                        <button
                          className="taskname"
                          onClick={() => show("task", t.id)}
                        >
                          <Mark s={t.s} size={22} />
                          <b>{t.name}</b>
                        </button>
                        <span>{period(t)}</span>
                        <time>{pause || !bound(t) ? "—" : due(t)}</time>
                        <div>
                          <Badge
                            tone={
                              !t.on || pause
                                ? ""
                                : t.error
                                  ? "orange"
                                  : t.last
                                    ? "green"
                                    : ""
                            }
                          >
                            {status(t)}
                          </Badge>
                        </div>
                        <div className="line">
                          {!t.arch && (
                            <>
                              <Icon
                                i={Play}
                                label="立即执行"
                                disabled={busy.has(t.id) || !bound(t)}
                                onClick={() => trigger(t)}
                              />
                              <Icon
                                i={PenLine}
                                label="编辑"
                                onClick={() => show("wizard", t.id)}
                              />
                              <Toggle
                                label={"启用 " + t.name}
                                on={t.on}
                                change={(on) =>
                                  bound(t)
                                    ? update(t, { on })
                                    : say("请先编辑并绑定连接")
                                }
                              />
                            </>
                          )}
                          <Icon
                            i={Ellipsis}
                            label="更多操作"
                            onClick={() => show("task", t.id)}
                          />
                        </div>
                      </div>
                    ))}
                    {!taskList.length && (
                      <Empty title="没有符合条件的任务" reset={() => go(1)} />
                    )}
                  </>
                ) : (
                  <>
                    <div className="tr record th">
                      <span>任务名称</span>
                      <span>执行时间</span>
                      <span>触发方式</span>
                      <span>耗时</span>
                      <span>检查结果</span>
                      <span />
                    </div>
                    {logList.map((l) => {
                      return (
                        <button
                          className="tr record"
                          key={l.id}
                          onClick={() => show("log", l.id)}
                        >
                          <div className="taskname">
                            <Mark s={l.s} size={20} />
                            <b>{l.name}</b>
                          </div>
                          <time>{label(l.time)}</time>
                          <span>{l.way}</span>
                          <time>{duration(l)}</time>
                          <div>
                            <Badge tone={tone(l)}>{l.result}</Badge>　
                            {l.result === "成功"
                              ? l.n
                                ? l.n + " 条变化"
                                : "无变化"
                              : l.result === "失败"
                                ? "查看原因"
                                : ""}
                          </div>
                          <ChevronRight size={15} />
                        </button>
                      );
                    })}
                    {!logList.length && (
                      <Empty title="没有匹配的记录" reset={() => go(2)} />
                    )}
                  </>
                )}
                {table.bar}
              </article>
            )}
            {page >= 7 && data.error && (
              <div className="warn">{data.error}</div>
            )}
            {page === 10 && <AssistantPage {...dev} />}
            {page === 11 && <AutomationPage {...dev} changePrefs={preference} />}
            {page >= 12 && <FlowPage key={navigation} page={page} {...dev} />}
            {page === 7 && (
              <WorkspacePage
                props={dev}
                filter={workFilterState}
                setFilter={setWorkFilterState}
              />
            )}
            {page === 8 && <TodosPage key={navigation} {...dev} />}
            {page === 9 && <ReposPage {...dev} />}
            {page === 5 && (
              <BuildTasks
                key={navigation}
                focus={rowFocus}
                state={state}
                sync={sync}
                services={() => openServices()}
                submitted={(id) => {
                  go(6);
                  focusBuild(id);
                }}
              />
            )}
            {page === 6 && (
              <BuildHistory
                key={navigation}
                state={state}
                focus={buildFocus}
                sync={sync}
              />
            )}
            {page === 3 &&
              (ChatPage === "failed" ? (
                <div className="warn" role="alert">
                  对话页面加载失败
                  <button
                    className="link"
                    onClick={() => setChatPage(undefined)}
                  >
                    重试
                  </button>
                </div>
              ) : ChatPage ? (
                <ChatPage
                  key={navigation}
                  now={now}
                  session={chat.current}
                  settings={() => go(4, "models")}
                  voiceSettings={() => go(4, "voice")}
                  projectSettings={(section, project) => go(4, section, project)}
                />
              ) : (
                <PageLoading label="正在打开对话" />
              ))}
            <TerminalPanel />
            {page === 4 && (
              <SettingsPage
                section={settingsSection}
                openSection={(section) => go(4, section)}
                services={{
                  state,
                  active,
                  now,
                  navigation,
                  focus: rowFocus,
                  sync,
                  show,
                  testAuth: (id, isJenkins) =>
                    act(async () =>
                      say(
                        (isJenkins ? "已验证身份 · " : "已验证读取权限 · ") +
                          (await call({ op: "testAuth", id })),
                      ),
                    ),
                }}
                confirmModelExit={confirmModelExit}
                openArchive={() => go(3, 1)}
                openChat={(id) => {
                  // 设置页不常驻全局搜索目录，归档归属需从引擎最新索引确认。
                  void call({ op: "chatList" }).then(
                    (list) => {
                      const t = list.threads.find((t) => t.id === id);
                      if (t) go(3, undefined, id, t.archived);
                      else say("对话已移除");
                    },
                    (e) => say(reason(e)),
                  );
                }}
                chatSession={chat.current}
                prefs={pref}
                rights={rights}
                change={preference}
                openTray={() => act(() => call({ op: "tray" }))}
                importData={importData}
                openExport={() => show("export")}
              />
            )}
          </PageBody>
          {page === 0 && (
            <RecentRail more={() => show("recent")}>
              <DeskAlerts
                state={state}
                overview={() => show("overview")}
                build={(id) => go(6, undefined, id)}
              />
              <Recent state={state} open={visit} />
            </RecentRail>
          )}
        </main>

        {wizard && (
          <Wizard
            edit={tasks.find((t) => t.id === wizard.id)}
            conns={conns}
            close={back}
            save={async (d) => {
              const key = await call({ op: "save", id: wizard.id, data: d });
              await sync();
              go(1);
              show("task", key);
            }}
            addConn={(s, cb) => show("auth", undefined, { s, cb })}
          />
        )}
        {kind === "auth" && (
          <AuthEditor
            initial={auth?.s ?? panel?.s ?? 0}
            create={auth ? undefined : serviceSaved}
            edit={auth}
            references={conns.filter((c) => c.authId === auth?.id).length}
            close={back}
            done={() => authSaved()}
            onStandaloneSaved={auth || wizard ? undefined : authSaved}
          />
        )}
        {kind === "deleteAuth" && (auth || dwsAuth) && id && (
          <Sheet
            center
            close={back}
            title={dwsAuth ? "移除服务" : "删除认证"}
            foot={
              <>
                <button className="btn" onClick={back}>
                  取消
                </button>
                <button
                  className="btn danger"
                  onClick={() =>
                    act(
                      () => call({ op: "removeAuth", id }),
                      dwsAuth ? "服务已移除" : "认证已删除",
                      true,
                    )
                  }
                >
                  确认删除
                </button>
              </>
            }
          >
            {dwsAuth ? (
              <p>
                将移除「{dwsAuth.name}
                」的本机引用，停止该账号的消息监听并清空预览。不会退出 DWS
                或影响其他应用。
              </p>
            ) : (
              <p>
                将从本机移除「{auth?.name}
                」及其加密令牌。此操作不会撤销远端令牌。
              </p>
            )}
            {feedback}
          </Sheet>
        )}
        {kind === "connect" && (
          <Connect
            initial={panel?.s ?? 0}
            auths={auths}
            sync={sync}
            edit={connection}
            reuse={auths.find((a) => a.id === panel?.reuse)}
            close={back}
            done={async (c) => {
              await sync();
              panel?.cb?.(c);
              back();
              if (!wizard) say("连接已保存");
            }}
          />
        )}
        {kind === "task" && t && (
          <Sheet
            {...detail}
            title="任务详情"
            foot={
              <>
                <button
                  className="btn"
                  onClick={() =>
                    act(
                      () => call({ op: "archive", id: t.id, value: !t.arch }),
                      t.arch ? "已恢复，请手动启用" : "已归档",
                      true,
                    )
                  }
                >
                  <Archive size={15} />
                  {t.arch ? "恢复任务" : "归档"}
                </button>
                {!t.arch && (
                  <>
                    <button
                      className="btn"
                      onClick={() => show("wizard", t.id)}
                    >
                      <PenLine size={15} />
                      编辑任务
                    </button>
                    <button
                      className="btn primary"
                      disabled={busy.has(t.id) || !bound(t)}
                      onClick={() => trigger(t)}
                    >
                      <Play size={15} />
                      立即执行
                    </button>
                  </>
                )}
              </>
            }
          >
            <div className="lead">
              <Mark s={t.s} size={30} />
              {t.name}
              <Badge tone={t.error ? "orange" : ""}>{status(t)}</Badge>
            </div>
            {t.error && (
              <div className="warn">
                <CircleAlert size={16} />
                {t.error}，未更新清单
                <button
                  className="link"
                  onClick={() => show("log", t.errorRun)}
                >
                  查看
                </button>
              </div>
            )}
            {!bound(t) && (
              <div className="note">
                请在「设置 → 认证管理」为连接选择认证，再编辑任务绑定。
                <button className="link" onClick={() => openServices(t.conn)}>
                  认证管理
                </button>
              </div>
            )}
            <KV
              data={[
                [
                  providers[t.s],
                  conns.find((c) => c.id === t.conn)?.name || "待绑定",
                ],
                ["范围", scopeSummary(t)],
                ...(t.s ? [["筛选", t.status + " · " + t.priority]] : []),
                ["执行计划", period(t)],
                ["执行时区", t.zone || zone],
                ...([0, 2].includes(t.freq)
                  ? [["执行日", t.days.map((i) => "周" + week[i]).join(" ")]]
                  : []),
                ...(t.freq === 0
                  ? [["时段", t.slots.map((s) => s.join("–")).join(" / ")]]
                  : []),
                ["下次执行", due(t)],
                ["上次成功", label(t.last)],
              ]}
            />
            {strip(t)}
            <button
              className="widebtn"
              disabled={t.count === undefined}
              onClick={() => show("list", t.id)}
            >
              最近成功清单
              <em>
                {t.count === undefined ? "未完成首次检查" : t.count + " 条"}
              </em>
              <ChevronRight size={15} />
            </button>
            <button
              className="widebtn"
              onClick={() => {
                go(2);
                setLogTask(t.id);
              }}
            >
              查看执行记录
              <ChevronRight size={15} />
            </button>
            {!t.arch && bound(t) && (
              <>
                <Option
                  title="启用调度"
                  hint={pause ? "当前全局调度已暂停" : undefined}
                >
                  <Toggle
                    label="启用调度"
                    on={t.on}
                    change={(on) => update(t, { on })}
                  />
                </Option>
                <Option
                  title="系统通知"
                  hint={
                    alerts
                      ? "仅在有变化或发生新故障时提醒"
                      : "全局系统通知已关闭"
                  }
                >
                  <Toggle
                    label="任务通知"
                    on={t.notify}
                    change={(notify) => update(t, { notify })}
                  />
                </Option>
                <Option title="固定到常用任务">
                  <Toggle
                    label="固定到常用任务"
                    on={t.star}
                    change={(star) => update(t, { star })}
                  />
                </Option>
              </>
            )}
            {feedback}
          </Sheet>
        )}
        {kind === "list" && t && (
          <Sheet {...detail} title={t.name}>
            <p>
              上次成功 {label(t.last)}
              {t.error ? " · 当前数据可能已过期" : ""}
            </p>
            <Results id={t.id} run={act} />
            {feedback}
          </Sheet>
        )}
        {kind === "item" && x && (
          <Sheet
            {...detail}
            title="动态详情"
            foot={
              <>
                <button
                  className="btn"
                  onClick={() =>
                    act(
                      () => call({ op: "read", id: x.id, value: !x.read }),
                      "",
                      true,
                    )
                  }
                >
                  {x.read ? "标为未读" : "标为已读"}
                </button>
                <button
                  className="btn primary"
                  onClick={() =>
                    act(() =>
                      call({ op: "open", change: true, id: x.id, key: x.key }),
                    )
                  }
                >
                  打开原单
                  <ArrowUpRight size={15} />
                </button>
              </>
            }
          >
            <div className="lead">
              <Mark s={x.s} size={29} />
              {x.code}
              <Kind x={x} />
              <button
                className="link"
                onClick={() =>
                  editing({ kind: x.s ? "Bug 分析" : "MR 评审", change: x.id })
                }
              >
                {x.s ? "分析 Bug" : "辅助评审"}
              </button>
            </div>
            <h2>{x.title}</h2>
            <KV
              data={[
                [x.s ? "产品" : "项目", x.repo],
                ["状态", x.status],
                [x.s ? "指派给" : "作者", x.who],
                ...(x.s
                  ? [
                      ["优先级", x.priority],
                      ["需求", x.story || "—"],
                    ]
                  : [
                      ["分支", x.from + " → " + x.to],
                      ["提交 SHA", x.sha || "未知"],
                    ]),
                ["更新时间", x.updated || "—"],
                ["发现时间", label(x.time)],
              ]}
            />
            <button className="widebtn" onClick={() => show("task", x.task)}>
              {related?.name}
              <ChevronRight size={15} />
            </button>
            <button className="widebtn" onClick={() => show("log", x.run)}>
              本次执行记录
              <ChevronRight size={15} />
            </button>
            {feedback}
          </Sheet>
        )}
        {kind === "log" && r && (
          <Sheet
            {...detail}
            title="执行详情"
            foot={
              <>
                <TraceButton by="run" id={r.id} />
                {r.delivery === "投递失败" && (
                  <button
                    className="btn"
                    onClick={() =>
                      act(
                        () => call({ op: "retryNotice", id: r.id }),
                        "已提交通知重试",
                      )
                    }
                  >
                    重试通知
                  </button>
                )}
                {related && !related.arch && (
                  <button
                    className="btn primary"
                    disabled={busy.has(related.id) || !bound(related)}
                    onClick={() => trigger(related, r.id)}
                  >
                    <RotateCw size={15} />
                    重新执行
                  </button>
                )}
              </>
            }
          >
            <div className="lead">
              <Mark s={r.s} size={28} />
              {r.name}
              <Badge tone={tone(r)}>{r.result}</Badge>
            </div>
            <div className={r.result === "失败" ? "warn" : "note"}>
              {r.note}
            </div>
            <KV
              data={[
                ["查询范围", r.scope],
                ["触发方式", r.way],
                ["配置版本", r.version],
                ["计划时间", label(r.plan)],
                ["提交时间", new Date(r.time).toLocaleString(locale)],
                ["实际开始", label(r.started)],
                ["耗时", duration(r)],
                ["已读页数", r.pages],
                ["自动重试", r.tries],
                ["匹配条数", r.count ?? "—"],
                ["系统通知", r.delivery || "无摘要"],
              ]}
            />
            {r.summary && <p>{r.summary}</p>}
            {r.retry && (
              <button className="widebtn" onClick={() => show("log", r.retry)}>
                查看上次执行
                <ChevronRight size={15} />
              </button>
            )}
            <button className="widebtn" onClick={() => show("task", r.task)}>
              查看任务
              <ChevronRight size={15} />
            </button>
            {changes.pager.bar}
            {changes.items.map((x) => (
              <ChangeRow key={x.id} x={x} open={open} />
            ))}
            {feedback}
          </Sheet>
        )}
        {kind === "recent" && (
          <Sheet {...detail} title="最近执行" wide>
            <Recent state={state} open={visit} more={() => go(2)} />
          </Sheet>
        )}
        {kind === "overview" && (
          <Sheet
            {...detail}
            title="任务概览"
            foot={
              <>
                <button className="btn" onClick={() => go(2)}>
                  执行记录
                </button>
                <button className="btn primary" onClick={() => go(1)}>
                  管理任务
                  <ArrowRight size={14} />
                </button>
              </>
            }
          >
            <div className="between overview-summary">
              <b>
                已启用 {enabled.length} / {active.length}
              </b>
              <span>
                今日执行 {monitor?.today ?? 0} 次 · 失败 {monitor?.failed ?? 0}{" "}
                次
              </span>
            </div>
            {pause && (
              <div className="warn">
                全局调度已暂停
                <button
                  className="link"
                  onClick={() => preference({ pause: false })}
                >
                  恢复调度
                </button>
              </div>
            )}
            <EngineCard snapshot={state} open={row=>{
              if(row.kind==="监控")show("log",row.id);
              else if(row.kind==="流程")go(14,undefined,row.id);
              else if(row.kind==="构建")go(6,undefined,row.id);
              else if(row.target)go(3,undefined,row.target);
            }}/>
            <Health
              state={state}
              monitor={monitor}
              go={openServices}
              log={(id) => show("log", id)}
            />
            {overview.bar}
            {overview
              .slice(
                active
                  .slice()
                  .sort(
                    (a, b) =>
                      Number(!!(b.on && b.error) || !bound(b)) -
                      Number(!!(a.on && a.error) || !bound(a)),
                  ),
              )
              .map((task) => (
                <section className="monitor" key={task.id}>
                  <button
                    className="taskname"
                    onClick={() => show("task", task.id)}
                  >
                    <Mark s={task.s} size={19} />
                    <b>{task.name}</b>
                    <span
                      className={
                        !bound(task) || (task.on && task.error)
                          ? "danger"
                          : status(task) === "正常"
                            ? "positive"
                            : "muted"
                      }
                    >
                      <i />
                      {task.on && task.error && !busy.has(task.id)
                        ? "检查失败"
                        : status(task)}
                    </span>
                    <ChevronRight size={14} />
                  </button>
                  {task.on && task.error && (
                    <div className="warn">
                      <span>{task.error}</span>
                      {task.errorRun && (
                        <button
                          className="link"
                          onClick={() => show("log", task.errorRun)}
                        >
                          详情
                        </button>
                      )}
                      <button
                        className="link danger"
                        disabled={busy.has(task.id) || !bound(task)}
                        onClick={() => trigger(task, task.errorRun)}
                      >
                        <RotateCw size={13} />
                        重试
                      </button>
                    </div>
                  )}
                  {strip(task)}
                  <div className="between micro">
                    <span>上次成功 {label(task.last)}</span>
                    {!bound(task) ? (
                      <button
                        className="link"
                        onClick={() => show("wizard", task.id)}
                      >
                        编辑绑定
                      </button>
                    ) : (
                      <span>
                        {task.freq === 3 ? "仅手动" : "下次 " + due(task)}
                      </span>
                    )}
                  </div>
                </section>
              ))}
            {!active.length ? (
              <Empty title="暂无任务" />
            ) : (
              <div className="legend">
                <span>最近 24 次执行</span>
                <span>
                  <i />
                  成功
                  <i />
                  失败
                </span>
              </div>
            )}
            {feedback}
          </Sheet>
        )}
        {kind === "follow" && tracking && (
          <FollowEditor
            row={tracking}
            close={back}
            more={
              !tracking.s ? (
                <MrInspect row={tracking} />
              ) : (
                <button
                  className="btn"
                  onClick={() =>
                    editing({ kind: "Bug 分析", identity: tracking.identity })
                  }
                >
                  分析 Bug
                </button>
              )
            }
          />
        )}
        {kind === "delete" && connection && (
          <Sheet
            center
            close={close}
            title="删除连接"
            foot={
              <>
                <button className="btn" onClick={close}>
                  取消
                </button>
                <button
                  className="btn danger"
                  onClick={() =>
                    act(
                      () => call({ op: "remove", id: connection.id }),
                      "连接已删除",
                      true,
                    )
                  }
                >
                  确认删除
                </button>
              </>
            }
          >
            <p>
              删除连接「{connection.name}」会保留认证，停用关联的{" "}
              {tasks.filter((t) => t.conn === connection.id).length}{" "}
              个任务并清除对应检查基准。已记录的动态和执行历史会保留。
            </p>
            {tasks
              .filter((t) => t.conn === connection.id)
              .map((t) => (
                <p key={t.id}>
                  · {t.name}
                  {t.arch ? "（归档）" : ""}
                </p>
              ))}
            {feedback}
          </Sheet>
        )}
        {kind === "import" && restore && (
          <Sheet
            center
            close={close}
            title="导入预览"
            foot={
              <>
                <button className="btn" onClick={close}>
                  取消
                </button>
                <button
                  className="btn primary"
                  disabled={
                    !restore.names.length && !restore.connections.length
                  }
                  onClick={() =>
                    act(async () => {
                      const v = await call({
                        op: "import",
                        data: restore.data,
                        commit: true,
                      });
                      if (v.connections.length) openServices();
                      else go(1);
                      say(
                        `已导入 ${v.names.length} 个任务和 ${v.connections.length} 个连接。请绑定认证后手动启用任务。`,
                      );
                    })
                  }
                >
                  确认导入
                </button>
              </>
            }
          >
            <div className="note">
              将导入 {restore.names.length} 个任务和{" "}
              {restore.connections.length} 个连接，跳过 {restore.skip}{" "}
              个重名任务和 {restore.skippedConnections.length} 个重名连接。
            </div>
            {restore.connections.length > 0 && (
              <p>待绑定的连接　{restore.connections.join("、")}</p>
            )}
            {restore.names.length > 0 && (
              <p>导入后停用的任务　{restore.names.join("、")}</p>
            )}
            {restore.skippedConnections.length > 0 && (
              <p>跳过的连接　{restore.skippedConnections.join("、")}</p>
            )}
            {restore.skippedTasks.length > 0 && (
              <p>跳过的任务　{restore.skippedTasks.join("、")}</p>
            )}
            {restore.unbound.length > 0 && (
              <p>需重新选择连接的任务　{restore.unbound.join("、")}</p>
            )}
            {(restore.connections.length > 0 || restore.names.length > 0) && (
              <p>
                导入后请先绑定认证，再手动启用任务。重名连接不会复用本机凭据。
              </p>
            )}
            {feedback}
          </Sheet>
        )}
        {kind === "export" && (
          <Sheet
            center
            close={close}
            title="导出配置"
            foot={
              <>
                <button className="btn" onClick={close}>
                  取消
                </button>
                <button
                  className="btn primary"
                  onClick={() => act(exportData, "已发起下载", true)}
                >
                  导出 JSON
                </button>
              </>
            }
          >
            <p>
              含 {active.length} 个未归档任务和 {conns.length}{" "}
              个连接的名称、地址、筛选条件和通知偏好。文件可能包含内部项目路径，请妥善保管。
            </p>
            {feedback}
          </Sheet>
        )}
        {kind === "about" && (
          <Sheet center close={close} title="关于 Orbit">
            <About chatSession={chat.current} />
          </Sheet>
        )}
        {!kind && feedback}
        {editor && (
          <Editing
            editor={editor}
            close={() => editing(undefined)}
            props={dev}
          />
        )}
      </div>
    </BriefContext.Provider>
  );
}
const root = createRoot(document.getElementById("root")!);
root.render(location.hash === "#mini" ? <MiniStatus /> : <App />);

// Electron 会拦截整页导航。开发时直接替换界面，先卸载旧组件以取消引擎订阅和定时器。
if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose(() => root.unmount());
}
