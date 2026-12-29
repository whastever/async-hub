import { useContext, useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { NativeSelect, PageFooter } from "./components";

const sizes = [10, 20, 50];

/** 等分页底栏挂载、正文高度确定后再滚动。聚焦消息不触发已读。 */
export function useRowFocus(id?: string) {
  useEffect(() => {
    if (!id) return;
    const frame = requestAnimationFrame(() => {
      const node = document.getElementById(id);
      if (node?.parentElement instanceof HTMLDetailsElement)
        node.parentElement.open = true;
      node?.focus({ preventScroll: true });
      node?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [id]);
}

/** 对已筛选的数据分页。多段列表通过 offset 共用同一段连续的索引。 */
export function usePagination(
  total: number,
  scope: string | number,
  target = -1,
) {
  const [size, setSize] = useState(sizes[0]);
  const [position, setPosition] = useState({ scope, index: 0 });
  const pages = Math.max(1, Math.ceil(total / size));
  const index = Math.min(
    position.scope === scope ? position.index : 0,
    pages - 1,
  );
  // 切换筛选回首页，最后一页被删空后停在新的末页，不随下一次刷新跳回。
  if (position.scope !== scope || position.index !== index)
    setPosition({ scope, index });
  const start = index * size;
  const end = Math.min(total, start + size);
  /** 限制翻页范围，避免快速连击后进入不存在的页码。 */
  function go(next: number) {
    setPosition({ scope, index: Math.max(0, Math.min(next, pages - 1)) });
  }
  /** 按完整列表的顺序截取当前分段与本页重叠的数据。 */
  function slice<T>(rows: T[], offset = 0) {
    return rows.slice(Math.max(0, start - offset), Math.max(0, end - offset));
  }
  // 消息与构建可能在首次快照之后才出现。定位一次后，刷新不再打断手动翻页。
  const [located, setLocated] = useState(false);
  if (target < 0 && located) setLocated(false);
  if (target >= 0 && !located) {
    setLocated(true);
    go(Math.floor(target / size));
  }
  return {
    slice,
    size,
    start,
    end,
    reset: () => go(0),
    bar: total > sizes[0] && (
      <PageBar
        total={total}
        size={size}
        index={index}
        pages={pages}
        go={go}
        resize={(value) => {
          setSize(value);
          setPosition({ scope, index: Math.floor(start / value) });
        }}
      />
    ),
  };
}

/** 显示范围及有限的页码。窄抽屉只保留前后翻页和页数。 */
function PageBar({
  total,
  size,
  index,
  pages,
  go,
  resize,
}: {
  total: number;
  size: number;
  index: number;
  pages: number;
  go: (index: number) => void;
  resize: (size: number) => void;
}) {
  const host = useContext(PageFooter);
  useLayoutEffect(() => {
    host?.previousElementSibling?.scrollTo(0, 0);
  }, [host, index, size]);
  if (!host) return null;
  const first = Math.max(1, Math.min(index - 1, pages - 4));
  const numbers = Array.from({ length: Math.min(5, pages) }, (_, i) =>
    i === 0 ? 0 : i === 4 ? pages - 1 : first + i - 1,
  );
  return createPortal(
    <nav aria-label="分页" className="pager">
      <span className="page-range" aria-live="polite">
        <span>
          {index * size + 1}–{Math.min(total, (index + 1) * size)} ·{" "}
        </span>
        共 {total} 条
      </span>
      <NativeSelect
        aria-label="每页条数"
        value={size}
        onChange={(e) => resize(Number(e.target.value))}
      >
        {sizes.map((n) => (
          <option key={n} value={n}>
            {n} 条/页
          </option>
        ))}
      </NativeSelect>
      <button
        type="button"
        aria-label="上一页"
        disabled={!index}
        onClick={() => go(index - 1)}
      >
        <ChevronLeft size={15} />
      </button>
      <span className="page-position">
        {index + 1} / {pages}
      </span>
      <div className="page-numbers">
        {numbers.map((n, i) => (
          <span key={n}>
            {i > 0 && n > numbers[i - 1] + 1 && (
              <span aria-hidden="true">…</span>
            )}
            <button
              type="button"
              aria-label={"第 " + (n + 1) + " 页"}
              aria-current={index === n ? "page" : undefined}
              onClick={() => go(n)}
            >
              {n + 1}
            </button>
          </span>
        ))}
      </div>
      <button
        type="button"
        aria-label="下一页"
        disabled={index === pages - 1}
        onClick={() => go(index + 1)}
      >
        <ChevronRight size={15} />
      </button>
    </nav>,
    host,
  );
}
