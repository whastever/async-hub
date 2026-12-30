import {
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleDashed,
  ListChecks,
} from "lucide-react";
import { useId, useRef, useState } from "react";
import type { ChatTurn } from "@orbit/protocol";

/** 只读取本轮真实步骤。待办不自动变成「进行中」，步骤完成也不替代轮次回执。 */
export function PlanProgress({ turn }: { turn: ChatTurn }) {
  const [open, show] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const steps = turn.plan;
  if (turn.status !== "生成中" || !steps?.length) return null;
  const active = steps.flatMap(({ step, status }, i) =>
    status === "inProgress" ? ["第 " + (i + 1) + " 步 · " + step] : [],
  );
  const done = steps.filter((s) => s.status === "completed");
  const pending = steps.filter((s) => s.status === "pending");
  const current =
    active.join("、") ||
    (pending.length ? "暂无进行中的步骤" : "计划步骤已完成，等待本轮结束");
  // 两组独立保留标题，较长的已完成清单不能挤掉全部待办。
  const finished = done.map((s) => s.step).join("、");
  const next = pending.map((s) => s.step).join("、");
  return (
    <section
      className="chat-width chat-live-plan"
      aria-label="本轮计划"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) show(false);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.preventDefault();
        e.stopPropagation();
        trigger.current?.focus({ preventScroll: true });
        show(false);
      }}
    >
      <button
        type="button"
        ref={trigger}
        aria-controls={id}
        aria-expanded={open}
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) show(true);
        }}
        onClick={() => show(!open)}
      >
        <ListChecks size={16} />
        <span className="chat-plan-count">
          计划已完成 {done.length} / {steps.length}
        </span>
        <span className="chat-plan-current" title={current}>
          {current}
        </span>
        <ChevronDown size={15} />
        {(finished || next) && !open && (
          <small>
            {finished && <span title={finished}>已完成　{finished}</span>}
            {next && <span title={next}>待处理　{next}</span>}
          </small>
        )}
      </button>
      <ol id={id} hidden={!open} tabIndex={0} aria-label="计划步骤">
        {steps.map(({ status, step }, i) => {
          const Icon =
            status === "completed"
              ? CheckCircle2
              : status === "inProgress"
                ? CircleDashed
                : Circle;
          const label =
            status === "completed"
              ? "已完成"
              : status === "inProgress"
                ? "进行中"
                : "待处理";
          return (
            <li key={i} data-state={status}>
              <Icon size={15} aria-label={label} />
              <span>
                {i + 1}. {step}
              </span>
              <small>{label}</small>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
