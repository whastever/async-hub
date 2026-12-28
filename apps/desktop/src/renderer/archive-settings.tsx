import { useEffect, useState } from "react";
import type { ChatProject, ChatThread, ChatReplies } from "../../../../packages/protocol/src";
import { NativeSelect, Option } from "./components";
import { PageLoading } from "./loading";

const { call } = window.hub;

/** 无归档时间的旧记录按最后更新时间筛选，两个入口保持一致。 */
export function matchesArchive(t: ChatThread, scope: string, days: number, now: number) {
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

type Props = { services: { now: number }; openArchive: () => void; openChat: (id: string) => void };
/** 设置只读取聊天索引，查看正文返回归档页，恢复沿用原会话命令，原权限不会自动恢复。 */
export function ArchiveSettings({ services: { now }, openArchive, openChat }: Props) {
  const [list, set] = useState<ChatReplies["chatList"]>(),
    [error, fail] = useState(""),
    [rev, refresh] = useState(0);
  const [scope, filterProject] = useState(""),
    [days, filterTime] = useState(0),
    [query, search] = useState("");
  const [busy, wait] = useState(""),
    [limit, more] = useState(40),
    [notice, say] = useState("");
  useEffect(() => {
    let live = true;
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
  useEffect(() => {
    more(40);
  }, [scope, days, query]);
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
  const rows = list?.threads
    .filter(
      (t) =>
        t.archived &&
        matchesArchive(t, scope, days, now) &&
        t.title.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort((a, b) => (b.archivedAt ?? b.updated) - (a.archivedAt ?? a.updated));
  return (
    <>
      <div className="pref-toolbar">
        <input
          type="search"
          className="input"
          aria-label="搜索归档标题"
          placeholder="搜索归档标题"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <button className="btn" onClick={openArchive}>
          前往归档列表
        </button>
      </div>
      <ArchiveFilters
        projects={list?.projects ?? []}
        {...{ scope, filterProject, days, filterTime }}
      />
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
      {rows?.slice(0, limit).map((t) => (
        <Option
          key={t.id}
          title={t.title}
          hint={
            (list?.projects.find((p) => p.id === t.projectId)?.name ?? "独立对话") +
            " · " +
            (t.archivedAt ? "归档于 " : "最后更新 ") +
            new Date(t.archivedAt ?? t.updated).toLocaleString("zh-CN")
          }
        >
          <button className="link" disabled={!!busy} onClick={() => openChat(t.id)}>
            查看
          </button>
          <button className="btn" disabled={!!busy} onClick={() => void restore(t)}>
            恢复对话
          </button>
        </Option>
      ))}
      {rows && rows.length > limit && (
        <button className="link" onClick={() => more(limit + 40)}>
          显示更多
        </button>
      )}
    </>
  );
}
