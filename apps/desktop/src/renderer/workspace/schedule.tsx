import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, RefreshCw } from "lucide-react";
import {
  localDay,
  moveDay,
  weekOf,
  inScheduleWeek,
  queues,
  type ScheduleRow,
  type SchedulePeriod,
  type WorkSchedule,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { SearchInput } from "../shared/search-input";
import { PageLoading } from "../shared/loading";
import { usePagination } from "../shared/pagination";
import { reason } from "../connections/auth";
import { openDemands } from "../demand/demands";
import type { DevProps } from "./work-data";
import { ScheduleTrack } from "./schedule-track";
import "./schedule.css";

const { call } = window.hub;
type Draft = { row: ScheduleRow; period?: SchedulePeriod };
const lanes = [...queues, "已通过"] as const;
const weekdays = "一二三四五六日";

/** 区分来源截止和本机计划，跨年排期保留年份。 */
function rangeText(r: ScheduleRow) {
  const range = r.period
    ? r.period.start +
      (r.period.end === r.period.start ? "" : " 至 " + r.period.end)
    : "未排期";
  return range + (r.due ? " · 来源截止 " + r.due : "");
}

/** 周排期与看板共用一个查询、筛选和分页。显示范围变化只在页面内重算，不修改来源。 */
export function SchedulePage({
  dev,
  board,
}: {
  dev: DevProps;
  board: boolean;
}) {
  const [view, show] = useState<WorkSchedule>(),
    [error, fail] = useState(""),
    [busy, working] = useState(false),
    [notice, announce] = useState("");
  const [week, start] = useState(() => weekOf(localDay())),
    [project, select] = useState(""),
    [scope, filter] = useState("全部事项"),
    [query, search] = useState(""),
    [draft, edit] = useState<Draft>();
  // 避免来源刷新和本机保存交错时，迟到的旧视图覆盖用户的新日期。
  const sequence = useRef(0),
    writing = useRef(false),
    pending = useRef(false);
  /** 手动或收到新的本机业务快照后重新取数，来源不再可见时不继续显示上一份材料。 */
  async function reload() {
    if (writing.current) {
      pending.current = true;
      return;
    }
    const seq = ++sequence.current;
    try {
      const next = await call({ op: "workSchedule" });
      if (seq === sequence.current) {
        show(next);
        fail("");
      }
    } catch (e) {
      if (seq === sequence.current) {
        fail(reason(e));
        show(undefined);
        edit(undefined);
        announce("");
      }
    }
  }
  useEffect(() => {
    void reload();
    return () => {
      sequence.current++;
    };
  }, [dev.data]);
  /** 原子设置一项的本机计划，原单、跟进、需求修订与验收状态都没有可写入口。 */
  async function save(
    row: ScheduleRow,
    period: SchedulePeriod | undefined,
    before = row.before,
  ) {
    if (writing.current) return;
    writing.current = true;
    sequence.current++;
    working(true);
    fail("");
    announce("");
    try {
      const next = await call({
        op: "workScheduleSave",
        key: row.key,
        expected: row.expected,
        period: period ?? null,
        before,
      });
      show(next);
      edit(undefined);
      announce("已保存本机排期");
    } catch (e) {
      const message = reason(e);
      fail(message);
      if (!draft) announce("");
    } finally {
      working(false);
      writing.current = false;
      if (pending.current) {
        pending.current = false;
        void reload();
      }
    }
  }
  /** 日期边界上不允许产生无效的第 0 年或五位年份。 */
  function jump(day: string, delta = 0) {
    try {
      const monday = weekOf(moveDay(day, delta));
      moveDay(monday, 6);
      start(monday);
      announce("");
    } catch {
      fail("日期超出可显示的周范围");
    }
  }
  const rows = view?.rows ?? [];
  const all = new Map(rows.map((r) => [r.key, r]));
  const projects = new Map(
    rows.flatMap((r) => r.projects.map((p) => [p.id, p.name] as const)),
  );
  const days = Array.from({ length: 7 }, (_, i) => moveDay(week, i));
  const target = rows.filter(
    (r) =>
      (!project || r.projects.some((p) => p.id === project)) &&
      [r.title, r.category, r.reason, r.queue, ...r.projects.map((p) => p.name)]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const current = target.filter((r) => inScheduleWeek(r, week, days[6]));
  const count = target.filter((r) => !r.period).length;
  const filtered =
    scope === "本周事项"
      ? current
      : scope === "未排期"
        ? target.filter((r) => !r.period)
        : scope === "需核对"
          ? target.filter((r) => r.risks.length || r.blocked.length)
          : target;
  const pages = usePagination(
    filtered.length,
    JSON.stringify([week, scope, project, query]),
  );
  const slice = pages.slice(filtered);
  const selected = draft && all.get(draft.row.key);
  useEffect(() => {
    if (draft && view && !selected) {
      edit(undefined);
      fail("原事项已不可见，未改动日期。");
    }
  }, [draft, view, selected]);
  /** 原始对象的跳转使用现有业务标识，点击前不访问服务。 */
  function openSource(row: ScheduleRow) {
    const source = dev.data.actions.find((a) => a.id === row.action)?.source;
    if (row.canvas)
      openDemands({ canvas: row.canvas.id, room: row.canvas.node });
    else if (source?.kind === "原单") dev.follow(source.id);
    else if (source?.kind === "任务")
      dev.act(() => call({ op: "workOpen", id: source.id, task: source.key }));
    else if (source?.kind === "构建") dev.go(6, undefined, source.id);
    else if (source?.kind === "运行")
      dev.go(14, undefined, source.id + (source.key ? "/" + source.key : ""));
    else fail("原事项已更新，请刷新待办");
  }
  /** 进入编辑器时保留本次打开的版本，避免刷新期间悄悄换基线。 */
  function open(row: ScheduleRow, period = row.period) {
    fail("");
    announce("");
    edit({ row, period });
  }
  return (
    <section
      className="plan-page"
      aria-label={board ? "项目看板" : "个人周排期"}
    >
      <div className="desk-actions">
        <NativeSelect
          aria-label="排期项目"
          value={project}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">所有需求与画布</option>
          {project && !projects.has(project) && (
            <option value={project}>原项目不可用</option>
          )}
          {[...projects].map(([id, name]) => (
            <option value={id} key={id}>
              {name}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="排期范围"
          value={scope}
          onChange={(e) => filter(e.target.value)}
        >
          {["全部事项", "本周事项", "未排期", "需核对"].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </NativeSelect>
        <SearchInput
          aria-label="搜索排期"
          placeholder="搜索事项、项目或责任"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <button
          className="btn"
          type="button"
          aria-label="刷新排期"
          disabled={busy}
          onClick={() => void reload()}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      {error && (
        <div role="alert" className="warn">
          {error}
        </div>
      )}
      {notice && <small role="status">{notice}</small>}
      {!view ? (
        !error && <PageLoading label="正在核对待办和验收" />
      ) : (
        <>
          {!!view.unavailable && (
            <small role="alert">
              {view.unavailable} 份画布暂时无法核对，未纳入统计。
            </small>
          )}
          <div className="plan-week">
            <div>
              <b>
                {week} 至 {days[6]}
              </b>
              <small>
                筛选后 {filtered.length} 项 · 所选周涉及 {current.length} 项 ·
                未排期 {count} 项
              </small>
            </div>
            <div className="desk-actions">
              <button
                className="btn"
                aria-label="上一周"
                onClick={() => jump(week, -7)}
              >
                <ArrowLeft size={14} />
              </button>
              <button className="btn" onClick={() => jump(view.today)}>
                本周
              </button>
              <button
                className="btn"
                aria-label="下一周"
                onClick={() => jump(week, 7)}
              >
                <ArrowRight size={14} />
              </button>
            </div>
          </div>
          {!filtered.length ? (
            <p className="note">没有符合条件的事项。</p>
          ) : board ? (
            <div className="plan-lanes">
              {lanes.map((group) => {
                const cards = slice.filter((r) => r.queue === group);
                return (
                  <section
                    className="plan-lane"
                    data-queue={group}
                    key={group}
                    aria-label={group}
                  >
                    <h3>
                      {group}{" "}
                      <span>
                        {filtered.filter((r) => r.queue === group).length}
                      </span>
                    </h3>
                    {cards.map((r) => (
                      <button
                        type="button"
                        key={r.key}
                        className="plan-tile"
                        onClick={() => open(r)}
                      >
                        <small>
                          {r.category} · {r.status}
                        </small>
                        <b>{r.title}</b>
                        <small>
                          {r.projects.map((p) => p.name).join(" / ") ||
                            "未关联需求"}
                        </small>
                        <small>{rangeText(r)}</small>
                        <Risk row={r} />
                      </button>
                    ))}
                    {!cards.length && (
                      <small>
                        {filtered.some((r) => r.queue === group)
                          ? "本页无此类事项"
                          : "暂无事项"}
                      </small>
                    )}
                  </section>
                );
              })}
            </div>
          ) : (
            <div className="plan-timeline">
              <div className="plan-line plan-labels">
                <div>
                  <b>事项与责任</b>
                  <small>每日数字为本人排期数</small>
                </div>
                <div className="plan-days">
                  {days.map((day, i) => (
                    <div key={day} data-today={day === view.today}>
                      <small>周{weekdays[i]}</small>
                      <b>{Number(day.slice(8))}</b>
                      <small>
                        {
                          filtered.filter(
                            (r) =>
                              r.queue === "轮到我" &&
                              r.period &&
                              r.period.start <= day &&
                              r.period.end >= day,
                          ).length
                        }{" "}
                        项
                      </small>
                    </div>
                  ))}
                </div>
              </div>
              {slice.map((r) => (
                <div
                  key={r.key}
                  className="plan-line"
                  data-queue={r.queue}
                  data-key={r.key}
                >
                  <div className="plan-caption">
                    <button
                      className="dev-click"
                      type="button"
                      onClick={() => open(r)}
                      title={r.title}
                    >
                      <b>{r.title}</b>
                    </button>
                    <small>
                      {r.category} · {r.queue} · {r.status}
                    </small>
                    <Risk row={r} />
                    {r.period &&
                      !inScheduleWeek(
                        { ...r, due: undefined },
                        week,
                        days[6],
                      ) && (
                        <button
                          type="button"
                          className="link"
                          onClick={() => jump(r.period!.start)}
                        >
                          定位 {r.period.start}
                        </button>
                      )}
                  </div>
                  <ScheduleTrack
                    row={r}
                    days={days}
                    today={view.today}
                    busy={busy}
                    edit={(p) => open(r, p)}
                    save={(p) => void save(r, p)}
                  />
                </div>
              ))}
            </div>
          )}
          <small className="note">
            {board
              ? "按原责任和验收分组。点击卡片核对依赖和证据。"
              : "拖动空白日期安排，拖动时间条移动整段。橙点标记来源截止。点击标题编辑日期与前置。"}{" "}
            改期仅保存在本机。
          </small>
          {pages.bar}
          {draft && selected && (
            <PlanEditor
              draft={{ ...draft, row: selected }}
              rows={all}
              busy={busy}
              stale={draft.row.expected !== selected.expected}
              error={error}
              close={() => {
                fail("");
                edit(undefined);
              }}
              source={() => openSource(selected)}
              save={(period, before) => void save(draft.row, period, before)}
            />
          )}
        </>
      )}
    </section>
  );
}

/** 同时显示原任务阻塞和排期风险，优先呈现延期或冲突，明细在编辑器内可回看。 */
function Risk({ row }: { row: ScheduleRow }) {
  const reasons = [...row.risks, ...row.blocked];
  return reasons.length ? (
    <span className="plan-risk" title={reasons.join(" · ")}>
      {reasons[0]}
      {reasons.length > 1 ? " · 另 " + (reasons.length - 1) + " 项" : ""}
    </span>
  ) : null;
}

/** 只编辑本机日期和补充依赖，来源截止、验收和正式前置始终只读。 */
function PlanEditor({
  draft,
  rows,
  busy,
  stale,
  error,
  close,
  source,
  save,
}: {
  draft: Draft;
  rows: Map<string, ScheduleRow>;
  busy: boolean;
  stale: boolean;
  error: string;
  close: () => void;
  source: () => void;
  save: (period: SchedulePeriod | undefined, before: string[]) => void;
}) {
  const { row } = draft;
  const [start, from] = useState(draft.period?.start ?? ""),
    [end, to] = useState(draft.period?.end ?? ""),
    [before, set] = useState(row.before);
  const invalid =
    !!start !== !!end ||
    start > end ||
    (!!start &&
      (start < "1000-01-01" || start.length !== 10 || end.length !== 10));
  const dirty =
    (row.period?.start ?? "") !== start ||
    (row.period?.end ?? "") !== end ||
    JSON.stringify(row.before) !== JSON.stringify(before);
  const choices = [...rows.values()].filter(
    (r) =>
      r.key !== row.key &&
      !before.includes(r.key) &&
      !row.dependencies.includes(r.key),
  );
  return (
    <Sheet
      title="本机排期"
      dirty={dirty && !busy}
      close={() => {
        if (!busy) close();
      }}
      foot={(requestClose) => (
        <>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={requestClose}
          >
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || invalid || !dirty || stale}
            onClick={() => save(start ? { start, end } : undefined, before)}
          >
            保存排期
          </button>
        </>
      )}
    >
      <div className="dev-detail">
        <section className="dev-card">
          <small>
            {row.category} · {row.queue} · {row.status}
          </small>
          <h3>{row.title}</h3>
          {row.projects.map((p) => (
            <small key={p.id}>{p.name}</small>
          ))}
          <p>{row.reason}</p>
          {row.evidence && <small>来源证据 · {row.evidence}</small>}
          {row.due && <small>来源截止 · {row.due}</small>}
          {row.blocked.map((x, i) => (
            <small key={i}>原任务阻塞 · {x}</small>
          ))}
          {row.risks.map((x, i) => (
            <small className="plan-risk" key={i}>
              {x}
            </small>
          ))}
          <button
            className="link"
            disabled={dirty || busy}
            onClick={() => {
              close();
              source();
            }}
          >
            查看来源
          </button>
        </section>
        <div className="desk-form">
          <b>预计日期</b>
          <div className="plan-inputs">
            <label>
              预计开始
              <input
                type="date"
                min="1000-01-01"
                max="9999-12-31"
                value={start}
                onChange={(e) => {
                  from(e.target.value);
                  if (!end) to(e.target.value);
                }}
              />
            </label>
            <label>
              预计结束
              <input
                type="date"
                min="1000-01-01"
                max="9999-12-31"
                value={end}
                onChange={(e) => to(e.target.value)}
              />
            </label>
          </div>
          <button
            className="link"
            onClick={() => {
              from("");
              to("");
            }}
          >
            清空本机日期
          </button>
          {invalid && (
            <p className="warn">请填写完整日期范围，结束日不得早于开始日。</p>
          )}
          <b>前置事项</b>
          {row.dependencies.map((id) => (
            <small key={id}>
              画布依赖 · {rows.get(id)?.title ?? "来源不可用"}
            </small>
          ))}
          {before.map((id) => (
            <div className="dev-row" key={id}>
              <span>{rows.get(id)?.title ?? "原前置已不可用"}</span>
              <button
                type="button"
                className="link"
                onClick={() => set(before.filter((x) => x !== id))}
              >
                解除本地依赖
              </button>
            </div>
          ))}
          <NativeSelect
            aria-label="添加本地前置"
            value=""
            onChange={(e) => {
              if (e.target.value) set([...before, e.target.value]);
            }}
          >
            <option value="">添加本地前置</option>
            {choices.map((r) => (
              <option key={r.key} value={r.key}>
                {r.projects[0]?.name ?? r.category} · {r.title}
              </option>
            ))}
          </NativeSelect>
          <small>
            日期与本地依赖只用于提醒，不改原单、不安排自动执行、不改变验收。
          </small>
          {(error || stale) && (
            <div role="alert" className="warn">
              {stale ? "来源已变化，请关闭后重新核对。" : error}
            </div>
          )}
        </div>
      </div>
    </Sheet>
  );
}
