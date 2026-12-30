import { CapabilityDetails } from "../../settings/models/model-capabilities";
import { DesktopPrefs } from "../../settings/desktop-preferences";
import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Search, Settings, Zap } from "lucide-react";
import {
  enabledModels,
  httpEfforts,
  modelDestination,
  modelRoute,
  type ChatChoice,
  type CodexModel,
  type ModelProvider,
} from "@orbit/protocol";
import { ProviderIcon } from "../../settings/models/model-catalog";
import { modelChoice, usable } from "../../settings/models/model-settings";
import codexMark from "../../shared/service-icons/codex.svg";
import "./chat-model-picker.css";

type Props = {
  providers: ModelProvider[];
  choice?: ChatChoice;
  codexModel?: CodexModel;
  capabilities?:import("@orbit/protocol").ModelCapabilities;
  refresh:()=>void;
  hint?: string;
  disabled: boolean;
  settings?: () => void;
  select: (choice: ChatChoice) => void;
  tune: (choice: ChatChoice) => void;
};

/** 仅美化无别名的 GPT 编号，选择、搜索和请求始终保留原始模型 ID。 */
function displayModel(provider: ModelProvider, id: string) {
  const { name } = modelRoute(provider, id);
  return name === id && name.startsWith("gpt-")
    ? name
        .replace(/^gpt/, "GPT")
        .replace(/-[a-z]/g, (part) => part.toUpperCase())
    : name;
}

/** 优先使用用户上传的图标，本地账号使用内置 Codex 标识。 */
function ModelIcon({
  provider,
  size = 18,
}: {
  provider: ModelProvider;
  size?: number;
}) {
  return (
    <ProviderIcon
      size={size}
      icon={
        provider.icon ?? (provider.protocol === "codex" ? codexMark : undefined)
      }
    />
  );
}

/** 保持未知档位的原名，避免将新模型的不同档位合并成同一选项。 */
function effortName(value: string) {
  if (value === "auto") return "自动";
  if (value === "xhigh") return "XHigh";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** 只展示当前协议和模型支持的参数。目录未就绪时仍允许清除历史速度。 */
function ModelTuning({
  choice,
  codexModel,
  tune,
  disabled,
}: Pick<Props, "codexModel" | "tune" | "disabled"> & { choice: ChatChoice }) {
  const local = choice.protocol === "codex";
  const options = local
    ? (codexModel?.efforts ?? [])
    : choice.protocol === "messages"
      ? []
      : Object.keys(httpEfforts);
  const available =
    options.length && !options.includes("auto") && !codexModel?.defaultEffort
      ? ["auto", ...options]
      : options;
  const hidden = useContext(DesktopPrefs).hiddenEfforts;
  const efforts = available.filter((v) => !hidden?.includes(v));
  const index = efforts.indexOf(choice.effort);
  const last = efforts.length - 1;
  const speed = choice.speed ?? codexModel?.defaultSpeed;
  return (
    <>
      {/* 隐藏已选档不会代替用户改写请求，仍允许显式选择其他可见档。 */}
      {available.length > 0 && index < 0 && (
        <div className="model-effort">
          <div className="model-setting-label">当前推理强度 · {effortName(choice.effort)}</div>
          {efforts.length ? (
            <select
              aria-label="选择可见推理强度"
              disabled={disabled}
              value=""
              onChange={(e) => tune({ ...choice, effort: e.target.value })}
            >
              <option disabled value="">
                选择其他档位
              </option>
              {efforts.map((v) => (
                <option key={v} value={v}>
                  {effortName(v)}
                </option>
              ))}
            </select>
          ) : (
            <small>可用档位已隐藏，可在通用设置中恢复。</small>
          )}
        </div>
      )}
      {index >= 0 && (
        <div className="model-effort">
          <div className="model-setting-label">
            推理强度 <strong>{effortName(choice.effort)}</strong>
          </div>
          {last > 0 && (
            <>
              <input
                type="range"
                aria-label="推理强度"
                min={0}
                max={last}
                step={1}
                value={index}
                aria-valuetext={effortName(choice.effort)}
                disabled={disabled}
                style={{
                  backgroundSize: `calc(11px + (100% - 22px) * ${index / last}) 100%`,
                }}
                onChange={(e) =>
                  tune({
                    ...choice,
                    effort: efforts[e.currentTarget.valueAsNumber],
                  })
                }
              />
              <div className="model-effort-ticks" aria-hidden>
                {efforts.map((v, i) => (
                  <i
                    key={v}
                    className={
                      i === index ? "current" : i < index ? "past" : ""
                    }
                  />
                ))}
              </div>
              <div className="model-endpoints">
                <span>{effortName(efforts[0])}</span>
                <span>{effortName(efforts[last])}</span>
              </div>
            </>
          )}
        </div>
      )}
      {local && (codexModel?.fastTier || choice.speed) && (
        <div className="model-speed">
          <div className="model-setting-label">
            速率
            {choice.speed && (
              <button
                disabled={disabled}
                onClick={() => tune({ ...choice, speed: undefined })}
              >
                恢复默认
              </button>
            )}
          </div>
          {codexModel?.fastTier && (
            <div
              role="group"
              aria-label="Codex 响应速度"
              className="model-speed-switch"
            >
              {(["standard", "fast"] as const).map((value) => (
                <button
                  key={value}
                  disabled={disabled}
                  aria-pressed={speed === value}
                  title={
                    value === "fast" ? "快速模式可能消耗更多额度" : "标准速度"
                  }
                  onClick={() => tune({ ...choice, speed: value })}
                >
                  {value === "fast" ? (
                    <>
                      <Zap size={12} fill="currentColor" />
                      快速
                    </>
                  ) : (
                    "标准"
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** 输入框和图片预览共用同一选择器。浏览其他供应商不会改变当前发送目标。 */
export function ChatModelPicker({
  providers,
  choice,
  codexModel,
  capabilities,
  refresh,
  hint,
  disabled,
  settings,
  select,
  tune,
}: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const [browse, setBrowse] = useState<string>();
  // 搜索可能隐藏目标组，等恢复完整列表后再跳转。重复点击同一快捷入口也应重新定位。
  const [jump, setJump] = useState<{ id: string }>();
  const [query, setQuery] = useState<string>();
  const current = usable(providers, choice);
  const active = current ? choice : undefined;
  const filter = query?.trim().toLowerCase();
  const available = open
    ? providers
        .filter((p) => p.enabled)
        .map((provider) => ({
          provider,
          label: [provider.name, provider.codexAuthName]
            .filter(Boolean)
            .join(" · "),
          models: enabledModels(provider),
        }))
        .filter((group) => group.models.length)
    : [];
  const groups = filter
    ? available
        .map((group) => ({
          ...group,
          models: group.label.toLowerCase().includes(filter)
            ? group.models
            : group.models.filter((model) =>
                (model + " " + displayModel(group.provider, model))
                  .toLowerCase()
                  .includes(filter),
              ),
        }))
        .filter((group) => group.models.length)
    : available;
  const highlighted = groups.some((group) => group.provider.id === browse)
    ? browse
    : groups[0]?.provider.id;
  const fast =
    current &&
    choice?.protocol === "codex" && capabilities?.speed.state==="支持" &&
    (choice.speed ?? codexModel?.defaultSpeed) === "fast";
  const title =
    current && choice
      ? current.name +
        " · " +
        choice.model +
        "\n" +
        modelDestination(current.host) +
        (hint ? " · " + hint : "") +
        (fast ? "\n快速模式可能消耗更多额度" : "")
      : "请选择模型";

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = trigger.current!;
    const popup = panel.current!;
    // 按完整目录的自然高度收紧短列表，保留右侧调节空间，搜索时不随结果跳动。
    popup.style.height = "";
    popup.style.maxHeight = "";
    popup.style.height = Math.max(240, popup.offsetHeight) + "px";
    /** 空白会话在窗口中部，续聊和预览在底部，选择空间较大的一侧并避开窗口边缘。 */
    function position() {
      const rect = anchor.getBoundingClientRect();
      const below = innerHeight - rect.bottom;
      const above = rect.top >= below;
      popup.style.maxHeight =
        Math.max(0, Math.max(rect.top, below) - 20) + "px";
      popup.style.left =
        Math.max(
          12,
          Math.min(innerWidth - 12, rect.right) - popup.offsetWidth,
        ) + "px";
      popup.style.top =
        (above ? rect.top - popup.offsetHeight - 8 : rect.bottom + 8) + "px";
    }
    position();
    if (anchor.matches(":focus-visible")) {
      const row =
        popup.querySelector<HTMLButtonElement>(
          '.chat-model-row[aria-pressed="true"]',
        ) ?? popup.querySelector<HTMLButtonElement>(".chat-model-row");
      row?.focus();
    }
    const observer = new ResizeObserver(position);
    observer.observe(anchor);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [open]);

  useLayoutEffect(() => {
    const rows = list.current;
    if (!open || !rows) return;
    if (jump) {
      const group = Array.from(rows.children).find(
        (el) => el.getAttribute("data-provider") === jump.id,
      );
      group?.scrollIntoView({ block: "start" });
      group?.querySelector("button")?.focus({ preventScroll: true });
      setBrowse(jump.id);
      return;
    }
    const selected = rows.querySelector('.chat-model-row[aria-pressed="true"]');
    selected?.scrollIntoView({ block: "nearest" });
    setBrowse(selected?.parentElement?.dataset.provider);
  }, [open, jump]);

  useLayoutEffect(() => {
    panel.current
      ?.querySelector(".model-rail [aria-current]")
      ?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);

  /** 用列表滚动位置同步左栏。末尾几组无法滚到顶端时，保留刚刚点击的可见锚点。 */
  function followScroll() {
    const rows = list.current!;
    const sections = Array.from(
      rows.querySelectorAll<HTMLElement>("[data-provider]"),
    );
    const bottom = rows.scrollTop + rows.clientHeight;
    if (bottom >= rows.scrollHeight - 1 && rows.scrollTop > 0) {
      const visible = sections.find(
        (el) =>
          el.dataset.provider === highlighted && el.offsetTop >= rows.scrollTop,
      );
      setBrowse((visible ?? sections.at(-1))?.dataset.provider);
    } else {
      setBrowse(
        sections.findLast((el) => el.offsetTop <= rows.scrollTop + 1)?.dataset
          .provider,
      );
    }
  }

  /** 搜索始终从全部匹配结果的第一组开始，不沿用上次的滚动位置。 */
  function search(value?: string) {
    setQuery(value);
    setBrowse(undefined);
    if (list.current) list.current.scrollTop = 0;
  }

  return (
    <>
      <button
        className="model-select chat-model-trigger"
        ref={trigger}
        popoverTarget={id}
        aria-label="对话模型"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={title}
        disabled={disabled}
      >
        {current && choice ? (
          <>
            <ModelIcon provider={current} size={16} />
            <span>
              {current.name} / {displayModel(current, choice.model)}
            </span>
            {fast && <Zap size={13} fill="currentColor" aria-label="快速" />}
            {choice.protocol !== "messages" && choice.effort !== "auto" && (
              <b>{effortName(choice.effort)}</b>
            )}
          </>
        ) : (
          <span>{choice ? "模型不可用，请重选" : "请选择模型"}</span>
        )}
        <ChevronDown size={13} aria-hidden />
      </button>
      <div
        ref={panel}
        id={id}
        popover="auto"
        className="chat-model-picker"
        role="dialog"
        aria-label="模型与推理设置"
        onBeforeToggle={(e)=>{
          // Escape 后迅速用键盘重开时，浏览器会合并 toggle 事件。先卸载旧列表，保证新列表重新定位焦点。
          if(e.newState==="closed")setOpen(false);
        }}
        onToggle={(e) => {
          const visible = e.currentTarget.matches(":popover-open");
          setOpen(visible);
          if(visible&&current?.protocol==="codex")refresh();
          if (!visible) {
            setBrowse(undefined);
            setJump(undefined);
            setQuery(undefined);
          }
        }}
      >
        {open && (
          <>
            <div className="model-rail">
              <div>
                {available.map(({ provider: p, label }) => (
                  <button
                    key={p.id}
                    aria-label={"定位供应商 " + label}
                    aria-current={highlighted === p.id ? "location" : undefined}
                    title={[p.name, p.codexAuthName, modelDestination(p.host)]
                      .filter(Boolean)
                      .join(" · ")}
                    onClick={() => {
                      setJump({ id: p.id });
                      setQuery(undefined);
                    }}
                  >
                    <ModelIcon provider={p} size={16} />
                  </button>
                ))}
              </div>
              <button
                aria-label="搜索模型"
                title="搜索模型"
                aria-pressed={query !== undefined}
                onClick={() => search(query === undefined ? "" : undefined)}
              >
                <Search size={15} />
              </button>
              {settings && (
                <button
                  aria-label="模型设置"
                  title="模型设置"
                  onClick={() => {
                    panel.current?.hidePopover();
                    settings();
                  }}
                >
                  <Settings size={15} />
                </button>
              )}
            </div>
            <div className="model-column">
              {query !== undefined && (
                <input
                  autoFocus
                  type="search"
                  aria-label="搜索全部供应商和模型"
                  placeholder="搜索供应商或模型"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              )}
              <div
                ref={list}
                className="chat-picker-rows"
                onScroll={followScroll}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                  e.preventDefault();
                  const buttons = Array.from(
                    e.currentTarget.querySelectorAll("button"),
                  );
                  const index = buttons.indexOf(e.target as HTMLButtonElement);
                  buttons[index + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
                }}
              >
                {groups.map(({ provider, label, models }) => (
                  <div
                    key={provider.id}
                    role="group"
                    aria-label={label}
                    data-provider={provider.id}
                    className="chat-picker-group"
                    data-highlighted={provider.id === highlighted}
                  >
                    <div className="chat-picker-label">
                      <span title={label}>{label}</span>
                      <small>{models.length} 个模型</small>
                    </div>
                    {models.map((model) => {
                      const selected =
                        current === provider && active?.model === model;
                      return (
                        <button
                          className="chat-model-row"
                          key={model}
                          aria-label={
                            provider.name +
                            " · " +
                            modelRoute(provider, model).name
                          }
                          title={label + " · " + model}
                          aria-pressed={selected}
                          disabled={disabled}
                          onClick={() => {
                            setBrowse(provider.id);
                            if (!selected)
                              select(modelChoice(provider, model, choice));
                          }}
                        >
                          <ModelIcon provider={provider} />
                          <span>{displayModel(provider, model)}</span>
                        </button>
                      );
                    })}
                  </div>
                ))}
                {!groups.length && <p>没有匹配的模型</p>}
              </div>
            </div>
            <div className="model-tuning">
              {current && active ? (
                <div className="chat-picker-heading">
                  <div>
                    <ModelIcon provider={current} size={20} />
                  </div>
                  <div>
                    <strong title={active.model}>
                      {displayModel(current, active.model)}
                    </strong>
                    <span>{current.name}</span>
                  </div>
                </div>
              ) : (
                <span>请选择模型</span>
              )}
              {active && (
                <ModelTuning
                  choice={active}
                  codexModel={capabilities?.session.state==="支持"?codexModel:undefined} {...{ disabled, tune }}
                />
              )}
              {active?.speed&&capabilities?.speed.state==="不可用"&&<small role="alert">{capabilities.speed.reason}</small>}
              {active&&capabilities&&<CapabilityDetails key={JSON.stringify([active.providerId,active.model])} caps={capabilities} local={active.protocol==="codex"} compact/>}
            </div>
          </>
        )}
      </div>
    </>
  );
}
