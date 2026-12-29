import { PageLoading } from "../shared/loading";
import { SearchInput } from "../shared/search-input";
import { usePagination, useRowFocus } from "../shared/pagination";
import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Folder,
  FolderOpen,
  Star,
  SlidersHorizontal,
  History,
  Play,
  RefreshCw,
  PenLine,
  Trash2,
  GitBranch,
  GitMerge,
  Workflow,
  ChevronRight,
} from "lucide-react";
import {
  jenkins,
  detectEnvironment,
  mappingKey,
  label,
  watching,
  type Snapshot,
  type BuildTarget,
  type BuildPreset,
  type BuildRun,
  type JobSummary,
  type JobView,
} from "@orbit/protocol";
import {
  Badge,
  Icon,
  NativeSelect,
  Seg,
  Empty,
  Sheet,
  Field,
} from "../shared/components";
import {
  BuildEditor,
  Feedback,
  RunDrawer,
  OpenJob,
  Status,
  elapsed,
  type BuildPanel,
} from "./build-editor";
import { reason } from "../connections/auth";
import "./builds.css";

const { call } = window.hub;
/** 只向协议层传递定位字段，防止日志、预设等额外属性进入请求。 */
function targetOf({ authId, user, job }: BuildTarget): BuildTarget {
  return { authId, user, job };
}
/** 同一任务在不同视图中共用星标，账号与完整目录路径参与区分。 */
function favoriteKey({ authId, user, job }: BuildTarget) {
  return JSON.stringify([authId, user, job]);
}
/** 生产环境使用醒目标签，未识别时不推断为测试环境。 */
function Env({ job, env }: { job: string[]; env: string }) {
  if (env === "其他") {
    // 仅按末级任务名选择图标，不参与环境筛选或构建参数判断。
    const merge = /branch[-_ ]?merge|分支合并/i.test(job.at(-1) ?? "");
    const Glyph = merge ? GitMerge : Workflow;
    const title = merge ? "分支合并 · 其他环境" : "其他环境";
    return (
      <span
        className={"ci-job-icon " + (merge ? "purple" : "blue")}
        role="img"
        aria-label={title}
        title={title}
      >
        <Glyph size={18} />
      </span>
    );
  }
  return (
    <Badge
      tone={
        env === "PROD"
          ? "orange"
          : env === "TEST"
            ? "blue"
            : env === "SIT"
              ? "purple"
              : ""
      }
    >
      {env}
    </Badge>
  );
}
/** 列表保留两行，编号和时间始终可见，完整回填和警告可在详情中查看。 */
function RunSummary({
  run,
  service,
  open,
}: {
  run: BuildRun;
  service?: string;
  open: () => void;
}) {
  const path = run.job.join(" / ");
  const account = (service ?? "原账号不可用") + " · " + run.user;
  return (
    <div className="flex ci-summary">
      <div className="line">
        <button className="ci-run-link" aria-haspopup="dialog" onClick={open}>
          <span title={path}>{path}</span>
          {run.number
            ? "#" + run.number
            : run.queue
              ? "队列 " + run.queue
              : null}
        </button>
        {run.warning && (
          <small className="danger" title={run.warning}>
            {run.warning}
          </small>
        )}
      </div>
      <div className="line ci-run-meta">
        <Feedback data={run.feedback} />
        <span title={account}>{account}</span>
        <time>
          {label(run.time)}
          {run.duration !== undefined && " · " + elapsed(run.duration)}
        </time>
      </div>
    </div>
  );
}
/** 记住各目录展开的视图。首次进入优先展开一个业务视图，避免默认铺开全部任务。 */
function initialViews(key: string, views: JobView[], filtered: boolean) {
  if (filtered) return new Set(views.map((v) => v.name));
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      Array.isArray(saved) &&
      saved.every((v) => v === null || typeof v === "string")
    )
      return new Set<string | null>(saved);
  } catch {
    // 偏好不可读时使用默认展开方式，不影响 Jenkins 目录加载。
  }
  const first =
    views.find((v) => !v.all && v.jobs.length) ??
    views.find((v) => v.jobs.length);
  return new Set(first ? [first.name] : []);
}
/** 原生视图只管理展开状态。搜索和筛选临时展开匹配组，退出筛选后恢复常用布局。 */
function NativeViews({
  storageKey,
  filtered,
  views,
  renderJob,
}: {
  storageKey: string;
  filtered: boolean;
  views: JobView[];
  renderJob: (job: JobSummary) => ReactNode;
}) {
  const [open, setOpen] = useState(() =>
    initialViews(storageKey, views, filtered),
  );
  const expanded = views.some((v) => open.has(v.name));
  // 收起的分组和空视图各占一个入口。展开后按任务行分页，跨页时重复组标题。
  let count = 0;
  const groups = views.map((view) => {
    const offset = count;
    const shown = open.has(view.name);
    count += shown && view.jobs.length ? view.jobs.length : 1;
    return { view, shown, offset, end: count };
  });
  const catalog = usePagination(count, storageKey);
  /** 只保存当前目录内仍存在的视图名称，不缓存任务内容或参数。 */
  function change(next: Set<string | null>) {
    setOpen(next);
    if (filtered) return;
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify(
          views.map((v) => v.name).filter((name) => next.has(name)),
        ),
      );
    } catch {
      // 无法写入偏好时仍允许当前页面正常展开和收起。
    }
  }
  /** 单组开关与批量开关共享同一份展开集合。 */
  function toggle(name: string | null) {
    const next = new Set(open);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    change(next);
  }
  return (
    <div className="panel ci-views">
      <div className="between ci-view-tools">
        <span>Jenkins 视图</span>
        <div className="line">
          <button
            className="link"
            disabled={views.every((v) => open.has(v.name))}
            onClick={() => {
              catalog.reset();
              change(new Set(views.map((v) => v.name)));
            }}
          >
            全部展开
          </button>
          <button
            className="link"
            disabled={!expanded}
            onClick={() => {
              catalog.reset();
              change(new Set());
            }}
          >
            全部收起
          </button>
        </div>
      </div>
      {catalog.bar}
      {groups.map(({ view: v, shown, offset, end }) => {
        if (end <= catalog.start || offset >= catalog.end) return null;
        return (
          <section key={JSON.stringify(v.name)} className="ci-view">
            <button
              className="ci-view-title"
              aria-expanded={shown}
              onClick={() => toggle(v.name)}
            >
              <ChevronRight size={15} />
              {v.name ?? "未分组"}
              <span>{v.jobs.length}</span>
            </button>
            {shown &&
              (v.jobs.length ? (
                catalog.slice(v.jobs, offset).map(renderJob)
              ) : (
                <p className="ci-no-jobs">此视图暂无可见任务</p>
              ))}
          </section>
        );
      })}
    </div>
  );
}
/** 两页复用匹配规则与控件，各自维护筛选值，不共享目录和分页。 */
function useBuildFilters(state: Snapshot) {
  const instances = state.auths.filter((a) => a.s === jenkins);
  const [server, setServer] = useState(""),
    [env, setEnv] = useState(""),
    [query, search] = useState("");
  const needle = query.trim().toLowerCase();
  /** 按任务完整路径、预设分组及非敏感参数筛选。 */
  function match(job: string[], extra = "", environment: string = "其他") {
    return (
      (!env || environment === env) &&
      (!needle || (job.join(" ") + " " + extra).toLowerCase().includes(needle))
    );
  }
  /** 解析账号名称，防止已移除服务的旧构建跳到同名新实例。 */
  function service(t: BuildTarget) {
    return instances.find((a) => a.id === t.authId && a.user === t.user)?.name;
  }
  /** 浏览远端目录时必须选定实例，收藏和历史允许跨实例查看。 */
  function instanceSelect(requiredId?: string, onChange?: () => void) {
    if (!instances.length) return null;
    return (
      <NativeSelect
        aria-label="Jenkins 实例"
        value={requiredId ?? server}
        onChange={(e) => {
          setServer(e.target.value);
          onChange?.();
        }}
      >
        {!requiredId && <option value="">全部实例</option>}
        {instances.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </NativeSelect>
    );
  }
  /** 提示当前页面可检索的字段。 */
  function searchBox(placeholder: string) {
    return (
      <SearchInput
        placeholder={placeholder}
        aria-label="搜索构建"
        value={query}
        onChange={(e) => search(e.target.value)}
      />
    );
  }
  const environmentSelect = (
    <NativeSelect
      aria-label="环境"
      value={env}
      onChange={(e) => setEnv(e.target.value)}
    >
      <option value="">全部环境</option>
      {["TEST", "SIT", "PROD", "UAT", "DEV", "其他"].map((e) => (
        <option key={e}>{e}</option>
      ))}
    </NativeSelect>
  );
  return {
    instances,
    server,
    setServer,
    env,
    setEnv,
    needle,
    search,
    match,
    service,
    instanceSelect,
    searchBox,
    environmentSelect,
  };
}

type BuildPageProps = { state: Snapshot; sync: () => Promise<void> };

/** 常用构建跨实例按需求或场景聚合，远端浏览独立按服务和目录切换。 */
export function BuildTasks({
  focus,
  state,
  sync,
  services,
  submitted,
}: BuildPageProps & {
  focus?: string;
  services: () => void;
  submitted: (id: string) => void;
}) {
  const { buildPresets: presets, buildFavorites: favorites, builds } = state;
  const starred = new Set(favorites.map(favoriteKey));
  const {
    instances,
    server,
    setServer,
    env,
    setEnv,
    needle,
    search,
    match,
    service,
    instanceSelect,
    searchBox,
    environmentSelect,
  } = useBuildFilters(state);
  const [tab, setTab] = useState(favorites.length || presets.length ? 0 : 1);
  const [folder, setFolder] = useState<string[]>([]),
    [view, setView] = useState(""),
    [group, setGroup] = useState("");
  const [panel, edit] = useState<BuildPanel | undefined>(() => {
      const preset = presets.find((x) => x.id === focus);
      return preset
        ? { preset, target: targetOf(preset), mode: "run" }
        : undefined;
    }),
    [remove, setRemove] = useState<BuildPreset>(),
    [rename, setRename] = useState(""),
    [newName, setName] = useState("");
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [rev, reload] = useState(0);
  const [catalog, setCatalog] = useState<{ key: string; views: JobView[] }>();
  // 本地星标操作不改变远端目录的刷新结果。
  const [catalogError, setCatalogError] = useState("");
  const [fetching, load] = useState(false);
  const active = instances.find((a) => a.id === server) ?? instances[0];
  const authId = active?.id,
    user = active?.user;
  const key = JSON.stringify([authId, user, folder]);
  const views = catalog?.key === key ? catalog.views : [];
  // 进入新目录的首帧尚未执行读取，不能把未返回的结果显示为零个任务。
  const loading =
    fetching || (!!authId && !!user && catalog?.key !== key && !catalogError);
  const groups = [...new Set(presets.map((p) => p.group))];
  useEffect(() => {
    if (tab !== 1 || !authId || !user) return;
    let alive = true;
    load(true);
    setCatalogError("");
    setError("");
    void call({ op: "ciCatalog", authId, user, folder })
      .then((views) => {
        if (!alive) return;
        setCatalog({ key, views });
        // Jenkins 改名或删除视图后，撤销失效的单视图筛选。
        setView((old) => (views.some((v) => v.name === old) ? old : ""));
      })
      .catch((e) => {
        if (alive) setCatalogError(reason(e));
      })
      .finally(() => {
        if (alive) load(false);
      });
    return () => {
      alive = false;
    };
  }, [tab, authId, user, active?.tested, folder, key, rev]);
  /** 切换或重选任务范围时重置筛选，保留最近成功的目录缓存。 */
  function switchTab(n: number) {
    setTab(n);
    common.reset();
    search("");
    setGroup("");
    setEnv("");
    setError("");
    setCatalogError("");
    setView("");
    setServer("");
    setFolder([]);
  }
  /** 只更新本机收藏，保留当前目录、筛选和视图展开状态。 */
  async function favorite(target: BuildTarget, value: boolean) {
    setError("");
    try {
      await call({ op: "ciFavorite", ...target, value });
      await sync();
    } catch (e) {
      setError(reason(e));
    }
  }
  /** 仅从预设卡片发起时传入保存的参数。 */
  function actions(t: BuildTarget, preset?: BuildPreset, canBuild = true) {
    const target = targetOf(t);
    const selected = starred.has(favoriteKey(target));
    const pending = builds.some(
      (b) =>
        b.authId === t.authId &&
        b.job.join("/") === t.job.join("/") &&
        (watching(b) || b.status === "提交中"),
    );
    return (
      <div className="line ci-actions">
        {preset ? (
          <>
            <Icon
              i={PenLine}
              label="编辑预设"
              onClick={() => edit({ target, preset, mode: "save" })}
            />
            <Icon
              i={Trash2}
              label="删除预设"
              onClick={() => setRemove(preset)}
            />
          </>
        ) : (
          (canBuild || selected) && (
            <Icon
              i={Star}
              label={selected ? "取消收藏" : "收藏任务"}
              aria-pressed={selected}
              cls={selected ? "ci-star" : ""}
              onClick={() => void favorite(target, !selected)}
            />
          )
        )}
        <Icon
          i={History}
          label="查看构建历史"
          onClick={() => edit({ target, mode: "history" })}
        />
        {canBuild ? (
          <button
            className="btn"
            disabled={pending || preset?.needsSetup}
            onClick={() => edit({ target, preset, mode: "run" })}
          >
            <Play size={13} />
            {pending ? "已提交" : "构建"}
          </button>
        ) : (
          <OpenJob target={target} />
        )}
      </div>
    );
  }
  /** 预设变更回到常用构建，提交成功则进入独立历史页并定位新记录。 */
  async function done(runId?: string) {
    await sync();
    edit(undefined);
    setRemove(undefined);
    setRename("");
    if (runId) submitted(runId);
    else switchTab(0);
  }
  /** 分组改名和预设删除均只操作本机记录。 */
  async function manage() {
    setBusy(true);
    setError("");
    try {
      if (remove) await call({ op: "ciRemove", id: remove.id });
      else await call({ op: "ciRename", group: rename, name: newName });
      await done();
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }
  /** 列表、预设和提交复用同一实例映射。 */
  function mapped(t: BuildTarget, values: Record<string, string> = {}) {
    return detectEnvironment(
      t.job,
      values,
      state.buildMappings?.find((x) => mappingKey(x) === mappingKey(t)),
    ).name;
  }
  const favoriteJobs = favorites.filter(
    (t) =>
      (!group || group === "favorites") &&
      (!server || server === t.authId) &&
      match(t.job, t.job.join("/"), mapped(t)),
  );
  const filtered = presets.filter(
    (p) =>
      (!server || server === p.authId) &&
      (!group || group === "presets" || group === "group:" + p.group) &&
      match(
        p.job,
        [p.group, p.name, ...Object.values(p.values)].join(" "),
        mapped(p, p.values),
      ),
  );
  // 搜索只匹配所在视图，避免按视图名搜索时把同一任务的其他分组也带出来。
  const visible = views
    .filter((v) => !view || view === v.name)
    .map((v) => {
      const name = v.name ?? "未分组";
      const jobs = v.jobs.filter((j) =>
        match(
          [...folder, j.name],
          name,
          mapped({
            job: [...folder, j.name],
            authId: authId ?? "",
            user: user ?? "",
          }),
        ),
      );
      return { ...v, jobs };
    })
    .filter(
      (v) =>
        v.jobs.length ||
        (!env && (v.name ?? "未分组").toLowerCase().includes(needle)),
    );
  const jobCount = new Set(visible.flatMap((v) => v.jobs.map((j) => j.name)))
    .size;
  const criteria = JSON.stringify([tab, server, env, needle, group]);
  const common = usePagination(favoriteJobs.length + filtered.length, criteria);
  const currentFavorites = common.slice(favoriteJobs);
  // 先按首次出现的分组整理预设，再与收藏共用连续页码。
  let presetOffset = favoriteJobs.length;
  const grouped = new Map<string, BuildPreset[]>();
  for (const preset of filtered) {
    const items = grouped.get(preset.group);
    if (items) items.push(preset);
    else grouped.set(preset.group, [preset]);
  }
  const presetGroups = Array.from(grouped, ([name, items]) => {
    const visible = common.slice(items, presetOffset);
    presetOffset += items.length;
    return { name, count: items.length, visible };
  });
  const empty = !instances.length;
  return (
    <div className="ci">
      <div className="between ci-top">
        <Seg
          list={["常用构建", "全部任务"]}
          v={tab}
          set={switchTab}
          hints={[
            "收藏的任务和保存的构建预设",
            "按 Jenkins 视图浏览任务，点击星标收藏",
          ]}
        />
        <div className="line">
          {instanceSelect(tab === 1 ? authId : undefined, () => {
            setFolder([]);
            setView("");
          })}
          {tab === 1 && active && (
            <Icon
              i={RefreshCw}
              loading={loading && visible.length > 0}
              disabled={loading}
              label="刷新 Jenkins 任务"
              onClick={() => reload(rev + 1)}
            />
          )}
          {tab === 0 && active && (
            <button className="btn primary" onClick={() => switchTab(1)}>
              <Star size={14} />
              添加收藏
            </button>
          )}
        </div>
      </div>
      {empty ? (
        <div className="panel ci-intro">
          <Workflow size={30} />
          <h2>先接入 Jenkins</h2>
          <p>
            在「设置 → 认证管理」验证账号后，就能收藏任务、保存预设并手动构建。
          </p>
          <button className="btn primary" onClick={services}>
            认证管理
          </button>
        </div>
      ) : (
        <>
          <div className="line ci-tools">
            {searchBox(
              tab === 0 ? "搜索任务、预设或分支" : "搜索当前目录的任务或视图",
            )}
            {tab === 1 && (
              <NativeSelect
                aria-label="Jenkins 视图"
                value={view}
                onChange={(e) => setView(e.target.value)}
              >
                <option value="">全部视图</option>
                {views.map(
                  (v) =>
                    v.name !== null && <option key={v.name}>{v.name}</option>,
                )}
              </NativeSelect>
            )}
            {tab === 0 && (
              <NativeSelect
                aria-label="场景分组"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
              >
                <option value="">全部收藏和预设</option>
                <option value="favorites">收藏任务</option>
                <option value="presets">构建预设</option>
                {!!groups.length && (
                  <optgroup label="预设分组">
                    {groups.map((g) => (
                      <option key={g} value={"group:" + g}>
                        {g}
                      </option>
                    ))}
                  </optgroup>
                )}
              </NativeSelect>
            )}
            {environmentSelect}
          </div>
          {error && !rename && !remove && <div className="warn">{error}</div>}
          {tab === 1 && catalogError && (
            <div className="warn">
              {catalogError}
              {views.length > 0 && " · 已保留上次读取结果"}
            </div>
          )}
          {tab === 0 && (
            <>
              {!favorites.length && !presets.length ? (
                <div className="ci-intro panel">
                  <Star size={28} />
                  <h2>收藏常用任务，按需保存参数</h2>
                  <p>
                    在「全部任务」点击星标即可收藏。需要复用参数时，在构建窗口点击「保存为预设」。
                  </p>
                  <button className="btn" onClick={() => switchTab(1)}>
                    浏览全部任务
                  </button>
                </div>
              ) : (
                !favoriteJobs.length &&
                !filtered.length && (
                  <Empty
                    title="没有匹配的收藏或预设"
                    reset={() => switchTab(0)}
                  />
                )
              )}
              {common.bar}
              {currentFavorites.length > 0 && (
                <details className="ci-group" open key={common.start}>
                  <summary>
                    <Star size={17} />
                    收藏任务
                    <span>{favoriteJobs.length}</span>
                  </summary>
                  <div className="panel">
                    {currentFavorites.map((t) => (
                      <div className="ci-row" key={favoriteKey(t)}>
                        <Env job={t.job} env={mapped(t)} />
                        <div className="flex">
                          <b>{t.job.at(-1)}</b>
                          <p>
                            {[service(t), ...t.job.slice(0, -1)].join(" / ")}
                          </p>
                        </div>
                        {actions(t)}
                      </div>
                    ))}
                  </div>
                </details>
              )}
              {presetGroups.map(({ name: g, count, visible: items }) => {
                if (!items.length) return null;
                return (
                  <details
                    className="ci-group"
                    open
                    key={common.start + ":" + g}
                  >
                    <summary>
                      <FolderOpen size={17} />
                      {g}
                      <span>{count}</span>
                      <Icon
                        i={PenLine}
                        label="重命名分组"
                        onClick={(e) => {
                          e.preventDefault();
                          setRename(g);
                          setName(g);
                        }}
                      />
                    </summary>
                    <div className="ci-grid">
                      {items.map((p) => {
                        const last = builds.find((b) => b.presetId === p.id);
                        return (
                          <article key={p.id} className="panel ci-card">
                            <div className="line">
                              <SlidersHorizontal size={16} />
                              <h2 className="flex">{p.name}</h2>
                              <Env job={p.job} env={mapped(p, p.values)} />
                            </div>
                            <p>
                              {service(p)} · {p.job.join(" / ")}
                            </p>
                            <div className="ci-values">
                              {Object.entries(p.values).map(([k, v]) => (
                                <div key={k}>
                                  <GitBranch size={13} />
                                  <span>{k}</span>
                                  <code>{v}</code>
                                </div>
                              ))}
                              {!Object.keys(p.values).length &&
                                (p.needsSetup
                                  ? "换机草稿 · 请编辑并保存参数"
                                  : "无构建参数")}
                            </div>
                            <div className="between ci-bottom">
                              <span>
                                {last ? (
                                  <Status value={last.status} />
                                ) : (
                                  <small>暂无本机记录</small>
                                )}
                              </span>
                              {actions(p, p)}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </details>
                );
              })}
            </>
          )}
          {tab === 1 && active && (
            <>
              <div className="between ci-caption">
                <div className="line">
                  <button
                    className="link"
                    onClick={() => {
                      setFolder([]);
                      setView("");
                    }}
                  >
                    根目录
                  </button>
                  {folder.map((v, i) => (
                    <button
                      key={i}
                      className="link"
                      onClick={() => {
                        setFolder(folder.slice(0, i + 1));
                        setView("");
                      }}
                    >
                      <ChevronRight size={13} />
                      {v}
                    </button>
                  ))}
                </div>
                {(!loading || visible.length > 0) && (
                  <small>{visible.length} 个分组 · {jobCount} 个任务</small>
                )}
              </div>
              {visible.length > 0 ? (
                <NativeViews
                  key={JSON.stringify([key, view, env, needle])}
                  storageKey={"jenkins.views." + key}
                  filtered={!!(view || env || needle)}
                  views={visible}
                  renderJob={(j) => {
                    const t = {
                      authId: active.id,
                      user: active.user,
                      job: [...folder, j.name],
                    };
                    return (
                      <div key={j.name} className="ci-row">
                        {j.folder ? (
                          <button
                            className="link"
                            onClick={() => {
                              setFolder(t.job);
                              setView("");
                              setEnv("");
                              search("");
                            }}
                          >
                            <Folder size={16} />
                            {j.name}
                            <ChevronRight size={14} />
                          </button>
                        ) : (
                          <>
                            <Env job={t.job} env={mapped(t)} />
                            <div className="flex">
                              <b>{j.name}</b>
                              <p>
                                {j.last
                                  ? "#" +
                                    j.last.number +
                                    " · " +
                                    label(j.last.time) +
                                    " · " +
                                    elapsed(j.last.duration)
                                  : "暂无构建记录"}
                              </p>
                            </div>
                            <Status
                              value={
                                j.queued
                                  ? "排队中"
                                  : (j.last?.status ?? "未构建")
                              }
                            />
                            {actions(t, undefined, j.buildable)}
                          </>
                        )}
                      </div>
                    );
                  }}
                />
              ) : (
                !catalogError &&
                !error &&
                (loading ? (
                  <PageLoading label="正在读取 Jenkins 任务" />
                ) : (
                  <Empty title="当前目录没有匹配的任务" />
                ))
              )}
            </>
          )}
        </>
      )}
      {panel && (
        <BuildEditor
          panel={panel}
          mapping={state.buildMappings?.find(
            (x) => mappingKey(x) === mappingKey(panel.target),
          )}
          groups={groups}
          service={service(panel.target) ?? "账号不可用"}
          close={() => edit(undefined)}
          done={done}
        />
      )}
      {(remove || rename) && (
        <Sheet
          center
          title={remove ? "删除预设" : "重命名分组"}
          close={() => {
            if (busy) return;
            setRemove(undefined);
            setRename("");
            setError("");
          }}
          foot={
            <button
              className={"btn " + (remove ? "danger" : "primary")}
              disabled={
                busy ||
                (!remove && (!newName.trim() || newName.trim() === rename))
              }
              onClick={() => void manage()}
            >
              {remove ? "确认删除" : "保存"}
            </button>
          }
        >
          {remove ? (
            <p>
              从「{remove.group}」移除「{remove.name}」？Jenkins
              任务和历史将保留。
            </p>
          ) : (
            <Field title="分组名称">
              <input
                aria-label="分组名称"
                maxLength={100}
                value={newName}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
          )}
          {error && <p className="danger">{error}</p>}
        </Sheet>
      )}
    </div>
  );
}

/** 本机提交历史独立查询和跟踪。不依赖任务目录或仍然有效的 Jenkins 账号。 */
export function BuildHistory({
  state,
  sync,
  focus,
}: BuildPageProps & { focus?: string }) {
  const { builds } = state;
  const {
    server,
    env,
    needle,
    match,
    service,
    instanceSelect,
    searchBox,
    environmentSelect,
  } = useBuildFilters(state);
  const [detailId, showDetail] = useState(
      focus === "failed" ? "" : (focus ?? ""),
    ),
    [stop, setStop] = useState<BuildRun>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [failedOnly, setFailedOnly] = useState(focus === "failed");
  useEffect(() => setFailedOnly(focus === "failed"), [focus]);
  const runs = builds.filter(
    (b) =>
      (!failedOnly || b.status === "失败") &&
      (!server || server === b.authId) &&
      match(
        b.job,
        [
          b.number,
          b.user,
          b.status,
          b.feedback?.description,
          b.feedback?.displayName,
        ].join(" "),
        b.environment ?? detectEnvironment(b.job, {}).name,
      ),
  );
  const criteria = JSON.stringify([server, env, needle, failedOnly]);
  const targetIndex = focus ? runs.findIndex((b) => b.id === focus) : -1;
  const history = usePagination(runs.length, criteria, targetIndex);
  useRowFocus(targetIndex >= 0 ? "ci-" + focus : undefined);
  const currentRuns = history.slice(runs);
  const detail =
    builds.find((b) => b.id === detailId) ??
    state.followedBuilds?.find((b) => b.id === detailId);
  // 同一页再次定位时更新抽屉，不能沿用上一次跟进的编号。
  useEffect(() => showDetail(focus === "failed" ? "" : (focus ?? "")), [focus]);
  // 旧记录按可见范围串行补查。刷新快照或筛选时保留本页已尝试的编号，避免失败后循环请求。
  const attempted = useRef(new Set<string>());
  const pendingFeedback = currentRuns
    .filter(
      (b) =>
        b.number &&
        !b.feedback &&
        !watching(b) &&
        b.status !== "停止跟踪" &&
        service(b),
    )
    .map((b) => b.id)
    .join(",");
  useEffect(() => {
    if (!pendingFeedback) return;
    let active = true;
    let queue = Promise.resolve();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const id = entry.target.id.slice(3);
        queue = queue.then(async () => {
          if (!active || attempted.current.has(id)) return;
          attempted.current.add(id);
          // 失败时保留本机记录，可在抽屉中手动重试。
          await call({ op: "ciRunFeedback", id }).catch(() => {});
        });
      }
    });
    for (const id of pendingFeedback.split(",")) {
      const row = document.getElementById("ci-" + id);
      if (row && !attempted.current.has(id)) observer.observe(row);
    }
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [pendingFeedback]);
  /** 只停止本机跟踪，不取消 Jenkins 上的构建。 */
  async function stopTracking() {
    if (!stop || busy) return;
    setBusy(true);
    setError("");
    try {
      await call({ op: "ciStopTracking", id: stop.id });
      await sync();
      setStop(undefined);
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ci">
      <div className="line ci-tools">
        {searchBox("搜索任务、账号、编号或回填")}
        <label>
          <input
            type="checkbox"
            checked={failedOnly}
            onChange={(e) => setFailedOnly(e.target.checked)}
          />{" "}
          只看失败
        </label>
        {instanceSelect()}
        {environmentSelect}
      </div>
      <div className="between ci-caption">
        <span>本机提交记录 · 点击记录查看构建参数和详情</span>
        <span>共 {runs.length} 条</span>
      </div>
      <div className="panel">
        {history.bar}
        {currentRuns.map((b) => (
          <div
            className={"ci-row ci-run " + (b.id === focus ? "ci-focus" : "")}
            key={b.id}
            id={"ci-" + b.id}
            onClick={(e) => {
              if (e.target instanceof Element && !e.target.closest("button"))
                showDetail(b.id);
            }}
          >
            <Env
              job={b.job}
              env={b.environment ?? detectEnvironment(b.job, {}).name}
            />
            <RunSummary
              run={b}
              service={service(b)}
              open={() => showDetail(b.id)}
            />
            <Status value={b.status} />
            {b.warning && watching(b) && (
              <button className="btn" onClick={() => setStop(b)}>
                停止跟踪
              </button>
            )}
            {service(b) && <OpenJob target={targetOf(b)} number={b.number} />}
            <ChevronRight size={16} aria-hidden="true" />
          </div>
        ))}
        {!runs.length && <Empty title="暂无匹配的本机构建" />}
      </div>
      {detail && (
        <RunDrawer
          outside={!builds.some((b) => b.id === detail.id)}
          key={detail.id}
          presets={state.buildPresets}
          run={detail}
          service={service(detail)}
          close={() => showDetail("")}
        />
      )}
      {stop && (
        <Sheet
          center
          title="停止本地跟踪"
          close={() => {
            if (busy) return;
            setStop(undefined);
            setError("");
          }}
          foot={
            <button
              className="btn danger"
              disabled={busy}
              onClick={() => void stopTracking()}
            >
              停止跟踪
            </button>
          }
        >
          <p>
            停止跟踪「{stop.job.join(" / ")}
            」？此操作不会取消远端构建。再次提交前，请先到 Jenkins 核对结果。
          </p>
          {error && <p className="danger">{error}</p>}
        </Sheet>
      )}
    </div>
  );
}
