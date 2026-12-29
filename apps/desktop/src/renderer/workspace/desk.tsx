import { highlightMatch } from "../shared/search-match";
import { Diagnostic } from "../data/diagnostic";
import { TraceButton } from "../automation/notice-trail";
import { useState } from "react";
import {
  Bell,
  Flag,
  GitPullRequest,
  TriangleAlert,
  Pin,
  ExternalLink,
  ChevronRight,
} from "lucide-react";
import {
  label,
  defaultPolicy,
  noticeTypes,
  deliveryModes,
  dwsState,
  watching,
  type Snapshot,
  type PendingItem,
  type Follow,
  type Replies,
} from "@orbit/protocol";
import { Mark, Badge, Sheet, NativeSelect } from "../shared/components";
import { reason } from "../connections/auth";
import "./desk.css";
const { call } = window.hub;
export const viewNames = [
  "全部",
  "需要我处理",
  "我关注的",
  "待我审核",
  "待处理 Bug",
  "稍后处理",
  "已跟进",
];
/** 责任、优先级和首次发现时间独立于本机已读状态。 */
export function workView(rows: PendingItem[], view: number, now: number) {
  return rows
    .filter((x) => {
      const later = (x.follow?.until ?? 0) > now,
        done = x.follow?.status === "已跟进",
        mine =
          !!(x.reviewRequested || x.assigned) &&
          !x.draft &&
          x.follow?.status !== "等待他人";
      return [
        true,
        mine && !later && !done,
        !mine && !later && !done,
        !!x.reviewRequested && !x.draft && !done,
        !done && x.s === 1 && !!x.assigned,
        later,
        done,
      ][view];
    })
    .sort(
      (a, b) =>
        weight(a, now) - weight(b, now) ||
        (a.reviewSince ?? a.discovered ?? now) -
          (b.reviewSince ?? b.discovered ?? now),
    );
}
/** 已跟进与暂缓降序到末尾，置顶优先于普通责任。 */
function weight(x: PendingItem, now: number) {
  const hidden = x.follow?.status === "已跟进" || (x.follow?.until ?? 0) > now;
  return (
    (hidden ? 1000 : 0) +
    (x.follow?.pinned ? -100 : 0) +
    (x.draft ? 50 : 0) +
    ((x.reviewRequested || x.assigned) && x.follow?.status !== "等待他人"
      ? 0
      : 20) +
    (Number(x.priority?.slice(1)) || 5)
  );
}
/** 仅展示已存在的三类研发事项，未读入口保留现有趋势图。 */
export function FocusStrip({
  state,
  select,
  failed,
  now,
}: {
  state: Snapshot;
  select: (view: number) => void;
  failed: () => void;
  now: number;
}) {
  const cards = [
    {
      name: "待我审核",
      icon: GitPullRequest,
      n: workView(state.pendingItems, 3, now).length,
      open: () => select(3),
    },
    {
      name: "待处理 Bug",
      icon: Flag,
      n: workView(state.pendingItems, 4, now).length,
      open: () => select(4),
    },
    {
      name: "构建失败",
      icon: TriangleAlert,
      n: state.builds.filter((x) => x.status === "失败").length,
      open: failed,
    },
  ];
  return (
    <div className="desk-counts">
      {cards.map(({ name, n, icon: I, open }) => (
        <button key={name} onClick={open}>
          <I size={16} />
          {name}
          <strong>{n}</strong>
        </button>
      ))}
    </div>
  );
}
/** 事项行保留原单直达，跟进操作单独展开。 */
export function WorkRow({
  x,
  state,
  act,
  edit,
  now,
  query,
}: {
  query?: string;
  x: PendingItem;
  state: Snapshot;
  act: (f: () => Promise<unknown>) => void;
  edit: () => void;
  now: number;
}) {
  const since = x.reviewSince ?? x.discovered;
  const hours = since ? Math.floor((now - since) / 3600000) : undefined;
  return (
    <div className="work-row">
      <button
        className="pending-row"
        onClick={() =>
          act(() => call({ op: "open", change: false, id: x.task, key: x.key }))
        }
      >
        <span className="tile">
          <Mark s={x.s} />
        </span>
        <span className="flex">
          <span className="rowtitle">
            {x.follow?.pinned && <Pin size={13} />}
            <b>{highlightMatch(x.title, query)}</b>{" "}
            <em>{highlightMatch(x.code, query)}</em>
          </span>
          <span className="meta">
            <span>
              {highlightMatch(x.repo, query)} · {x.status} ·{" "}
              {x.s
                ? x.priority
                : x.reviewRequested
                  ? "待我审核"
                  : x.assigned
                    ? "指派给我"
                    : "项目关注"}
            </span>
            {x.sources.some(
              (id) => state.tasks.find((t) => t.id === id)?.error,
            ) && <Badge tone="orange">上次检查失败</Badge>}
          </span>
          <span className="work-meta">
            {x.s ? "指派给 " : "作者 "}
            {highlightMatch(x.who || "未知", query)}
            {query &&
              x.account?.toLowerCase().includes(query) &&
              x.account !== x.who && <> · {highlightMatch(x.account, query)}</>}
            {x.from && (
              <>
                {" "}
                · {highlightMatch(x.from, query)} →{" "}
                {highlightMatch(x.to ?? "", query)}
              </>
            )}{" "}
            ·{" "}
            {hours === undefined
              ? "等待时间未知"
              : (x.reviewSince ? "等待审核 " : "首次发现 ") +
                (hours ? hours + " 小时" : "不足 1 小时")}
            {x.follow?.status ? " · " + x.follow.status : ""}
            {(x.follow?.until ?? 0) > now
              ? " · 暂缓至 " + label(x.follow?.until)
              : ""}
          </span>
        </span>
        <ExternalLink size={13} />
      </button>
      <button className="link" onClick={edit}>
        跟进
      </button>
    </div>
  );
}
/** 保存单据本机状态，日期快捷值始终落在未来。 */
export function FollowEditor({
  row,
  close,
  more,
}: {
  row: Pick<
    PendingItem,
    | "identity"
    | "account"
    | "code"
    | "repo"
    | "title"
    | "status"
    | "follow"
    | "matches"
  >;
  close: () => void;
  more?: React.ReactNode;
}) {
  const [value, set] = useState<Follow>(row.follow ?? {}),
    [custom, time] = useState(""),
    [error, fail] = useState("");
  const afternoon = new Date().setHours(14, 0, 0, 0),
    tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  /** 仅提交用户可改字段，不回传数据库内部索引。 */
  async function save() {
    const { pinned, status, note, until } = value;
    const next = custom ? new Date(custom).getTime() : until;
    if (next && next <= Date.now() && next !== row.follow?.until)
      return fail("请设置未来时间");
    try {
      await call({
        op: "follow",
        key: row.identity,
        data: { pinned, status, note, until: next },
      });
      close();
    } catch (e) {
      fail(reason(e));
    }
  }
  return (
    <Sheet
      title="跟进事项"
      close={close}
      dirty={
        !!custom || JSON.stringify(value) !== JSON.stringify(row.follow ?? {})
      }
      foot={
        <button className="btn primary" onClick={save}>
          保存跟进
        </button>
      }
    >
      <h2>
        {row.code} {row.title}
      </h2>
      <p>
        {row.account} · {row.repo} · {row.matches?.join(" / ") || row.status}
      </p>
      <div className="desk-form">
        <label>
          跟进状态
          <NativeSelect
            aria-label="跟进状态"
            value={value.status ?? "待跟进"}
            onChange={(e) =>
              set({ ...value, status: e.target.value as Follow["status"] })
            }
          >
            {["待跟进", "等待他人", "已跟进"].map((t) => (
              <option key={t}>{t}</option>
            ))}
          </NativeSelect>
        </label>
        <label>
          <input
            type="checkbox"
            checked={!!value.pinned}
            onChange={(e) => set({ ...value, pinned: e.target.checked })}
          />{" "}
          置顶此事项
        </label>
        <label>
          备注
          <textarea
            value={value.note ?? ""}
            maxLength={2000}
            onChange={(e) => set({ ...value, note: e.target.value })}
          />
        </label>
        {value.status === "已跟进" && (
          <p className="note">保存已跟进时取消未到期的提醒。</p>
        )}
        <b>稍后提醒 · {custom || label(value.until)}</b>
        <div className="desk-actions">
          {(
            [
              ["10 分钟后", Date.now() + 600000],
              ["今天下午", afternoon],
              ["明天", tomorrow.getTime()],
              ["恢复", undefined],
            ] as const
          ).map(([t, until]) => (
            <button
              key={t}
              className="btn"
              disabled={!!until && until <= Date.now()}
              onClick={() => {
                time("");
                set({ ...value, until });
              }}
            >
              {t}
            </button>
          ))}
        </div>
        <input
          type="datetime-local"
          aria-label="自选提醒时间"
          value={custom}
          onChange={(e) => time(e.target.value)}
        />
        {error && <div className="warn">{error}</div>}
        <TraceButton by="key" id={row.identity} />
        {more}
      </div>
    </Sheet>
  );
}
/** 常驻异常与进行中构建不随例行执行滚出首页。 */
export function DeskAlerts({
  state,
  overview,
  build,
}: {
  state: Snapshot;
  overview: () => void;
  build: (id: string) => void;
}) {
  const ongoing = state.builds.filter(watching);
  const errors =
    state.tasks.filter((t) => !t.arch && t.error).length +
    Object.values(state.dwsStatus).filter((s) => s !== "监听中").length;
  return (
    <div className="desk-alerts">
      <button className="between" onClick={overview}>
        <span>
          <Bell size={14} /> 服务健康与通知
        </span>
        {errors ? (
          <Badge tone="orange">{errors} 项异常</Badge>
        ) : (
          <ChevronRight size={14} />
        )}
      </button>
      {ongoing.slice(0, 3).map((b) => (
        <button key={b.id} onClick={() => build(b.id)}>
          {b.status} · {b.job.join("/")}
        </button>
      ))}
    </div>
  );
}
/** 集中检查认证、监听状态和通知回执，定时汇总与静音分别配置。 */
export function Health({
  state,
  monitor,
  go,
  log,
}: {
  state: Snapshot;
  monitor?: Replies["monitor"];
  go: (id: string) => void;
  log: (id: string) => void;
}) {
  const [diagnostic, show] = useState(false);
  return (
    <div className="health">
      <button className="btn" onClick={() => show(true)}>
        本机诊断与导出
      </button>
      {diagnostic && (
        <Diagnostic state={state} close={() => show(false)} go={go} log={log} />
      )}
      <details>
        <summary>服务与监听状态</summary>
        {state.auths.map((a) => (
          <button className="widebtn" key={a.id} onClick={() => go(a.id)}>
            {a.name} · {a.user} · 上次验证 {label(a.tested)}
          </button>
        ))}
        {state.dwsAuths.map((a) => (
          <button className="widebtn" key={a.id} onClick={() => go(a.id)}>
            {a.name} · {dwsState(a)} · {state.dwsStatus[a.id] ?? "未监听"}
          </button>
        ))}
        {state.telegramBots.map((a) => (
          <button className="widebtn" key={a.id} onClick={() => go(a.id)}>
            {a.name || a.username} · {a.status} {a.deliveryError || a.error}
          </button>
        ))}
      </details>
      <NoticePolicy state={state} />
      <details>
        <summary>最近 50 条通知记录</summary>
        {monitor?.deliveries.map((x) => (
          <button className="widebtn" key={x.id} onClick={() => log(x.id)}>
            {label(x.time)} · {x.name} · {x.delivery}
          </button>
        ))}
        {!monitor?.deliveries.length && <p>暂无通知记录</p>}
      </details>
    </div>
  );
}

/** 工作台和设置共用同一份规则与校验，不扩大检查任务通知的适用范围。 */
export function NoticePolicy({ state }: { state: Snapshot }) {
  const [data, set] = useState(state.policy ?? defaultPolicy),
    [hint, msg] = useState("");
  return (
      <details>
        <summary>任务通知偏好与工作时段</summary>
        <p>
          只影响检查任务的变化提醒。工作起止相同表示全天，免打扰起止相同表示关闭。时段外顺延。
        </p>
        {noticeTypes.map((t) => (
          <label className="between" key={t}>
            {t}
            <NativeSelect
              aria-label={t + "通知"}
              value={data.modes[t] ?? "即时"}
              onChange={(e) =>
                set({
                  ...data,
                  modes: {
                    ...data.modes,
                    [t]: e.target.value as (typeof deliveryModes)[number],
                  },
                })
              }
            >
              {deliveryModes.map((mode) => (
                <option key={mode}>{mode}</option>
              ))}
            </NativeSelect>
          </label>
        ))}
        {(
          [
            ["from", "工作开始"],
            ["to", "工作结束"],
            ["quietFrom", "免打扰开始"],
            ["quietTo", "免打扰结束"],
            ["digest", "汇总时间"],
          ] as const
        ).map(([k, t]) => (
          <label className="between" key={k}>
            {t}
            <input
              type="time"
              value={data[k]}
              onChange={(e) => set({ ...data, [k]: e.target.value })}
            />
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={data.weekdays}
            onChange={(e) => set({ ...data, weekdays: e.target.checked })}
          />{" "}
          仅工作日（周一至周五）
        </label>
        <button
          className="btn"
          onClick={() =>
            call({ op: "noticePolicy", data }).then(
              () => msg("已保存"),
              (e) => msg(reason(e)),
            )
          }
        >
          保存提醒设置
        </button>{" "}
        {hint}
      </details>
  );
}
