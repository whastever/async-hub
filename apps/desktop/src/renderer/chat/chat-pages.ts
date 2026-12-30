import { useEffect, useState } from "react";
import type { ChatReplies, ChatCursor, ChatTurn } from "@orbit/protocol";

type View = ChatReplies["chatRead"];

/** 刷新首屏时只拼接有交集的旧前缀，找不到交集时不能伪造一段连续的历史。 */
export function refreshHead(prior: View | undefined, content: View): View {
  if (!prior || prior.thread.id !== content.thread.id) return content;
  // 读取审批状态期间可能已有新进度。终态始终以落库结果为准。
  const tail = prior.turns.at(-1);
  if (
    content.revision !== undefined &&
    content.epoch === prior.epoch &&
    tail?.id === content.turns.at(-1)?.id &&
    (prior.revision ?? 0) > content.revision
  )
    return {
      ...content,
      turns: prior.turns,
      page: prior.page,
      revision: prior.revision,
    };
  // 仍在同一窗口观看的本轮定稿保持可见。重写后新编号不复用旧正文。
  if (prior.turns.some((t) => t.openedKeys))
    content = {
      ...content,
      turns: content.turns.map((t) => {
        if (!t.content) return t;
        const shown = prior.turns.find((known) => known.id === t.id);
        return shown?.openedKeys?.length === t.content.length &&
          t.content.every((ref, i) => ref.key === shown.openedKeys![i])
          ? { ...shown, prediction: t.prediction }
          : t;
      }),
    };
  if (!prior.page || !content.page?.before) return content;
  const overlap = prior.turns.findIndex((t) => t.id === content.turns[0]?.id);
  if (overlap <= 0) return content;
  return {
    ...content,
    turns: [...prior.turns.slice(0, overlap), ...content.turns],
    page: { ...content.page, before: prior.page.before },
  };
}

/** 迟到的补页不能覆盖新会话、最新问题、队列、审批或已推进的游标。 */
export function prependHistory(
  prior: View | undefined,
  more: View,
  requested: ChatCursor,
) {
  const before = prior?.page?.before;
  if (
    !prior?.page ||
    !more.page ||
    prior.thread.id !== more.thread.id ||
    before?.position !== requested.position ||
    before.turn !== requested.turn
  )
    return prior;
  const ids = new Set(prior.turns.map((t) => t.id));
  return {
    ...prior,
    turns: [...more.turns.filter((t) => !ids.has(t.id)), ...prior.turns],
    page: { ...prior.page, before: more.page.before },
  };
}

/** 整理、评审、复制等操作必须基于明确选择的完整范围，不以已渲染数量代替历史。 */
export async function completeConversation(view?: View) {
  if (!view?.page?.before && !view?.turns.some((t) => t.content?.length))
    return view?.turns ?? [];
  return (await window.hub.call({ op: "chatRead", id: view.thread.id })).turns;
}

/** 只有主动打开完整摘要或需求面板时才读取额外历史，后续的流式变化仍来自活动视图。 */
export function useConversationHistory(
  view: View | undefined,
  report: (message: string) => void,
  full: boolean,
) {
  const [snapshot, store] = useState<{
    id: string;
    turns: ChatTurn[];
    full: boolean;
  }>();
  const id =
    view &&
    (view.page?.before || (full && view.turns.some((t) => t.content?.length)))
      ? view.thread.id
      : undefined;
  useEffect(() => {
    store(undefined);
    if (!id) return;
    let current = true;
    void window.hub
      .call({ op: "chatRead", id, overview: full ? undefined : true })
      .then(({ turns }) => {
        if (current) store({ id, turns, full });
      })
      .catch((error) => {
        if (current) report(error.message);
      });
    return () => {
      current = false;
    };
  }, [id, report, full]);
  if (!view || !id) return view?.turns;
  if (snapshot?.id !== id || snapshot.full !== full) return;
  if (full) return snapshot.turns;
  const index = snapshot.turns.findIndex((t) => t.id === view.turns[0]?.id);
  return index < 0
    ? snapshot.turns
    : [...snapshot.turns.slice(0, index), ...view.turns];
}
