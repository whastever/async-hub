import { Loading } from "./loading";
import { NativeSelect } from "./native-select";
import { highlightMatch } from "./search-match";
import React, {
  useState,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
} from "react";
import type { ReactNode, ButtonHTMLAttributes } from "react";
import type { LucideIcon } from "lucide-react";
import * as Switch from "@radix-ui/react-switch";
import { cva } from "class-variance-authority";
import orbitMark from "./orbit.svg";
import codexMark from "./service-icons/codex.svg";
import dingtalkMark from "./service-icons/dingtalk.png";
import jenkinsMark from "./service-icons/jenkins.svg";
import telegramMark from "./service-icons/telegram.svg";
import {
  label,
  next,
  frequencies,
  jenkins,
  telegram,
  codexService,
  serviceNames,
  week,
  scopes,
  selectedScopes,
  scopeSummary,
  queryRange,
  providers as sources,
  defaults as def,
  draft as rule,
  type Entry,
  type Draft,
  type Task,
  type Connection,
  type Change,
} from "../../../../packages/protocol/src";
import {
  Plus,
  ChevronRight,
  ChevronDown,
  Search,
  ArrowRight,
  ArrowLeft,
  Inbox,
  Check,
  X,
  Play,
  Trash2,
  CheckCircle2,
  Info,
  CalendarClock,
} from "lucide-react";
// 统一为图标按钮提供可访问名称。
function Icon({
  i: I,
  loading = false,
  label,
  onClick,
  cls = "",
  size = 17,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  i: LucideIcon;
  loading?: boolean;
  label: string;
  cls?: string;
  size?: number;
}) {
  return (
    <button
      className={"icon " + cls}
      onClick={onClick}
      title={label}
      aria-label={label}
      {...rest}
    >
      {loading ? <Loading size={size} /> : <I size={size} />}
      {children}
    </button>
  );
}
// 编号与协议中的服务顺序一致。DWS 使用其所关联的钉钉标识。
const serviceImages: Partial<Record<number, string>> = {
  2: dingtalkMark,
  [jenkins]: jenkinsMark,
  [telegram]: telegramMark,
  [codexService]: codexMark,
};
/** 复用本地品牌标识，纵向图稿在正方形内等比居中。 */
function Mark({ s = 0, size = 25 }) {
  const src = serviceImages[s];
  if (src)
    return (
      <img
        className="service-mark"
        src={src}
        width={size}
        height={size}
        alt={serviceNames[s]}
        draggable={false}
      />
    );
  return s === 0 ? (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-label="GitLab">
      <path
        fill="#E44324"
        d="M1 14 5.25 2Q6 .6 6.8 2L10 11H22L25.2 2Q26 .6 26.8 2L31 14Q32 18 29 21L16 30 3 21Q0 18 1 14Z"
      />
      <path
        fill="#FD7C32"
        d="M1 14 10 17 16 30 3 21Q0 18 1 14M31 14 22 17 16 30 29 21Q32 18 31 14"
      />
      <path fill="#FFB348" d="M5 16 16 22 27 16 16 30Z" />
    </svg>
  ) : (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-label="禅道">
      <path fill="#237DF4" d="M6 4h23L16 17H6l7-7H2z" />
      <path fill="#13B4BC" d="M3 28l13-13h10l-7 7h11l-4 6Z" />
      <path fill="#195DD9" d="M16 15h6l-6 6h-6z" />
    </svg>
  );
}
/** 下拉项和当前值共用图标位置，任务向导只列出可创建任务的来源。 */
export function ServiceTypeField({
  value,
  change,
  taskOnly = false,
}: {
  value: number;
  change?: (s: number) => void;
  taskOnly?: boolean;
}) {
  const options = taskOnly ? sources : serviceNames;
  return (
    <Field title="服务类型">
      <div className="auth-control">
        <span className="service-current" aria-hidden="true">
          <Mark s={value} size={19} />
        </span>
        {change ? (
          <NativeSelect
            className="service-type"
            aria-label="服务类型"
            value={value}
            onChange={(e) => change(Number(e.target.value))}
          >
            {options.map((name, i) => (
              <option key={i} value={i}>
                <span aria-hidden="true">
                  <Mark s={i} size={19} />
                </span>
                {name}
              </option>
            ))}
          </NativeSelect>
        ) : (
          <div className="auth-fixed">{serviceNames[value]}</div>
        )}
      </div>
    </Field>
  );
}
/** 标识由相邻的 Orbit 字标或按钮名称提供读屏文本，避免重复朗读。 */
function Logo({ size = 28 }: { size?: number }) {
  return (
    <img src={orbitMark} width={size} height={size} alt="" draggable={false} />
  );
}
/** 用原生折叠控件保留键盘操作和独立展开状态。刷新快照时只更新摘要和详情。 */
function ServiceRow({
  id,
  service,
  name,
  account,
  usage,
  status,
  onOpenChange,
  children,
}: {
  id: string;
  service: number;
  name: string;
  account: string;
  usage: ReactNode;
  status: ReactNode;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <article className="service">
      <details
        onToggle={onOpenChange && ((e) => onOpenChange(e.currentTarget.open))}
      >
        <summary id={"service-" + id} className="service-grid">
          <span className="service-name">
            <Mark s={service} />
            <b title={name}>{name}</b>
          </span>
          <span className="service-account" title={account}>
            {account}
          </span>
          <span className="service-usage">{usage}</span>
          <span>{status}</span>
          <ChevronRight
            size={17}
            aria-hidden="true"
            className="service-chevron"
          />
        </summary>
        <div className="service-detail">{children}</div>
      </details>
    </article>
  );
}
// 状态只用文字也可辨认。
function Badge({
  children,
  tone = "",
}: {
  children: ReactNode;
  tone?: string;
}) {
  return <span className={"badge " + tone}>{children}</span>;
}
// 用当前筛选值驱动紧凑分段选项。
function Seg({
  list,
  v,
  set,
  hints,
  disabledIndex,
}: {
  list: string[];
  hints?: string[];
  disabledIndex?: number;
  v: number;
  set: (i: number) => void;
}) {
  return (
    <>
      <div className="seg">
        {list.map((l, i) => (
          <button
            type="button"
            key={i}
            aria-pressed={v === i}
            disabled={i === disabledIndex}
            onClick={() => set(i)}
          >
            {l}
          </button>
        ))}
      </div>
      {hints?.[v] && (
        <span className="seg-hint" title={hints[v]}>
          {hints[v]}
        </span>
      )}
    </>
  );
}
// 开关支持键盘切换，禁用选项不能触发。
const switchStyles = cva("toggle inline-flex items-center", {
  variants: { on: { true: "on", false: "" } },
});
/** 使用 shadcn 的 Radix Switch 组合方式，保留原型尺寸与系统键盘行为。 */
function Toggle({
  on,
  change,
  label,
  disabled,
}: {
  on: boolean;
  change: (on: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <Switch.Root
      disabled={disabled}
      className={switchStyles({ on })}
      checked={on}
      aria-label={label}
      onCheckedChange={change}
    >
      <Switch.Thumb asChild>
        <i />
      </Switch.Thumb>
    </Switch.Root>
  );
}
/** 分支和分组保留原始输入。仅选择模式将搜索词留在浮层，选定后才通知表单。 */
function SearchSelect({
  label,
  value,
  options,
  placeholder,
  onChange,
  maxLength,
  allowCustom = false,
  selectionOnly = false,
  emptyText,
}: {
  label: string;
  value: string;
  options: string[];
  placeholder: string;
  onChange: (value: string) => void;
  maxLength?: number;
  allowCustom?: boolean;
  selectionOnly?: boolean;
  emptyText?: ReactNode;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // 重新展开时展示所有候选，避免已选值把列表过滤到只剩一项。
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const open = query !== null;
  const term = query?.toLowerCase();
  const matches = term
    ? options.filter((o) => o.toLowerCase().includes(term))
    : options;
  // 完整分支名也可能是其他分支的前缀，按回车时优先保留精确匹配。
  const selected = matches.indexOf(value);
  const active =
    cursor ??
    (term && !allowCustom && (selectionOnly || selected < 0) ? 0 : selected);
  const activeId = open && matches[active] ? id + "-" + active : undefined;

  useLayoutEffect(() => {
    if (open) list.current?.showPopover();
    else list.current?.hidePopover();
  }, [open]);
  useLayoutEffect(() => {
    if (activeId)
      document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
    else if (list.current) list.current.scrollTop = 0;
  }, [activeId, query]);

  /** 展开后定位到当前值，未选择时不预填第一项。 */
  function expand() {
    setQuery("");
    setCursor(null);
  }
  /** 选项使用原始大小写和完整路径，选择后焦点留在输入框。 */
  function choose(option: string) {
    onChange(option);
    setQuery(null);
    input.current?.focus();
  }
  /** 输入法组词期间不接管按键，首次 Esc 仅收起候选，避免误关抽屉。 */
  function navigate(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) {
        expand();
        if (selected >= 0) return;
      }
      const down = e.key === "ArrowDown";
      const last = matches.length - 1;
      if (!open || active < 0) setCursor(down ? 0 : last);
      else setCursor(Math.max(0, Math.min(last, active + (down ? 1 : -1))));
    } else if (open && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setQuery(null);
    } else if (open && e.key === "Enter" && matches[active]) {
      e.preventDefault();
      choose(matches[active]);
    }
  }
  return (
    <div className="select search-select">
      <Search size={15} aria-hidden="true" />
      <input
        ref={input}
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        autoComplete="off"
        placeholder={placeholder}
        maxLength={maxLength}
        value={selectionOnly && open ? query : value}
        title={selectionOnly && !open ? value : undefined}
        onFocus={(event) => {
          if (selectionOnly) event.currentTarget.select();
        }}
        onClick={() => {
          if (!open) expand();
        }}
        onChange={(e) => {
          const next = e.target.value;
          if (!selectionOnly) onChange(next);
          setQuery(next);
          setCursor(null);
        }}
        onKeyDown={navigate}
        onBlur={() => setQuery(null)}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label={(open ? "收起" : "展开") + label + "候选"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          input.current?.focus();
          if (open) setQuery(null);
          else expand();
        }}
      >
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div
        ref={list}
        popover="manual"
        id={id}
        role="listbox"
        aria-label={label + "候选"}
        onMouseDown={(e) => e.preventDefault()}
      >
        {open &&
          matches.map((option, i) => {
            const start = term ? option.toLowerCase().indexOf(term) : -1;
            return (
              <div
                key={option}
                id={id + "-" + i}
                role="option"
                data-active={i === active}
                aria-selected={value === option}
                onClick={() => choose(option)}
              >
                <span>
                  {start >= 0 && query ? (
                    <>
                      {option.slice(0, start)}
                      <mark>{option.slice(start, start + query.length)}</mark>
                      {option.slice(start + query.length)}
                    </>
                  ) : (
                    option
                  )}
                </span>
                {value === option && <Check size={15} aria-hidden="true" />}
              </div>
            );
          })}
        {open && !matches.length && (
          <div
            className="select-empty"
            role={React.isValidElement(emptyText) ? undefined : "status"}
          >
            {emptyText ??
              (allowCustom ? "可直接输入新分组" : "没有匹配的分支或标签")}
          </div>
        )}
      </div>
    </div>
  );
}
/** 数字索引选项沿用原有的筛选值。 */
function Select({
  v,
  set,
  options,
  label,
  cls = "",
}: {
  v: number;
  set: (i: number) => void;
  options: string[];
  label: string;
  cls?: string;
}) {
  return (
    <NativeSelect
      className={cls}
      aria-label={label}
      value={v}
      onChange={(e) => set(+e.target.value)}
    >
      {options.map((l, i) => (
        <option value={i} key={i}>
          {l}
        </option>
      ))}
    </NativeSelect>
  );
}
// 主页面、设置模块和弹层各自提供底栏，避免嵌套列表把分页条放到外层。
export const PageFooter = React.createContext<HTMLDivElement | null>(null);

/** 让深层列表把分页条放到滚动区外，正文和弹窗操作按钮均不被遮挡。 */
export function PageBody({
  className,
  children,
  ref,
}: {
  className: "content" | "sheetbody" | "settings-content";
  children: ReactNode;
  ref?: React.Ref<HTMLElement>;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return (
    <PageFooter.Provider value={host}>
      <section className={className} ref={ref}>
        {children}
      </section>
      <div className="page-slot" ref={setHost} />
    </PageFooter.Provider>
  );
}

// 系统通知等外部跳转也必须先经过弹窗的未保存确认。
export type ExitGuard = React.RefObject<((next: () => void) => void) | null>;

/** 抽屉允许点击遮罩关闭，居中弹窗保留遮罩保护。所有关闭请求统一检查草稿。 */
function Sheet({
  title,
  heading,
  close,
  children,
  foot,
  center = false,
  back,
  wide = false,
  dirty = false,
  exitGuard,
}: {
  title: string;
  /** 自定义标题区仍以纯文本 title 作为弹窗的无障碍名称。 */
  heading?: ReactNode;
  close: () => void;
  back?: (() => void) | null;
  children: ReactNode;
  foot?: ReactNode | ((requestClose: () => void) => ReactNode);
  wide?: boolean;
  center?: boolean;
  dirty?: boolean;
  exitGuard?: ExitGuard;
}) {
  const root = useRef<HTMLDialogElement>(null);
  // 保存用户原本要执行的关闭或跳转动作，选择继续编辑时直接丢弃该动作。
  const [pending, setPending] = useState<() => void>();
  // 在移除对话框节点前关闭，让浏览器把键盘焦点还给打开它的按钮。
  useLayoutEffect(() => {
    const d = root.current!;
    d.showModal();
    return () => d.close();
  }, []);
  useEffect(() => {
    if (!exitGuard || !dirty) return;
    exitGuard.current = (next) => setPending(() => next);
    return () => {
      exitGuard.current = null;
    };
  }, [dirty, exitGuard]);
  /** 只拦截会丢弃输入的关闭操作，保存成功和表单内返回不走此入口。 */
  function requestClose() {
    if (dirty) setPending(() => close);
    else close();
  }
  const footer = typeof foot === "function" ? foot(requestClose) : foot;
  const sheet = (
    <dialog
      ref={root}
      closedby={center ? "closerequest" : "any"}
      className={(center ? "modal" : "drawer") + (wide ? " wide" : "")}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        // React 会把内层确认框的取消事件传给外层，Esc 只能关闭当前一层。
        e.stopPropagation();
        requestClose();
      }}
    >
      <div className="sheet">
        <div className="sheethead">
          {back && <Icon i={ArrowLeft} label="返回" onClick={back} />}
          {heading ?? <h2>{title}</h2>}
          <Icon i={X} label="关闭" onClick={requestClose} />
        </div>
        <PageBody className="sheetbody">{children}</PageBody>
        {footer && <div className="sheetfoot">{footer}</div>}
      </div>
    </dialog>
  );
  return (
    <>
      {sheet}
      {pending && (
        <Sheet
          center
          title="放弃未保存的更改？"
          close={() => setPending(undefined)}
          foot={
            <>
              <button className="btn" onClick={() => setPending(undefined)}>
                继续编辑
              </button>
              <button
                className="btn danger"
                onClick={() => {
                  // 放行原跳转，避免主窗口再次触发同一确认。
                  if (exitGuard) exitGuard.current = null;
                  pending();
                }}
              >
                放弃更改
              </button>
            </>
          }
        >
          <p>关闭后，本次修改将丢失。</p>
        </Sheet>
      )}
    </>
  );
}
// 分隔详情中成组的字段。
function KV({ data }: { data: ReactNode[][] }) {
  return (
    <div className="kv">
      {data.map(([a, b]) => (
        <div key={String(a)}>
          <span>{a}</span>
          <div>{b}</div>
        </div>
      ))}
    </div>
  );
}
// 按展示类型统一变化标签。
function Kind({ x }: { x: Change }) {
  return (
    <Badge
      tone={
        (
          {
            新增审核: "blue",
            新提交: "purple",
            重新激活: "orange",
            新指派: "cyan",
            转为正式: "green",
          } as Record<string, string>
        )[x.type.split(" · ")[0]]
      }
    >
      {x.type}
    </Badge>
  );
}
// 未匹配筛选条件时提供恢复操作。
function Empty({ title, reset }: { title: string; reset?: () => void }) {
  return (
    <div className="empty">
      <Inbox size={31} />
      <b>{title}</b>
      {reset && (
        <button className="link" onClick={reset}>
          清除筛选
        </button>
      )}
    </div>
  );
}

// 指标图聚合本地执行与变化数据，条形图展示检查次数。
function Trend({
  data,
  bars = false,
  id,
}: {
  data: number[];
  bars?: boolean;
  id: number;
}) {
  const w = 140,
    h = 46,
    dx = 134 / (data.length - 1),
    max = Math.max(1, ...data);
  const pts = data.map((v, i) => [3 + i * dx, h - 5 - (v / max) * 33]);
  const d = pts
    .map(([x, y], i) => {
      if (!i) return "M" + x + " " + y;
      let [px, py] = pts[i - 1];
      return (
        "C" +
        (px + dx * 0.47) +
        " " +
        py +
        " " +
        (x - dx * 0.47) +
        " " +
        y +
        " " +
        x +
        " " +
        y
      );
    })
    .join(" ");
  return (
    <svg className="trend" viewBox="0 0 140 50" aria-hidden="true">
      {bars ? (
        data.map((v, i) => (
          <rect
            key={i}
            x={(i * w) / data.length + 1}
            y={44 - (v / max) * 38}
            width={w / data.length - 3}
            height={(v / max) * 38 + 2}
            rx="2.3"
            fill="currentColor"
            opacity={0.32 + (0.63 * v) / max}
          />
        ))
      ) : (
        <>
          <defs>
            <linearGradient id={"g" + id} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="currentColor" stopOpacity=".22" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path fill={"url(#g" + id + ")"} d={d + " L137 49 H3Z"} />
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth={2.25}
            strokeLinecap="round"
            d={d}
          />
          <circle cx="137" cy={pts.at(-1)![1]} r="3" fill="currentColor" />
        </>
      )}
    </svg>
  );
}
// 单条变化。打开详情后由引擎持久化已读状态。
function ChangeRow({
  x,
  open,
  query,
}: {
  query?: string;
  x: Change;
  open: (x: Change) => void;
}) {
  return (
    <button
      className={"change " + (x.read ? "read" : "")}
      onClick={() => open(x)}
    >
      <i className="unread" />
      <span className="tile">
        <Mark s={x.s} size={23} />
      </span>
      <div className="flex">
        <div className="rowtitle">
          <b>{highlightMatch(x.title, query)}</b>
        </div>
        <div className="meta">
          <Kind x={x} />
          <span>
            {highlightMatch(x.repo, query)}{" "}
            <em>{highlightMatch(x.code, query)}</em>
          </span>
          <u />
          {x.who}
        </div>
      </div>
      <time>{label(x.time)}</time>
      <ChevronRight className="chev" size={15} />
    </button>
  );
}
// 表单字段容器。
function Field({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="field">
      <label>{title}</label>
      {children}
    </div>
  );
}
// 设置行布局，左侧描述用途，右侧为操作。
function Option({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="option">
      <div className="flex">
        <b>{title}</b>
        {hint && <p>{hint}</p>}
      </div>
      {children}
    </div>
  );
}
// 创建和编辑任务共用一套状态，试查只读当前服务。
function Wizard({
  edit,
  conns,
  close,
  save,
  addConn,
}: {
  edit?: Task;
  conns: Connection[];
  close: () => void;
  save: (d: Draft) => Promise<void>;
  addConn: (s: number, cb: (c: Connection) => void) => void;
}) {
  const [draft, set] = useState<Draft>(
      edit || {
        ...def,
        name: "",
        conn: conns.find((c) => c.s === 0 && c.active)?.id || "",
      },
    ),
    [step, setStep] = useState(0),
    [tested, setPreview] = useState<Entry[] | null>(null),
    [pending, busy] = useState(false),
    [error, setError] = useState("");
  // 修改任意参数后使上次试查结果失效。
  function patch(obj: Partial<Draft>) {
    set({ ...draft, ...obj });
    setPreview(null);
    setError("");
  }
  const d = draft,
    selected = selectedScopes(d),
    cs = conns.filter((c) => c.s === d.s && c.active),
    connection = cs.find((c) => c.id === d.conn);
  const names = ["选择模板", "查询范围", "执行计划", "试查确认"];
  /** 只保存勾选项，剩一项时还原为单选任务格式。 */
  function updateScopes(list: typeof selected) {
    patch(
      list.length === 1
        ? { scope: list[0].kind, target: list[0].target }
        : { scope: list, target: "" },
    );
  }
  /** GitLab 可叠加范围，禅道切换时只保留新选项。 */
  function toggleScope(kind: number, checked: boolean) {
    const item = { kind, target: "" };
    if (d.s) return updateScopes([item]);
    updateScopes(
      checked ? [...selected, item] : selected.filter((x) => x.kind !== kind),
    );
  }
  // 检查前置条件、有效范围以及时段重叠。
  async function proceed() {
    if (step === 0 && (!d.name.trim() || !connection))
      return setError("请填写任务名称并选择可用的服务");
    if (step === 1) {
      const valid = queryRange.safeParse(d);
      if (!valid.success) return setError(valid.error.issues[0].message);
    }
    if (step === 2) {
      if ((d.freq === 0 || d.freq === 2) && !d.days.length)
        return setError("请至少选择一天");
      if (
        d.freq === 0 &&
        (!Number.isInteger(+d.gap) || d.gap < 1 || d.gap > 1440)
      )
        return setError("间隔应为 1 至 1440 之间的整数");
      if (
        d.freq === 0 &&
        d.slots.some(
          ([a, b], i) =>
            !a ||
            !b ||
            a >= b ||
            d.slots.some(([x, y], j) => i !== j && a < y && x < b),
        )
      )
        return setError("请检查时间顺序，多个时段不能重叠");
      if ([1, 2].includes(d.freq) && !d.at) return setError("请选择执行时间");
    }
    if (step >= 2) {
      const valid = rule.safeParse(d);
      if (!valid.success) return setError(valid.error.issues[0].message);
      if (step === 3) {
        busy(true);
        try {
          await save(valid.data);
        } catch (e) {
          setError((e as Error).message);
        } finally {
          busy(false);
        }
        return;
      }
    }
    setError("");
    setStep(step + 1);
  }
  /** 试查不写快照，不触发业务通知。 */
  async function preview() {
    busy(true);
    setError("");
    try {
      setPreview(await window.hub.call({ op: "preview", data: d }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busy(false);
    }
  }
  return (
    <Sheet
      center
      wide
      title={edit ? "编辑任务" : "新建任务"}
      close={close}
      foot={
        <>
          {error && (
            <span role="alert" className="danger">
              {error}
            </span>
          )}
          <button
            className="btn"
            disabled={pending}
            onClick={() => {
              if (step) {
                setStep(step - 1);
                setError("");
              } else close();
            }}
          >
            {step ? "上一步" : "取消"}
          </button>
          <button className="btn primary" disabled={pending} onClick={proceed}>
            {step === 3 ? "保存任务" : "下一步"}
            {step !== 3 && <ArrowRight size={15} />}
          </button>
        </>
      }
    >
      <div className="steps">
        {names.map((n, i) => (
          <React.Fragment key={n}>
            {i > 0 && <i />}
            <span className={step >= i ? "active" : ""}>
              <em>{step > i ? <Check size={13} /> : i + 1}</em>
              {n}
            </span>
          </React.Fragment>
        ))}
      </div>
      {step === 0 && (
        <>
          <Field title="任务模板">
            <div className="templates">
              {sources.map((l, s) => (
                <button
                  key={l}
                  aria-pressed={s === d.s}
                  onClick={() =>
                    s !== d.s &&
                    patch({
                      s: s as 0 | 1,
                      scope: 0,
                      target: "",
                      conn: conns.find((c) => c.s === s && c.active)?.id || "",
                    })
                  }
                >
                  <Mark s={s} size={29} />
                  <div>
                    <b>
                      {l} {s ? "Bug" : "MR"}
                    </b>
                    <p>{s ? "跟踪缺陷状态" : "检查合并请求"}</p>
                  </div>
                  {d.s === s && <CheckCircle2 size={17} />}
                </button>
              ))}
            </div>
          </Field>
          <Field title="任务名称">
            <input
              aria-label="任务名称"
              autoFocus
              maxLength={64}
              placeholder={d.s ? "例如，本周缺陷跟踪" : "例如，前端组代码审核"}
              value={d.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </Field>
          <Field title="服务">
            <div className="line">
              {cs.length > 0 && (
                <NativeSelect
                  aria-label="服务"
                  value={d.conn}
                  onChange={(e) => patch({ conn: e.target.value })}
                >
                  <option value="">选择服务</option>
                  {cs.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {c.host}
                    </option>
                  ))}
                </NativeSelect>
              )}
              <button
                className="btn"
                onClick={() =>
                  addConn(d.s, (c) =>
                    patch({
                      conn: c.id,
                      s: c.s,
                      scope: c.s === d.s ? d.scope : 0,
                      target: c.s === d.s ? d.target : "",
                    }),
                  )
                }
              >
                <Plus size={15} />
                添加服务
              </button>
            </div>
          </Field>
          <div className="note">
            <Info size={16} />
            {connection
              ? "已验证账号 · " + connection.user
              : "请先添加可信服务并验证读取权限。"}
          </div>
        </>
      )}
      {step === 1 && (
        <>
          <Field title={d.s ? "关注范围" : "关注范围（可多选）"}>
            <div
              className={d.s ? undefined : "mr-scopes"}
              role={d.s ? "radiogroup" : "group"}
              aria-label="关注范围"
            >
              {scopes[d.s].map((name, kind) => (
                <label className="radio" key={name}>
                  <input
                    type={d.s ? "radio" : "checkbox"}
                    name="scope"
                    checked={selected.some((item) => item.kind === kind)}
                    onChange={(e) => toggleScope(kind, e.target.checked)}
                  />
                  {name}
                </label>
              ))}
            </div>
          </Field>
          {selected
            .filter(({ kind }) => kind >= (d.s ? 1 : 2))
            .map(({ kind, target }) => {
              const title = d.s ? "需求编号" : scopes[0][kind] + "路径或 ID";
              return (
                <Field key={kind} title={title}>
                  <input
                    aria-label={title}
                    placeholder={
                      d.s
                        ? "例如 42"
                        : kind === 2
                          ? "多个用逗号分隔，如 frontend/web, 128"
                          : "多个用逗号分隔，如 frontend, 36"
                    }
                    value={target}
                    onChange={(e) =>
                      updateScopes(
                        selected.map((item) =>
                          item.kind === kind
                            ? { kind, target: e.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                </Field>
              );
            })}
          {d.s === 1 ? (
            <div className="templates">
              {[
                [
                  "status",
                  "Bug 状态",
                  ["未关闭", "激活", "已解决", "已关闭", "全部状态"],
                ],
                ["priority", "优先级", ["全部优先级", "P1", "P2", "P3", "P4"]],
              ]
                .map((raw) => raw as ["status" | "priority", string, string[]])
                .map(([k, l, list]) => (
                  <Field key={k} title={l}>
                    <Select
                      label={l}
                      options={list}
                      set={(i) => patch({ [k]: list[i] })}
                      v={list.indexOf(d[k])}
                    />
                  </Field>
                ))}
            </div>
          ) : (
            <div className="note">
              <Info size={16} />
              仅检查开放的
              MR，命中任一范围即可。重复项只计一次，草稿转正式后提醒。
            </div>
          )}
        </>
      )}
      {step === 2 && (
        <>
          <Field title="触发方式">
            <Seg
              list={frequencies}
              v={d.freq}
              set={(freq) => patch({ freq })}
            />
          </Field>
          {d.freq === 0 && (
            <div className="line">
              每{" "}
              <input
                aria-label="间隔分钟"
                className="tiny"
                type="number"
                min={1}
                value={d.gap}
                onChange={(e) => patch({ gap: +e.target.value })}
              />{" "}
              分钟检查一次
            </div>
          )}
          {[0, 2].includes(d.freq) && (
            <Field title="执行日期">
              <div className="days">
                {week.map((w, i) => (
                  <button
                    key={w}
                    aria-pressed={d.days.includes(i)}
                    onClick={() =>
                      patch({
                        days: d.days.includes(i)
                          ? d.days.filter((n) => n !== i)
                          : [...d.days, i],
                      })
                    }
                  >
                    {w}
                  </button>
                ))}
              </div>
            </Field>
          )}
          {d.freq === 0 ? (
            <Field title="执行时段">
              {d.slots.map((pair, i) => (
                <div className="line timepair" key={i}>
                  {pair.map((x, j) => (
                    <React.Fragment key={j}>
                      {j > 0 ? "至" : ""}
                      <input
                        aria-label={"时段" + (i + 1) + (j ? "结束" : "开始")}
                        type="time"
                        value={x}
                        onChange={(e) =>
                          patch({
                            slots: d.slots.map((p, k) =>
                              k === i
                                ? (p.map((v, m) =>
                                    m === j ? e.target.value : v,
                                  ) as [string, string])
                                : p,
                            ),
                          })
                        }
                      />
                    </React.Fragment>
                  ))}
                  <Icon
                    i={Trash2}
                    disabled={d.slots.length === 1}
                    label="移除时段"
                    onClick={() =>
                      patch({ slots: d.slots.filter((_, k) => i !== k) })
                    }
                  />
                </div>
              ))}
              <button
                className="link"
                onClick={() =>
                  patch({ slots: [...d.slots, ["19:00", "20:00"]] })
                }
              >
                <Plus size={14} />
                添加时段
              </button>
            </Field>
          ) : (
            d.freq !== 3 && (
              <Field title="执行时间">
                <input
                  aria-label="执行时间"
                  type="time"
                  value={d.at}
                  onChange={(e) => patch({ at: e.target.value })}
                />
              </Field>
            )
          )}
          <Option title="系统通知" hint="关闭后仍在工作台保留未读变化">
            <Toggle
              label="系统通知"
              on={d.notify}
              change={(notify) => patch({ notify })}
            />
          </Option>
          <div className="note">
            <CalendarClock size={16} />
            下次执行　{nextLabel(d)}　·　
            {Intl.DateTimeFormat().resolvedOptions().timeZone}
          </div>
        </>
      )}
      {step === 3 && (
        <>
          <div className="lead">
            <Mark s={d.s} />
            <h2>{d.name}</h2>
          </div>
          <KV
            data={[
              ["服务", connection?.name],
              ["关注范围", scopeSummary(d)],
              ...(d.s ? [["筛选", d.status + " · " + d.priority]] : []),
              ["执行规则", period(d)],
              ["下次执行", nextLabel(d)],
              ["系统通知", d.notify ? "开启" : "静音"],
            ]}
          />
          <div className="between">
            <b>试查预览</b>
            <button className="btn" disabled={pending} onClick={preview}>
              <Play size={14} />
              试查
            </button>
          </div>
          {tested ? (
            <>
              <p className="positive">
                匹配 {tested.length} 条，最多预览 5 条，不写入执行记录
              </p>
              {tested.slice(0, 5).map((x) => (
                <div key={x.key} className="radio">
                  {x.code}　{x.title}
                </div>
              ))}
            </>
          ) : (
            <p>
              {pending ? <Loading>正在查询…</Loading> : "试查使用只读接口。"}
              首次正式检查建立基准，不发送通知。
            </p>
          )}
        </>
      )}
    </Sheet>
  );
}

/** 任务列表使用引擎持久化时间，向导预览复用同一计算规则。 */
function nextLabel(d: Draft) {
  return !d.on ? "已暂停" : d.freq === 3 ? "仅手动" : label(next(d));
}
/** 将任务规则转换为界面简述。 */
function period(d: Draft) {
  return d.freq === 0
    ? "每 " + d.gap + " 分钟"
    : d.freq === 3
      ? "仅手动"
      : frequencies[d.freq].slice(0, 2) + " " + d.at;
}
export {
  ServiceRow,
  Icon,
  Mark,
  Logo,
  Badge,
  Seg,
  Toggle,
  NativeSelect,
  SearchSelect,
  Select,
  Sheet,
  KV,
  Kind,
  Empty,
  Trend,
  ChangeRow,
  Field,
  Option,
  Wizard,
  period,
};
