import { useEffect, useState } from "react";
import type {
  FlowPageQuery,
  FlowIndex,
  Snapshot,
} from "@orbit/protocol";
import { NativeSelect } from "../shared/components";
import { reason } from "../connections/auth";
type Cursor = NonNullable<FlowPageQuery["after"]>;
/** 只记每页末项。切换类型、关键词或需求时回第一页，不让后到的旧请求覆盖结果。 */
export function useFlows(
  state: Snapshot | number,
  query: FlowPageQuery,
  enabled = true,
) {
  const [index, set] = useState<FlowIndex>(),
    [error, fail] = useState("");
  const [size, resize] = useState<10 | 20 | 50>(10);
  const { scope, space, plan, compare } = query,
    keyword = query.query?.slice(0, 180);
  const key = JSON.stringify([scope, space, plan, compare, keyword, size]);
  const [position, move] = useState<{ key: string; stack: Cursor[] }>({
    key,
    stack: [],
  });
  const stack = position.key === key ? position.stack : [];
  if (position.key !== key) move({ key, stack: [] });
  const after = stack.at(-1);
  const [current, mark] = useState("");
  const request = JSON.stringify([key, after]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void window.hub
      .call({
        op: "flowIndex",
        page: { scope, space, plan, compare, query: keyword, size, after },
      })
      .then(
        (x) => {
          if (active) {
            set(x);
            fail("");
            mark(request);
          }
        },
        (e) => {
          if (active) fail(reason(e));
        },
      );
    return () => {
      active = false;
    };
  }, [
    state,
    enabled,
    request,
    scope,
    space,
    plan,
    compare,
    keyword,
    size,
    after,
  ]);
  const next = index?.next,
    busy = current !== request;
  const bar =
    enabled && index && (index.count > 10 || stack.length > 0) ? (
      <div className="desk-actions" aria-label="摘要分页">
        <span>
          第 {stack.length + 1} 页 · 共 {index.count} 条
        </span>
        <button
          className="btn"
          disabled={!stack.length}
          onClick={() => move({ key, stack: [] })}
        >
          首页
        </button>
        <button
          className="btn"
          disabled={!stack.length}
          onClick={() => move({ key, stack: stack.slice(0, -1) })}
        >
          上一页
        </button>
        <button
          className="btn"
          disabled={busy || !next}
          onClick={() => next && move({ key, stack: [...stack, next] })}
        >
          下一页
        </button>
        <NativeSelect
          aria-label="每页摘要"
          value={size}
          onChange={(e) => resize(Number(e.target.value) as 10 | 20 | 50)}
        >
          {[10, 20, 50].map((n) => (
            <option key={n} value={n}>
              {n} 条 / 页
            </option>
          ))}
        </NativeSelect>
      </div>
    ) : null;
  return { index, error, bar, busy };
}
