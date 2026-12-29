import { app, nativeImage, type BrowserWindow } from "electron";
import type { Prefs } from "../../../../packages/protocol/src";

let applied: string | undefined;
let current: BrowserWindow | null;
let glass = false;
/** 按平台调整主窗背景及图标，不改变其他应用、浏览器资料或系统主题。 */
export function applyWindowEffects(win: BrowserWindow | null, prefs: Prefs, icon: string) {
  const active = prefs.appliedPreferences;
  if (win && !win.isDestroyed()) {
    win.webContents.session.setSpellCheckerEnabled(active?.spelling !== false);
    if (process.platform === "darwin" && (current !== win || glass !== !!active?.translucent)) {
      current = win;
      glass = !!active?.translucent;
      try {
        win.setVibrancy(glass ? "sidebar" : null);
        win.setBackgroundColor(glass ? "#00000000" : "#f5f7fb");
      } catch {
        win.setBackgroundColor("#f5f7fb");
      }
    }
  }
  if (process.platform !== "darwin" || !app.dock || applied === active?.icon) return;
  const original = nativeImage.createFromPath(icon);
  if (original.isEmpty()) return;
  applied = String(active?.icon ?? "默认");
  if (applied === "默认") {
    app.dock.setIcon(original);
    return;
  }
  // 以原有 Orbit 像素合成亮暗底板，只修改运行中的 Dock 图标。
  const size = 256,
    image = original.resize({ width: size, height: size });
  const bytes = image.toBitmap({ scaleFactor: 1 });
  if (bytes.length !== size * size * 4) return;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (x + y * size) * 4;
      if (
        Math.hypot(Math.max(0, Math.abs(x - 127.5) - 73), Math.max(0, Math.abs(y - 127.5) - 73)) >
        42
      )
        continue;
      const strength = bytes[i + 3] / 255;
      for (let j = 0; j < 3; j++)
        bytes[i + j] = Math.min(
          255,
          bytes[i + j] + (1 - strength) * (applied === "深色" ? 36 : 248),
        );
      bytes[i + 3] = 255;
    }
  app.dock.setIcon(nativeImage.createFromBitmap(bytes, { width: size, height: size }));
}
