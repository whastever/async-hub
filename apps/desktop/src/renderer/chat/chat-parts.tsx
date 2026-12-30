import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ChatContentRef, ChatTurn } from "@orbit/protocol";
import { ReplyImage } from "./reply/reply-tools";

// 过程的多级分组共享本轮会话归属，不从活动标签页或全局选择推断。
export const ContentThread = createContext<string | undefined>(undefined);

/** 逐片校验偏移、长度和终点，UTF-8 跨片字符由流式解码器还原，失败时不显示半份原文。 */
export async function readPart(
  thread: string,
  turn: string,
  part: ChatContentRef,
  signal?: AbortSignal,
) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const result: string[] = [];
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const chunk = await window.hub.call({
      op: "chatContent",
      id: thread,
      turn,
      key: part.key,
      offset,
    });
    signal?.throwIfAborted();
    const bytes = Uint8Array.from(atob(chunk.data), (c) => c.charCodeAt(0));
    offset += bytes.length;
    if (
      chunk.bytes !== part.bytes ||
      offset > part.bytes ||
      (chunk.next !== undefined
        ? !bytes.length || offset !== chunk.next || offset >= part.bytes
        : offset !== part.bytes)
    )
      throw Error("内容不完整，请重新打开对话");
    result.push(decoder.decode(bytes, { stream: chunk.next !== undefined }));
    if (chunk.next === undefined) return result.join("");
  }
}

/** 编辑和重试只能使用完整提问，任一副本失效时不得拿预览文字替代。 */
export async function completeInput(thread: string, turn: ChatTurn) {
  const input = { ...turn.input, files: [...turn.input.files] };
  for (const part of turn.content ?? []) {
    if (part.kind === "question")
      input.text = await readPart(thread, turn.id, part);
    if (part.kind === "file" && part.index !== undefined) {
      input.files[part.index] = {
        ...input.files[part.index],
        data: await readPart(thread, turn.id, part),
      };
    }
  }
  return { ...turn, input };
}

/** 按用户选择单独读取一个字段。会话切换、原轮次更新或卸载都放弃旧读取。 */
export function ContentButton({
  thread,
  turn,
  part,
  label,
  apply,
  className,
  children,
}: {
  thread?: string;
  turn: string;
  part: ChatContentRef;
  label: string;
  apply: (text: string) => void;
  className?: string;
  children?: ReactNode;
}) {
  const scope = useContext(ContentThread);
  const id = thread ?? scope;
  const [error, report] = useState("");
  const [busy, loading] = useState(false);
  const pending = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    loading(false);
    report("");
    return () => {
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [id, turn, part.key]);
  /** 重试从首片开始。旧版本的任何前缀都不能拼入新版本。 */
  async function fetchPart() {
    if (!id || pending.current) return;
    const ctl = (pending.current = new AbortController());
    loading(true);
    report("");
    try {
      const text = await readPart(id, turn, part, ctl.signal);
      if (!ctl.signal.aborted) apply(text);
    } catch (error) {
      if (!ctl.signal.aborted) report((error as Error).message);
    } finally {
      if (pending.current === ctl) {
        pending.current = undefined;
        loading(false);
      }
    }
  }
  return (
    <>
      <button
        className={className ?? "link chat-content-open"}
        type="button"
        aria-label={label}
        disabled={busy || !id}
        aria-busy={busy}
        onClick={() => void fetchPart()}
      >
        {busy ? "正在读取…" : (children ?? label)}
      </button>
      {error && (
        <span className="chat-content-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

/** 图片只接受引擎留存的内嵌位图，不把外部地址或文件路径交给浏览器。 */
export function ContentImage({
  thread,
  turn,
  part,
  label,
  type,
}: {
  thread?: string;
  turn: string;
  part: ChatContentRef;
  label: string;
  type?: string;
}) {
  const [loaded, show] = useState<{ key: string; src: string }>();
  if (loaded?.key === part.key)
    return <ReplyImage src={loaded.src} alt={label} />;
  return (
    <ContentButton
      {...{ thread, turn, part }}
      label={"查看" + label}
      apply={(value) => {
        const src = type ? "data:" + type + ";base64," + value : value;
        if (
          !/^data:image\/(?:gif|webp|jpeg|png);base64,[a-zA-Z0-9+/]+=*$/.test(
            src,
          )
        )
          throw Error("图片格式无效或已失效");
        show({ key: part.key, src });
      }}
    />
  );
}

/** 展开内容只覆盖命中的编号。刷新、重试和分支即使复用轮次也不会借用旧版本。 */
export function expandedTurn(turn: ChatTurn, parts: Map<string, string>) {
  if (!turn.content?.some((ref) => parts.has(ref.key))) return turn;
  const visible = {
    ...turn,
    content: turn.content.filter((ref) => !parts.has(ref.key)),
  };
  for (const ref of turn.content) {
    const text = parts.get(ref.key);
    if (text === undefined) continue;
    if (ref.kind === "reply") visible.reply = text;
    if (ref.kind === "receipt") visible.receiptReply = text;
    if (ref.kind === "question") visible.input = { ...turn.input, text };
    if (ref.kind === "error") visible.error = text;
    if (ref.kind === "process") {
      const { activity, operations } = JSON.parse(text);
      visible.activity = activity;
      visible.operations = operations;
    }
  }
  return visible;
}
