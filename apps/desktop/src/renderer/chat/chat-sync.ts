import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { ChatReplies, ChatProgress } from "@orbit/protocol";
import { prependHistory } from "./chat-pages";
import type { ReadingPosition } from "./chat-content";

type View = ChatReplies["chatRead"];
type State = View | undefined;

/** IPC 回调可能早于 React 提交下一帧，下一次补拉必须使用已经接收的同一份视图。 */
export function useChatView() {
  const [read, render] = useState<State>();
  const current = useRef<State>(undefined);
  const setRead = useCallback((next: SetStateAction<State>) => {
    current.current = typeof next === "function" ? next(current.current) : next;
    render(current.current);
  }, []);
  return { read, setRead, current };
}

/** 返回同一会话时，仅补到曾经阅读的位置。过期或删除的锚点不能触发无界全读。 */
export async function resumeHistory(
  head: View,
  saved: ReadingPosition,
  valid: () => boolean,
) {
  let view = head;
  const target = saved.turn.slice("chat-turn-".length);
  while (
    valid() &&
    view.page?.before &&
    !view.turns.some((t) => t.id === target) &&
    view.turns.length < saved.loaded + 12
  ) {
    const before = view.page.before;
    const page = await window.hub.call({
      op: "chatRead",
      id: view.thread.id,
      page: { before },
    });
    if (!valid()) return head;
    const merged = prependHistory(view, page, before);
    if (
      !merged ||
      merged.turns.length <= view.turns.length ||
      (merged.page?.before && merged.page.before.position >= before.position)
    )
      break;
    view = merged;
  }
  return view;
}

/** 只消费连续的展示差量。结束与换代由上层重读权威状态，绝不据此推断成功。 */
export function mergeProgress(
  view: View,
  delta: ChatProgress,
): View | "refresh" | "retry" {
  const last = view.turns.at(-1),
    sync = delta.sync;
  if (!last || last.id !== delta.id || last.status !== "生成中") return view;
  if (sync) {
    if (sync.thread !== view.thread.id || sync.epoch !== view.epoch)
      return view;
    if (sync.kind === "end" || sync.kind === "refresh") return "refresh";
  }
  if ((view.revision ?? 0) >= delta.revision) return view;
  if (sync && sync.base !== view.revision) return "retry";
  const images = delta.imageRevision !== last.imageRevision;
  const updated = {
    ...last,
    reply: sync?.kind === "append" ? last.reply + delta.reply : delta.reply,
    ...(!sync?.sameProcess && {
      plan: delta.plan,
      activity: delta.activity,
      operations: delta.operations,
      activityEntries: delta.activityEntries,
      omittedActivity: delta.omittedActivity,
      toolActivity: delta.toolActivity,
    }),
    replyPhase: delta.replyPhase,
    recovering: delta.recovering,
    imageGeneration: delta.imageGeneration,
    imageError: delta.imageError,
    progress: delta.progress,
    ...(images && {
      imageRevision: delta.imageRevision,
      imageSlots: delta.imageSlots,
      imageTimings: delta.imageTimings,
      generatedImages: delta.generatedImages,
      activityImages: delta.activityImages,
    }),
  };
  return {
    ...view,
    revision: delta.revision,
    turns: [...view.turns.slice(0, -1), updated],
  };
}

type Feed = {
  active?: string;
  current: MutableRefObject<State>;
  latest: MutableRefObject<number>;
  setRead: (next: SetStateAction<State>) => void;
  refresh: () => Promise<void>;
  report: (message: string) => void;
  disconnected: (value: boolean) => void;
};

/** 通知只表示可能有新状态。串行合并在途通知，断线和切换使旧连接全部回调失效。 */
export function useChatFeed({
  active,
  current,
  latest,
  setRead,
  refresh,
  report,
  disconnected,
}: Feed) {
  useEffect(() => {
    let epoch = 0,
      closed = false,
      offline = false,
      hydrating = false,
      inFlight = false,
      pending = false;
    /** 最近页只在首次、引擎换代、问题审批或真正结束时读取。 */
    async function hydrate() {
      if (closed || offline) return;
      const ticket = ++epoch;
      hydrating = true;
      await refresh();
      if (ticket !== epoch || closed) return;
      hydrating = false;
      if (pending) void pull();
    }
    /** 丢帧直接以最后接收的基准补齐。连续基准失效再取一次单轮快照。 */
    async function pull(reset = false) {
      if (closed || offline || !active) return;
      if (hydrating || inFlight) {
        pending = true;
        return;
      }
      pending = false;
      const at = current.current;
      const last = at?.turns.at(-1);
      if (!at || at.thread.id !== active || last?.status !== "生成中") return;
      const ticket = epoch;
      inFlight = true;
      let retry = false;
      try {
        const delta = await window.hub.call({
          op: "chatProgress",
          id: active,
          since:
            !reset && at.epoch && at.revision !== undefined
              ? { epoch: at.epoch, turnId: last.id, revision: at.revision }
              : undefined,
          knownImages: last.imageRevision
            ? { turnId: last.id, revision: last.imageRevision }
            : undefined,
        });
        if (closed || ticket !== epoch || offline) {
          if (!closed && !offline) pending = true;
          return;
        }
        const view = current.current;
        if (!view || view.thread.id !== active || view.epoch !== at.epoch)
          return;
        const next = delta ? mergeProgress(view, delta) : "refresh";
        if (next === "refresh") void hydrate();
        else if (next === "retry") retry = true;
        else if (next !== view) setRead(next);
      } catch (error) {
        if (!closed && ticket === epoch && !offline) {
          if (reset) {
            report((error as Error).message);
            void hydrate();
          } else retry = true;
        }
      } finally {
        inFlight = false;
        if (retry || pending) void pull(retry);
      }
    }
    void hydrate();
    const off = window.hub.listen((e) => {
      if (e.kind === "offline") {
        epoch++;
        offline = true;
        latest.current++;
        disconnected(true);
        return;
      }
      if (e.kind === "online") {
        offline = false;
        if (!active) disconnected(false);
        void hydrate();
      } else if (e.kind === "chat") void hydrate();
      else if (e.kind === "chatProgress" && e.id === active) void pull();
    });
    // 与主窗口时钟同频，兜底最后一次通知也丢失的情形。没有活动轮不请求引擎。
    const tick = window.setInterval(() => {
      if (current.current?.epoch) void pull();
    }, 15000);
    return () => {
      closed = true;
      epoch++;
      latest.current++;
      off();
      window.clearInterval(tick);
    };
  }, [active, current, latest, setRead, refresh, disconnected, report]);
}
