import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { Prefs, Scheme } from "@orbit/protocol";
import { readTheme, paletteVariables, fontVariables } from "./interface-theme";
import { useChatTypography } from "../../chat/chat-typography";
import "./interface-style.css";

/** 只订阅系统外观偏好变化，退出页面时释放监听。 */
function useMedia(query: string) {
  return useSyncExternalStore(
    (cb) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", cb);
      return () => media.removeEventListener("change", cb);
    },
    () => window.matchMedia(query).matches,
  );
}

/** 与根节点的 color-scheme 保持一致，跟随系统时不重置应用模式。 */
export function useScheme(mode: number): Scheme {
  const dark = useMedia("(prefers-color-scheme: dark)");
  return mode === 2 || (!mode && dark) ? "dark" : "light";
}

/** 只应用已保存的方案，恢复和跟随系统时撤销上一个方案设置的行内变量。 */
export function useInterfaceStyle(prefs: Prefs) {
  const scheme = useScheme(prefs.mode);
  const theme = readTheme(prefs, scheme);
  const contrast = useMedia("(prefers-contrast: more)");
  const forced = useMedia("(forced-colors: active)");
  const motion = useMedia("(prefers-reduced-motion: reduce)");
  const high =
    forced || prefs.contrastMode === "high" || (prefs.contrastMode !== "normal" && contrast);
  const reduce = prefs.motion === "reduce" || (prefs.motion !== "allow" && motion);
  const previous = useRef<string[]>([]);
  useChatTypography(theme.chatAppearance);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const vars: Record<string, string> = {
      ...fontVariables(theme),
      ...((prefs.separateThemes || high) && paletteVariables(theme.palette, high)),
      "--ui-size": (prefs.interfaceSize ?? 14) + "px",
      "--page-size": (prefs.pageSize ?? 14) + "px",
    };
    if (prefs.interfaceSize && prefs.interfaceSize !== 14)
      root.dataset.uiSize = String(prefs.interfaceSize);
    else delete root.dataset.uiSize;
    const attributes = {
      fontSmoothing: navigator.platform.includes("Mac") && prefs.appliedPreferences?.smooth === false ? "auto" : "antialiased",
      glass: String(!high && navigator.platform.includes("Mac") && !!prefs.appliedPreferences?.translucent),
      customPalette: String(!!prefs.separateThemes || high),
      accent: prefs.accent ?? "blue",
      density: prefs.density ?? "regular",
      chatWidth: prefs.chatWidth ?? "standard",
      diff: prefs.diffMarkers ?? "sign",
      contrast: high ? "high" : "normal",
      motion: reduce ? "reduce" : "allow",
      cursors: prefs.pointerCursors === false ? "default" : "pointer",
      fullWidth: String(!!prefs.fullWidth),
    };
    for (const [key, value] of Object.entries(attributes))
      if (root.dataset[key] !== value) root.dataset[key] = value;
    for (const key of previous.current) if (!(key in vars)) root.style.removeProperty(key);
    for (const [key, value] of Object.entries(vars)) {
      if (root.style.getPropertyValue(key) !== value) root.style.setProperty(key, value);
    }
    previous.current = Object.keys(vars);
  }, [prefs, high, reduce, scheme]);
}
