import React, { useEffect, useRef, useState } from "react";
import { usePagination, useRowFocus } from "./pagination";
import { createRoot } from "react-dom/client";
import {
  Search,
  AlarmClock,
  AlarmClockOff,
  ClockAlert,
  Sun,
  Moon,
  Plus,
  RefreshCw,
  ChevronRight,
  ArrowUpRight,
  ArrowRight,
  Inbox,
  ChevronDown,
  CircleAlert,
  CheckCheck,
  X,
  Play,
  Pause,
  RotateCw,
  Bell,
  PauseCircle,
  Archive,
  Trash2,
  PenLine,
  WifiOff,
  CheckCircle2,
  Ellipsis,
  TriangleAlert,
  ExternalLink,
} from "lucide-react";
import {
  Icon,
  ServiceRow,
  PageBody,
  Mark,
  Logo,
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
} from "./components";
import {
  label,
  providers,
  jenkins,
  serviceNames,
  scopeSummary,
  week,
  backup,
  prefs,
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
} from "../../../../packages/protocol/src";
import { version as appVersion } from "../../../../package.json";
import { TelegramCard } from "./telegram";
import { AuthEditor, Connect, DwsCard, reason } from "./auth";
import { Recent } from "./recent";
import { serviceFor, type ActivityRow } from "./activity";
import { Messages } from "./messages";
import { SettingsPage } from "./settings";
import { BuildTasks, BuildHistory } from "./builds";
import "./ui.css";
import { Sidebar, pages } from "./sidebar";

const { call } = window.hub;
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const initial: Snapshot = {
  tasks: [],
  items: [],
  pendingItems: [],
  logs: [],
  conns: [],
  auths: [],
  builds: [],
  buildPresets: [],
  buildFavorites: [],
  telegramBots: [],
  dwsAuths: [],
  dwsMessages: [],
  dwsStatus: {},
  dwsReadFailures: [],
  prefs,
};
type Panel = {
  kind:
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
  if (!rows) return <p>{error || "读取清单…"}</p>;
  return (
    <>
      <input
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
/** 桌面状态仅来自引擎。导航和弹层在窗口内保留，关闭窗口不影响定时任务。 */
function App() {
  const [state, set] = useState(initial),
    [now, setNow] = useState(Date.now),
    [offline, setOffline] = useState("正在连接任务引擎…");
  const {
    tasks,
    items,
    pendingItems,
    logs,
    conns,
    auths,
    dwsAuths,
    prefs: pref,
  } = state;
  const { mode, pause, alerts } = pref;
  const [page, setPage] = useState(0),
    [stack, setStack] = useState<Panel[]>([]),
    [toast, setToast] = useState("");
  const [rowFocus, setRowFocus] = useState<string>();
  // 同一通知再次点击时也要重新定位，清掉上次的分页和筛选。
  const [navigation, navigate] = useState(0);
  const [buildFocus, focusBuild] = useState<string>();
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
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    main = useRef<HTMLElement>(null);
  const panel = stack.at(-1),
    id = panel?.id,
    kind = panel?.kind;
  const selected = tasks.find((t) => t.id === id),
    item = items.find((x) => x.id === id),
    log = logs.find((r) => r.id === id);
  const dwsAuth = dwsAuths.find((a) => a.id === id),
    auth = auths.find((a) => a.id === id),
    connection = conns.find((c) => c.id === id),
    wizard = stack.find((p) => p.kind === "wizard");
  const active = tasks.filter((t) => !t.arch),
    problems = active.filter((t) => t.error && t.on);
  // 汇总和趋势共用本次快照的未读项，各栏目仍独立筛选和标记已读。
  const unreadChanges = items.filter((x) => !x.read),
    unreadMessages = state.dwsMessages.filter((m) => !m.read),
    allUnread = [...unreadChanges, ...unreadMessages];
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const busy = new Set(logs.filter((r) => !r.end).map((r) => r.task));
  const enabled = active.filter((t) => t.on && bound(t));
  const unbound = active.filter((t) => !bound(t));
  const needsAttention = problems.length || unbound.length;
  // 全局调度与单个任务的启停无关，引擎未就绪时优先提示连接状态。
  const schedule = offline
    ? { icon: ClockAlert, label: "引擎未就绪", tone: "attention" }
    : pause
      ? { icon: AlarmClockOff, label: "调度已暂停", tone: "idle" }
      : { icon: AlarmClock, label: "调度运行中", tone: "running" };
  // 异常优先展示，正常状态只占用全局标题栏的一行。
  function healthLabel() {
    if (offline) return "引擎离线";
    if (problems.length) return problems.length + " 个任务异常";
    if (unbound.length) return unbound.length + " 个任务待绑定";
    if (pause) return "调度已暂停";
    if (!active.length) return "暂无任务";
    if (busy.size) return busy.size + " 个任务检查中";
    if (!enabled.length) return "任务已暂停";
    if (enabled.some((t) => !t.last)) return "待首次检查";
    return enabled.length === active.length
      ? active.length + " 个任务正常"
      : "已启用 " + enabled.length + " / " + active.length;
  }
  const today =
    kind === "overview"
      ? logs.filter(
          (r) =>
            new Date(r.time).toDateString() === new Date(now).toDateString(),
        )
      : [];
  const feed = items.filter(
    (x) => (!tab || !x.read) && (!source || source === x.s + 1),
  );
  /** 刷新来自进程重启、窗口重开和引擎数据提交。 */
  async function sync() {
    try {
      const value = await call({ op: "state" });
      set(value);
      setNow(Date.now());
      setOffline("");
    } catch (e) {
      setOffline(reason(e));
    }
  }
  useEffect(() => {
    const off = window.hub.listen((e) => {
      if (e.kind === "offline") {
        setOffline("引擎离线，正在尝试恢复");
        return;
      }
      if (e.kind === "navigate") {
        if (e.id?.startsWith("ci:")) {
          go(6);
          focusBuild(e.id.slice(3));
        } else if (e.id?.startsWith("dws:")) {
          go(0, 2);
          setRowFocus(e.id.slice(4));
        } else setStack([{ kind: "log", id: e.id }]);
      }
      void sync();
    });
    void sync();
    const tick = setInterval(() => setNow(Date.now()), 15000);
    return () => {
      clearInterval(tick);
      off();
    };
  }, []);
  useEffect(() => {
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
  useEffect(() => {
    /** 让全局搜索不干扰打开的表单。 */
    function hot(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (!stack.length && !document.querySelector("dialog[open]"))
          show("search");
      }
    }
    document.addEventListener("keydown", hot);
    return () => document.removeEventListener("keydown", hot);
  }, [stack.length]);
  /** 切换页面时重置局部筛选。 */
  function go(index: number, view?: number) {
    focusBuild(undefined);
    setRowFocus(undefined);
    navigate((v) => v + 1);
    setStack([]);
    setToast("");
    setPage(index);
    setTerm("");
    setFilter(0);
    setLogTask("");
    setWhen(0);
    setWorkbenchView(index === 0 ? (view ?? 0) : 0);
    main.current?.scrollTo(0, 0);
    main.current?.querySelector(".content")?.scrollTo(0, 0);
  }
  /** 切换工作台栏目时重置列表分页。 */
  function selectWorkbenchView(view: number) {
    setRowFocus(undefined);
    setWorkbenchView(view);
    inbox.reset();
  }
  /** 如果只有钉钉未读，直接打开消息栏目。 */
  function showUnread() {
    go(0, unreadMessages.length && !unreadChanges.length ? 2 : 1);
    setSource(0);
    setTab(1);
  }
  /** 在详情之间保存返回路径。 */
  function show(kind: Panel["kind"], id?: string, extras: Partial<Panel> = {}) {
    if (kind === "search") setQuery("");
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
  /** 应用级偏好单独持久化，不改变单任务开关。 */
  function preference(data: Partial<Prefs>) {
    void act(() => call({ op: "pref", data }));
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
    go(3);
    setRowFocus(botId);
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
          ? "检查中"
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
    a.download = "async-hub-" + Date.now() + ".json";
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
  const logList = logs.filter(
    (r) =>
      (!filter ||
        (filter === 1
          ? r.result === "成功"
          : filter === 2
            ? ["失败", "已中断"].includes(r.result)
            : !r.end)) &&
      (!logTask || r.task === logTask) &&
      (!when || now - r.time <= [0, 3600000, 86400000, 604800000][when]) &&
      matches(r.name + providers[r.s]),
  );
  const searchBox = (
    <div className="find">
      <Search size={15} />
      <input
        placeholder="搜索任务"
        aria-label="搜索任务"
        value={term}
        onChange={(e) => setTerm(e.target.value)}
      />
    </div>
  );
  /** 跳转前按最新快照确认对象仍存在。已删除的记录回到所属模块，不自动重做操作。 */
  function visit(row: ActivityRow) {
    const { id, target } = row;
    switch (target) {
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
        go(3);
        setRowFocus(serviceFor(state, id)?.id);
        break;
      case "messages":
        go(0, 2);
        setRowFocus(id);
        break;
      case "change":
        go(0, 1);
        setTab(0);
        setSource(0);
        if (id && items.some((x) => x.id === id)) show("item", id);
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
    const rows = logs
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
  const hits = active.filter((t) =>
      (t.name + providers[t.s]).toLowerCase().includes(q),
    ),
    updates = items.filter((x) =>
      (x.title + x.repo + x.code).toLowerCase().includes(q),
    );
  // 按展示顺序合并服务索引，保证最近执行跳转到目标所在页。
  const unboundConnections = conns.filter((c) => !c.active);
  const botOffset = unboundConnections.length;
  const dwsOffset = botOffset + state.telegramBots.length;
  const authOffset = dwsOffset + dwsAuths.length;
  const serviceTarget =
    page === 3 && rowFocus
      ? [
          ...unboundConnections,
          ...state.telegramBots,
          ...dwsAuths,
          ...auths,
        ].findIndex((a) => a.id === rowFocus)
      : -1;
  const services = usePagination(
    authOffset + auths.length,
    navigation,
    serviceTarget,
  );
  useRowFocus(serviceTarget >= 0 ? "service-" + rowFocus : undefined);
  const table = usePagination(
    page === 1 ? taskList.length : logList.length,
    JSON.stringify([navigation, page, filter, term, when, logTask]),
  );
  const inbox = usePagination(
    workbenchView === 0 ? pendingItems.length : feed.length,
    JSON.stringify([navigation, workbenchView, tab, source]),
  );
  const overview = usePagination(active.length, kind === "overview" ? 1 : 0);
  const changes =
    kind === "log" && log ? items.filter((x) => x.run === log.id) : [];
  const logChanges = usePagination(changes.length, log?.id ?? "");
  const search = usePagination(
    hits.length + updates.length,
    stack.some((p) => p.kind === "search") ? query : -1,
  );
  const searchTasks = search.slice(hits);
  const searchChanges = search.slice(updates, hits.length);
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
  return (
    <div className="app">
      <Sidebar
        page={page}
        unread={allUnread.length}
        pins={active.filter((t) => t.star)}
        go={go}
        openTask={(id) => show("task", id)}
      />
      <main ref={main}>
        <header>
          {pages[page].parent && (
            <span className="page-parent">
              {pages[page].parent.label}
              <ChevronRight size={15} aria-hidden="true" />
            </span>
          )}
          <h1>{pages[page].label}</h1>
          {(page < 2 || page === 3) && (
            <div
              className="actions"
              role="group"
              aria-label={pages[page].label + "操作"}
            >
              {page === 0 && (
                <Icon
                  i={RefreshCw}
                  cls={busy.size ? "checking" : ""}
                  label={busy.size ? "检查中" : "全部检查"}
                  onClick={all}
                  disabled={!active.some((t) => t.on) || !!busy.size}
                />
              )}
              {page === 1 && (
                <Icon
                  i={pause ? Play : Pause}
                  label={pause ? "恢复调度" : "暂停调度"}
                  onClick={() => preference({ pause: !pause })}
                />
              )}
              {(page === 1 || page === 3) && (
                <Icon
                  i={Plus}
                  cls="create"
                  size={19}
                  label={page === 3 ? "添加服务" : "新建任务"}
                  title={
                    page === 3
                      ? "添加服务\nGitLab 和禅道可供多个任务使用。\n钉钉消息可按账号转发至 Telegram。\nJenkins 任务请在「构建管理」查看。"
                      : "新建任务"
                  }
                  onClick={() => show(page === 3 ? "auth" : "wizard")}
                />
              )}
            </div>
          )}
          <div className="tools">
            <button
              className="search"
              title="搜索任务、动态"
              aria-label="搜索任务、动态"
              aria-haspopup="dialog"
              onClick={() => show("search")}
            >
              <Search size={16} />
              <span>搜索任务、动态</span>
              <kbd>{navigator.platform.includes("Mac") ? "⌘ K" : "Ctrl K"}</kbd>
            </button>
            <button
              className={
                "health " +
                (needsAttention || offline
                  ? "attention"
                  : pause || !enabled.length
                    ? "idle"
                    : "")
              }
              onClick={() => show("overview")}
              title="查看任务概览"
              aria-haspopup="dialog"
            >
              {needsAttention || offline ? (
                <TriangleAlert size={15} />
              ) : busy.size ? (
                <RefreshCw size={14} className="spin" />
              ) : !enabled.length || pause ? (
                <PauseCircle size={15} />
              ) : (
                <CheckCircle2 size={15} />
              )}
              <span aria-live="polite">{healthLabel()}</span>
              <ChevronDown size={14} />
            </button>
            <i aria-hidden="true" />
            <Icon
              i={schedule.icon}
              cls={"schedule " + schedule.tone}
              label={schedule.label + " · 打开托盘菜单"}
              aria-haspopup="menu"
              onClick={() => act(() => call({ op: "tray" }))}
            />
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
              {allUnread.length > 0 && <i />}
            </Icon>
            <button
              className="avatar"
              title="关于 Async Hub"
              onClick={() => show("about")}
            >
              A
            </button>
          </div>
        </header>
        <PageBody className="content" key={page}>
          {offline && (
            <div className="warn">
              <WifiOff size={16} />
              {offline}
            </div>
          )}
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
              {!active.length && !offline && workbenchView !== 2 && (
                <div className="welcome">
                  <div className="line">
                    <Mark s={0} size={32} />
                    <Mark s={1} size={32} />
                  </div>
                  <div>
                    <h2>
                      {conns.length ? "创建第一个检查任务" : "连接你的开发工具"}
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
              <div className="columns">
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
                      {allUnread.length}
                      <small>{`动态 ${unreadChanges.length} · 钉钉 ${unreadMessages.length}`}</small>
                    </span>
                    <Trend data={bins(allUnread, 16, 10, now)} id={0} />
                  </button>
                  <div className="between panelhead">
                    <Seg
                      list={[
                        "待处理 " + pendingItems.length,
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
                      <button
                        className="link"
                        disabled={!unreadChanges.length}
                        onClick={() =>
                          act(
                            () => call({ op: "read", value: true }),
                            "所有动态已读",
                          )
                        }
                      >
                        <CheckCheck size={16} />
                        全部已读
                      </button>
                    )}
                  </div>
                  {workbenchView === 2 ? (
                    <Messages
                      key={navigation}
                      focus={rowFocus}
                      state={state}
                      manage={() =>
                        dwsAuths.length
                          ? go(3)
                          : show("auth", undefined, { s: 2 })
                      }
                      read={(id) => act(() => call({ op: "readDws", id }))}
                    />
                  ) : workbenchView === 0 ? (
                    <section aria-label="待处理事项">
                      {inbox.slice(pendingItems).map((x) => (
                        <button
                          className="pending-row"
                          key={x.task + ":" + x.key}
                          onClick={() =>
                            act(() =>
                              call({
                                op: "open",
                                change: false,
                                id: x.task,
                                key: x.key,
                              }),
                            )
                          }
                        >
                          <span className="tile">
                            <Mark s={x.s} size={22} />
                          </span>
                          <span className="flex">
                            <span className="rowtitle">
                              <b>{x.title}</b> <em>{x.code}</em>
                            </span>
                            <span className="meta">
                              <span>
                                {x.repo} · {x.status}
                              </span>
                              {tasksById.get(x.task)?.error && (
                                <Badge tone="orange">上次检查失败</Badge>
                              )}
                            </span>
                          </span>
                          <ExternalLink size={15} />
                        </button>
                      ))}
                      {inbox.bar}
                      {!pendingItems.length && (
                        <Empty
                          title={
                            active.some((t) => t.last !== undefined)
                              ? "暂无待处理事项"
                              : "首次检查成功后会显示待处理事项"
                          }
                        />
                      )}
                    </section>
                  ) : (
                    <>
                      <div className="between bar">
                        <Seg
                          list={["全部", "未读 " + unreadChanges.length]}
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
                      {inbox.slice(feed).map((x) => (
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
                <article className="panel activity-panel">
                  <Recent
                    state={state}
                    open={visit}
                    more={() => show("recent")}
                  />
                </article>
              </div>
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
                  {table.slice(logList).map((l) => {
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
          {page === 3 && (
            <>
              {(conns.length > 0 ||
                auths.length > 0 ||
                dwsAuths.length > 0 ||
                state.telegramBots.length > 0) && (
                <div className="panel service-list">
                  <div
                    className="service-grid service-columns"
                    aria-hidden="true"
                  >
                    <span>服务名称</span>
                    <span>账号</span>
                    <span>使用情况</span>
                    <span>状态</span>
                  </div>
                  {services.slice(unboundConnections).map((c) => (
                    <ServiceRow
                      key={c.id}
                      id={c.id}
                      icon={<Mark s={c.s} />}
                      name={c.name}
                      account="—"
                      usage={
                        active.filter((t) => t.conn === c.id).length +
                        " 个关联任务"
                      }
                      status={<Badge tone="orange">待绑定</Badge>}
                    >
                      <KV
                        data={[
                          ["服务类型", providers[c.s]],
                          ["服务地址", c.host],
                          [
                            "关联任务",
                            active.filter((t) => t.conn === c.id).length +
                              " 个",
                          ],
                        ]}
                      />
                      <div className="line">
                        <button
                          className="btn"
                          onClick={() => show("connect", c.id, { s: c.s })}
                        >
                          绑定认证
                        </button>
                        <Icon
                          i={Trash2}
                          label="删除连接"
                          onClick={() => show("delete", c.id)}
                        />
                      </div>
                    </ServiceRow>
                  ))}
                  {services.slice(state.telegramBots, botOffset).map((bot) => (
                    <TelegramCard
                      key={bot.id}
                      bot={bot}
                      accounts={dwsAuths}
                      sync={sync}
                    />
                  ))}
                  {services.slice(dwsAuths, dwsOffset).map((a) => (
                    <DwsCard
                      key={a.id}
                      auth={a}
                      status={state.dwsStatus[a.id]}
                      alerts={alerts}
                      now={now}
                      remove={() => show("deleteAuth", a.id)}
                      sync={sync}
                    />
                  ))}
                  {services.slice(auths, authOffset).map((a) => {
                    const isJenkins = a.s === jenkins;
                    const refs = conns.filter((c) => c.authId === a.id);
                    const ids = new Set(refs.map((c) => c.id));
                    const used = active.filter((t) => ids.has(t.conn));
                    return (
                      <ServiceRow
                        key={a.id}
                        id={a.id}
                        icon={<Mark s={a.s} />}
                        name={refs.length === 1 ? refs[0].name : a.name}
                        account={a.user}
                        usage={
                          isJenkins
                            ? state.buildFavorites.filter(
                                (t) => t.authId === a.id,
                              ).length +
                              " 个收藏 · " +
                              state.buildPresets.filter(
                                (p) => p.authId === a.id,
                              ).length +
                              " 个构建预设"
                            : refs.length +
                              " 个连接 · " +
                              used.length +
                              " 个任务"
                        }
                        status={
                          <Badge tone={isJenkins || refs.length ? "green" : ""}>
                            {isJenkins
                              ? "身份已验证"
                              : refs.length
                                ? "已验证"
                                : "未关联连接"}
                          </Badge>
                        }
                      >
                        <KV
                          data={[
                            ["服务类型", serviceNames[a.s]],
                            ["服务地址", a.host],
                            ["验证账号", a.user],
                            ...(refs.length === 1 && refs[0].name !== a.name
                              ? [["认证名称", a.name] as [string, string]]
                              : []),
                            ["上次验证", label(a.tested)],
                            isJenkins
                              ? ["认证方式", "用户名 + API Token"]
                              : [
                                  "引用情况",
                                  refs.length +
                                    " 个连接 · " +
                                    used.length +
                                    " 个未归档任务",
                                ],
                          ]}
                        />
                        {!!refs.length && (
                          <section className="service-options auth-refs">
                            <h3>管理连接与任务</h3>
                            {refs.map((c) => (
                              <div key={c.id}>
                                <button
                                  className="link"
                                  onClick={() =>
                                    show("connect", c.id, { s: c.s })
                                  }
                                >
                                  {c.name}
                                </button>
                                <button
                                  className="link danger"
                                  onClick={() => show("delete", c.id)}
                                >
                                  删除连接
                                </button>
                                {used
                                  .filter((t) => t.conn === c.id)
                                  .map((t) => (
                                    <button
                                      className="link"
                                      key={t.id}
                                      onClick={() => show("task", t.id)}
                                    >
                                      {t.name}
                                    </button>
                                  ))}
                              </div>
                            ))}
                          </section>
                        )}
                        <div className="line">
                          <button
                            className="btn"
                            onClick={() =>
                              act(async () =>
                                say(
                                  (isJenkins
                                    ? "已验证身份 · "
                                    : "已验证读取权限 · ") +
                                    (await call({ op: "testAuth", id: a.id })),
                                ),
                              )
                            }
                          >
                            测试认证
                          </button>
                          <button
                            className="btn"
                            onClick={() => show("auth", a.id)}
                          >
                            更新认证
                          </button>
                          {!isJenkins && (
                            <button
                              className="btn"
                              onClick={() =>
                                show("connect", undefined, {
                                  s: a.s,
                                  reuse: a.id,
                                })
                              }
                            >
                              {refs.length ? "复用认证" : "创建连接"}
                            </button>
                          )}
                          <Icon
                            i={Trash2}
                            label="删除认证"
                            disabled={!!refs.length}
                            title={
                              refs.length
                                ? "请先更换或删除引用此认证的连接"
                                : "删除认证"
                            }
                            onClick={() => show("deleteAuth", a.id)}
                          />
                        </div>
                      </ServiceRow>
                    );
                  })}
                </div>
              )}
              {services.bar}
              {!conns.length &&
                !auths.length &&
                !dwsAuths.length &&
                !state.telegramBots.length && (
                  <Empty title="添加 GitLab、禅道、本机 DWS、Jenkins 或 Telegram Bot 服务" />
                )}
            </>
          )}
          {page === 5 && (
            <BuildTasks
              state={state}
              sync={sync}
              services={() => go(3)}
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
          {page === 4 && (
            <SettingsPage
              prefs={pref}
              rights={rights}
              change={preference}
              openTray={() => act(() => call({ op: "tray" }))}
              importData={importData}
              openExport={() => show("export")}
            />
          )}
        </PageBody>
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
              将从本机移除「{auth?.name}」及其加密令牌。此操作不会撤销远端令牌。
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
                  <button className="btn" onClick={() => show("wizard", t.id)}>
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
              <button className="link" onClick={() => show("log", t.errorRun)}>
                查看
              </button>
            </div>
          )}
          {!bound(t) && (
            <div className="note">
              请在服务管理为连接选择认证，再编辑任务绑定。
              <button className="link" onClick={() => go(3)}>
                服务管理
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
                  alerts ? "仅在有变化或发生新故障时提醒" : "全局系统通知已关闭"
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
          <div className={r.result === "失败" ? "warn" : "note"}>{r.note}</div>
          <KV
            data={[
              ["查询范围", r.scope],
              ["触发方式", r.way],
              ["配置版本", r.version],
              ["计划时间", label(r.plan)],
              ["提交时间", new Date(r.time).toLocaleString()],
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
          {logChanges.bar}
          {logChanges.slice(changes).map((x) => (
            <ChangeRow key={x.id} x={x} open={open} />
          ))}
          {feedback}
        </Sheet>
      )}
      {kind === "recent" && (
        <Sheet {...detail} title="最近执行" wide>
          <Recent expanded state={state} open={visit} more={() => go(2)} />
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
              今日执行 {today.length} 次 · 失败{" "}
              {today.filter((r) => r.result === "失败").length} 次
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
                    {task.errorRun &&
                      logs.some((r) => r.id === task.errorRun) && (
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
      {kind === "search" && (
        <Sheet {...detail} center title="搜索">
          <input
            autoFocus
            placeholder="任务名称、动态标题、单号"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <p>
            任务 · {hits.length}　动态 · {updates.length}
          </p>
          {search.bar}
          {searchTasks.map((t) => (
            <button
              className="widebtn"
              key={t.id}
              onClick={() => show("task", t.id)}
            >
              <Mark s={t.s} size={17} />
              {t.name}
              <ChevronRight size={15} />
            </button>
          ))}
          {searchChanges.map((x) => (
            <ChangeRow key={x.id} x={x} open={open} />
          ))}
        </Sheet>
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
                disabled={!restore.names.length && !restore.connections.length}
                onClick={() =>
                  act(async () => {
                    const v = await call({
                      op: "import",
                      data: restore.data,
                      commit: true,
                    });
                    go(v.connections.length ? 3 : 1);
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
            将导入 {restore.names.length} 个任务和 {restore.connections.length}{" "}
            个连接，跳过 {restore.skip} 个重名任务和{" "}
            {restore.skippedConnections.length} 个重名连接。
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
        <Sheet center close={close} title="关于 Async Hub">
          <div className="lead">
            <Logo />
            Async Hub · {appVersion}
          </div>
          <p>个人自动化工作台 · 本机时区 {zone}</p>
          <p>
            通过只读接口检查 GitLab 合并请求和禅道
            Bug。关闭窗口后可从托盘继续管理，退出应用停止调度。
          </p>
        </Sheet>
      )}
      {!kind && feedback}
    </div>
  );
}
const root = createRoot(document.getElementById("root")!);
root.render(<App />);

// Electron 会拦截整页导航。开发时直接替换界面，先卸载旧组件以取消引擎订阅和定时器。
if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose(() => root.unmount());
}
