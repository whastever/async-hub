import {desktopLabels,displayLocale} from "../../desktop-language";
import { isolatedDevelopment } from "@orbit/protocol/data/development-mode";
import {DesktopPrefs} from "../settings/desktop-preferences";
import { useContext,useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  Network,
  Bot,
  Blocks,
  ClipboardCheck,
  Zap,
  FolderKanban,
  BookOpenText,
  ListTodo,
  GitBranch,
  History,
  Logs,
  Layers3,
  LayoutGrid,
  ListChecks,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Settings,
  Waypoints,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import type { Task } from "@orbit/protocol";
import { Icon, Logo, Mark } from "../shared/components";
import "./sidebar.css";

// 分组只关联独立页面，默认入口为第一个子页面。筛选和栏目由各页面自行管理。
const devGroup = {
  label: "研发工作区",
  icon: FolderKanban,
  children: [7, 8, 9],
};
const flowGroup = {
  label: "智能体编排",
  icon: Network,
  children: [12, 13, 16, 14, 15],
};
const buildGroup = { label: "构建管理", icon: Workflow, children: [5, 6] };
type Page = { label: string; icon: LucideIcon; parent?: typeof buildGroup };
export const pages: Page[] = [
  { label: "工作台", icon: LayoutGrid },
  { label: "任务管理", icon: Layers3 },
  { label: "执行记录", icon: History },
  { label: "对话", icon: MessagesSquare },
  { label: "设置", icon: Settings },
  { label: "构建任务", icon: ListChecks, parent: buildGroup },
  { label: "构建历史", icon: Logs, parent: buildGroup },
  { label: "需求工作区", icon: FolderKanban, parent: devGroup },
  { label: "个人待办", icon: ListTodo, parent: devGroup },
  { label: "多仓库", icon: GitBranch, parent: devGroup },
  { label: "研发助手", icon: BookOpenText },
  { label: "自动化", icon: Zap },
  { label: "任务编排", icon: Network, parent: flowGroup },
  { label: "智能体管理", icon: Bot, parent: flowGroup },
  { label: "运行与验收", icon: ClipboardCheck, parent: flowGroup },
  { label: "子流程库", icon: Layers3, parent: flowGroup },
  { label: "技能管理", icon: Blocks, parent: flowGroup },
  { label: "需求画布", icon: Waypoints },
];
// 只调整导航陈列，不改页面编号；通知、命令面板与历史记录沿用原跳转。
const navSections = [
  { label: "日常工作", entries: [0, 3, 10] },
  { label: "研发与交付", entries: [7, 17, 12, 5] },
  { label: "监控与自动化", entries: [1, 2, 11] },
];
// 窄窗口临时使用图标栏，恢复宽度后沿用用户手动选择。
const narrowWindow = window.matchMedia("(max-width: 1090px)");
const preference = "sidebar.compact";

/** 存储不可读时仍可在本次窗口中切换布局。 */
function initialCompact() {
  try {
    return localStorage.getItem(preference) === "true";
  } catch {
    return false;
  }
}

/** 限制角标宽度，完整未读数保留在辅助说明中。 */
function Count({ value }: { value: number }) {
  return value > 0 ? (
    <em aria-label={value + " 条未读"}>{value > 99 ? "99+" : value}</em>
  ) : null;
}

type SidebarProps = {
  page: number;
  unread: number;
  pins: Task[];
  go: (page: number) => void;
  openTask: (id: string) => void;
};

/** 模块和常用任务共享滚动区，手动折叠开关固定在侧栏底部。 */
export function Sidebar({ page, unread, pins, go, openTask }: SidebarProps) {
  const t = desktopLabels(displayLocale(useContext(DesktopPrefs).appliedPreferences?.language,navigator.language));
  const [compact, setCompact] = useState(initialCompact);
  const [narrow, setNarrow] = useState(narrowWindow.matches);
  const thin = narrow || compact;
  // 宽栏按模块分别记录开合，图标栏仍只显示一个浮层。
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});

  /** 从分组名称、键盘或外部入口进入时，只展开目标分组。 */
  function expandGroup(id: number) {
    setExpanded(current => current[id] ? current : { ...current, [id]: true });
  }
  useEffect(() => {
    const group = pages[page].parent?.children[0];
    if (group !== undefined) expandGroup(group);
  }, [page]);
  const [popup, setPopup] = useState<{ id: number; top: number }>();
  // 鼠标斜向移动到较靠下的子项时，会短暂离开图标的命中区域。
  const dismiss = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    /** 窗口缩放后悬浮位置失效，关闭旧菜单。 */
    function resize() {
      setNarrow(narrowWindow.matches);
      setPopup(undefined);
    }
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    if (!popup) return;
    /** 鼠标悬停也能打开菜单，焦点在正文时同样响应退出键。 */
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (document.activeElement?.closest(".nav-children"))
        trigger.current?.focus();
      setPopup(undefined);
    }
    document.addEventListener("keydown", escape);
    return () => {
      clearTimeout(dismiss.current);
      document.removeEventListener("keydown", escape);
    };
  }, [popup]);

  /** 只记录手动折叠，窗口宽度不覆盖用户偏好。 */
  function toggle() {
    setPopup(undefined);
    setCompact(!compact);
    try {
      localStorage.setItem(preference, String(!compact));
    } catch {
      // 本机偏好不可写时保留当前状态。
    }
  }
  /** 使用固定定位避开滚动区裁剪，子菜单太长时在内部滚动。 */
  function showMenu(id: number, button: HTMLButtonElement) {
    trigger.current = button;
    const top = button.getBoundingClientRect().top;
    setPopup({ id, top: Math.max(6, Math.min(top, window.innerHeight - 180)) });
  }
  /** 在两种布局下复用相同入口，切换后将键盘焦点交还图标。 */
  function navigate(id: number) {
    if (popup) {
      trigger.current?.focus({ preventScroll: true });
      setPopup(undefined);
    }
    go(id);
  }
  /** 分组名称进入默认页面，箭头单独切换该组的显示状态。 */
  function renderModule(id: number) {
    const { parent } = pages[id];
    const { label:source, icon: Glyph } = parent ?? pages[id];
    const label=t(source);
    const children = parent?.children;
    const open = thin ? popup?.id === id : !!expanded[id];
    const active = children ? children.includes(page) : page === id;
    const submenu = "sidebar-children-" + id;
    return (
      <div
        key={id}
        className="nav-module"
        onMouseEnter={() => {
          if (open) clearTimeout(dismiss.current);
        }}
        onMouseLeave={(e) => {
          if (
            thin &&
            open &&
            !e.currentTarget.querySelector(".nav-children:focus-within")
          )
            dismiss.current = setTimeout(() => setPopup(undefined), 180);
        }}
        onBlur={(e) => {
          if (thin && open && !e.currentTarget.contains(e.relatedTarget))
            setPopup(undefined);
        }}
      >
        <div className={"nav-row" + (active ? " selected" : "")}>
          <button
            className="nav-link"
            title={thin && children ? undefined : label}
            aria-label={id === 17 ? "打开需求画布" : label}
            aria-description={
              id === 0 && unread ? unread + " 条未读" : undefined
            }
            aria-current={active && !children ? "page" : undefined}
            aria-expanded={thin && children ? open : undefined}
            aria-controls={thin && open ? submenu : undefined}
            onMouseEnter={(e) => {
              if (thin && children) showMenu(id, e.currentTarget);
            }}
            onKeyDown={(e) => {
              if (e.key !== "ArrowRight" || !children) return;
              e.preventDefault();
              if (thin) showMenu(id, e.currentTarget);
              else if (!open) expandGroup(id);
              requestAnimationFrame(() =>
                document
                  .getElementById(submenu)
                  ?.querySelector("button")
                  ?.focus(),
              );
            }}
            onClick={() => {
              if (!thin && children) expandGroup(id);
              navigate(id);
            }}
          >
            <Glyph size={18} />
            {!thin && <span>{label}</span>}
            {id === 0 && <Count value={unread} />}
          </button>
          {children && !thin && (
            <button
              className="nav-arrow"
              aria-label={(open ? "收起" : "展开") + label + "子菜单"}
              aria-expanded={open}
              aria-controls={open ? submenu : undefined}
              onClick={() =>
                setExpanded(current => ({ ...current, [id]: !current[id] }))
              }
            >
              <ChevronRight size={15} />
            </button>
          )}
        </div>
        {children && open && (
          <div
            className="nav-children"
            style={
              thin && popup
                ? {
                    top: popup.top,
                    maxHeight: "calc(100dvh - " + (popup.top + 6) + "px)",
                  }
                : undefined
            }
            id={submenu}
          >
            <div role="group" aria-label={label + "子菜单"}>
              {thin && <strong>{label}</strong>}
              {children.map((child) => {
                const { label: name, icon: ChildIcon } = pages[child];
                return (
                  <button
                    key={child}
                    aria-current={page === child ? "page" : undefined}
                    onClick={() => navigate(child)}
                  >
                    <ChildIcon size={15} />
                    <span>{t(name)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  }
  return (
    <aside
      className={thin ? "sidebar compact" : "sidebar"}
      data-mac={navigator.platform.includes("Mac") || undefined}
    >
      <div className="window">
        <button
          className="brand"
          aria-label={isolatedDevelopment ? "Orbit Dev" : "Orbit"}
          title={isolatedDevelopment ? "Orbit Dev · 独立开发数据，后台调度与系统通知已停用" : "Orbit · 返回工作台"}
          onClick={() => go(0)}
        >
          <Logo />
          {!thin && <strong>Orbit</strong>}
          {isolatedDevelopment && <span className="development-badge">DEV</span>}
        </button>
      </div>
      <div className="nav-scroll" onScroll={() => setPopup(undefined)}>
        <nav aria-label="主导航">
          {navSections.map(({ label, entries }) => (
            <div
              key={label}
              className="nav-section"
              role="group"
              aria-label={t(label)}
            >
              {!thin && (
                <span className="nav-section-label" aria-hidden="true">
                  {t(label)}
                </span>
              )}
              {entries.map(renderModule)}
            </div>
          ))}
        </nav>
        {pins.length > 0 && (
          <div className="pins" role="group" aria-label="常用任务">
            {!thin && (
              <div className="pinlabel">
                <Pin size={13} />
                常用任务
              </div>
            )}
            {pins.map((t) => (
              <button
                key={t.id}
                className="nav-link"
                title={t.name}
                aria-label={t.name}
                onClick={() => openTask(t.id)}
              >
                <Mark s={t.s} size={17} />
                {!thin && <span>{t.name}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      {!narrow && (
        <Icon
          cls="nav-toggle"
          label={t(thin ? "展开侧栏" : "收起侧栏")}
          i={thin ? PanelLeftOpen : PanelLeftClose}
          onClick={toggle}
        />
      )}
    </aside>
  );
}
