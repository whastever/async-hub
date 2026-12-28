import "./chat-stats.css";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Clock3, CircleGauge, Zap } from "lucide-react";
import type { ChatStats, ChatTurn } from "../../../../packages/protocol/src";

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
  const { elapsedMs: elapsed, progress } = turn;
  const stats = turn.stats ?? recovered;
  const snapshot = contextSnapshot(turn, recovered);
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
  const message = stats?.firstMessageMs;

  return (
    <StatsPopover
      label="本轮统计"
      triggerContent={
        <>
          {!rate && total === undefined && <CircleGauge />}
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
        </>
      }
    >
      <div className="stats-main">
        <div className="stats-row">
          <strong
            title={
              !turn.stats && recovered
                ? "从本机 Codex 会话按轮次读取"
                : undefined
            }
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
        {snapshot.used !== undefined && (
          <div className="stats-row">
            <strong>
              <CircleGauge />
              上下文
            </strong>
            <div>
              <span>
                已用约 <b>{tokens(snapshot.used)}</b>
              </span>
              {snapshot.limit && (
                <span>
                  上限 <b>{tokens(snapshot.limit)}</b>
                </span>
              )}
            </div>
          </div>
        )}
        {(stats?.connectionMs !== undefined || stats?.contextPrepMs !== undefined) && (
          <div className="stats-row">
            <strong>
              <Clock3 />
              准备
            </strong>
            <div>
              {stats.connectionMs !== undefined && (
                <span title={turn.choice.protocol === "codex" ? "本地 Codex 连接与账号校验" : "发出请求到收到响应头"}>
                  连接服务 <b>{duration(stats.connectionMs)}</b>
                </span>
              )}
              {stats.contextPrepMs !== undefined && (
                <span>准备上下文 <b>{duration(stats.contextPrepMs)}</b></span>
              )}
            </div>
          </div>
        )}
        {(rate || message !== undefined || first !== undefined || stats?.requests !== undefined) && (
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
              {message !== undefined && (
                <span title="从发送到收到首段公开说明或正文">
                  首条消息 <b>{duration(message)}</b>
                </span>
              )}
              {first !== undefined && first !== message && (
                <span title="从发送到收到首段正文">
                  正文首字 <b>{duration(first)}</b>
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
          {elapsed !== undefined && (
            <span>总耗时 <b>{duration(elapsed)}</b></span>
          )}
          {!!stats?.toolCalls && <span>操作 <b>{stats.toolCalls} 次</b></span>}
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
          {model !== undefined && (
            <>
              <span title="总耗时扣除可观测的工具执行时间，包含准备与等待">
                <i />
                模型响应 <b>{duration(model)}</b>{" "}
                {percent !== undefined && percent + "%"}
              </span>
              <span
                title={
                  stats &&
                  "已记录 " + stats.toolCalls + " 次工具调用，并行时间只计一次"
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
    </StatsPopover>
  );
}

/** 同一套键盘和指针交互用于每轮统计和输入栏的上下文窗口。 */
function StatsPopover({
  label,
  triggerContent,
  children,
  context,
}: {
  label: string;
  triggerContent: ReactNode;
  children: ReactNode;
  context?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  /** 以整组的左边缘为起点，空间不足时翻到按钮下方。 */
  function show() {
    window.clearTimeout(timer.current);
    const popup = panel.current!;
    const button = trigger.current!;
    if (!popup.matches(":popover-open")) {
      popup.showPopover();
      setOpen(true);
    }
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
    if (panel.current?.matches(":popover-open")) show();
  }, [children]);

  /** 允许鼠标跨过浮层间隙，键盘焦点离开和 Escape 则立即收起。 */
  function hide() {
    window.clearTimeout(timer.current);
    panel.current?.hidePopover();
    setOpen(false);
  }
  /** 鼠标从统计条移动至详情时保持打开。 */
  function leave() {
    timer.current = window.setTimeout(hide, 140);
  }
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // 仅打开的浮层监听窗口变化，避免长对话为每一轮注册全局事件。
  useLayoutEffect(() => {
    if (!open) return;
    /** 焦点可能仍在输入框，Esc 也要能关闭鼠标打开的详情。 */
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") hide();
    }
    /** 仅滚动触发按钮的祖先时关闭。对话自动跟随不会移动输入栏里的上下文按钮。 */
    function dismissOnScroll(event: Event) {
      if (event.target instanceof Node && event.target.contains(trigger.current))
        hide();
    }
    window.addEventListener("keydown", dismiss);
    window.addEventListener("scroll", dismissOnScroll, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("keydown", dismiss);
      window.removeEventListener("scroll", dismissOnScroll, true);
      window.removeEventListener("resize", hide);
    };
  }, [open]);

  // 生成状态原地切换为统计条时，指针可能已在内部，移动时也应打开。
  return (
    <div
      className={context ? "chat-stats chat-context" : "chat-stats"}
      onMouseEnter={show}
      onMouseMove={open ? undefined : show}
      onMouseLeave={leave}
    >
      <button
        type="button"
        className={context ? "chat-context-trigger" : "chat-stats-trigger"}
        ref={trigger}
        aria-label={label}
        aria-describedby={id}
        onFocus={show}
        onBlur={hide}
        onClick={show}
      >
        {triggerContent}
      </button>
      <div
        className="chat-stats-panel"
        id={id}
        ref={panel}
        popover="manual"
        role="tooltip"
      >
        {children}
      </div>
    </div>
  );
}

/** 旧的 HTTP 单请求可由输入和输出还原，Codex 多请求累计不能当作上下文。 */
function contextSnapshot(turn?: ChatTurn, recovered?: ChatStats) {
  const stats = turn?.stats;
  const input = stats?.inputTokens,
    output = stats?.outputTokens;
  const single = turn?.choice.protocol !== "codex" || stats?.requests === 1;
  const used =
    stats?.contextTokens ??
    recovered?.contextTokens ??
    (single && input !== undefined && output !== undefined
      ? input + output
      : undefined);
  const limit = stats?.contextWindow ?? recovered?.contextWindow;
  return { used, limit };
}

/** 圆环以最近完成轮次的最后一次请求为准，切换模型时不借用旧模型的窗口。 */
export function ContextMeter({
  turn,
  recovered,
}: {
  turn?: ChatTurn;
  recovered?: ChatStats;
}) {
  const { used, limit } = contextSnapshot(turn, recovered);
  // 未取得用量时不占用输入栏空间，实际记录的 0 Token 仍可查看。
  if (used === undefined) return null;
  const ratio = limit ? Math.min(1, used / limit) : undefined;
  const percent = ratio === undefined ? undefined : Math.floor(ratio * 100);
  return (
    <StatsPopover
      context
      label="上下文窗口"
      triggerContent={
        <svg
          viewBox="0 0 18 18"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          aria-hidden="true"
        >
          <circle cx="9" cy="9" r="6.5" opacity=".23" />
          {ratio === undefined ? (
            <path
              d="M7 7a2 2 0 1 1 3.2 1.6Q9 9.4 9 10.2M9 12.5v.1"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          ) : (
            ratio > 0 && (
              <circle
                cx="9"
                cy="9"
                r="6.5"
                pathLength="100"
                strokeDasharray={ratio * 100 + " 100"}
                transform="rotate(-90 9 9)"
              />
            )
          )}
        </svg>
      }
    >
      <div className="context-detail">
        <strong>
          上下文窗口 {percent !== undefined && <b>已用 {percent}%</b>}
        </strong>
        <span>
          已用约 {used.toLocaleString()}{" "}
          {limit && " / " + limit.toLocaleString()} Token
        </span>
        {limit ? (
          <span>剩余约 {Math.max(0, limit - used).toLocaleString()} Token</span>
        ) : (
          <span>模型未返回窗口上限</span>
        )}
        <small>按最近完成的请求估算，不含草稿</small>
      </div>
    </StatsPopover>
  );
}
