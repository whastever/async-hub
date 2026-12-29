import { redact } from "../../../../packages/protocol/src";

/** 只读取 Orbit 主页面普通、已渲染文本节点。输入值、已标记隐私块、隐藏内容和疑似密钥不采集。 */
export function orbitText(includeHidden = false) {
  const root = document.querySelector(".app");
  const sections = { visible: "", offscreen: "" };
  if (!root) return sections;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode,
      parent = node.parentElement,
      text = node.textContent?.trim();
    if (
      !parent ||
      !text ||
      parent.closest(
        "dialog,input,select,textarea,[contenteditable],[hidden],[aria-hidden=true],[data-private],.snapshot-private,script,style,svg",
      ) ||
      redact(text) !== text
    )
      continue;
    if (!parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    let visible =
      rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    for (let p: HTMLElement | null = parent; visible && p; p = p.parentElement) {
      const style = getComputedStyle(p);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const area = p.getBoundingClientRect();
      visible =
        rect.right > area.left &&
        rect.bottom > area.top &&
        rect.left < area.right &&
        rect.top < area.bottom;
    }
    if (!visible && !includeHidden) continue;
    const key = visible ? "visible" : "offscreen";
    if (sections[key].length < 4000)
      sections[key] = (sections[key] + (sections[key] ? "\n" : "") + text).slice(0, 4000);
    if (sections.visible.length >= 4000 && (!includeHidden || sections.offscreen.length >= 4000))
      break;
  }
  return sections;
}
