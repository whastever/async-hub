import { z } from "zod";
import { chatAppearance, localFontName } from "../chat/chat-appearance";

// 颜色和主题枚举也用于导入，绝不接受任意 CSS 或外部字体地址。
export const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const codeThemes = ["github", "solarized", "github-contrast"] as const;
export type CodeTheme = (typeof codeThemes)[number];
export const themePalette = z.strictObject({
  surface: hexColor,
  ink: hexColor,
  accent: hexColor,
  contrast: z.number().int().min(0).max(100),
  syntax: z.enum(codeThemes),
});
export type ThemePalette = z.infer<typeof themePalette>;
export type Scheme = "light" | "dark";
export const fontStyles = ["regular", "medium", "bold", "italic"] as const;
export type FontStyle = (typeof fontStyles)[number];
const style = z.enum(fontStyles);
const family = z.union([z.literal(""), localFontName]);

// 分享单个方案和字体偏好，不允许夹带其他桌面设置、路径或项目内容。
export const themeExchange = z.strictObject({
  format: z.literal("orbit-theme/1"),
  mode: z.enum(["light", "dark"]),
  palette: themePalette,
  uiFont: family,
  uiStyle: style,
  codeFont: family,
  codeStyle: style,
  contentStyle: style,
  chatAppearance,
});
export type ThemeExchange = z.infer<typeof themeExchange>;
export const interfacePreferences = {
  lightTheme: themeExchange
    .extend({ mode: z.literal("light") })
    .nullable()
    .optional(),
  darkTheme: themeExchange
    .extend({ mode: z.literal("dark") })
    .nullable()
    .optional(),
  separateThemes: z.boolean().optional(),
  uiFont: family.optional(),
  uiStyle: style.optional(),
  contentStyle: style.optional(),
  codeStyle: style.optional(),
  diffMarkers: z.enum(["color", "sign"]).optional(),
  motion: z.enum(["system", "reduce", "allow"]).optional(),
  contrastMode: z.enum(["system", "high", "normal"]).optional(),
  pointerCursors: z.boolean().optional(),
  chatWidth: z.enum(["standard", "wide", "full"]).optional(),
  pageSize: z.number().int().min(12).max(24).optional(),
  fullWidth: z.boolean().optional(),
  smartPunctuation: z.boolean().optional(),
};
