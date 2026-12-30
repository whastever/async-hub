import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { label, type ServiceStatus } from "@orbit/protocol";
import "./service-logs.css";

/** 使用启动时的真实位置和端口，区分同名脚本。 */
function title(item: ServiceStatus) {
  return (
    (item.directory.split(/[\\/]/).pop() || item.directory) +
    " · " +
    item.launch.port
  );
}

/** 每次启动获得独立的查找和滚动位置。离开底部时允许查看旧输出。 */
function Output({ item, visible }: { item: ServiceStatus; visible: boolean }) {
  const [query, search] = useState(""),
    [tail, follow] = useState(true);
  const log = useRef<HTMLDivElement>(null);
  const text = query.toLowerCase();
  const rows = item.lines.flatMap((line, i) => {
    const start = line.toLowerCase().indexOf(text);
    if (start < 0) return [];
    return [
      <div key={item.total - item.lines.length + i}>
        {text ? (
          <>
            {line.slice(0, start)}
            <mark>{line.slice(start, start + text.length)}</mark>
            {line.slice(start + text.length)}
          </>
        ) : (
          line
        )}
      </div>,
    ];
  });
  useLayoutEffect(() => {
    if (!visible || !tail || !log.current) return;
    const el = log.current;
    /** 换行和分屏比例变化后仍跟随最末行。 */
    function bottom() {
      el.scrollTop = el.scrollHeight;
    }
    bottom();
    const observer = new ResizeObserver(bottom);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, tail, query, item.total]);
  const name = title(item);
  return (
    <section
      className="service-output"
      aria-label={name + " 只读输出"}
      hidden={!visible}
    >
      <b>
        {name} · {item.launch.manager} run {item.launch.script} · {item.state}
      </b>
      <small title={item.directory}>
        {item.directory} · {label(item.time)} {item.detail}
      </small>
      <div className="service-search">
        <input
          type="search"
          placeholder="筛选日志"
          aria-label={"搜索 " + name}
          value={query}
          maxLength={500}
          onChange={(e) => {
            search(e.target.value);
            follow(true);
          }}
        />
        <small>
          {rows.length} / {item.lines.length} 行
        </small>
        <button
          className="link"
          onClick={() => follow(!tail)}
          aria-pressed={tail}
        >
          {tail ? "跟随中" : "回到底部"}
        </button>
      </div>
      <div
        ref={log}
        className="service-lines"
        tabIndex={0}
        aria-label={name + " 日志"}
        onWheel={(e) => {
          if (e.deltaY < 0 && e.currentTarget.scrollTop > 0) follow(false);
        }}
        onPointerDown={() => follow(false)}
        onKeyDown={(e) => {
          if (["ArrowUp", "PageUp", "Home"].includes(e.key)) follow(false);
          if (e.key === "End") follow(true);
        }}
      >
        {rows.length ? rows : text ? "没有匹配的行" : "尚无输出"}
      </div>
    </section>
  );
}

/** 展示层仅管理可见标签和两栏比例，没有终端输入或进程控制通道。 */
export function useServiceLogs(status: ServiceStatus[]) {
  const [tabs, setTabs] = useState<string[]>([]),
    [selected, select] = useState(""),
    [peer, split] = useState(""),
    [preferred, size] = useState(50),
    [stack, stackPanels] = useState(false);
  const grid = useRef<HTMLDivElement>(null),
    panel = useRef<HTMLElement>(null);
  const items = tabs.flatMap((id) => status.filter((x) => x.id === id));
  const first = items.find((x) => x.id === selected) ?? items[0];
  const other = items.find((x) => x.id === peer && x !== first);
  /** 在服务列表跳转，也可恢复手动关闭的标签。 */
  function open(id: string) {
    setTabs((old) => (old.includes(id) ? old : [...old, id]));
    if (peer === id) split(first?.id === id ? "" : (first?.id ?? ""));
    select(id);
    requestAnimationFrame(() =>
      panel.current?.scrollIntoView({ block: "nearest" }),
    );
  }
  /** 关闭主栏时优先回到正在对照的实例。 */
  function close(id: string) {
    setTabs((old) => old.filter((key) => key !== id));
    if (first?.id === id) {
      select(other?.id ?? items.find((x) => x.id !== id)?.id ?? "");
      split("");
    } else if (peer === id) split("");
  }
  useEffect(() => {
    const el = grid.current;
    if (!el) return;
    const observer = new ResizeObserver(([view]) =>
      // 扣除拖动条后，最窄一栏在三成比例仍需 240px 容纳查找和跟随。
      stackPanels((view.contentRect.width - 12) * 0.3 < 240),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [!!first]);
  const minimum = stack ? 40 : 30;
  const ratio = Math.min(100 - minimum, Math.max(minimum, preferred));
  /** 保留两栏的最小可读空间，鼠标、触摸和键盘使用同一限制。 */
  function resize(next: number) {
    size(Math.min(100 - minimum, Math.max(minimum, Math.round(next))));
  }
  useLayoutEffect(() => {
    // 调整分屏时保持两栏在视野内，后台刷新不移动页面。
    if (other && panel.current?.contains(document.activeElement))
      grid.current?.scrollIntoView({ block: "nearest" });
  }, [stack, other?.instance]);
  const direction = stack ? "row" : "column";
  const tracks = other ? ratio + "fr 12px " + (100 - ratio) + "fr" : "1fr";
  return {
    open,
    panel: first && (
      <section className="service-logs" ref={panel} aria-label="服务日志">
        <div className="service-tabs">
          {items.map((x) => (
            <div
              key={x.instance}
              data-shown={x === first || x === other}
              title={x.directory}
            >
              <button aria-pressed={first === x} onClick={() => open(x.id)}>
                {title(x)}
              </button>
              {x !== first && (
                <button
                  aria-label={
                    (other === x ? "取消并排 " : "并排查看 ") + title(x)
                  }
                  onClick={() => split(other === x ? "" : x.id)}
                >
                  {other === x ? "取消并排" : "并排"}
                </button>
              )}
              <button
                aria-label={"关闭日志 " + title(x)}
                onClick={() => close(x.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        <small>只读 · 每个实例保留最近 100 行。关闭标签不停止服务。</small>
        <div
          ref={grid}
          className="service-log-grid"
          data-direction={direction}
          style={
            stack
              ? { gridTemplateRows: tracks }
              : { gridTemplateColumns: tracks }
          }
        >
          {items.map((x) => (
            <div
              key={x.instance}
              hidden={first !== x && other !== x}
              style={{ order: first === x ? 1 : 3 }}
            >
              <Output item={x} visible={first === x || other === x} />
            </div>
          ))}
          {other && (
            <div
              className="service-divider"
              role="separator"
              tabIndex={0}
              aria-label="调整日志分屏"
              aria-valuemin={minimum}
              aria-valuemax={100 - minimum}
              aria-valuenow={ratio}
              aria-orientation={stack ? "horizontal" : "vertical"}
              onDoubleClick={() => resize(50)}
              onPointerDown={(e) => {
                if (!e.button) {
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                }
              }}
              onPointerMove={(e) => {
                const rect = grid.current?.getBoundingClientRect();
                if (!rect || !e.currentTarget.hasPointerCapture(e.pointerId))
                  return;
                resize(
                  100 *
                    (stack
                      ? (e.clientY - rect.top - 6) / (rect.height - 12)
                      : (e.clientX - rect.left - 6) / (rect.width - 12)),
                );
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") resize(50);
                else if (e.key === (stack ? "ArrowUp" : "ArrowLeft"))
                  resize(ratio - 5);
                else if (e.key === (stack ? "ArrowDown" : "ArrowRight"))
                  resize(ratio + 5);
                else return;
                e.preventDefault();
              }}
            />
          )}
        </div>
      </section>
    ),
  };
}
