import { useEffect, useRef, useState } from "react";
import {
  attachmentIssue,
  type BrowserNote,
  type ChatFile,
} from "@orbit/protocol";
import type { ChatSession } from "../../chat/chat";

/** 标注只追加到无项目的新对话，保留未发文字、引用、模型选择和已有附件，不触发发送。 */
export function appendBrowserNote(
  session: ChatSession,
  annotation: BrowserNote,
  open: () => void,
) {
  const key = "new:",
    old = session.drafts.get(key) ?? { text: "", files: [] };
  const files: ChatFile[] = [...old.files];
  if (annotation.png) {
    files.push({
      name: "Orbit 网页标注.png",
      type: "image/png",
      data: annotation.png,
    });
    if (attachmentIssue(files, old.choice?.protocol === "codex"))
      return "capacity";
  }
  const text = [old.text, annotation.note].filter(Boolean).join("\n\n");
  if (text.length > 100000) return "capacity";
  const reveal = session.revealDraft;
  if (reveal && !reveal(key)) return "busy";
  session.drafts.set(key, { ...old, text, files });
  if (!reveal) open();
  return "added";
}
/** 主窗口订阅不含正文的一次性票据，领取后在内存中追加。工具栏仅收到成功或错误类别。 */
export function useBrowserDraft(
  session: ChatSession,
  open: () => void,
  say: (message: string) => void,
) {
  const [capture,setCapture]=useState<BrowserNote>();
  const current = useRef({ open, say });
  current.current = { open, say };
  useEffect(() => {
    let live = true;
    /** 关闭临时对话或完成提交之前不切走原页面。 */
    async function receive(key: string) {
      try {
        const { annotation } = await window.hub.call({
          op: "browserControl",
          data: { action: "takeNote", key },
        });
        if (!annotation || !live) return;
        const result = document.querySelector("dialog[open]")
          ? "busy"
          : annotation.location?"added":appendBrowserNote(session, annotation, current.current.open);
        if (result==="added"&&annotation.location)setCapture(annotation);
        else if (result === "added")
          current.current.say(
            "网页标注已加入独立新对话草稿。请核对附件和模型后手动发送。",
          );
        await window.hub.call({
          op: "browserControl",
          data: { action: "noteResult", key, result },
        });
      } catch {
        if (live) current.current.say("网页标注传递中断，请核对新对话草稿。");
      }
    }
    const stop = window.hub.listen((event) => {
      if (event.kind === "hook" && event.id?.startsWith("browser-note:"))
        void receive(event.id.slice("browser-note:".length));
    });
    return () => {
      live = false;
      stop();
    };
  }, [session]);
  return {capture, dismiss:()=>setCapture(undefined)};
}
