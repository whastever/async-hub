import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  LayoutDashboard,
  Layers3,
  History,
  Blocks,
  Search,
  PanelLeft,
  Sun,
  Moon,
  Plus,
  RefreshCw,
  ChevronRight,
  ArrowUpRight,
  ArrowRight,
  Inbox,
  Activity,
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
  Pin,
  CalendarDays,
  WifiOff,
  Download,
  Upload,
  CheckCircle2,
  Info,
  Ellipsis,
  Settings,
  TriangleAlert,
  ExternalLink,
} from "lucide-react";
import {
  Icon,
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
  Field,
  Option,
  Wizard,
  period,
} from "./components";
import {
  label,
  providers,
  scopes,
  week,
  credential,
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
} from "../../../../packages/protocol/src";
import { version as appVersion } from "../../../../package.json";
import "./ui.css";

const { call } = window.hub;
const nav = ["工作台", "任务管理", "执行记录", "集成服务", "设置"],
  icons = [LayoutDashboard, Layers3, History, Blocks, Settings];
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const initial: Snapshot = {
  tasks: [],
  items: [],
  pendingItems: [],
  logs: [],
  conns: [],
  prefs,
};
type Panel = {
  kind:
    | "wizard"
    | "task"
    | "item"
    | "log"
    | "errors"
    | "delete"
    | "search"
    | "import"
    | "export"
    | "list"
    | "connect"
    | "about";
  id?: string;
  s?: number;
  cb?: (c: Connection) => void;
};
/** 仅呈现从桥接层返回的业务错误。 */
function reason(e: unknown) {
  return e instanceof Error ? e.message : "操作未完成";
}
/** 凭据输入仅用于新连接测试和安全存储，编辑时不读回密码。 */
function Connect({
  initial,
  edit,
  close,
  done,
}: {
  initial: number;
  edit?: Connection;
  close: () => void;
  done: (c: Connection) => void;
}) {
  const [name, setName] = useState(edit?.name || ""),
    [s, setSource] = useState(initial),
    [host, setHost] = useState(edit?.host || ""),
    [token, setToken] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [checked, setVerified] = useState<Connection>();
  /** 修改任意参数后先前的测试结果作废。 */
  function invalidate() {
    setVerified(undefined);
    setError("");
  }
  /** 保存前重新验证，防止用其他地址冒用现有凭据。 */
  async function send(save: boolean) {
    const d = credential.safeParse({ s, name, host, token, id: edit?.id });
    if (!d.success) {
      setError("请核对连接名称、内网服务根地址和访问令牌");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const c = await call({ op: "connect", data: d.data, save });
      if (save) {
        setToken("");
        done(c);
      } else setVerified(c);
    } catch (e) {
      setError(reason(e));
      setVerified(undefined);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Sheet
      center
      title={edit ? "配置连接" : "添加连接"}
      close={close}
      foot={
        <>
          <button className="btn" disabled={busy} onClick={close}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={!checked || busy}
            onClick={() => send(true)}
          >
            保存连接
          </button>
        </>
      }
    >
      <div className="note">
        <Info size={16} className="shrink-0" />
        <span>
          请先接入公司内网或
          VPN。仅使用只读访问令牌。密钥由系统保护，不随配置导出。
        </span>
      </div>
      <fieldset disabled={busy} onChange={invalidate}>
        {!edit && (
          <Field title="服务类型">
            <Seg
              list={[...providers]}
              v={s}
              set={(i) => {
                setSource(i);
                setToken("");
                invalidate();
              }}
            />
          </Field>
        )}
        <Field title="连接名称">
          <input
            aria-label="连接名称"
            autoFocus
            maxLength={64}
            placeholder={s ? "禅道项目管理" : "研发 GitLab"}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field title="内网服务根地址">
          <input
            aria-label="内网服务根地址"
            aria-describedby="connection-address-hint"
            placeholder={
              s ? "https://zentao.corp.example" : "http://192.168.1.10:8080"
            }
            value={host}
            onChange={(e) => {
              setHost(e.target.value);
              setToken("");
            }}
          />
          <small id="connection-address-hint" className="muted mt-2 block">
            支持 HTTPS 和私有 IP 的 HTTP 地址。HTTP 会明文传输令牌。
          </small>
        </Field>
        <Field title={s ? "禅道 REST v1 令牌" : "GitLab 访问令牌 · read_api"}>
          <input
            aria-label="访问令牌"
            type="password"
            autoComplete="new-password"
            value={token}
            placeholder={edit ? "更改连接需重新输入令牌" : "输入只读访问令牌"}
            onChange={(e) => setToken(e.target.value)}
          />
        </Field>
        {edit && <p>切换地址或账号后，关联任务会重新建立基准。</p>}
        <div className="line">
          <button className="btn" onClick={() => send(false)}>
            {busy ? "正在验证…" : "测试连接"}
          </button>
          {checked && (
            <span className="positive">已验证读取权限 · {checked.user}</span>
          )}
        </div>
        {error && (
          <p role="alert" className="danger">
            {error}
          </p>
        )}
      </fieldset>
    </Sheet>
  );
}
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
  if (!rows) return <p>{error || "读取清单…"}</p>;
  const matches = rows.filter((x) =>
    (x.title + x.repo + x.code)
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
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
      {matches.map((x) => (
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
  const { tasks, items, pendingItems, logs, conns, prefs: pref } = state;
  const { mode, pause, alerts } = pref;
  const [page, setPage] = useState(0),
    [thin, setThin] = useState(false),
    [stack, setStack] = useState<Panel[]>([]),
    [toast, setToast] = useState("");
  const [workbenchView, setWorkbenchView] = useState(0),
    [tab, setTab] = useState(0),
    [source, setSource] = useState(0),
    [term, setTerm] = useState(""),
    [filter, setFilter] = useState(0),
    [when, setWhen] = useState(0),
    [logTask, setLogTask] = useState(""),
    [query, setQuery] = useState(""),
    [limit, more] = useState(100);
  const [restore, setRestore] = useState<ImportPlan & { data: Backup }>();
  const [rights, rightsSet] = useState<{
    system: boolean;
    permission: string;
    boot: boolean;
    encrypted: boolean;
  }>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    main = useRef<HTMLElement>(null),
    file = useRef<HTMLInputElement>(null);
  const panel = stack.at(-1),
    id = panel?.id,
    kind = panel?.kind;
  const selected = tasks.find((t) => t.id === id),
    item = items.find((x) => x.id === id),
    log = logs.find((r) => r.id === id);
  const connection = conns.find((c) => c.id === id),
    wizard = stack.find((p) => p.kind === "wizard");
  const active = tasks.filter((t) => !t.arch),
    unread = items.filter((x) => !x.read).length,
    problems = active.filter((t) => t.error && t.on);
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const busy = new Set(logs.filter((r) => !r.end).map((r) => r.task));
  const today = logs.filter(
    (r) => new Date(r.time).toDateString() === new Date(now).toDateString(),
  );
  const finished = today.filter(
    (r) => r.result === "成功" || r.result === "失败",
  );
  const success = finished.length
    ? (
        (100 * finished.filter((r) => r.result === "成功").length) /
        finished.length
      ).toFixed(1) + "%"
    : "—";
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
      if (e.kind === "navigate") setStack([{ kind: "log", id: e.id }]);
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
        if (!stack.length) show("search");
      }
    }
    document.addEventListener("keydown", hot);
    return () => document.removeEventListener("keydown", hot);
  }, [stack.length]);
  /** 切换页面时重置局部筛选。 */
  function go(index: number) {
    setStack([]);
    setToast("");
    setPage(index);
    setTerm("");
    setFilter(0);
    setLogTask("");
    setWhen(0);
    selectWorkbenchView(0);
    main.current?.scrollTo(0, 0);
  }
  function selectWorkbenchView(view: number) {
    setWorkbenchView(view);
    more(100);
  }
  function showUnread() {
    go(0);
    setWorkbenchView(1);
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
  const metrics: [
    string,
    number,
    typeof Inbox,
    string,
    string,
    number[],
    () => void,
  ][] = [
    [
      "未读动态",
      unread,
      Inbox,
      "blue",
      "共 " + items.length + " 条变化",
      bins(items, 16, 10, now),
      showUnread,
    ],
    [
      "今日执行",
      today.length,
      Activity,
      "green",
      "成功率 " + success,
      bins(logs, 20, 21, now),
      () => go(2),
    ],
    [
      "异常任务",
      problems.length,
      TriangleAlert,
      "orange",
      problems.length ? "待重试" : !finished.length ? "暂无检查" : "无异常",
      bins(
        logs.filter((l) => l.result === "失败"),
        21,
        20,
        now,
      ),
      () => show("errors"),
    ],
  ];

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
  /** 分批显示长列表。 */
  function loadMore(count: number) {
    return (
      count > limit && (
        <button className="btn nextpage" onClick={() => more(limit + 100)}>
          加载更多 · 剩余 {count - limit} 条
        </button>
      )
    );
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
    <div className={"app " + (thin ? "thin" : "")}>
      <aside>
        <div className="window">
          <Icon i={PanelLeft} label="切换侧栏" onClick={() => setThin(!thin)} />
        </div>
        <button className="brand" onClick={() => go(0)}>
          <Logo />
          <strong>Async Hub</strong>
        </button>
        <nav>
          {nav.slice(0, 4).map((n, i) => {
            const I = icons[i];
            return (
              <button
                key={n}
                title={n}
                className={page === i ? "chosen" : ""}
                onClick={() => go(i)}
              >
                <I size={18} />
                <span>{n}</span>
                {i === 0 && unread > 0 && <em>{unread}</em>}
              </button>
            );
          })}
        </nav>
        <div className="pins">
          <div className="pinlabel">
            <Pin size={13} />
            常用任务
          </div>
          {active
            .filter((t) => t.star)
            .map((t) => (
              <button key={t.id} onClick={() => show("task", t.id)}>
                <Mark s={t.s} size={17} />
                <span>{t.name}</span>
              </button>
            ))}
        </div>
        <div className="base">
          <button
            className={"engine " + (pause || offline ? "paused" : "")}
            title="打开托盘菜单"
            onClick={() => act(() => call({ op: "tray" }))}
          >
            <i />
            <span>
              {offline ? "引擎未就绪" : pause ? "调度已暂停" : "调度运行中"}
            </span>
            <Ellipsis size={16} />
          </button>
          <button
            className={page === 4 ? "chosen" : ""}
            onClick={() => go(4)}
            title="设置"
          >
            <Settings size={18} />
            <span>设置</span>
          </button>
        </div>
      </aside>
      <main ref={main}>
        <header>
          <button className="search" onClick={() => show("search")}>
            <Search size={17} />
            搜索任务、动态...
            <kbd>{navigator.platform.includes("Mac") ? "⌘ K" : "Ctrl K"}</kbd>
          </button>
          <div className="tools">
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
              {unread > 0 && <i />}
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
        <section className="content" key={page}>
          <div className="heading">
            <h1>{nav[page]}</h1>
            {!page && (
              <span className="date">
                <CalendarDays size={15} />
                {new Date(now).toLocaleDateString("zh-CN", {
                  month: "long",
                  day: "numeric",
                  weekday: "short",
                })}
                　{label(now)}
              </span>
            )}
            <div className="actions">
              {page < 2 && (
                <>
                  {page === 0 ? (
                    <button
                      className="btn"
                      onClick={all}
                      disabled={!active.some((t) => t.on) || !!busy.size}
                    >
                      <RefreshCw
                        size={15}
                        className={busy.size ? "spin" : ""}
                      />
                      {busy.size ? "检查中" : "全部检查"}
                    </button>
                  ) : (
                    <button
                      className="btn"
                      onClick={() => preference({ pause: !pause })}
                    >
                      {pause ? <Play size={14} /> : <Pause size={14} />}
                      {pause ? "恢复调度" : "暂停调度"}
                    </button>
                  )}
                  <button
                    className="btn primary"
                    onClick={() => show("wizard")}
                  >
                    <Plus size={17} />
                    新建任务
                  </button>
                </>
              )}
              {page === 3 && (
                <button className="btn primary" onClick={() => show("connect")}>
                  <Plus size={16} />
                  添加连接
                </button>
              )}
            </div>
          </div>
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
              <div className="metrics">
                {metrics.map(([l, n, I, k, t, vals, action], i) => (
                  <button
                    key={l}
                    className={"metric " + k}
                    onClick={action}
                    title={
                      ["近 160 分钟变化", "近 7 小时执行", "近 7 小时失败"][i]
                    }
                  >
                    <div>
                      <span className="metricLabel">
                        <I size={17} />
                        {l}
                      </span>
                      <div className="number">
                        {n}
                        <small>{t}</small>
                      </div>
                    </div>
                    <Trend data={vals} bars={i === 1} id={i} />
                  </button>
                ))}
              </div>
              {!active.length && !offline && (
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
                    onClick={() => show(conns.length ? "wizard" : "connect")}
                  >
                    {conns.length ? "创建任务" : "添加连接"}
                    <ArrowRight size={15} />
                  </button>
                </div>
              )}
              <div className="columns">
                <article className="panel feed">
                  <div className="between panelhead">
                    <Seg
                      list={["待处理 " + pendingItems.length, "最新动态"]}
                      v={workbenchView}
                      set={selectWorkbenchView}
                    />
                    {workbenchView === 1 && (
                      <button
                        className="link"
                        disabled={!unread}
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
                  {workbenchView === 0 ? (
                    <section aria-label="待处理事项">
                      {pendingItems.slice(0, limit).map((x) => (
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
                      {loadMore(pendingItems.length)}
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
                          list={["全部", "未读 " + unread]}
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
                      {feed.slice(0, limit).map((x) => (
                        <ChangeRow key={x.id} x={x} open={open} />
                      ))}
                      {loadMore(feed.length)}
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
                <div className="right">
                  <article className="panel">
                    <div className="between panelhead">
                      <h2>任务状态</h2>
                      <button className="link muted" onClick={() => go(1)}>
                        全部任务
                        <ArrowRight size={14} />
                      </button>
                    </div>
                    {active.slice(0, 4).map((t) => (
                      <div className="monitor" key={t.id}>
                        <button
                          className="taskname"
                          onClick={() => show("task", t.id)}
                        >
                          <Mark s={t.s} size={19} />
                          <b>{t.name}</b>
                          <span
                            className={
                              !t.on || pause
                                ? "muted"
                                : t.error
                                  ? "danger"
                                  : !t.last
                                    ? "muted"
                                    : "positive"
                            }
                          >
                            <i />
                            {status(t)}
                          </span>
                        </button>
                        {strip(t)}
                        <div className="between micro">
                          <span>
                            上次成功 {label(t.last)}
                            {t.count !== undefined
                              ? " · " +
                                t.count +
                                " 条" +
                                (t.error ? "（已过期）" : "")
                              : ""}
                          </span>
                          {t.error && t.on ? (
                            <button
                              className="link danger"
                              disabled={busy.has(t.id)}
                              onClick={() => trigger(t, t.errorRun)}
                            >
                              <RotateCw size={13} />
                              重试
                            </button>
                          ) : (
                            <span>
                              {t.freq === 3 ? "仅手动" : "下次 " + due(t)}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                    {!active.length && <p className="placeholder">暂无任务</p>}
                    <div className="legend">
                      <span>最近 24 次执行</span>
                      <span>
                        <i />
                        成功
                        <i />
                        失败
                      </span>
                    </div>
                  </article>
                  <article className="panel mini">
                    <div className="between panelhead">
                      <h2>最近执行</h2>
                      <button className="link muted" onClick={() => go(2)}>
                        执行记录
                        <ArrowRight size={14} />
                      </button>
                    </div>
                    {logs.slice(0, 4).map((r) => (
                      <button
                        className="recent"
                        key={r.id}
                        onClick={() => show("log", r.id)}
                      >
                        {r.result === "失败" ? (
                          <CircleAlert className="danger" size={16} />
                        ) : r.result === "成功" ? (
                          <CheckCircle2 size={16} className="positive" />
                        ) : (
                          <Activity size={16} />
                        )}
                        <span>{r.name}</span>
                        <time>{label(r.time)}</time>
                      </button>
                    ))}
                    {!logs.length && (
                      <p className="placeholder">等待首次执行</p>
                    )}
                  </article>
                </div>
              </div>
            </>
          )}

          {(page === 1 || page === 2) && (
            <article className="panel table">
              <div className="between filters">
                <Seg
                  v={filter}
                  set={setFilter}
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
                  {taskList.map((t) => (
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
                  {logList.slice(0, limit).map((l) => {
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
                  {loadMore(logList.length)}
                  {!logList.length && (
                    <Empty title="没有匹配的记录" reset={() => go(2)} />
                  )}
                </>
              )}
            </article>
          )}
          {page === 3 && (
            <>
              <div className="note">
                <Info size={17} />
                连接可供多个任务复用。添加时会验证身份和查询权限，保存后令牌由系统加密保护。
              </div>
              <div className="cards">
                {conns.map((c) => (
                  <article key={c.id} className="panel service">
                    <div className="lead">
                      <Mark s={c.s} size={34} />
                      <h2>{c.name}</h2>
                      <Badge tone={c.active ? "green" : "orange"}>
                        {c.active ? "已验证" : "待绑定"}
                      </Badge>
                    </div>
                    <KV
                      data={[
                        ["服务类型", providers[c.s]],
                        ["服务地址", c.host],
                        ["验证账号", c.user || "—"],
                        ["上次验证", label(c.tested)],
                        [
                          "关联任务",
                          active.filter((t) => t.conn === c.id).length + " 个",
                        ],
                      ]}
                    />
                    <div className="line">
                      <button
                        className="btn"
                        disabled={!c.active}
                        onClick={() =>
                          act(async () =>
                            say(
                              "已验证读取权限 · " +
                                (await call({ op: "test", id: c.id })),
                            ),
                          )
                        }
                      >
                        测试连接
                      </button>
                      <button
                        className="btn"
                        onClick={() => show("connect", c.id, { s: c.s })}
                      >
                        {c.active ? "配置" : "绑定凭据"}
                      </button>
                      <Icon
                        i={Trash2}
                        label="删除连接"
                        onClick={() => show("delete", c.id)}
                      />
                    </div>
                  </article>
                ))}
              </div>
              {!conns.length && <Empty title="添加第一个服务连接" />}
            </>
          )}
          {page === 4 && (
            <div className="settings">
              <article className="panel">
                <h2>通用</h2>
                <Option title="外观主题" hint="更改整个工作台的显示风格">
                  <Seg
                    list={["跟随系统", "浅色", "深色"]}
                    v={mode}
                    set={(mode) => preference({ mode })}
                  />
                </Option>
                <Option
                  title="登录后自动启动"
                  hint={
                    rights?.boot
                      ? "系统已开启登录自启"
                      : "安装后可设置登录时启动到托盘"
                  }
                >
                  <Toggle
                    label="登录后自动启动"
                    on={rights?.boot ?? pref.auto}
                    change={(auto) => preference({ auto })}
                  />
                </Option>
                <Option
                  title="系统通知"
                  hint={
                    "系统权限 · " +
                    (rights?.permission || "正在检查") +
                    "　任务详情可单独静音"
                  }
                >
                  <Toggle
                    label="系统通知"
                    on={alerts}
                    change={(alerts) => preference({ alerts })}
                  />
                </Option>
                <Option
                  title="系统托盘"
                  hint="关闭窗口后继续执行，退出应用停止调度"
                >
                  <button
                    className="btn"
                    onClick={() => act(() => call({ op: "tray" }))}
                  >
                    打开托盘菜单
                  </button>
                </Option>
              </article>
              <article className="panel">
                <h2>数据与迁移</h2>
                <Option
                  title="任务配置"
                  hint="导出未归档的任务、连接地址与通知规则，不包含令牌和历史"
                >
                  <div className="line">
                    <input
                      ref={file}
                      type="file"
                      hidden
                      accept=".json"
                      onChange={importData}
                    />
                    <button
                      className="btn"
                      onClick={() => file.current?.click()}
                    >
                      <Upload size={14} />
                      导入
                    </button>
                    <button className="btn" onClick={() => show("export")}>
                      <Download size={14} />
                      导出
                    </button>
                  </div>
                </Option>
                <Option
                  title="本机凭据保护"
                  hint="密钥只在请求时解密，无法从工作台读回"
                >
                  <Badge tone={rights?.encrypted ? "green" : "orange"}>
                    {rights?.encrypted ? "可用" : rights ? "不可用" : "检测中"}
                  </Badge>
                </Option>
              </article>
            </div>
          )}
        </section>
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
          addConn={(s, cb) => show("connect", undefined, { s, cb })}
        />
      )}
      {kind === "connect" && (
        <Connect
          initial={panel?.s ?? 0}
          edit={connection}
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
              请在集成服务验证连接，再编辑任务绑定。
              <button className="link" onClick={() => go(3)}>
                管理连接
              </button>
            </div>
          )}
          <KV
            data={[
              [
                providers[t.s],
                conns.find((c) => c.id === t.conn)?.name || "待绑定",
              ],
              ["范围", scopes[t.s][t.scope] + " " + t.target],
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
          {items
            .filter((x) => x.run === r.id)
            .map((x) => (
              <ChangeRow key={x.id} x={x} open={open} />
            ))}
          {feedback}
        </Sheet>
      )}
      {kind === "errors" && (
        <Sheet {...detail} title="异常任务">
          {problems.map((t) => (
            <button
              className="widebtn"
              key={t.id}
              onClick={() => show("log", t.errorRun)}
            >
              {t.name}
              <em>{t.error}</em>
              <ChevronRight size={15} />
            </button>
          ))}
          {!problems.length && <Empty title="当前没有异常任务" />}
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
          <p>任务 · {hits.length}</p>
          {hits.slice(0, 20).map((t) => (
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
          <p>动态 · {updates.length}</p>
          {updates.slice(0, 30).map((x) => (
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
            删除「{connection.name}」及其凭据，将停用关联的{" "}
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
                      `已导入 ${v.names.length} 个任务和 ${v.connections.length} 个连接。请绑定凭据后手动启用任务。`,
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
              导入后请先绑定凭据，再手动启用任务。重名连接不会复用本机凭据。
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
createRoot(document.getElementById("root")!).render(<App />);
