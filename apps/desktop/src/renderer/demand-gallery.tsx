import { useState } from "react";
import { LayoutGrid, List, ChevronRight, Search, Network } from "lucide-react";
import type { DemandReplies } from "../../../../packages/protocol/src";

type Row = DemandReplies["demandIndex"][number];
/** 缩略图按真实父子层级排列，虚线表示额外前置。未采样的节点不生成假连线。 */
function Sketch({ sketch }: Row) {
  const heights = sketch.map((n, i) => {
    const seen = new Set([i]);
    let p = n.parent;
    while (p >= 0 && sketch[p] && !seen.has(p)) {
      seen.add(p);
      p = sketch[p].parent;
    }
    return seen.size - 1;
  });
  const columns = Math.max(...heights, 0) + 1;
  const rows = Math.max(
    ...heights.map((d) => heights.filter((x) => x === d).length),
    1,
  );
  const points = heights.map((depth, i) => ({
    x: depth * 88 + 32,
    y:
      ((rows - heights.filter((d) => d === depth).length) / 2 +
        heights.slice(0, i).filter((d) => d === depth).length) *
        34 +
      15,
  }));
  return (
    <div className="dm-sketch">
      <svg
        aria-hidden="true"
        viewBox={
          "0 0 " +
          Math.max(226, columns * 88 - 24) +
          " " +
          Math.max(88, rows * 34)
        }
        style={{ maxWidth: columns === 1 ? "50%" : "100%" }}
      >
        <g
          transform={
            "translate(" +
            Math.max(0, (250 - columns * 88) / 2) +
            " " +
            Math.max(0, (88 - rows * 34) / 2) +
            ")"
          }
        >
          {sketch.map((n, i) =>
            [n.parent, ...n.deps].map((j, k) => {
              const a = points[j],
                b = points[i];
              if (!a) return null;
              return (
                <path
                  key={i + "-" + k}
                  fill="none"
                  stroke={k ? "var(--accent)" : "var(--hint)"}
                  strokeDasharray={k ? "3 3" : undefined}
                  d={
                    a.x === b.x
                      ? "M" + a.x + " " + a.y + " V" + b.y
                      : "M" +
                        a.x +
                        " " +
                        a.y +
                        " H" +
                        (a.x + b.x) / 2 +
                        " V" +
                        b.y +
                        " H" +
                        b.x
                  }
                />
              );
            }),
          )}
          {points.map(({ x, y }, i) => (
            <g key={i} transform={"translate(" + x + " " + y + ")"}>
              <rect
                x="-30"
                y="-11"
                width="60"
                height="22"
                rx="5"
                stroke={i ? "var(--line)" : "var(--accent)"}
                fill="var(--paper)"
              />
              <circle
                cx="-20"
                r="3"
                fill={i ? "var(--hint)" : "var(--accent)"}
              />
              <path
                d="M-11 -2h30M-11 3h19"
                stroke="var(--sub)"
                strokeWidth="1.8"
                strokeLinecap="round"
                opacity=".65"
              />
            </g>
          ))}
        </g>
      </svg>
    </div>
  );
}
/** 最近画布与清单共用索引。搜索、切换布局和翻页不读取对话。 */
export function Gallery({
  rows,
  open,
  label,
}: {
  rows: Row[];
  open: (id: string) => void;
  label: (key?: string) => string;
}) {
  const [list, set] = useState(false),
    [query, search] = useState(""),
    [limit, more] = useState(9);
  const matches = rows.filter((x) =>
    (x.goal + " " + x.id + " " + label(x.project))
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  if (!rows.length) return null;
  return (
    <section className="dm-gallery">
      <nav>
        <h3>最近画布</h3>
        <small>{rows.length}</small>
        <label>
          <Search size={15} />
          <input
            aria-label="搜索需求"
            placeholder="搜索需求"
            value={query}
            onChange={(e) => {
              search(e.target.value);
              more(9);
            }}
          />
        </label>
        <div className="dm-segments">
          {[LayoutGrid, List].map((Icon, i) => (
            <button
              key={i}
              aria-label={i ? "清单视图" : "缩略图视图"}
              aria-pressed={list === !!i}
              onClick={() => set(!!i)}
            >
              <Icon size={16} />
            </button>
          ))}
        </div>
      </nav>
      <div className={list ? "dm-rows" : "dm-cards"}>
        {matches.slice(0, limit).map((row) => (
          <button
            key={row.id}
            className="dm-result"
            onClick={() => open(row.id)}
            title={
              row.goal + " · " + label(row.project) + " · " + row.id.slice(0, 8)
            }
          >
            {!list && <Sketch {...row} />}
            <span className="dm-caption">
              <Network size={16} />
              <b>{row.goal}</b>
              <span>{row.phase}</span>
              <ChevronRight size={14} />
            </span>
            <small>
              {row.count} 项任务 · r{row.revision} ·{" "}
              {row.updated
                ? new Date(row.updated).toLocaleDateString()
                : "时间未知"}{" "}
              · {row.id.slice(0, 6)}
            </small>
          </button>
        ))}
      </div>
      {!matches.length && <p>没有匹配的需求</p>}
      {matches.length > limit && (
        <button className="link" onClick={() => more(limit + 9)}>
          加载更多画布
        </button>
      )}
    </section>
  );
}
