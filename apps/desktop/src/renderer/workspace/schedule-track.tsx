import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  moveDay,
  weekBar,
  type ScheduleRow,
  type SchedulePeriod,
} from "@orbit/protocol";

/** 移动整段时保持跨周长度。键盘按住 Shift 时只调整结束日。 */
function offsetPeriod(period: SchedulePeriod, delta: number, resize = false) {
  const start = resize ? period.start : moveDay(period.start, delta);
  const end = moveDay(period.end, delta);
  return { start, end: end < start ? start : end };
}
type Gesture = {
  pointer: number;
  x: number;
  expected: string;
  day: number;
  start: string;
  move: boolean;
};

/** 预览与落盘分开，指针取消、离开本行或来源在拖动中变化时都不写日期。 */
export function ScheduleTrack({
  row,
  days,
  today,
  busy,
  edit,
  save,
}: {
  row: ScheduleRow;
  days: string[];
  today: string;
  busy: boolean;
  edit: (suggested?: SchedulePeriod) => void;
  save: (period: SchedulePeriod) => void;
}) {
  const gesture = useRef<Gesture | null>(null);
  const [preview, show] = useState<SchedulePeriod>();
  const period = preview ?? row.period;
  const first = days[0],
    bar = period && weekBar(period, first);
  /** 取消拖动只丢弃本次预览。 */
  function cancel() {
    gesture.current = null;
    show(undefined);
  }
  useEffect(() => {
    cancel();
  }, [first, row.expected, busy]);
  /** 将指针投影到当前七列，创建新排期时不允许从另一周误选。 */
  function position(e: PointerEvent<HTMLDivElement>) {
    const bounds = e.currentTarget.getBoundingClientRect();
    const day = Math.max(
      0,
      Math.min(6, Math.floor(((e.clientX - bounds.left) * 7) / bounds.width)),
    );
    return { day, bounds };
  }
  /** 时间条可以跨周移动，未排期任务可从空白日期开始选择。 */
  function down(e: PointerEvent<HTMLDivElement>) {
    if (busy || !e.isPrimary || e.button !== 0) return;
    const move = !!(e.target as Element).closest(".plan-bar");
    if (!move && row.period) return;
    const { day } = position(e);
    gesture.current = {
      pointer: e.pointerId,
      x: e.clientX,
      day,
      start: first,
      expected: row.expected,
      move,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus({ preventScroll: true });
  }
  /** 重算松手位置，快速拖动没有中间帧时也按真实位置提交。 */
  function update(e: PointerEvent<HTMLDivElement>, commit = false) {
    const g = gesture.current;
    if (!g || g.pointer !== e.pointerId || busy) return;
    const { day, bounds } = position(e);
    const inside =
      e.clientY >= bounds.top &&
      e.clientY <= bounds.bottom &&
      e.clientX >= bounds.left &&
      e.clientX <= bounds.right;
    if (commit) cancel();
    if (!inside || g.start !== first || row.expected !== g.expected) {
      show(undefined);
      return;
    }
    const delta = Math.round(((e.clientX - g.x) * 7) / bounds.width);
    let next: SchedulePeriod;
    try {
      next =
        g.move && row.period
          ? offsetPeriod(row.period, delta)
          : {
              start: days[Math.min(day, g.day)],
              end: days[Math.max(day, g.day)],
            };
    } catch {
      cancel();
      return;
    }
    if (!commit) {
      show(next);
      return;
    }
    if (g.move ? !delta : day === g.day) {
      edit(g.move ? undefined : next);
      return;
    }
    save(next);
  }
  const description =
    (period ? period.start + " 至 " + period.end : "未排期") +
    " · " +
    row.title;
  return (
    <div
      className="plan-track"
      data-planned={!!row.period}
      tabIndex={0}
      role="button"
      aria-label={description}
      title={
        description +
        "。拖动排期，方向键移动，Shift 加方向键调整结束日，Enter 编辑。"
      }
      onPointerDown={down}
      onPointerMove={(e) => update(e)}
      onPointerUp={(e) => update(e, true)}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          cancel();
          return;
        }
        if (busy || gesture.current || e.repeat) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          edit();
          return;
        }
        if (row.period && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
          e.preventDefault();
          try {
            const next = offsetPeriod(
              row.period,
              e.key === "ArrowRight" ? 1 : -1,
              e.shiftKey,
            );
            if (next.start !== row.period.start || next.end !== row.period.end)
              save(next);
          } catch {
            edit();
          }
        }
      }}
    >
      {days.map((day, i) => (
        <span
          className="plan-cell"
          style={{ gridColumn: i + 1 }}
          key={day}
          data-today={day === today}
        >
          {row.due === day && (
            <i aria-label={"来源截止 " + day} title={"来源截止 " + day} />
          )}
        </span>
      ))}
      {bar && period ? (
        <span
          className="plan-bar"
          data-preview={!!preview}
          style={{ gridColumn: bar.left + 1 + " / span " + bar.days }}
        >
          {bar.previous ? "‹ " : ""}
          {bar.days === 1
            ? String(Number(days[bar.left].slice(8)))
            : Number(days[bar.left].slice(8)) +
              "–" +
              Number(days[bar.left + bar.days - 1].slice(8))}
          {bar.next ? " ›" : ""}
        </span>
      ) : (
        <small className="plan-empty">
          {period ? "排期在其他周" : "拖动安排日期"}
        </small>
      )}
      {preview && (
        <output>
          {preview.start} 至 {preview.end}
        </output>
      )}
    </div>
  );
}
