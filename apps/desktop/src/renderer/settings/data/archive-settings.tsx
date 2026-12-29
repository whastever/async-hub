import { Fragment, useEffect, useState } from "react";
import { ChatImpact } from "../../data/conversation-storage";
import {
  archiveGroups,
  archiveDescription,
  archiveSources,
  type ArchiveOrder,
} from "./archive-order";
import type {
  ChatProject,
  ChatThread,
  ChatReplies,
} from "@orbit/protocol";
import { NativeSelect, Option } from "../../shared/components";
import { PageLoading } from "../../shared/loading";

const { call } = window.hub;

/** 无归档时间的旧记录按最后更新时间筛选，两个入口保持一致。 */
export function matchesArchive(
  t: ChatThread,
  scope: string,
  days: number,
  now: number,
) {
  return (
    (!scope || (t.projectId ?? "none") === scope) &&
    (!days || (t.archivedAt ?? t.updated) >= now - days * 86400000)
  );
}

/** 侧栏和设置共用项目与相对时间范围。 */
export function ArchiveFilters({
  projects,
  scope,
  filterProject,
  days,
  filterTime,
}: {
  projects: ChatProject[];
  scope: string;
  filterProject: (id: string) => void;
  days: number;
  filterTime: (days: number) => void;
}) {
  return (
    <div className="archive-filters">
      <NativeSelect
        aria-label="归档项目筛选"
        value={scope}
        onChange={(e) => filterProject(e.target.value)}
      >
        <option value="">全部项目</option>
        <option value="none">独立对话</option>
        {projects.map((p) => (
          <option value={p.id} key={p.id}>
            {p.name}
          </option>
        ))}
      </NativeSelect>
      <NativeSelect
        aria-label="归档时间筛选"
        value={days}
        onChange={(e) => filterTime(Number(e.target.value))}
      >
        <option value={0}>全部归档时间</option>
        {[7, 30, 90, 365].map((n) => (
          <option key={n} value={n}>
            最近 {n} 天
          </option>
        ))}
      </NativeSelect>
      <small>旧记录按最后更新筛选，归档不释放空间。</small>
    </div>
  );
}

type Props = {
  services: { now: number };
  openArchive: () => void;
  openChat: (id: string) => void;
};
/** 设置只读取聊天索引，查看正文返回归档页，恢复沿用原会话命令，原权限不会自动恢复。 */
export function ArchiveSettings({
  services: { now },
  openArchive,
  openChat,
}: Props) {
  const [list, set] = useState<ChatReplies["chatList"]>(),
    [error, fail] = useState(""),
    [rev, refresh] = useState(0);
  const [filters, setFilters] = useState({
    scope: "",
    days: 0,
    query: "",
    order: "archived" as ArchiveOrder,
    grouped: false,
    source: "全部来源",
    kind: "全部内容",
    task: "",
  });
  const { scope, days, query, order, grouped, source, kind, task } = filters;
  const [folders, setFolders] = useState<ChatReplies["chatFolders"]>();
  const [selected, mark] = useState<string[]>([]),
    [target, ask] = useState<ChatThread[]>();
  const [busy, wait] = useState(""),
    [limit, more] = useState(40),
    [notice, say] = useState("");
  useEffect(() => {
    let live = true;
    void call({ op: "chatFolders" }).then(
      (v) => {
        if (live) setFolders(v);
      },
      () => {
        if (live) setFolders(undefined);
      },
    );
    void call({ op: "chatList" }).then(
      (v) => {
        if (live) {
          set(v);
          fail("");
        }
      },
      () => {
        if (live) fail("归档列表读取失败");
      },
    );
    return () => {
      live = false;
    };
  }, [rev]);
  /** 切换范围时同步清空选择，避免新结果短暂沿用旧范围的删除权限。 */
  function changeFilters(update: Partial<typeof filters>) {
    setFilters((current) => ({ ...current, ...update }));
    more(40);
    mark([]);
    ask(undefined);
  }
  /** 恢复只改变原会话归档状态，不复制数据，也不触发模型请求。 */
  async function restore(t: ChatThread) {
    wait(t.id);
    say("");
    try {
      await call({ op: "chatUpdate", id: t.id, data: { archived: false } });
      say("已恢复到对话列表");
      refresh((n) => n + 1);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait("");
    }
  }
  const filtered = archiveSources(list?.threads ?? [], source, kind, task);
  const rows =
    list &&
    filtered.rows.filter(
      (t) =>
        matchesArchive(t, scope, days, now) &&
        t.title.toLowerCase().includes(query.trim().toLowerCase()),
    );
  const groups = archiveGroups(
    rows ?? [],
    list?.projects ?? [],
    order,
    grouped,
    limit,
    document.documentElement.lang,
  );
  return (
    <>
      <div className="pref-toolbar">
        <input
          type="search"
          className="input"
          aria-label="搜索归档标题"
          placeholder="搜索归档标题"
          value={query}
          onChange={(e) => changeFilters({ query: e.target.value })}
        />
        <button className="btn" onClick={openArchive}>
          前往归档列表
        </button>
      </div>
      <ArchiveFilters
        projects={list?.projects ?? []}
        scope={scope}
        days={days}
        filterProject={(scope) => changeFilters({ scope })}
        filterTime={(days) => changeFilters({ days })}
      />
      <div className="pref-toolbar">
        <NativeSelect
          aria-label="归档来源"
          value={source}
          onChange={(e) => changeFilters({ source: e.target.value, task: "" })}
        >
          <option>全部来源</option>
          <option>仅本机</option>
          {!!filtered.sources.size && <option>仅导入</option>}
          {[...filtered.sources].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
          {source.startsWith("archive:") && !filtered.sources.has(source) && (
            <option value={source}>该来源已无归档</option>
          )}
        </NativeSelect>
        <NativeSelect
          aria-label="归档内容"
          value={kind}
          onChange={(e) => changeFilters({ kind: e.target.value, task: "" })}
        >
          <option>全部内容</option>
          <option>聊天</option>
          <option>定时任务</option>
        </NativeSelect>
        {kind === "定时任务" && (task || filtered.tasks.size > 0) && (
          <NativeSelect
            aria-label="归档定时任务"
            value={task}
            onChange={(e) => changeFilters({ task: e.target.value })}
          >
            <option value="">全部定时任务</option>
            {[...filtered.tasks].map(([key, count]) => (
              <option key={key} value={key}>
                任务 {key.slice(0, 8)} · {count} 条
              </option>
            ))}
            {task && !filtered.tasks.has(task) && (
              <option value={task}>任务已无归档</option>
            )}
          </NativeSelect>
        )}
        <NativeSelect
          aria-label="归档分组"
          value={grouped ? "project" : "none"}
          onChange={(e) =>
            changeFilters({ grouped: e.target.value === "project" })
          }
        >
          <option value="none">不分组</option>
          <option value="project">按项目分组</option>
        </NativeSelect>
        <NativeSelect
          aria-label="归档排序"
          value={order}
          onChange={(e) =>
            changeFilters({ order: e.target.value as ArchiveOrder })
          }
        >
          <option value="archived">按归档时间排序</option>
          <option value="created">按创建时间排序</option>
          <option value="updated">按更新时间排序</option>
          <option value="title">按字母排序</option>
        </NativeSelect>
      </div>
      <p className="preference-hint">
        {filtered.sources.get(source) ??
          (source.startsWith("archive:") ? "来源无记录" : source)}{" "}
        ·
        仅本机排除导入历史。定时任务只按导入记录中的明确关联归类，短编号只用于本机区分。未关联会话的检查任务不计入。
      </p>
      {list && rows && rows.length > 0 && (
        <div className="preference-actions">
          <button
            className="link"
            onClick={() =>
              mark(
                rows.every((t) => selected.includes(t.id))
                  ? []
                  : rows.map((t) => t.id),
              )
            }
          >
            {rows.every((t) => selected.includes(t.id))
              ? "取消全选"
              : "全选筛选结果"}
          </button>
          <button
            className="btn preference-danger"
            disabled={!selected.some((id) => rows.some((t) => t.id === id))}
            onClick={() => ask(rows.filter((t) => selected.includes(t.id)))}
          >
            批量删除本机归档
          </button>
        </div>
      )}
      {list && target && (
        <ChatImpact
          list={list}
          title={
            target.length === 1 ? "永久删除归档聊天？" : "批量删除本机归档？"
          }
          items={target}
          close={() => ask(undefined)}
          done={(message) => {
            say(message);
            mark([]);
            refresh((n) => n + 1);
          }}
        />
      )}
      {order === "created" && rows?.some((t) => t.createdAt == null) && (
        <small>旧记录缺少创建时间，排在组内最后。</small>
      )}
      {error ? (
        <p className="danger" role="alert">
          {error}{" "}
          <button className="link" onClick={() => refresh((n) => n + 1)}>
            重试
          </button>
        </p>
      ) : !rows ? (
        <PageLoading variant="section" label="正在读取归档" />
      ) : (
        <p className="note" role="status">
          {notice && notice + " · "}
          {rows.length ? "共 " + rows.length + " 条" : "没有匹配的归档聊天"}
        </p>
      )}
      {groups.map(({ key, name, count, items }) => (
        <Fragment key={key}>
          {grouped && (
            <h3>
              {name} · {count}
            </h3>
          )}
          {items.map((t) => (
            <Option
              key={t.id}
              title={t.title}
              hint={
                archiveDescription(t, list?.projects ?? [], folders) +
                " · " +
                (order !== "updated" && t.archivedAt
                  ? "归档于 "
                  : "最后更新 ") +
                new Date(
                  order === "updated" ? t.updated : (t.archivedAt ?? t.updated),
                ).toLocaleString("zh-CN") +
                (order === "created"
                  ? " · " +
                    (t.createdAt == null
                      ? "创建时间未知"
                      : "创建于 " + new Date(t.createdAt).toLocaleString())
                  : "")
              }
            >
              <input
                type="checkbox"
                aria-label={"选择归档 " + t.title}
                checked={selected.includes(t.id)}
                onChange={(e) =>
                  mark(
                    e.target.checked
                      ? [...selected, t.id]
                      : selected.filter((id) => id !== t.id),
                  )
                }
              />
              <button
                className="link"
                disabled={!!busy}
                onClick={() => openChat(t.id)}
              >
                查看
              </button>
              <button
                className="btn"
                disabled={!!busy}
                onClick={() => void restore(t)}
              >
                恢复对话
              </button>
              <button
                className="link danger"
                disabled={!!busy}
                onClick={() => ask([t])}
              >
                永久删除
              </button>
            </Option>
          ))}
        </Fragment>
      ))}
      {rows && rows.length > limit && (
        <button className="link" onClick={() => more(limit + 40)}>
          显示更多
        </button>
      )}
    </>
  );
}
