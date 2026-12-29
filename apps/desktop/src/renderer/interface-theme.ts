import {
  defaultChatAppearance,
  fontStyles,
  themeExchange,
  hexColor,
  type FontStyle,
  type LocalFont,
  type Prefs,
  type Scheme,
  type ThemeExchange,
  type ThemePalette,
} from "../../../../packages/protocol/src";

export const accents = {
  blue: ["#435cec", "#91a3ff"],
  green: ["#00745c", "#58d8b9"],
  purple: ["#7141be", "#c2a5ff"],
  amber: ["#a24a0a", "#ffb568"],
  rose: ["#b5285e", "#ff96ba"],
} satisfies Record<string, [string, string]>;

export const palettes: Record<Scheme, Record<string, ThemePalette>> = {
  light: {
    Orbit: {
      surface: "#ffffff",
      ink: "#191e32",
      accent: "#435cec",
      contrast: 50,
      syntax: "github",
    },
    纸张: {
      surface: "#fffaf0",
      ink: "#38312a",
      accent: "#995211",
      contrast: 55,
      syntax: "solarized",
    },
    薄荷: { surface: "#f5fcf8", ink: "#163735", accent: "#00745c", contrast: 45, syntax: "github" },
  },
  dark: {
    Orbit: {
      surface: "#1e2230",
      ink: "#f1f4ff",
      accent: "#91a3ff",
      contrast: 50,
      syntax: "github",
    },
    石墨: {
      surface: "#191919",
      ink: "#f2f2f2",
      accent: "#a3d7ff",
      contrast: 60,
      syntax: "github-contrast",
    },
    深海: {
      surface: "#072c37",
      ink: "#efffff",
      accent: "#67dcc9",
      contrast: 55,
      syntax: "solarized",
    },
  },
};

/** 尚未单独编辑的模式继续读取旧偏好，首次打开设置不做隐式写入。 */
export function readTheme(
  prefs: Prefs,
  mode: Scheme,
  independent = !!prefs.separateThemes,
): ThemeExchange {
  const saved = mode === "light" ? prefs.lightTheme : prefs.darkTheme;
  if (saved && independent) {
    const parsed = themeExchange.safeParse(saved);
    if (parsed.success && parsed.data.mode === mode) return parsed.data;
  }
  return {
    format: "orbit-theme/1",
    mode,
    palette: {
      ...palettes[mode].Orbit,
      accent: (accents[prefs.accent ?? "blue"] ?? accents.blue)[mode === "light" ? 0 : 1],
    },
    uiFont: prefs.uiFont ?? "",
    uiStyle: prefs.uiStyle ?? "regular",
    codeFont: prefs.codeFont ?? "",
    codeStyle: prefs.codeStyle ?? "regular",
    contentStyle: prefs.contentStyle ?? "regular",
    chatAppearance: prefs.chatAppearance ?? defaultChatAppearance,
  };
}

/** 分开提交浅深两套配置，快速切换时不覆盖另一侧。 */
export function storeTheme(theme: ThemeExchange, mode: Scheme = theme.mode): Partial<Prefs> {
  return mode === "light"
    ? { separateThemes: true, lightTheme: { ...theme, mode } }
    : { separateThemes: true, darkTheme: { ...theme, mode } };
}

/** 计算 sRGB 相对亮度，用于文字对比提示与强调按钮的前景选择。 */
function luminance(hex: string) {
  const rgb = [1, 3, 5].map((offset) => {
    const n = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

/** 对比度按较亮与较暗颜色计算，预览与应用使用同一判定。 */
export function contrastRatio(a: string, b: string) {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** 用户输入的色值必须先通过纯色校验，不将未验证值交给 CSS。 */
export function paletteProblem({ surface, ink, accent }: ThemePalette) {
  if ([surface, ink, accent].some((v) => !hexColor.safeParse(v).success))
    return "请填写 # 加六位十六进制色值";
  if (contrastRatio(surface, ink) < 4.5) return "背景与前景对比度不足，请调整至 4.5 以上";
  if (contrastRatio(surface, accent) < 3) return "强调色与背景对比度不足，请调整至 3 以上";
  return "";
}

/** 本地字体以枚举到的字形为准。未知字体只提供常规样式，系统默认字体沿用平台字形。 */
export function availableStyles(name: string, families: LocalFont[]): readonly FontStyle[] {
  if (!name) return fontStyles;
  const found = families.find((f) => f.family === name || f.label === name)?.styles;
  return found?.length ? found : ["regular"];
}

/** 部分字族只附带粗体或斜体。选择时就回退到实际字形，确保复制后能在本机重新导入。 */
export function supportedStyle(
  name: string,
  families: LocalFont[],
  selected: FontStyle = "regular",
): FontStyle {
  const styles = availableStyles(name, families);
  return styles.includes(selected) ? selected : styles[0];
}

/** 解码不产生副作用。导入仅接受带版本的主题格式，失败不修改现有偏好。 */
export function parseTheme(raw: string, fonts: LocalFont[]): ThemeExchange {
  if (raw.length > 16384) throw new Error("主题字符串过长");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("无法识别主题格式，请粘贴 Orbit 主题字符串");
  }
  const parsed = themeExchange.safeParse(value);
  if (!parsed.success) {
    const color = parsed.error.issues.some((issue) =>
      ["surface", "ink", "accent"].includes(String(issue.path.at(-1))),
    );
    throw new Error(color ? "主题包含无效色值" : "不支持的主题格式或版本");
  }
  const theme = parsed.data;
  const issue = paletteProblem(theme.palette);
  if (issue) throw new Error(issue);
  const content = theme.chatAppearance.font;
  for (const [family, style] of [
    [theme.uiFont, theme.uiStyle],
    [theme.codeFont, theme.codeStyle],
    [typeof content === "object" ? content.local : "", theme.contentStyle],
  ] as const) {
    if (family && !fonts.some((f) => f.family === family || f.label === family))
      throw new Error("本机未安装字体 · " + family);
    if (!availableStyles(family, fonts).includes(style))
      throw new Error("该字体没有所选样式 · " + family);
  }
  return theme;
}

/** 界面、对话和代码独立设置字体，找不到字体时由本机回退栈接管。 */
export function fontVariables(theme: ThemeExchange): Record<string, string> {
  const vars: Record<string, string> = {};
  if (theme.uiFont)
    vars["--font"] = '"' + theme.uiFont + '", -apple-system, "Microsoft YaHei", sans-serif';
  if (theme.codeFont) vars["--mono"] = '"' + theme.codeFont + '", monospace';
  for (const [key, style] of [
    ["ui", theme.uiStyle],
    ["content", theme.contentStyle],
    ["code", theme.codeStyle],
  ] as const) {
    vars["--" + key + "-weight"] = style === "bold" ? "700" : style === "medium" ? "500" : "400";
    vars["--" + key + "-style"] = style === "italic" ? "italic" : "normal";
  }
  return vars;
}

/** 层次、分隔线和文字颜色统一从用户选择的色板衍生，预览与主窗口共用。 */
export function paletteVariables(theme: ThemePalette, high = false): Record<string, string> {
  const { surface, ink, accent, contrast } = theme;
  const mix = (n: number) => "color-mix(in srgb, " + ink + " " + n + "%, " + surface + ")";
  return {
    "--paper": surface,
    "--ink": ink,
    "--accent": accent,
    "--on-accent": luminance(accent) > 0.179 ? "#101010" : "#ffffff",
    "--bg": mix(1.5),
    "--rail": mix(4 + contrast * 0.03),
    "--fill": mix(3 + contrast * 0.05),
    "--line": mix(high ? 65 : 6 + contrast * 0.22),
    "--soft": mix(high ? 50 : 3 + contrast * 0.13),
    "--text": mix(high ? 100 : 80 + contrast * 0.1),
    "--sub": mix(high ? 95 : 64 + contrast * 0.16),
    "--hint": mix(high ? 90 : 58 + contrast * 0.16),
    "--tint": "color-mix(in srgb, " + accent + " 14%, " + surface + ")",
  };
}
