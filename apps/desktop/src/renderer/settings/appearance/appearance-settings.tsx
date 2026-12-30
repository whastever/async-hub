import { useEffect, useMemo, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Eye, RotateCcw, Save } from "lucide-react";
import {
  chatTypeScale,
  defaultChatAppearance,
  type ChatAppearance,
  type LocalFont,
  type ThemeExchange,
  type Prefs,
} from "@orbit/protocol";
import { SearchSelect, Seg, NativeSelect, Option } from "../../shared/components";
import { Loading, PageLoading } from "../../shared/loading";
import { chatTypography, readChatAppearance } from "../../chat/chat-typography";
import "../../chat/chat.css";
import "../../chat/reply/reply.css";
import "./appearance-settings.css";
import { ThemeEditor } from "./theme-editor";
import { InterfaceSize } from "../local-preferences";
import { InterfaceFonts, AppearanceAdvanced } from "./appearance-advanced";
import { accents, paletteProblem, readTheme, storeTheme, supportedStyle } from "./interface-theme";
import { useScheme } from "./interface-style";

const presets = [
  ["系统默认", "system"],
  ["宋体", "serif"],
  ["楷体", "kai"],
  ["等宽字体", "mono"],
] as const;
const spacingOptions = ["compact", "normal", "relaxed"] as const;

/** 同一个下拉框搜索预设、中英文族名。搜索内容不进入偏好，旧字体缺失时仍可换回预设。 */
function FontPicker({
  font,
  choose,
  fonts,
  retry,
}: {
  fonts?: LocalFont[];
  retry: () => void;
  font: ChatAppearance["font"];
  choose: (font: ChatAppearance["font"]) => void;
}) {
  const { choices, titles, options } = useMemo(() => {
    const list = new Map<string, ChatAppearance["font"]>(presets);
    // 旧版手填的中文名称与系统族名都能回显同一个已安装字体。
    const titles = new Map<string, string>();
    for (const { family, label } of fonts ?? []) {
      const name = family === label ? family : label + " · " + family;
      const title = list.has(name) ? name + "（本机）" : name;
      list.set(title, { local: family });
      titles.set(family.toLowerCase(), title);
      if (!titles.has(label.toLowerCase()))
        titles.set(label.toLowerCase(), title);
    }
    return { choices: list, titles, options: [...list.keys()] };
  }, [fonts]);
  const match =
    typeof font === "string"
      ? presets.find(([, value]) => value === font)?.[0]
      : titles.get(font.local.toLowerCase());
  return (
    <div className="appearance-font">
      <span>对话字体</span>
      <SearchSelect
        label="对话字体"
        selectionOnly
        value={match ?? (typeof font === "object" ? font.local : "")}
        options={options}
        placeholder="搜索字体"
        emptyText={
          fonts ? "没有匹配的字体" : (
            <PageLoading variant="inline" label="正在读取本机字体" />
          )
        }
        onChange={(name) => {
          const selected = choices.get(name);
          if (selected) choose(selected);
        }}
      />
      <div className="appearance-font-note" role={fonts ? "status" : undefined}>
        {!fonts ? (
          <PageLoading variant="inline" label="正在读取本机字体" />
        ) : !fonts.length ? (
          <>
            未能读取本机字体{" "}
            <button
              className="link"
              type="button"
              onClick={retry}
            >
              重试
            </button>
          </>
        ) : !match ? (
          "本机未找到已保存的字体，可重新选择"
        ) : (
          `可搜索 ${fonts.length} 款本机字体`
        )}
      </div>
    </div>
  );
}

/** 原生滑块保留方向键控制，读屏与右侧数值使用相同的单位。 */
function TypeSlider({
  label,
  scale,
  value,
  update,
}: {
  label: string;
  scale: keyof typeof chatTypeScale;
  value: number;
  update: (value: number) => void;
}) {
  const text = scale === "line" ? value.toFixed(2) + " 倍" : value + " px";
  const { min, max } = chatTypeScale[scale];
  const progress = ((value - min) / (max - min)) * 100 + "%";
  return (
    <label className="appearance-slider">
      <span>{label}</span>
      <input
        type="range"
        aria-label={label}
        aria-valuetext={text}
        style={{ "--progress": progress } as CSSProperties}
        {...chatTypeScale[scale]}
        value={value}
        onChange={(event) => update(event.currentTarget.valueAsNumber)}
      />
      <span aria-hidden="true">{text}</span>
    </label>
  );
}

/** 复用实际对话的样式和层级，预览中的试写内容不会进入历史或发送给模型。 */
function ChatPreview({ value }: { value: ChatAppearance }) {
  return (
    <section
      className="appearance-preview"
      aria-label="实时预览"
      style={chatTypography(value) as CSSProperties}
    >
      <div className="appearance-caption">
        <Eye size={15} aria-hidden="true" />
        实时预览
      </div>
      <div className="chat-turn">
        <div className="chat-question">
          <div className="chat-bubble">怎么把小时换算成分钟？</div>
        </div>
        <div className="chat-answer">
          <p>
            把小时数乘以 <strong>60</strong> 就可以了。
          </p>
          <p>比如，1.5 小时就是 90 分钟。</p>
          <div className="chat-code">
            <pre>
              <code>const minutes = hours * 60</code>
            </pre>
          </div>
        </div>
      </div>
      <div className="chat-composer">
        <textarea
          rows={2}
          aria-label="预览输入框"
          placeholder="在这里试写，不会发送"
        />
      </div>
    </section>
  );
}

/** 界面偏好立即生效。对话排版仍然只改变页面草稿，保存后再刷新实际对话。 */
export function AppearanceSettings({
  prefs,
  change,
}: {
  prefs: Prefs;
  change: (data: Partial<Prefs>) => Promise<boolean>;
}) {
  const active = useScheme(prefs.mode);
  const theme = readTheme(prefs, active);
  const modeIndex = active === "light" ? 0 : 1;
  const accent =
    Object.entries(accents).find(([, colors]) => colors[modeIndex] === theme.palette.accent)?.[0] ??
    "";
  /** 独立模式只替换当前方案，通用模式沿用旧版顶层偏好。 */
  function patch(
    values: Partial<
      Pick<
        ThemeExchange,
        "codeStyle" | "uiFont" | "uiStyle" | "contentStyle" | "codeFont" | "chatAppearance"
      >
    >,
  ) {
    return change(prefs.separateThemes ? storeTheme({ ...theme, ...values }) : values);
  }
  // 所有字体控件共用一次本机字族和样式枚举，重试时同步刷新。
  const [fonts, setFonts] = useState<LocalFont[]>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    window.hub.call({ op: "localFonts", styles: true }).then(
      (items) => {
        if (active) setFonts(items);
      },
      () => {
        if (active) setFonts([]);
      },
    );
    return () => {
      active = false;
    };
  }, [attempt]);

  const families = fonts ?? [];
  const [edits, setEdits] = useState<ChatAppearance>();
  const saved = readChatAppearance(theme.chatAppearance);
  // 排版试写始终属于进入编辑时的方案，切换时不可把旧草稿写入另一套主题。
  useEffect(() => {
    setEdits(undefined);
    setStatus("idle");
  }, [active, prefs.separateThemes]);
  const draft = edits ?? saved;
  const layout = useRef<HTMLDivElement>(null);
  // 上方主题分组会改变编辑区位置，调整滑块时让并排试写区完整留在滚动容器内。
  useLayoutEffect(() => {
    const element = layout.current,
      panel = element?.closest(".settings-content");
    if (
      !element ||
      !panel ||
      !element.contains(document.activeElement) ||
      !document.activeElement?.matches('input[type="range"]')
    )
      return;
    const box = element.getBoundingClientRect(),
      area = panel.getBoundingClientRect();
    if (box.height <= area.height && (box.bottom > area.bottom || box.top < area.top))
      element.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [edits]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "failed">(
    "idle",
  );
  const saving = status === "saving";

  /** 恢复默认和普通修改都可以先预览，离开页面不会隐式保存。 */
  function update(values: Partial<ChatAppearance>) {
    setEdits({ ...draft, ...values });
    setStatus("idle");
  }

  /** 只保存对话排版，失败时保留调整结果供用户重试。 */
  async function save() {
    if (!dirty || saving) return;
    setStatus("saving");
    const family = typeof draft.font === "object" ? draft.font.local : "";
    const ok = await patch({
      chatAppearance: draft,
      contentStyle: supportedStyle(family, families, theme.contentStyle),
    });
    if (ok) setEdits(undefined);
    setStatus(ok ? "saved" : "failed");
  }
  return (
    <>
      <Option title="外观主题" hint="界面偏好更改后立即生效。">
        <Seg list={["跟随系统", "浅色", "深色"]} v={prefs.mode} set={(mode) => change({ mode })} />
      </Option>
      <ThemeEditor {...{ prefs, change, active }} fonts={families} />
      <div className="pref-grid">
        <label>
          界面缩放
          <NativeSelect
            aria-label="界面缩放"
            value={prefs.zoom ?? "100"}
            onChange={(e) => change({ zoom: e.target.value as Prefs["zoom"] })}
          >
            {[90, 95, 100, 105, 110, 115, 120].map((n) => (
              <option key={n} value={n}>
                {n}%
              </option>
            ))}
          </NativeSelect>
        </label>
        <label>
          强调色
          <NativeSelect
            aria-label="强调色"
            value={accent}
            onChange={(e) => {
              const key = e.target.value as keyof typeof accents;
              void change(
                prefs.separateThemes
                  ? storeTheme({
                      ...theme,
                      palette: { ...theme.palette, accent: accents[key][modeIndex] },
                    })
                  : { accent: key },
              );
            }}
          >
            {!accent && (
              <option value="" disabled>
                自定义
              </option>
            )}
            {(["blue", "green", "purple", "amber", "rose"] as const).map((key) => {
              // 快速选色与主题编辑共用校验，尤其是将浅色配置导入深色模式之后。
              const blocked =
                prefs.separateThemes &&
                !!paletteProblem({
                  ...theme.palette,
                  accent: accents[key][modeIndex],
                });
              const label = {
                blue: "靛蓝",
                green: "松绿",
                purple: "紫罗兰",
                amber: "琥珀",
                rose: "玫红",
              }[key];
              return (
                <option key={key} value={key} disabled={blocked}>
                  {label}
                  {blocked && "（对比度不足）"}
                </option>
              );
            })}
          </NativeSelect>
        </label>
        <label>
          列表密度
          <NativeSelect
            aria-label="列表密度"
            value={prefs.density ?? "regular"}
            onChange={(e) => change({ density: e.target.value as Prefs["density"] })}
          >
            <option value="compact">紧凑</option>
            <option value="regular">标准</option>
            <option value="roomy">宽松</option>
          </NativeSelect>
        </label>
        <label>
          代码字体
          <NativeSelect
            aria-label="代码字体"
            value={theme.codeFont ?? ""}
            onChange={(e) =>
              patch({
                codeFont: e.target.value,
                codeStyle: supportedStyle(e.target.value, families),
              })
            }
          >
            <option value="">默认等宽字体</option>
            {theme.codeFont && !families.some((f) => f.family === theme.codeFont) && (
              <option value={theme.codeFont}>{theme.codeFont}</option>
            )}
            {families.map((f) => (
              <option key={f.family} value={f.family}>
                {f.label || f.family}
              </option>
            ))}
          </NativeSelect>
        </label>
      </div>
      <button
        className="link"
        onClick={() =>
          change({
            mode: 0,
            zoom: "100",
            interfaceSize: 14,
            chatWidth: "standard",
            accent: "blue",
            density: "regular",
            codeFont: "",
            uiFont: "",
            uiStyle: "regular",
            contentStyle: "regular",
            codeStyle: "regular",
            separateThemes: false,
          })
        }
      >
        重置界面偏好
      </button>
      <InterfaceSize prefs={prefs} change={change} />
      <Option title="对话宽度" hint="同步调整聊天正文和输入框的宽度。全宽仅保留两侧边距。">
        <NativeSelect
          aria-label="对话宽度"
          value={prefs.chatWidth ?? "standard"}
          onChange={(e) => change({ chatWidth: e.target.value as Prefs["chatWidth"] })}
        >
          <option value="standard">标准</option>
          <option value="wide">宽屏</option>
          <option value="full">全宽</option>
        </NativeSelect>
      </Option>
      <InterfaceFonts theme={theme} fonts={families} patch={patch} />
      <div className="appearance-settings">
        <div className="appearance-intro">
          <div>
            <h3>对话排版</h3>
            <p>调整对话和画布讨论的排版，图片说明也沿用输入样式。</p>
          </div>
          <div className="appearance-actions">
            <button
              type="button"
              className="btn"
              disabled={saving}
              onClick={() => update(defaultChatAppearance)}
            >
              <RotateCcw size={14} aria-hidden="true" />
              恢复默认
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={saving || !dirty}
              onClick={save}
            >
              {saving ? <Loading /> : <Save size={14} aria-hidden="true" />}
              {saving ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
        <div className="appearance-editor" ref={layout}>
          <fieldset className="appearance-fields" disabled={saving} aria-label="对话排版">
            <FontPicker
              font={draft.font}
              choose={(font) => update({ font })}
              fonts={fonts}
              retry={() => {
                setFonts(undefined);
                setAttempt((v) => v + 1);
              }}
            />
            <TypeSlider
              label="正文字号"
              scale="size"
              value={draft.size}
              update={(size) => update({ size })}
            />
            <TypeSlider
              label="正文行高"
              scale="line"
              value={draft.lineHeight}
              update={(lineHeight) => update({ lineHeight })}
            />
            <TypeSlider
              label="输入字号"
              scale="size"
              value={draft.inputSize}
              update={(inputSize) => update({ inputSize })}
            />
            <TypeSlider
              label="输入行高"
              scale="line"
              value={draft.inputLineHeight}
              update={(inputLineHeight) => update({ inputLineHeight })}
            />
            <TypeSlider
              label="代码字号"
              scale="code"
              value={draft.codeSize}
              update={(codeSize) => update({ codeSize })}
            />
            <div className="appearance-spacing" role="group" aria-label="消息间距">
              消息间距
              <Seg
                list={["紧凑", "标准", "宽松"]}
                v={spacingOptions.indexOf(draft.spacing)}
                set={(index) => update({ spacing: spacingOptions[index] })}
              />
            </div>
            <div className="appearance-status" role="status">
              {status === "failed"
                ? "保存失败，请重新保存"
                : saving
                  ? "正在保存…"
                  : dirty
                    ? "有未保存的调整，离开此页将放弃更改"
                    : status === "saved"
                      ? "已保存到本机"
                      : "调整后可实时预览，保存后生效"}
            </div>
          </fieldset>
          <ChatPreview value={draft} />
        </div>
      </div>
      <AppearanceAdvanced {...{ prefs, change }} />
    </>
  );
}
