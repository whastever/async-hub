import { useEffect, useRef, useState } from "react";
import type {
  HistoryQuery,
  Replies,
  Snapshot,
} from "../../../../packages/protocol/src";
import { usePagination } from "./pagination";
import { reason } from "./auth";
const { call } = window.hub;
type Params = Omit<HistoryQuery, "op" | "offset" | "limit" | "before">;
/** 搜索前段在本地。数据库仅返回当前页中实际需要的历史段，翻页沿用首次查询水位。 */
export function useHistory(
  state: Snapshot,
  active: boolean,
  params: Params,
  prefix = 0,
  scope = "",
  onError?: (msg: string) => void,
) {
  const key = JSON.stringify([params, scope, prefix, active]);
  const [data, set] = useState<{
    key: string;
    offset: number;
    reply: Replies["history"];
  }>();
  const total = data?.key === key ? data.reply.total : 0;
  const pager = usePagination(prefix + total, key);
  const mark = useRef({ key: "", water: 0 });
  const max =
    (params.kind === "logs"
      ? state.summary?.logMax
      : state.summary?.changeMax) ?? 0;
  const offset = Math.max(0, pager.start - prefix);
  const limit = Math.max(1, pager.size - Math.max(0, prefix - pager.start));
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
        if (activeRequest) onError?.(reason(e));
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
    total,
    logs: reply?.logs ?? [],
    items: prefix >= pager.start + pager.size ? [] : (reply?.items ?? []),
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
