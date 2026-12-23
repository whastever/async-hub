import { usePagination } from "./pagination";
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  PanelRightClose,
  PanelRightOpen,
  Blocks,
  Workflow,
  ChevronRight,
  ClipboardList,
  History,
  MessageCircle,
  Settings,
  Inbox,
  ArrowRight,
} from "lucide-react";
import { label, type Snapshot } from "../../../../packages/protocol/src";
import { Seg, Empty } from "./components";
import { activities, type ActivityRow } from "./activity";

const sources = {
  flow: ["编排", Workflow],
  plan: ["编排", Workflow],
  agent: ["编排", Blocks],
  recipe: ["编排", Blocks],
  skill: ["编排", Blocks],
  build: ["构建", Workflow],
  task: ["监控", ClipboardList],
  tasks: ["监控", ClipboardList],
  log: ["监控", History],
  service: ["服务", Blocks],
  settings: ["设置", Settings],
  messages: ["消息", MessageCircle],
  change: ["消息", Inbox],
  pending: ["消息", Inbox],
} as const;

/** 紧凑列表聚合例行检查，展开后按来源筛选并保留单次执行入口。 */
export function Recent({
  state,
  open,
  more,
}: {
  state: Snapshot;
  open: (row: ActivityRow) => void;
  more?: () => void;
}) {
  const expanded = !!more;
  const [filter, setFilter] = useState(0);
  const tabs = ["全部", "监控", "编排", "构建", "服务", "消息", "设置"];
  // 切换筛选、更新时钟时复用同一份快照，避免重复整理历史执行。
  const history = useMemo(
    () => activities(state, !expanded),
    [state, expanded],
  );
  const rows = history
    .filter((r) => !filter || sources[r.target][0] === tabs[filter])
    .slice(0, expanded ? 100 : 6);
  const recent = usePagination(rows.length, filter);
  return (
    <>
      {expanded && (
        <div className="recent-filters">
          <Seg list={tabs} v={filter} set={setFilter} />
        </div>
      )}
      {recent.bar}
      {recent.slice(rows).map((row) => {
        const [, Icon] = sources[row.target];
        const warning = [
          "失败",
          "投递失败",
          "已中断",
          "提交未确认",
          "已拒绝",
        ].includes(row.outcome);
        return (
          <button
            key={row.key}
            className={"recent " + (warning ? "attention" : "")}
            onClick={() => open(row)}
          >
            <span className={"recent-icon source-" + row.target}>
              <Icon size={16} />
            </span>
            <span className="flex">
              <b>{row.title}</b>
              <small>
                {row.detail} ·{" "}
                <span
                  className={
                    warning ? "danger" : row.outcome === "未读" ? "accent" : ""
                  }
                >
                  {row.outcome}
                </span>
              </small>
            </span>
            <time>{label(row.time)}</time>
            <ChevronRight size={14} />
          </button>
        );
      })}
      {!rows.length && (
        <Empty title={filter ? "该分类暂无记录" : "暂无近期操作"} />
      )}
      {expanded && (
        <button className="widebtn" onClick={more}>
          查看任务执行记录 <ArrowRight size={14} />
        </button>
      )}
    </>
  );
}

// 只保存用户明确选择的宽度，窗口缩小产生的临时限制不覆盖偏好。
const railPreference = "workbench.recent";
type RailLayout = { collapsed: boolean; width?: number };

/** 无缓存、旧值无效或不允许访问存储时使用自适应布局。 */
function readRail(): RailLayout {
  try {
    const value = JSON.parse(localStorage.getItem(railPreference) ?? "null");
    return {
      collapsed: value?.collapsed === true,
      width:
        Number.isFinite(value?.width) && value.width > 0
          ? value.width
          : undefined,
    };
  } catch {
    return { collapsed: false };
  }
}

/** 工作台右栏与主列表独立滚动，拖动时只更新预览，放手后记住选择。 */
export function RecentRail({
  children,
  more,
}: {
  children: ReactNode;
  more: () => void;
}) {
  const rail = useRef<HTMLElement>(null);
  const [layout, setLayout] = useState(readRail);
  const [available, measure] = useState(window.innerWidth);
  const [preview, resize] = useState<number>();
  // 用起点和初始宽度计算距离，避免从分隔条边缘按下时跳动。
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const host = rail.current!.parentElement!;
    const observer = new ResizeObserver(() => measure(host.clientWidth));
    measure(host.clientWidth);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  // 最窄保留操作区，最宽给工作台留出筛选、统计和分页空间。
  const min = Math.min(272, Math.floor(available * 0.35));
  const max = Math.max(
    min,
    Math.floor(Math.min(available * 0.48, available - 496)),
  );
  /** 窗口或左侧导航发生变化时，按实际剩余宽度约束右栏。 */
  function fit(value: number) {
    return Math.min(max, Math.max(min, Math.round(value)));
  }
  const width = fit(preview ?? layout.width ?? available * 0.3);
  /** 与左侧导航一样，仅在此设备记忆布局。存储不可用时仍允许操作。 */
  function save(next: RailLayout) {
    setLayout(next);
    try {
      localStorage.setItem(railPreference, JSON.stringify(next));
    } catch {
      // 仍沿用当前页面中的选择。
    }
  }
  /** 取消拖动时丢弃预览，恢复上次已确认的宽度。 */
  function cancel() {
    drag.current = null;
    resize(undefined);
  }
  const title = layout.collapsed ? "展开最近执行" : "收起最近执行";
  return (
    <aside
      ref={rail}
      aria-label="最近执行"
      className="activity-panel"
      style={{ width: layout.collapsed ? undefined : width }}
    >
      {!layout.collapsed && (
        <div
          role="separator"
          className="activity-resize"
          tabIndex={0}
          aria-label="调整最近执行宽度"
          aria-orientation="vertical"
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={width}
          aria-valuetext={width + " 像素"}
          title="拖动调整宽度，双击恢复默认宽度"
          onDoubleClick={() => save({ collapsed: false })}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              cancel();
              return;
            }
            const step = e.shiftKey ? 32 : 8;
            const next = new Map([
              ["ArrowLeft", width + step],
              ["ArrowRight", width - step],
              ["Home", min],
              ["End", max],
            ]).get(e.key);
            if (next === undefined) return;
            e.preventDefault();
            save({ collapsed: false, width: fit(next) });
          }}
          onPointerDown={(e) => {
            if (e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, x: e.clientX, width };
          }}
          onPointerMove={(e) => {
            const start = drag.current;
            if (start?.id === e.pointerId)
              resize(fit(start.width + start.x - e.clientX));
          }}
          onPointerUp={(e) => {
            const start = drag.current;
            if (start?.id !== e.pointerId) return;
            if (start.x !== e.clientX)
              save({
                collapsed: false,
                width: fit(start.width + start.x - e.clientX),
              });
            cancel();
          }}
          onLostPointerCapture={cancel}
          onPointerCancel={cancel}
        />
      )}
      <div className="activity-heading">
        <button
          className="icon"
          title={title}
          aria-label={title}
          aria-expanded={!layout.collapsed}
          aria-controls="recent-body"
          onClick={() => save({ ...layout, collapsed: !layout.collapsed })}
        >
          {layout.collapsed ? (
            <PanelRightOpen size={17} />
          ) : (
            <PanelRightClose size={17} />
          )}
        </button>
        {!layout.collapsed && (
          <>
            <h2>最近执行</h2>
            <button className="link muted" onClick={more}>
              查看全部 <ArrowRight size={14} />
            </button>
          </>
        )}
      </div>
      <div id="recent-body" hidden={layout.collapsed}>
        {children}
      </div>
    </aside>
  );
}
