import "./chat-stats.css";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Clock3, CircleGauge, Zap } from "lucide-react";
import type { ChatTurn } from "../../../../packages/protocol/src";

// 紧凑值使用 K、M 单位，详情可通过原生提示查看准确数量。
const compact = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** 亚秒级请求保留毫秒，避免将很快的回复显示为零秒。 */
function duration(ms?: number) {
  if (ms === undefined) return "未知";
  return ms < 100 ? ms + "ms" : Number((ms / 1000).toFixed(1)) + "s";
}

/** 保留缺失值与真实零用量的区别。 */
function tokens(value?: number) {
  return value === undefined ? "未知" : compact.format(value);
}

/** 统计条只读取终态快照，悬浮时在顶层显示，避开正文滚动区和窗口边缘。 */
export function TurnStats({
  turn,
  recovered,
}: {
  turn: ChatTurn;
  recovered?: ChatTurn["stats"];
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const { elapsedMs: elapsed, progress } = turn;
  const stats = turn.stats ?? recovered;
  const input = stats?.inputTokens;
  const output = stats?.outputTokens;
  const total =
    input !== undefined && output !== undefined ? input + output : undefined;
  const tool = stats?.toolMs;
  const model =
    elapsed !== undefined && tool !== undefined
      ? Math.max(0, elapsed - tool)
      : undefined;
  const rate =
    model && output !== undefined
      ? "~" + Number(((output * 1000) / model).toFixed(1)) + " t/s"
      : undefined;
  const percent =
    elapsed && model !== undefined
      ? Math.round((model / elapsed) * 100)
      : undefined;
  const first = stats?.firstTextMs ?? progress?.firstTextMs;

  /** 以整组的左边缘为起点，空间不足时翻到按钮下方。 */
  function show() {
    window.clearTimeout(timer.current);
    const popup = panel.current!;
    const button = trigger.current!;
    if (!popup.matches(":popover-open")) popup.showPopover();
    const rect = button.getBoundingClientRect();
    const left = (
      button.closest(".chat-receipt") ?? button
    ).getBoundingClientRect().left;
    const above = rect.top - popup.offsetHeight - 7;
    popup.style.left =
      Math.max(8, Math.min(left, innerWidth - popup.offsetWidth - 8)) + "px";
    popup.style.top =
      Math.max(
        8,
        above >= 8
          ? above
          : Math.min(rect.bottom + 7, innerHeight - popup.offsetHeight - 8),
      ) + "px";
  }

  // 指针先于本机用量到达时，按补齐后的浮层高度重新定位。
  useLayoutEffect(() => {
    if (recovered && panel.current?.matches(":popover-open")) show();
  }, [recovered]);

  /** 允许鼠标跨过浮层间隙，键盘焦点离开和 Escape 则立即收起。 */
  function hide() {
    window.clearTimeout(timer.current);
    panel.current?.hidePopover();
  }
  /** 鼠标从统计条移动至详情时保持打开。 */
  function leave() {
    timer.current = window.setTimeout(hide, 140);
  }
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // 仅打开的浮层监听窗口变化，避免长对话为每一轮注册全局事件。
  useEffect(() => {
    if (!open) return;
    /** 焦点可能仍在输入框，Esc 也要能关闭鼠标打开的详情。 */
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") hide();
    }
    window.addEventListener("keydown", dismiss);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("keydown", dismiss);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [open]);

  // 生成状态原地切换为统计条时，指针可能已在内部，移动时也应打开。
  return (
    <div
      className="chat-stats"
      onMouseEnter={show}
      onMouseMove={open ? undefined : show}
      onMouseLeave={leave}
    >
      <button
        type="button"
        className="chat-stats-trigger"
        ref={trigger}
        aria-label="本轮统计"
        aria-describedby={id}
        onFocus={show}
        onBlur={hide}
        onClick={show}
      >
        <span className="chat-elapsed">
          <Clock3 />
          {duration(elapsed)}
        </span>
        {rate && (
          <span>
            <Zap />
            {rate}
          </span>
        )}
        {total !== undefined && (
          <span>
            <CircleGauge />
            {tokens(total)}
          </span>
        )}
      </button>
      <div
        className="chat-stats-panel"
        id={id}
        ref={panel}
        popover="manual"
        role="tooltip"
        onToggle={(e) => setOpen(e.newState === "open")}
      >
        <div className="stats-main">
          <div className="stats-row">
            <strong
              title={recovered ? "从本机 Codex 会话按轮次读取" : undefined}
            >
              <CircleGauge />
              用量
            </strong>
            <div>
              {!stats ? (
                <span>此轮未保存 Token 用量</span>
              ) : (
                <>
                  <span title={input?.toLocaleString()}>
                    输入 <b>{tokens(input)}</b>
                  </span>
                  <span title={output?.toLocaleString()}>
                    输出 <b>{tokens(output)}</b>
                  </span>
                </>
              )}
            </div>
          </div>
          {(rate || first !== undefined || stats?.requests !== undefined) && (
            <div className="stats-row">
              <strong>
                <Zap />
                性能
              </strong>
              <div>
                {rate && (
                  <span title="输出 Token 数除以本轮非工具耗时">
                    输出速率 <b>{rate}</b>
                  </span>
                )}
                {first !== undefined && (
                  <span title="从发送到收到首段正文">
                    首次响应延迟 <b>{duration(first)}</b>
                  </span>
                )}
                {stats?.requests !== undefined && (
                  <span title="HTTP 按本轮生成请求计，Codex 按本轮可区分的用量回执计">
                    请求 <b>{stats.requests}</b>
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
        <div className="stats-row stats-timing">
          <strong>
            <Clock3 />
            耗时
          </strong>
          <div>
            {percent !== undefined && (
              <div className="stats-bar" aria-hidden="true">
                {model !== undefined && model > 0 && (
                  <i style={{ flex: model }} />
                )}
                {tool !== undefined && tool > 0 && (
                  <i className="stats-tool" style={{ flex: tool }} />
                )}
              </div>
            )}
            {model === undefined ? (
              <span>
                总耗时 <b>{duration(elapsed)}</b>
              </span>
            ) : (
              <>
                <span title="总耗时扣除可观测的工具执行时间，包含准备与等待">
                  <i />
                  模型响应 <b>{duration(model)}</b>{" "}
                  {percent !== undefined && percent + "%"}
                </span>
                <span
                  title={
                    stats &&
                    "已记录 " +
                      stats.toolCalls +
                      " 次工具调用，并行时间只计一次"
                  }
                >
                  <i className="stats-tool" />
                  工具调用 <b>{duration(tool)}</b>{" "}
                  {percent !== undefined && 100 - percent + "%"}
                </span>
              </>
            )}
            {!!progress?.reasoningMs && (
              <span>
                推理 <b>{duration(progress.reasoningMs)}</b>
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
