import { useState } from "react";
import type { FontStyle, LocalFont, ThemeExchange } from "@orbit/protocol";
import { Option, NativeSelect, Toggle } from "../../shared/components";
import type { PreferenceProps } from "../desktop-preferences";
import { availableStyles, supportedStyle } from "./interface-theme";
import { formatDocumentInput } from "../../shared/smart-punctuation";

const labels = { regular: "常规", medium: "中等", bold: "粗体", italic: "斜体" };

/** 仅列出当前字体实际可用的样式，已移除的本机字体保留名称并回退显示。 */
export function InterfaceFonts({
  theme,
  fonts,
  patch,
}: {
  theme: ThemeExchange;
  fonts: LocalFont[];
  patch: (v: Partial<ThemeExchange>) => void;
}) {
  const font = theme.chatAppearance.font;
  return (
    <section className="pref-section">
      <h3>界面与字体样式</h3>
      <Option
        title="界面字体"
        hint={
          theme.uiFont && !fonts.some((f) => f.family === theme.uiFont)
            ? "本机字体不可用时回退到系统字体。"
            : "用于菜单、控件及界面文字。"
        }
      >
        <NativeSelect
          aria-label="界面字体"
          value={theme.uiFont}
          onChange={(e) =>
            patch({ uiFont: e.target.value, uiStyle: supportedStyle(e.target.value, fonts) })
          }
        >
          <option value="">系统默认</option>
          {theme.uiFont && !fonts.some((f) => f.family === theme.uiFont) && (
            <option value={theme.uiFont}>{theme.uiFont}</option>
          )}
          {fonts.map((f) => (
            <option value={f.family} key={f.family}>
              {f.label}
            </option>
          ))}
        </NativeSelect>
      </Option>
      <div className="pref-grid">
        {(
          [
            ["uiStyle", "界面", theme.uiFont],
            ["contentStyle", "内容", typeof font === "object" ? font.local : ""],
            ["codeStyle", "代码", theme.codeFont],
          ] as const
        ).map(([key, label, family]) => {
          const options = availableStyles(family, fonts);
          return (
            <label key={key}>
              {label}字体样式
              <NativeSelect
                aria-label={label + "字体样式"}
                value={theme[key]}
                onChange={(e) => patch({ [key]: e.target.value as FontStyle })}
              >
                {!options.includes(theme[key]) && (
                  <option value={theme[key]} disabled>
                    {labels[theme[key]]}（不可用）
                  </option>
                )}
                {options.map((style) => (
                  <option key={style} value={style}>
                    {labels[style]}
                  </option>
                ))}
              </NativeSelect>
            </label>
          );
        })}
      </div>
    </section>
  );
}

/** 可访问性设置即时生效，文稿试写只保存在组件内，不触发业务保存。 */
export function AppearanceAdvanced({ prefs, change }: PreferenceProps) {
  const [trial, type] = useState("");
  return (
    <>
      <section className="pref-section">
        <h3>高级设置</h3>
        <Option title="差异标记" hint="项目差异和对话中的补丁。高对比度模式始终保留符号。">
          <NativeSelect
            aria-label="差异标记"
            value={prefs.diffMarkers ?? "sign"}
            onChange={(e) => change({ diffMarkers: e.target.value as "color" | "sign" })}
          >
            <option value="color">颜色</option>
            <option value="sign">加减号</option>
          </NativeSelect>
        </Option>
        <div className="marker-preview" aria-label="差异标记预览">
          <span className="reply-diff remove">
            <span className="diff-prefix">-</span> return hours
          </span>
          <span className="reply-diff add">
            <span className="diff-prefix">+</span> return hours * 60
          </span>
        </div>
        {(
          [
            ["motion", "减少动态效果", "reduce", "allow"],
            ["contrastMode", "高对比度模式", "high", "normal"],
          ] as const
        ).map(([key, label, on, off]) => (
          <Option key={key} title={label}>
            <NativeSelect
              aria-label={label}
              value={prefs[key] ?? "system"}
              onChange={(e) => change({ [key]: e.target.value })}
            >
              <option value="system">跟随系统</option>
              <option value={on}>开启</option>
              <option value={off}>关闭</option>
            </NativeSelect>
          </Option>
        ))}
        <Option title="交互控件使用指针光标">
          <Toggle
            label="交互控件使用指针光标"
            on={prefs.pointerCursors !== false}
            change={(pointerCursors) => change({ pointerCursors })}
          />
        </Option>
      </section>
      <section className="pref-section">
        <h3>页面视觉样式</h3>
        <p className="note">适用于需求文稿的阅读与编辑。不会更改对话字号或现有文稿。</p>
        <Option title="页面内容字号">
          <NativeSelect
            aria-label="页面内容字号"
            value={prefs.pageSize ?? 14}
            onChange={(e) => change({ pageSize: Number(e.target.value) })}
          >
            {Array.from({ length: 13 }, (_, i) => (
              <option key={i} value={i + 12}>
                {i + 12} px
              </option>
            ))}
          </NativeSelect>
        </Option>
        <Option title="全宽页面">
          <Toggle
            label="全宽页面"
            on={!!prefs.fullWidth}
            change={(fullWidth) => change({ fullWidth })}
          />
        </Option>
        <Option
          title="智能标点"
          hint="键入时转换引号、破折号、省略号、箭头和数学符号，不转换粘贴内容。"
        >
          <Toggle
            label="智能标点"
            on={!!prefs.smartPunctuation}
            change={(smartPunctuation) => change({ smartPunctuation })}
          />
        </Option>
        <textarea
          className="input page-trial"
          rows={2}
          value={trial}
          aria-label="试写文稿"
          placeholder="在这里试写文稿，不会保存"
          onChange={(e) => type(e.target.value)}
          onInputCapture={prefs.smartPunctuation ? formatDocumentInput : undefined}
        />
      </section>
    </>
  );
}
