import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronRight, Ellipsis, type LucideIcon } from "lucide-react";
import { Icon } from "../shared/components";

/** 菜单超过右边界时向左展开，底部空间不足时上移。 */
function position(box: HTMLElement, x: number, y: number, left = x) {
  const right = window.innerWidth - box.offsetWidth - 8;
  box.style.left = Math.max(8, x <= right ? x : left - box.offsetWidth) + "px";
  box.style.top =
    Math.max(8, Math.min(y, window.innerHeight - box.offsetHeight - 8)) + "px";
}

/** 方向键只遍历当前层可用操作，子菜单通过左右键进出。 */
function navigate(e: KeyboardEvent<HTMLDivElement>) {
  if (e.nativeEvent.isComposing) return;
  const box = e.currentTarget;
  const target = e.target as HTMLElement;
  if (target.closest(".chat-menu") !== box) return;
  if (e.key === "ArrowRight" && target.hasAttribute("aria-haspopup")) {
    e.preventDefault();
    target.click();
    return;
  }
  if (e.key === "ArrowLeft" && box.classList.contains("chat-submenu")) {
    e.preventDefault();
    box.hidePopover();
    (box.previousElementSibling as HTMLButtonElement).focus();
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  e.preventDefault();
  const items = Array.from(
    box.querySelectorAll<HTMLButtonElement>(
      ":scope > button:enabled, :scope > .chat-submenu-item > button:enabled",
    ),
  );
  if (!items.length) return;
  const i = items.indexOf(target as HTMLButtonElement);
  const next =
    e.key === "Home"
      ? 0
      : e.key === "End"
        ? items.length - 1
        : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[next].focus();
}

/** 右键和更多按钮只定位本行菜单，打开时不触发会话选择或项目折叠。 */
export function MenuRow({
  label,
  className,
  row,
  children,
}: {
  label: string;
  className: string;
  row: ReactNode;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [point, setPoint] = useState<{ x: number; y: number }>();
  useLayoutEffect(() => {
    const box = menu.current;
    if (!point || !box) return;
    box.showPopover();
    position(box, point.x, point.y);
    box
      .querySelector<HTMLButtonElement>("button:enabled")
      ?.focus({ preventScroll: true });
    /** 尺寸变化后关闭旧坐标上的菜单，避免误操作。 */
    function close() {
      box?.hidePopover();
    }
    window.addEventListener("resize", close);
    return () => window.removeEventListener("resize", close);
  }, [point]);
  /** 键盘或更多按钮没有指针位置时，贴近触发控件显示。 */
  function below(target: HTMLElement) {
    const rect = target.getBoundingClientRect();
    setPoint({ x: rect.left, y: rect.bottom + 3 });
  }
  return (
    <div
      className={className}
      onContextMenu={(e) => {
        e.preventDefault();
        if (menu.current?.contains(e.target as Node)) return;
        if (!e.clientX && !e.clientY) below(e.currentTarget);
        else setPoint({ x: e.clientX, y: e.clientY });
      }}
      onKeyDown={(e) => {
        if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
        e.preventDefault();
        below(e.currentTarget);
      }}
    >
      {row}
      <Icon
        i={Ellipsis}
        size={16}
        label={label}
        cls="chat-more"
        aria-haspopup="menu"
        aria-expanded={!!point}
        onClick={(e) => below(e.currentTarget)}
      />
      <div
        ref={menu}
        className="chat-menu"
        popover="auto"
        aria-label={label}
        role="group"
        onBeforeToggle={(e) => {
          if (e.target === e.currentTarget && e.newState === "closed")
            setPoint(undefined);
        }}
        onKeyDown={navigate}
        onClick={(e) => {
          const button = (e.target as HTMLElement).closest("button");
          if (button && !button.hasAttribute("aria-haspopup"))
            menu.current?.hidePopover();
        }}
      >
        {point && children}
      </div>
    </div>
  );
}

/** 子菜单留在父菜单的原生浮层树内，鼠标横移、点击和键盘均可进入。 */
export function Submenu({
  label,
  icon: Glyph,
  children,
  disabled,
  title,
}: {
  label: string;
  icon: LucideIcon;
  children: ReactNode;
  disabled?: boolean;
  title?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // 允许指针斜向跨过相邻行，避免还没移入较长的子菜单就被收起。
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  /** 悬停只展示，不抢占焦点。点击或按右方向键后将焦点移入子菜单。 */
  function show(focus: boolean) {
    window.clearTimeout(timer.current);
    if (disabled || !box.current || !button.current) return;
    const menu = box.current;
    const rect = button.current.getBoundingClientRect();
    if (!menu.matches(":popover-open")) menu.showPopover();
    position(menu, rect.right, rect.top - 5, rect.left);
    if (focus) menu.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }
  return (
    <div
      className="chat-submenu-item"
      onPointerEnter={(e) => {
        window.clearTimeout(timer.current);
        if (e.pointerType === "mouse" && !box.current?.matches(":popover-open"))
          timer.current = window.setTimeout(() => show(false), 120);
      }}
      onPointerLeave={() => {
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(
          () => box.current?.hidePopover(),
          180,
        );
      }}
    >
      <button
        ref={button}
        aria-haspopup="menu"
        disabled={disabled}
        title={title}
        onClick={() => show(true)}
      >
        <Glyph size={16} />
        {label}
        <ChevronRight size={15} />
      </button>
      <div
        className="chat-menu chat-submenu"
        ref={box}
        popover="auto"
        role="group"
        aria-label={label}
        onKeyDown={navigate}
      >
        {children}
      </div>
    </div>
  );
}
