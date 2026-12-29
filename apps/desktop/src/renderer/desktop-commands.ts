import { useEffect } from "react";
import { desktopCombo, type Prefs } from "../../../../packages/protocol/src";

/** 按明确修饰组合打开，不绕开主进程的安全检查。 */
export function externalModifier(
  e: { ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean },
  mode: unknown,
) {
  const mod = e.ctrlKey !== e.metaKey;
  if (mode === "⌥ / Alt + 单击") return e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey;
  if (mode === "⌘ / Ctrl + 单击") return mod && !e.altKey && !e.shiftKey;
  if (mode === "⇧⌘ / Ctrl + Shift + 单击") return mod && !e.altKey && e.shiftKey;
  return false;
}
/** 编辑仅限文案编辑器。采用编辑事务保留撤销，不碰对话、讨论或非活动画布。 */
function editDocument(name: string, node: HTMLTextAreaElement) {
  if (node.disabled || node.readOnly) return false;
  const text = node.value.slice(node.selectionStart, node.selectionEnd);
  if (name === "查找并替换") {
    const selector = node.closest(".dm-writer")?.querySelector<HTMLButtonElement>("[data-replace]");
    if (!selector) return false;
    selector.click();
    return true;
  }
  const marker = name === "切换粗体" ? "**" : name === "切换斜体" ? "*" : "";
  const replacement =
    name === "插入链接"
      ? "[" + (text || "链接文字") + "](https://)"
      : marker
        ? text.startsWith(marker) && text.endsWith(marker) && text.length >= 2 * marker.length
          ? text.slice(marker.length, -marker.length)
          : marker + (text || "文字") + marker
        : "";
  if (!replacement) return false;
  if (node.maxLength > 0 && node.value.length - text.length + replacement.length > node.maxLength)
    return false;
  return document.execCommand("insertText", false, replacement);
}
/** 只命中当前场景内真实显示的按钮。不将越界数字当作其他页面导航。 */
function clickVisible(selector: string, index = 0) {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).filter(
    (node) => node.getClientRects().length > 0,
  )[index];
  if (!button || button.disabled) return false;
  button.click();
  return true;
}
/** 可撤销的显式窗口命令，不接管输入法、模态对话、不可见标签或普通字符。 */
export function useDesktopCommands(
  prefs: Prefs,
  page: number,
  go: (id: string) => void,
  openReview: () => void,
  say: (msg: string) => void,
) {
  useEffect(() => {
    let live = true;
    /** 以当前索引排序，异步查询期间切页时丢弃结果。 */
    async function recent(index: number) {
      const list = await window.hub.call({ op: "chatList" });
      const target = list.threads
        .filter((t) => !t.archived)
        .sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))[index];
      if (live && target && !document.querySelector("dialog[open]")) go(target.id);
    }
    /** 浏览器命令由专属宿主接收。 */
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;
      const combo = desktopCombo(e);
      if (!combo) return;
      const name = Object.keys(prefs.desktopKeys ?? {}).find(
        (n) => prefs.desktopKeys![n] === combo,
      );
      if (!name) return;
      const node = e.target;
      if (
        node instanceof HTMLTextAreaElement &&
        node.closest(".dm-writer") &&
        editDocument(name, node)
      ) {
        e.preventDefault();
        return;
      }
      if (document.querySelector("dialog[open]")) return;
      const idx = Number(name.slice(-1)) - 1;
      let handled = false;
      if (name.startsWith("侧栏聊天 "))
        handled = clickVisible(".chat-history .chat-link:not(.project-link)", idx);
      else if (name.startsWith("最近聊天 ")) {
        handled = true;
        void recent(idx).catch(() => say("无法读取最近聊天。"));
      } else if (name.startsWith("标签页 "))
        handled = clickVisible(".management-tabs [role=tab]", idx);
      else if (name === "新建文档") handled = clickVisible("[data-document-new]");
      else if (name === "打开项目" && page === 3)
        handled =
          clickVisible(".chat-project-name") ||
          clickVisible(".chat-project.current .project-link") ||
          clickVisible(".chat-history .project-link");
      else if (name === "在编辑器中打开" && node instanceof Element && node.closest(".chat-url"))
        handled = clickVisible(".chat-url:focus-within [aria-label='定位文件']");
      else if (name === "打开代码审查" && [3, 7].includes(page)) {
        openReview();
        handled = true;
      } else if (name === "切换终端" && [3, 7].includes(page)) {
        window.dispatchEvent(new Event("orbit:open-terminal"));
        handled = true;
      } else if (prefs.miniPet && prefs.miniPet !== "none") {
        if (name === "显示或隐藏智能伙伴") {
          void window.hub
            .call({ op: "miniWindow", action: "toggle" })
            .catch(() => say("无法切换伙伴窗口。"));
          handled = true;
        }
        if (name === "与智能伙伴聊天") {
          go("");
          handled = true;
        }
      }
      if (handled) e.preventDefault();
    }
    document.addEventListener("keydown", key);
    return () => {
      live = false;
      document.removeEventListener("keydown", key);
    };
  }, [prefs.desktopKeys, prefs.miniPet, page, go, openReview, say]);
}
