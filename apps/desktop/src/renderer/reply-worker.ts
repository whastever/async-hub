import { useEffect, useState } from "react";
export type RenderJob = { lang: string; text: string };
type Output =
  string | { text: string; light?: string; dark?: string }[][] | undefined;
type Work = RenderJob & { done: (value: Output) => void };
const queue = new Set<Work>();
let worker: Worker | undefined, active: Work | undefined;
let timer: number | undefined;

/** 按需共用一个后台线程，单图超时后销毁线程，避免异常内容阻塞下一条回复。 */
function runNext() {
  if (active) return;
  const next = queue.values().next().value;
  if (!next) return;
  active = next;
  queue.delete(next);
  /** 完成一次任务并释放回调，出错时让后续任务重新初始化线程。 */
  function finish(value: Output, failed = false) {
    if (active !== next) return;
    window.clearTimeout(timer);
    if (failed) {
      worker?.terminate();
      worker = undefined;
    }
    active = undefined;
    next?.done(value);
    runNext();
  }
  try {
    worker ??= new Worker(new URL("./reply.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (e) => finish(e.data);
    worker.onerror = () => finish(undefined, true);
    timer = window.setTimeout(() => finish(undefined, true), 7000);
    worker.postMessage({ lang: next.lang, text: next.text });
  } catch {
    finish(undefined, true);
  }
}

/** 仅闭合的代码块进入后台。卸载或正文替换后丢弃旧结果，超大输入直接显示源码。 */
export function useRendering(lang: string, text: string, ready: boolean) {
  const [result, set] = useState<RenderJob & { value: Output }>();
  const allowed =
    ready &&
    !!lang &&
    text.length > 0 &&
    text.length <= (lang === "mermaid" ? 16000 : 80000);
  useEffect(() => {
    if (!allowed) return;
    let current = true;
    const job: Work = {
      lang,
      text,
      done: (value) => {
        if (current) set({ lang, text, value });
      },
    };
    queue.add(job);
    runNext();
    return () => {
      current = false;
      queue.delete(job);
    };
  }, [lang, text, allowed]);
  if (!allowed) return null;
  return result?.lang === lang && result.text === text
    ? (result.value ?? null)
    : undefined;
}
