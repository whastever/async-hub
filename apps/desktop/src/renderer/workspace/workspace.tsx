import { Loading } from "../shared/loading";
import { SearchInput } from "../shared/search-input";
import { openDemands } from "../demand/demands";
import {RemoteFilesButton} from "./remote-file";
import { DeliveryCard } from "./delivery";
import { ActionRow } from "./daily";
import { usePagination } from "../shared/pagination";
import { FlowLinks } from "../flow/flow-pages";
import { BriefContext } from "../brief/brief-context";
import { useContext } from "react";
import { useEffect, useState } from "react";
import { FolderGit2, GitBranch, Plus, RefreshCw } from "lucide-react";
import {
  label,
  belongs,
  type Reminder,
  type Repository,
  type Workspace,
  type LocalTodo,
} from "@orbit/protocol";
import { NativeSelect, Sheet, Seg } from "../shared/components";
import { SchedulePage } from "./schedule";
import { WorkRow, workView, FollowEditor } from "./desk";
import { type DevProps } from "./work-data";
import { WorkEditor, newSpace, draftOf } from "./work-editor";
import { reason } from "../connections/auth";
import "./workspace.css";
const { call } = window.hub;
/** 自然日仅按本机时区计算。 */
export function localDate(ms = Date.now()) {
  const d = new Date(ms);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}
/** 清理本地关联前列出明确影响范围。 */
export function RemoveLocal({
  repository,
  name,
  close,
  remove,
}: {
  repository?: boolean;
  name: string;
  close: () => void;
  remove: () => Promise<unknown>;
}) {
  const [error, fail] = useState("");
  return (
    <Sheet
      center
      title="确认移除"
      close={close}
      foot={
        <button
          className="btn danger"
          onClick={() => void remove().then(close, (e) => fail(reason(e)))}
        >
          确认移除
        </button>
      }
    >
      <p>
        移除本机的「{name}」和对应关联。{repository && "本仓库的 Git 模板也将移除。"}
        保留原单、会话、预设及磁盘上的所有文件。
      </p>
      {error && <p className="warn">{error}</p>}
    </Sheet>
  );
}
/** 仓库状态仅基于本地引用，不推断尚未获取的远端状态。 */
function RepoRow({
  repo,
  props,
  remove,
}: {
  repo: Repository;
  props: DevProps;
  remove?: () => void;
}) {
  const { act } = props;
  return (
    <section className="dev-repo">
      <div className="dev-row">
        <span>
          <b>
            <FolderGit2 size={15} /> {repo.name}
          </b>
          　<GitBranch size={14} /> {repo.branch} ·{" "}
          {repo.sha.slice(0, 10) || "版本未知"}
          <small>{repo.path}</small>
        </span>
        <button
          className="link"
          onClick={() => act(() => call({ op: "repoRefresh", ids: [repo.id] }))}
        >
          检查
        </button>
        {remove && (
          <button className="link" onClick={remove}>
            移除
          </button>
        )}
      </div>
      {repo.error ? (
        <p className="warn">{repo.error}。请移除失效记录并重新选取目录。</p>
      ) : (
        <>
          <p>
            {repo.upstream
              ? "上游 " +
                repo.upstream +
                " · 未推送 " +
                (repo.ahead ?? "未知") +
                " · 落后 " +
                (repo.behind ?? "未知")
              : "未配置上游，无法判断推送状态"}{" "}
            · 远端引用 {repo.fetched ? label(repo.fetched) : "时间未知"}
            {(!repo.fetched || Date.now() - repo.fetched > 86400000) &&
              "（可能过期）"}
          </p>
          <details className="dev-lines">
            <summary>
              未提交 {repo.files.length} · 子模块 {repo.submodules.length} ·
              本机检查于 {label(repo.time)}
            </summary>
            {[...repo.files, ...repo.submodules].map((file, i) => (
              <p key={i}>{file}</p>
            ))}
          </details>
        </>
      )}
      <div className="desk-actions">
        {props.gitTemplate && (
          <button className="btn" onClick={() => props.gitTemplate?.(repo.id)}>
            Git 模板
          </button>
        )}
        {(["WebStorm", "终端", "目录"] as const).map((app) => (
          <button
            key={app}
            className="btn"
            onClick={() =>
              act(() => call({ op: "repoOpen", id: repo.id, app }))
            }
          >
            打开{app}
          </button>
        ))}
      </div>
    </section>
  );
}
/** 同一需求下统一核对漏提、未推送与子模块差异。 */
function RepoList({
  props,
  ids,
  removable = false,
}: {
  props: DevProps;
  ids: string[];
  removable?: boolean;
}) {
  const { data, act } = props;
  const [remove, mark] = useState<Repository>(),
    [loading, busy] = useState(false);
  const repos = data.repos.filter((x) => ids.includes(x.id));
  const risk = repos.filter(
    (r) =>
      r.error ||
      r.files.length ||
      r.ahead ||
      !r.upstream ||
      r.submodules.some((s) => s.endsWith("差异")),
  );
  return (
    <section className="dev-card">
      <div className="dev-row">
        <span>
          <b>仓库与提交检查</b>
          <small>{repos.length} 个仓库 · 默认不拉取远端</small>
        </span>
        <button
          className="btn"
          disabled={!repos.length || loading}
          onClick={() =>
            act(async () => {
              busy(true);
              try {
                await call({ op: "repoRefresh", ids: repos.map((x) => x.id) });
              } finally {
                busy(false);
              }
            })
          }
        >
          {loading ? <Loading /> : <RefreshCw size={14} />}
          检查关联仓库
        </button>
      </div>
      {ids.length !== repos.length && (
        <p className="warn">部分已关联目录失效</p>
      )}
      {!!risk.length && (
        <p className="warn">需核对 {risk.map((x) => x.name).join("、")}</p>
      )}
      {repos.map((repo) => (
        <RepoRow
          props={props}
          repo={repo}
          key={repo.id}
          remove={removable ? () => mark(repo) : undefined}
        />
      ))}
      {!repos.length && (
        <p className="note">
          尚无关联仓库。可在多仓库页选取目录，再编辑需求勾选关联。
        </p>
      )}
      {remove && (
        <RemoveLocal
          repository
          name={remove.name}
          close={() => mark(undefined)}
          remove={() => call({ op: "repoRemove", id: remove.id })}
        />
      )}
    </section>
  );
}
/** 只扫描原生选择器明确授权的目录。 */
export function ReposPage(props: DevProps) {
  const { data, act, target } = props;
  const [group, select] = useState(""),
    [q, find] = useState(""),
    [busy, load] = useState(false);
  const x = data.spaces.find((x) => x.id === group);
  const rows = data.repos.filter(
    (r) =>
      (!target || target === r.id) &&
      (!x || x.roots.includes(r.id)) &&
      [r.name, r.branch, r.path]
        .join(" ")
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  return (
    <div className="dev-page">
      <div className="desk-actions">
        <SearchInput
          aria-label="搜索仓库"
          value={q}
          placeholder="仓库或分支"
          onChange={(e) => find(e.target.value)}
        />
        <NativeSelect
          aria-label="所属需求"
          value={group}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">所有需求</option>
          {data.spaces.map((x) => (
            <option key={x.id} value={x.id}>
              {x.number} · {x.name}
            </option>
          ))}
        </NativeSelect>
        {target && (
          <button className="link" onClick={() => props.go(9)}>
            查看全部
          </button>
        )}
        <button
          className="btn primary"
          disabled={busy}
          onClick={() =>
            act(async () => {
              load(true);
              try {
                await call({ op: "repoSelect" });
              } finally {
                load(false);
              }
            })
          }
        >
          {busy ? <Loading /> : <Plus size={14} />}
          {busy ? "检查中…" : "选择目录"}
        </button>
      </div>
      <RepoList ids={rows.map((r) => r.id)} props={props} removable />
    </div>
  );
}
export type WorkFilter = { id: string; q: string; docs: string };
/** 需求作为关联视图，任何单一来源不可用都不隐藏其余材料。 */
export function WorkspacePage({
  props,
  filter,
  setFilter,
}: {
  props: DevProps;
  filter: WorkFilter;
  setFilter: (x: WorkFilter) => void;
}) {
  const { data, go, act, state, follow } = props;
  const { id, q, docs } = filter;
  const brief = useContext(BriefContext);
  const [editing, edit] = useState<Workspace>(),
    [remove, mark] = useState(false),
    [loading, busy] = useState(false),
    [error, fail] = useState("");
  const spaces = data.spaces.filter((x) =>
    [x.number, x.name, x.product, x.owner, x.status]
      .join(" ")
      .toLowerCase()
      .includes(q.toLowerCase()),
  );
  const x = spaces.find((t) => t.id === id) ?? spaces[0],
    info = x && data.stories[x.id];
  const members = (state.checklist ?? []).filter((item) =>
    x?.members.includes(item.identity),
  );
  const bugs = members.filter((x) => x.s);
  const runs = [...state.builds, ...(state.followedBuilds ?? [])].filter(
    (b) => x && belongs(x, b),
  );
  const presets = state.buildPresets.filter((p) => x?.presets.includes(p.id));
  const threads = data.threads.filter((t) => x?.threads.includes(t.id));
  const links =
    x?.links
      .filter((l) =>
        (l.title + l.kind + l.url).toLowerCase().includes(docs.toLowerCase()),
      )
      .sort((a, b) => Number(b.pinned) - Number(a.pinned)) ?? [];
  const auth = state.auths.find((a) => a.id === x?.authId);
  /** 每次手工同步独立保留失败提示与上次成功时间。 */
  async function sync() {
    busy(true);
    fail("");
    try {
      await call({ op: "workSync", id: x.id });
    } catch (e) {
      fail(reason(e));
    } finally {
      busy(false);
    }
  }
  return (
    <div className="dev-page">
      <div className="desk-actions">
        <SearchInput
          aria-label="筛选需求"
          value={q}
          onChange={(e) => setFilter({ ...filter, q: e.target.value })}
          placeholder="需求编号、名称、负责人"
        />
        <NativeSelect
          aria-label="当前需求"
          value={x?.id ?? ""}
          onChange={(e) => {
            setFilter({ ...filter, id: e.target.value, docs: "" });
            fail("");
          }}
        >
          {!spaces.length && <option value="">暂无匹配需求</option>}
          {spaces.map((s) => (
            <option key={s.id} value={s.id}>
              {s.number} · {s.name} / {s.product} ·{" "}
              {state.auths.find((a) => a.id === s.authId)?.name || "本机"}
            </option>
          ))}
        </NativeSelect>
        <button
          className="btn"
          onClick={() => openDemands({ goal: x?.name, space: x?.id })}
        >
          需求画布
        </button>
        <button className="btn primary" onClick={() => edit(newSpace())}>
          <Plus size={14} />
          新建需求
        </button>
      </div>
      {x ? (
        <>
          <section className="dev-card">
            <div className="dev-row">
              <span>
                <h2>
                  {x.number}　{x.name}
                </h2>
                <small>
                  {x.status} · {x.owner || "负责人待定"} · 计划{" "}
                  {x.due || "未设置"} · 本机更新 {label(x.updated)}
                </small>
              </span>
              <button
                className="btn"
                onClick={() => brief({ kind: "需求进度", space: x.id })}
              >
                生成进度摘要
              </button>
              <button className="btn" onClick={() => edit(draftOf(x))}>
                编辑与关联
              </button>
              <button className="link" onClick={() => mark(true)}>
                移除
              </button>
            </div>
            <div className="dev-stats">
              <button
                onClick={() =>
                  document.getElementById("dev-issues")?.scrollIntoView()
                }
              >
                <b>
                  {
                    members.filter((t) => !t.s && t.reviewRequested && !t.draft)
                      .length
                  }
                </b>
                待审核
              </button>
              <button
                onClick={() =>
                  document.getElementById("dev-issues")?.scrollIntoView()
                }
              >
                <b>{bugs.filter((t) => t.status === "激活").length}</b>激活 Bug
              </button>
              <button
                onClick={() =>
                  document.getElementById("dev-issues")?.scrollIntoView()
                }
              >
                <b>
                  {
                    bugs.filter((t) => t.status === "已解决" && t.assigned)
                      .length
                  }
                </b>
                待我验证
              </button>
              <button
                onClick={() =>
                  document.getElementById("dev-builds")?.scrollIntoView()
                }
              >
                <b>{runs.filter((t) => t.status === "失败").length}</b>失败构建
              </button>
            </div>
            <p className="note">
              仅统计本机已关联且可见的记录，不能据此判定验收通过。
            </p>
          </section>
          <section className="dev-card">
            <div className="dev-row">
              <span>
                <b>
                  禅道 · {auth?.name || "未关联"} · 产品 {x.product}
                </b>
                <small>
                  {info
                    ? "最后成功 " +
                      label(info.time) +
                      " · " +
                      info.name +
                      " · " +
                      info.owner +
                      " · " +
                      info.status +
                      " / " +
                      info.stage
                    : "未同步"}
                </small>
              </span>
              {auth && (
                <>
                  <button
                    className="link"
                    onClick={() =>
                      act(() => call({ op: "workOpen", id: x.id }))
                    }
                  >
                    禅道原单
                  </button>
                  <button className="btn" disabled={loading} onClick={sync}>
                    {loading ? <Loading>同步中…</Loading> : "同步需求与任务"}
                  </button>
                </>
              )}
            </div>
            {error && <p className="warn">{error} · 原有数据保留</p>}
            {info?.errors.map((e, i) => (
              <p key={i} className="warn">
                {e}
              </p>
            ))}
            {info?.tasks.map((t) => (
              <button
                className="dev-row dev-click"
                key={t.id}
                onClick={() =>
                  act(() => call({ op: "workOpen", id: x.id, task: t.id }))
                }
              >
                <span>
                  #{t.id} {t.name}
                  <small>
                    {t.owner} · {t.account === auth?.user ? "本人负责 · " : ""}
                    {t.status} · {t.due || "无截止日期"}
                    {t.due &&
                    t.due < localDate() &&
                    !["done", "closed", "cancel"].includes(t.status)
                      ? " · 已逾期"
                      : ""}
                  </small>
                </span>
                {t.hours === undefined ? "工时未知" : t.hours + " 小时"}
              </button>
            ))}
            {!info?.tasks.length && (
              <p className="note">暂无已核实的任务与工时</p>
            )}
          </section>
          <DeliveryCard key={x.id} space={x.id} dev={props} />
          <FlowLinks state={state} go={go} space={x.id} />
          <section className="dev-card" id="dev-issues">
            <h3>MR 与 Bug · {members.length}</h3>
            {members.map((t) => (
              <div key={t.identity}>
                <small>
                  {t.account} · 最近同步{" "}
                  {label(state.tasks.find((v) => v.id === t.task)?.last) ||
                    "未知"}
                </small>
                <WorkRow
                  state={state}
                  x={t}
                  now={Date.now()}
                  act={act}
                  edit={() => follow(t.identity)}
                />
              </div>
            ))}
            {members.length !== x.members.length && (
              <p className="warn">
                有 {x.members.length - members.length}{" "}
                条已关联记录不在当前范围，状态待核实。
              </p>
            )}
            {!bugs.some(
              (b) =>
                b.productId === x.product &&
                state.conns.find(
                  (c) =>
                    c.id === state.tasks.find((t) => t.id === b.task)?.conn,
                )?.authId === x.authId,
            ) && <p className="note">缺少同服务、同产品的 Bug 数据。</p>}
          </section>
          <RepoList props={props} ids={x.roots} />
          <section id="dev-builds" className="dev-card">
            <h3>Jenkins · 预设与构建</h3>
            {presets.map((p) => (
              <button
                className="dev-row dev-click"
                key={p.id}
                onClick={() => go(5, undefined, p.id)}
              >
                <span>
                  {p.group} / {p.name}
                  <small>
                    {state.auths.find((a) => a.id === p.authId)?.name ||
                      "服务不可用"}{" "}
                    · {p.job.join("/")}
                  </small>
                </span>
                核对参数
              </button>
            ))}
            {runs.map((t) => (
              <button
                className="dev-row dev-click"
                key={t.id}
                onClick={() => go(6, undefined, t.id)}
              >
                <span>
                  {t.job.join("/")} #{t.number ?? "未知"}
                  <small>
                    {state.auths.find((a) => a.id === t.authId)?.name ||
                      "服务不可用"}{" "}
                    · 本机提交 {label(t.time)} ·{" "}
                    {t.warning || t.environment || "环境未知"}
                  </small>
                </span>
                {t.status}
              </button>
            ))}
            {(!runs.length ||
              x.runs.some((id) => !runs.some((r) => r.id === id)) ||
              presets.length !== x.presets.length) && (
              <p className="note">
                部分构建或预设尚未关联、已移除或超出最近 100 次本机记录。
              </p>
            )}
          </section>
          <section className="dev-card">
            <div className="dev-row">
              <span>
                <b>项目资料与对话</b>
                <small>本机整理 · {label(x.updated)}</small>
              </span>
              <SearchInput
                aria-label="查找资料"
                placeholder="分类、标题或地址"
                value={docs}
                onChange={(e) => setFilter({ ...filter, docs: e.target.value })}
              />
            </div>
            <RemoteFilesButton id={x.id} key={x.id+":"+x.updated}/>
            {links.map((d) => (
              <button
                className="dev-row dev-click"
                key={d.id}
                onClick={() =>
                  act(() => call({ op: "workOpen", id: x.id, link: d.id }))
                }
              >
                <span>
                  {d.pinned ? "已固定 · " : ""}
                  {d.kind} · {d.title}
                  <small>{d.url}</small>
                </span>
                打开
              </button>
            ))}
            {threads
              .filter((t) => t.title.includes(docs))
              .map((t) => (
                <button
                  className="dev-row dev-click"
                  key={t.id}
                  onClick={() => go(3, undefined, t.id)}
                >
                  <span>
                    对话 · {t.title}
                    <small>{label(t.updated)}</small>
                  </span>
                  查看
                </button>
              ))}
            {threads.length !== x.threads.length && (
              <p className="note">部分会话已不可见</p>
            )}
            {!links.length && !threads.length && (
              <p className="note">
                没有匹配的资料，可编辑需求添加链接或勾选对话。
              </p>
            )}
          </section>
          {remove && (
            <RemoveLocal
              name={x.name}
              close={() => mark(false)}
              remove={() => call({ op: "workRemove", id: x.id })}
            />
          )}
        </>
      ) : (
        <section className="dev-card">
          <h2>{data.spaces.length ? "没有匹配的需求" : "从需求编号开始"}</h2>
          <p>可以先建本机需求，再关联仓库、MR、Bug、构建和资料。</p>
        </section>
      )}
      {editing && (
        <WorkEditor
          initial={editing}
          props={props}
          close={() => edit(undefined)}
          done={(id) => {
            edit(undefined);
            fail("");
            setFilter({ id, q: "", docs: "" });
          }}
        />
      )}
    </div>
  );
}
/** 到期记录独立于当前筛选，旧版遗漏或已移出清单的事项也能核对。 */
function ReminderHistory({ props }: { props: DevProps }) {
  const [open, show] = useState(false),
    [rows, set] = useState<Reminder[]>([]),
    [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    void call({ op: "reminderIndex" }).then(
      (data) => {
        if (active) {
          set(data);
          fail("");
        }
      },
      (e) => {
        if (active) fail(reason(e));
      },
    );
    return () => {
      active = false;
    };
  }, [props.state, open]);
  const count = rows.filter((x) => x.legacy && !x.reviewed).length;
  return (
    <>
      <button className="btn" onClick={() => show(true)}>
        提醒记录{count > 0 ? " · 待核对 " + count : ""}
      </button>
      {open && (
        <Sheet title="提醒记录" close={() => show(false)}>
          <p>
            最近 100
            次预约及全部待核对项。核对旧版记录不会补发通知。需要再次提醒时请重新设置时间。
          </p>
          {error && <p className="warn">{error}</p>}
          {!rows.length && !error && <p>尚未预约提醒</p>}
          {rows.map((r) => (
            <section className="dev-card" key={r.id}>
              <div className="between">
                <b>{r.label}</b>
                <span>{r.phase}</span>
              </div>
              <p>
                预约 {label(r.until)} · {r.reason}
              </p>
              {r.events.map((e, i) => (
                <p className="note" key={i}>
                  {label(e.at)} · {e.message}
                </p>
              ))}
              {r.legacy &&
                (r.reviewed ? (
                  <span>已人工核对</span>
                ) : (
                  <button
                    className="btn"
                    onClick={() =>
                      props.act(() => call({ op: "reminderReview", id: r.id }))
                    }
                  >
                    标记已核对
                  </button>
                ))}
            </section>
          ))}
        </Sheet>
      )}
    </>
  );
}
/** 责任和时间筛选不改变任何服务端状态或消息已读标志。 */
export function TodosPage(props: DevProps) {
  const [view, setView] = useState(0);
  useEffect(() => { setView(0); }, [props.target]);
  return (
    <div className="dev-page">
      <div className="desk-actions">
        <Seg list={["待办清单", "个人周排期", "项目看板"]} v={view} set={setView} />
      </div>
      {view ? <SchedulePage dev={props} board={view === 2} /> : <TodoList {...props} />}
    </div>
  );
}
/** 原待办列表保留责任、日期筛选和跟进入口，切换排期时不重建任务状态。 */
function TodoList(props: DevProps) {
  const { state, data, go, act, follow } = props;
  const [rel, category] = useState(
      props.target === "@bugs"
        ? "今日 Bug"
        : props.target?.startsWith("@queue:")
          ? props.target.slice(7)
          : props.target === "@review"
            ? "待我审核"
            : "全部",
    ),
    [group, select] = useState(""),
    [repo, project] = useState(
      props.target?.startsWith("@") ? "" : props.target || "",
    ),
    [after, date] = useState(props.target === "@bugs" ? localDate() : ""),
    [edit, set] = useState<LocalTodo>();
  const now = Date.now(),
    space = data.spaces.find((x) => x.id === group);
  const builds = [...state.builds, ...(state.followedBuilds ?? [])];
  const rows = workView(state.checklist ?? [], 0, now);
  const names = [...new Set([...rows, ...data.todos].map((x) => x.repo))];
  const choices = [
    "全部",
    "轮到我",
    "等别人",
    "编排",
    "待我审核",
    "今日 Bug",
    "指派给我",
    "待验证",
    "失败待跟进",
    "稍后处理",
    "已跟进",
  ];
  /** 已跟进与等待状态仅在独立分类展示，新事件会使旧跟进状态失效。 */
  function match(x: (typeof rows)[number] | LocalTodo) {
    if (repo && x.repo !== repo) return false;
    const local = "time" in x;
    if (
      after &&
      (local ? x.time : (x.reviewSince ?? x.discovered ?? 0)) <
        new Date(after + "T00:00:00").getTime()
    )
      return false;
    if (
      space &&
      (local
        ? x.s === 3
          ? !builds.some((b) => b.id === x.key && belongs(space, b))
          : x.space !== space.id
        : !space.members.includes(x.identity))
    )
      return false;
    if (x.follow?.status === "已跟进") return rel === "已跟进";
    if (x.follow?.status === "等待他人") return false;
    if ((x.follow?.until ?? 0) > now) return false;
    if (rel === "今日 Bug") return !local && x.s === 1;
    if (rel === "失败待跟进") return x.s === 3 && x.status !== "提交未确认";
    if (rel === "待我审核") return !local && !x.draft && !!x.reviewRequested;
    if (rel === "指派给我")
      return local ? x.s === 1 && x.account === x.who : !!x.assigned;
    return (
      rel === "待验证" &&
      x.s === 1 &&
      x.status === "已解决" &&
      !local &&
      x.assigned
    );
  }
  const items = rows.filter(match),
    others = data.todos.filter(match);
  const unified = ["全部", "轮到我", "等别人", "稍后处理", "编排"].includes(
    rel,
  );
  const actions = data.actions.filter((x) => {
    if (
      !unified ||
      (rel !== "全部" &&
        (rel === "编排" ? x.category !== "编排" : x.queue !== rel))
    )
      return false;
    if (repo && x.repo !== repo) return false;
    if (after && (x.time ?? 0) < new Date(after + "T00:00:00").getTime())
      return false;
    if (!space) return true;
    if (x.category === "构建")
      return builds.some((b) => b.id === x.source.id && belongs(space, b));
    if (x.category === "禅道任务")
      return data.todos.some(
        (t) => t.space === space.id && t.identity === x.id,
      );
    return x.space === space.id || space.members.includes(x.id);
  });
  const count = unified ? actions.length : items.length + others.length;
  const pages = usePagination(count, JSON.stringify([rel, group, repo, after]));
  return (
    <div className="dev-page">
      <div className="desk-actions">
        <ReminderHistory props={props} />
        <NativeSelect
          aria-label="责任筛选"
          value={rel}
          onChange={(e) => category(e.target.value)}
        >
          {choices.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="需求筛选"
          value={group}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">所有需求</option>
          {data.spaces.map((x) => (
            <option key={x.id} value={x.id}>
              {x.number} · {x.name}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="仓库或项目"
          value={repo}
          onChange={(e) => project(e.target.value)}
        >
          <option value="">全部项目与仓库</option>
          {names.map((x) => (
            <option key={x}>{x}</option>
          ))}
        </NativeSelect>
        <label>
          起始日{" "}
          <input
            type="date"
            value={after}
            onChange={(e) => date(e.target.value)}
          />
        </label>
      </div>
      <section className="dev-card">
        <h3>
          {rel} · {count}
        </h3>
        <p className="note">
          按本机首次发现、审核分配、任务同步或构建时间筛选。跟进状态与已读分开记录。
        </p>
        {unified &&
          pages.slice(actions).map((x) => {
            const local = data.todos.find(
              (t) =>
                t.identity === x.id &&
                (!group || t.s === 3 || t.space === group),
            );
            return (
              <ActionRow key={x.id} row={x} dev={props}>
                {local && (
                  <>
                    <button
                      className="link"
                      onClick={() =>
                        local.s === 3
                          ? go(6, undefined, local.key)
                          : act(() =>
                              call({
                                op: "workOpen",
                                id: local.space!,
                                task: local.key,
                              }),
                            )
                      }
                    >
                      {local.s === 3 ? "构建详情" : "任务原单"}
                    </button>
                    <button className="link" onClick={() => set(local)}>
                      跟进
                    </button>
                  </>
                )}
                {x.source.kind === "原单" && (
                  <button className="link" onClick={() => follow(x.id)}>
                    跟进
                  </button>
                )}
              </ActionRow>
            );
          })}
        {!unified &&
          pages.slice(others).map((t) => (
            <div key={t.identity} className="dev-row">
              <span>
                <b>
                  {t.code} {t.title} · {t.repo}
                </b>
                <small>
                  {t.account} · {t.who} · {t.status} · {label(t.time)}{" "}
                  {t.due && t.due < localDate() ? "已逾期" : t.due}{" "}
                  {t.follow?.status}{" "}
                  {t.follow?.until ? " · 提醒 " + label(t.follow.until) : ""}
                </small>
              </span>
              <button
                className="link"
                onClick={() =>
                  t.s === 3
                    ? go(6, undefined, t.key)
                    : act(() =>
                        call({ op: "workOpen", id: t.space!, task: t.key }),
                      )
                }
              >
                {t.s === 3 ? "构建详情" : "任务原单"}
              </button>
              <button className="link" onClick={() => set(t)}>
                跟进
              </button>
            </div>
          ))}
        {!unified &&
          pages
            .slice(items, others.length)
            .map((x) => (
              <WorkRow
                key={x.identity}
                x={x}
                state={state}
                act={act}
                edit={() => follow(x.identity)}
                now={now}
              />
            ))}
        {!count && <p>没有符合当前筛选的待办</p>}
        {pages.bar}
        {edit && <FollowEditor row={edit} close={() => set(undefined)} />}
      </section>
    </div>
  );
}
