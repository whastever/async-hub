import { useEffect, useRef, useState } from "react";
import type {
  HistoryQuery,
  Replies,
  Snapshot,
} from "@orbit/protocol";
import { usePagination } from "../shared/pagination";
import { reason } from "../connections/auth";
const { call } = window.hub;
type Params = Omit<HistoryQuery, "op" | "offset" | "limit" | "before">;
/** 全局搜索只取剩余名额。普通列表翻页沿用首次查询水位。 */
export function useHistory(
  state: Snapshot,
  active: boolean,
  params: Params,
  topLimit = 0,
  scope = "",
  onError?: (msg: string) => void,
) {
  const key = JSON.stringify([params, scope, topLimit, active]);
  const [data, set] = useState<{
    key: string;
    offset: number;
    reply: Replies["history"];
  }>();
  const total = data?.key === key ? data.reply.total : 0;
  const pager = usePagination(total, key);
  const mark = useRef({ key: "", water: 0 });
  const max =
    (params.kind === "logs"
      ? state.summary?.logMax
      : state.summary?.changeMax) ?? 0;
  const offset = topLimit ? 0 : pager.start;
  const limit = topLimit || pager.size;
  useEffect(() => {
    if (!active) return;
    if (mark.current.key !== key || !pager.start)
      mark.current = { key, water: max };
    let activeRequest = true;
    void call({
      op: "history",
      ...params,
      before: mark.current.water,
      offset,
      limit,
    }).then(
      (reply) => {
        if (activeRequest) set({ key, offset, reply });
      },
      (e) => {
        if (activeRequest) {
          if (params.topOnly)
            set({ key, offset, reply: { items: [], logs: [], total: 0 } });
          onError?.(reason(e));
        }
      },
    );
    return () => {
      activeRequest = false;
    };
  }, [key, offset, limit, state, pager.start]);
  const reply =
    data?.key === key && data.offset === offset ? data.reply : undefined;
  return {
    pager,
    pending: active && !reply,
    total,
    logs: reply?.logs ?? [],
    items: reply?.items ?? [],
    through: pager.start ? mark.current.water : max,
  };
}
/** 深链、搜索结果和旧页详情均按记录编号查询，晚到回复不能打开另一个面板。 */
export function useInspect(
  state: Snapshot,
  kind: string | undefined,
  id: string | undefined,
  onError: (msg: string) => void,
) {
  const [detail, setDetail] = useState<Replies["detail"]>({});
  const [monitor, setMonitor] = useState<Replies["monitor"]>();
  useEffect(() => {
    let live = true;
    if (kind === "overview" || kind === "task")
      void call({ op: "monitor" }).then(
        (v) => {
          if (live) setMonitor(v);
        },
        (e) => {
          if (live) onError(reason(e));
        },
      );
    if (id && (kind === "item" || kind === "log"))
      void call({ op: "detail", kind, id }).then(
        (v) => {
          if (live) setDetail(v);
        },
        (e) => {
          if (live) onError(reason(e));
        },
      );
    return () => {
      live = false;
    };
  }, [state, kind, id]);
  return {
    monitor,
    log:
      detail.log?.id === id ? detail.log : state.logs.find((x) => x.id === id),
    item:
      detail.item?.id === id
        ? detail.item
        : state.items.find((x) => x.id === id),
  };
}
