import { useRef } from "react";
/** 管理页的同一层级页签可分别点击或使用左右方向键切换。 */
export function ManagementTabs<T extends string>({
  items,
  selected,
  choose,
  label,
}: {
  items: readonly T[];
  selected: T;
  choose: (value: T) => void;
  label: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  return (
    <div
      className="management-tabs"
      role="tablist"
      aria-label={label}
      ref={root}
    >
      {items.map((item, i) => (
        <button
          key={item}
          type="button"
          role="tab"
          aria-selected={selected === item}
          tabIndex={selected === item ? 0 : -1}
          onClick={() => choose(item)}
          onKeyDown={(e) => {
            const next =
              e.key === "ArrowLeft"
                ? (i + items.length - 1) % items.length
                : e.key === "ArrowRight"
                  ? (i + 1) % items.length
                  : e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? items.length - 1
                      : -1;
            if (next < 0) return;
            e.preventDefault();
            choose(items[next]);
            root.current?.querySelectorAll("button")[next]?.focus();
          }}
        >
          {item}
        </button>
      ))}
    </div>
  );
}
