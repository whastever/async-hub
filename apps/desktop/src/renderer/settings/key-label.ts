const mac = navigator.platform.includes("Mac");
/** 统一显示物理平台的修饰键，不把 macOS 符号写入偏好。 */
export function keyLabel(combo: string) {
  if (!combo) return "未绑定";
  return combo
    .replace("Mod", mac ? "⌘" : "Ctrl")
    .split("+")
    .join(" ");
}
