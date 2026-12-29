import { useState, type CSSProperties } from "react";
import { Copy, Palette, ClipboardPaste, RotateCcw } from "lucide-react";
import {
  hexColor,
  type LocalFont,
  type Scheme,
  type ThemeExchange,
  type ThemePalette,
} from "@orbit/protocol";
import { NativeSelect, Option, Sheet, Toggle } from "../../shared/components";
import type { PreferenceProps } from "../desktop-preferences";
import { useRendering } from "../../chat/reply/reply-worker";
import { Paint } from "../../chat/reply/reply-code";
import { chatTypography } from "../../chat/chat-typography";
import {
  contrastRatio,
  fontVariables,
  paletteProblem,
  palettes,
  paletteVariables,
  parseTheme,
  readTheme,
  storeTheme,
} from "./interface-theme";

const names = { light: "浅色", dark: "深色" };
const colors = { surface: "背景色", ink: "前景色", accent: "强调色" };
type Props = PreferenceProps & { fonts: LocalFont[]; active: Scheme };

/** 用真实对话的 Shiki 线程预览，切换主题只改变着色，不格式化代码。 */
function SyntaxExample({ palette }: { palette: ThemePalette }) {
  const [language, select] = useState("typescript");
  const code =
    language === "typescript"
      ? "const minutes = hours * 60"
      : "def minutes(hours): return hours * 60";
  const tokens = useRendering(language, code, true, palette.syntax);
  return (
    <>
      <NativeSelect
        aria-label="预览代码语言"
        value={language}
        onChange={(e) => select(e.target.value)}
      >
        <option value="typescript">TypeScript</option>
        <option value="python">Python</option>
      </NativeSelect>
      <code>{Array.isArray(tokens) ? <Paint lines={tokens} /> : code}</code>
    </>
  );
}

/** 试色只改变预览容器。显式设置 color-scheme 使深浅预览完全独立于外层窗口。 */
function Preview({ theme }: { theme: ThemeExchange }) {
  const { palette } = theme;
  const style = {
    colorScheme: theme.mode,
    ...paletteVariables(palette),
    ...fontVariables(theme),
    ...chatTypography(theme.chatAppearance),
  } as CSSProperties;
  return (
    <div className="scheme-preview" aria-label="主题预览" style={style}>
      <aside>
        <span>
          <Palette size={15} />
          外观
        </span>
        <span>通用</span>
        <small>侧栏</small>
      </aside>
      <div>
        <strong>项目笔记</strong>
        <p>每小时有 60 分钟。</p>
        <div>
          <SyntaxExample palette={palette} />
        </div>
        <small>正文对比度 {contrastRatio(palette.surface, palette.ink).toFixed(2)} ∶ 1</small>
      </div>
    </div>
  );
}

/** 保留最后一组合法色值用于预览。错误输入既不传给 CSS，也不覆盖偏好。 */
function Editor({
  source,
  change,
  close,
}: {
  source: ThemeExchange;
  change: Props["change"];
  close: () => void;
}) {
  const [palette, update] = useState(source.palette);
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  const problem = paletteProblem(palette);
  const preset =
    Object.entries(palettes[source.mode]).find(([, v]) =>
      Object.keys(v).every((k) => v[k as keyof ThemePalette] === palette[k as keyof ThemePalette]),
    )?.[0] ?? "";
  const valid = Object.keys(colors).every(
    (k) => hexColor.safeParse(palette[k as keyof typeof colors]).success,
  );
  /** 仅提交当前编辑的模式。无效输入或保存失败继续保留草稿。 */
  async function save() {
    if (busy || problem) return;
    wait(true);
    if (await change(storeTheme({ ...source, palette }))) close();
    else fail(true);
    wait(false);
  }
  return (
    <Sheet
      center
      wide
      title={"编辑" + names[source.mode] + "主题"}
      close={() => !busy && close()}
      foot={(cancel) => (
        <>
          <button
            className="link"
            onClick={() => update(palettes[source.mode].Orbit)}
            disabled={busy}
          >
            <RotateCcw size={14} />
            还原配色
          </button>
          <span className="flex" />
          <button className="btn" disabled={busy} onClick={cancel}>
            取消
          </button>
          <button className="btn primary" disabled={busy || !!problem} onClick={save}>
            应用主题
          </button>
        </>
      )}
    >
      <Preview theme={{ ...source, palette: valid ? palette : source.palette }} />
      <Option title="主题预设">
        <NativeSelect
          aria-label="主题预设"
          value={preset}
          onChange={(e) => update(palettes[source.mode][e.target.value])}
        >
          {!preset && (
            <option value="" disabled>
              自定义
            </option>
          )}
          {Object.keys(palettes[source.mode]).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </NativeSelect>
      </Option>
      {(Object.keys(colors) as (keyof typeof colors)[]).map((key) => {
        const value = palette[key];
        const ok = hexColor.safeParse(value).success;
        return (
          <Option key={key} title={colors[key]}>
            <input
              type="color"
              aria-label={"选择" + colors[key]}
              value={ok ? value : source.palette[key]}
              onChange={(e) => update({ ...palette, [key]: e.target.value })}
            />
            <input
              className="input theme-hex"
              aria-label={colors[key] + "值"}
              spellCheck={false}
              value={value}
              aria-invalid={!ok}
              maxLength={7}
              onChange={(e) => update({ ...palette, [key]: e.target.value })}
            />
          </Option>
        );
      })}
      <Option title="对比度">
        <input
          type="range"
          min={0}
          max={100}
          aria-label="主题对比度"
          value={palette.contrast}
          onChange={(e) => update({ ...palette, contrast: e.target.valueAsNumber })}
        />
        <output>{palette.contrast}%</output>
      </Option>
      <Option title="代码主题">
        <NativeSelect
          aria-label="代码主题"
          value={palette.syntax}
          onChange={(e) => update({ ...palette, syntax: e.target.value as ThemePalette["syntax"] })}
        >
          <option value="github">GitHub</option>
          <option value="solarized">Solarized</option>
          <option value="github-contrast">GitHub 高对比度</option>
        </NativeSelect>
      </Option>
      {(problem || error) && (
        <p className="danger" role="alert">
          {problem || "保存失败，请重试。"}
        </p>
      )}
    </Sheet>
  );
}

/** 用户主动粘贴配置。预览和目标模式分别确认，取消不会更换当前方案。 */
function ImportTheme({
  change,
  fonts,
  close,
}: Pick<Props, "change" | "fonts"> & { close: () => void }) {
  const [text, type] = useState("");
  const [preview, show] = useState<ThemeExchange>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  /** 只有解析成功后才进入应用阶段。 */
  async function next() {
    fail("");
    if (!preview) {
      try {
        show(parseTheme(text, fonts));
      } catch (e) {
        fail((e as Error).message);
      }
      return;
    }
    wait(true);
    if (await change(storeTheme(preview))) close();
    else fail("应用主题失败，原设置未更改。");
    wait(false);
  }
  return (
    <Sheet
      title="导入主题"
      center
      wide
      close={() => !busy && close()}
      foot={(cancel) => (
        <>
          {preview && (
            <button
              className="link"
              onClick={() => {
                show(undefined);
                fail("");
              }}
            >
              返回修改
            </button>
          )}
          <span className="flex" />
          <button className="btn" disabled={busy} onClick={cancel}>
            取消
          </button>
          <button className="btn primary" disabled={!text.trim() || busy} onClick={next}>
            {preview ? "确认应用" : "预览主题"}
          </button>
        </>
      )}
    >
      {preview ? (
        <>
          <Preview theme={preview} />
          <Option title="应用到" hint="替换目标模式的配色、代码主题和字体排版，保留另一模式。">
            <NativeSelect
              aria-label="目标主题模式"
              value={preview.mode}
              onChange={(e) => show({ ...preview, mode: e.target.value as Scheme })}
            >
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </NativeSelect>
          </Option>
        </>
      ) : (
        <label className="pref-label">
          Orbit 主题字符串
          <textarea
            autoFocus
            rows={7}
            aria-label="Orbit 主题字符串"
            className="input theme-import"
            spellCheck={false}
            maxLength={16385}
            value={text}
            onChange={(e) => {
              type(e.target.value);
              fail("");
            }}
            placeholder="粘贴由 Orbit 复制的主题配置"
          />
        </label>
      )}
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
    </Sheet>
  );
}

/** 分享的目标与编辑目标明确标注。关闭独立模式不会清空已保存的明暗方案。 */
export function ThemeEditor({ prefs, change, fonts, active }: Props) {
  const [edit, open] = useState<ThemeExchange>();
  const [importing, show] = useState(false);
  const [message, say] = useState("");
  /** 复制已保存偏好，不携带未提交的排版草稿。 */
  async function copy(theme: ThemeExchange) {
    try {
      await navigator.clipboard.writeText(JSON.stringify(theme));
      say("已复制" + names[theme.mode] + "主题");
    } catch {
      say("复制失败，请检查剪贴板权限。");
    }
  }
  return (
    <section className="pref-section">
      <Option
        title="分别设置浅色与深色"
        hint={
          prefs.separateThemes
            ? "当前调整" + names[active] + "模式的配色和字体。关闭后使用通用设置，保留两套方案。"
            : "开启后可以分别保存两套配色、代码主题和字体。"
        }
      >
        <Toggle
          label="分别设置浅色与深色"
          on={!!prefs.separateThemes}
          change={(separateThemes) =>
            change(
              separateThemes
                ? {
                    ...storeTheme(readTheme(prefs, "light", true)),
                    ...storeTheme(readTheme(prefs, "dark", true)),
                  }
                : { separateThemes },
            )
          }
        />
      </Option>
      {prefs.separateThemes &&
        (["light", "dark"] as const).map((mode) => {
          const theme = readTheme(prefs, mode);
          return (
            <Option
              key={mode}
              title={names[mode] + "主题"}
              hint={theme.palette.syntax + (mode === active ? " · 使用中" : "")}
            >
              <span className="theme-swatches" aria-hidden="true">
                {[theme.palette.surface, theme.palette.ink, theme.palette.accent].map((v, i) => (
                  <i key={i} style={{ background: v }} />
                ))}
              </span>
              <button className="btn" onClick={() => open(theme)}>
                编辑{names[mode]}主题
              </button>
            </Option>
          );
        })}
      <div className="pref-toolbar">
        <button className="btn" onClick={() => show(true)}>
          <ClipboardPaste size={14} />
          导入主题
        </button>
        <button className="btn" onClick={() => copy(readTheme(prefs, active))}>
          <Copy size={14} />
          复制当前主题
        </button>
        <small role="status">{message}</small>
      </div>
      {edit && <Editor source={edit} change={change} close={() => open(undefined)} />}
      {importing && <ImportTheme fonts={fonts} change={change} close={() => show(false)} />}
    </section>
  );
}
