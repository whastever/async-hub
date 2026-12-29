import { Loading } from "./loading";
import { useLayoutEffect, useRef, useState, type DragEvent } from "react";
import {
  CheckCircle2,
  Circle,
  Clock3,
  CircleHelp,
  Layers3,
  LockKeyhole,
  MessagesSquare,
  Minus,
  Plus,
  GitFork,
  PauseCircle,
} from "lucide-react";
import type {
  DemandView,
  DemandNode,
  DemandPosition,
  DemandAction,
} from "../../../../packages/protocol/src";
import { visibleTasks } from "./demand-filter";
import { openQuestions } from "../../../../packages/protocol/src/demand-manuscript";
import { useManuscript } from "./demand-document";

type Point = { x: number; y: number; tone: string; width: number };
const tones = [
  "#10ae8a",
  "#9165f6",
  "var(--accent)",
  "#ee9341",
  "#6094ec",
  "#19a8bf",
];

/** 只按归属排树，给每棵子树留出独立的纵向空间，依赖关系始终单独绘制。 */
export function positionTree(nodes: DemandNode[], compact: boolean, expanded = false) {
  const children = new Map<string, DemandNode[]>(),
    points = new Map<string, Point>();
  for (const n of nodes) {
    if (!n.parent) continue;
    if (!children.has(n.parent)) children.set(n.parent, []);
    children.get(n.parent)!.push(n);
  }
  let cursor = 0,
    width = 0;
  const row = expanded ? 134 : compact ? 60 : 72;
  /** 父节点与首尾孩子的中点对齐。兄弟节点顺序由引擎快照决定。 */
  function place(
    n: DemandNode,
    x: number,
    depth: number,
    tone: string,
  ): number {
    const w = expanded ? compact ? 178 : 212 : (compact ? 140 : 166) + (depth === 1 ? 12 : 0);
    width = Math.max(width, x + w);
    const ys = (children.get(n.id) ?? []).map((child, i) => {
      if (!depth && i) cursor += compact ? 6 : 16;
      return place(
        child,
        x + w + (compact ? 36 : expanded ? 48 : 74),
        depth + 1,
        depth ? tone : tones[i % tones.length],
      );
    });
    const y = ys.length ? (ys[0] + ys.at(-1)!) / 2 : cursor + row / 2;
    if (!ys.length) cursor += row;
    points.set(n.id, { x, y, tone, width: w });
    return y;
  }
  if (nodes.length) place(nodes[0], 0, 0, "var(--accent)");
  return { points, width, height: cursor };
}

/** 编辑只携带允许变更的字段，不复制绑定、验证版本或执行授权。 */
export function editNode(
  n: DemandNode,
  name = n.name,
  parent = n.parent,
): DemandAction {
  const {
    goal,
    scope,
    delivery,
    check,
    required,
    kind,
    tool,
    agent,
    deps,
    when,
    inputs,
  } = n;
  return {
    kind: "编辑",
    node: n.id,
    parent,
    details: {
      name,
      goal,
      scope,
      delivery,
      check,
      required,
      kind,
      tool,
      agent,
      deps,
      when,
      inputs,
    },
  };
}

/** 节点旁的状态和顶部待确认列表共用同一判断。 */
export function needsReview(s: DemandView["progress"]["states"][number]) {
  return !s.passed && (s.stage === "待验收" || s.review === "待签收");
}

/** 拖到同级边缘只排序。跨层级时保留所有执行依赖并交引擎预检。 */
export function dropAction(
  v: DemandView,
  id: string,
  target: DemandNode,
  zone: string,
): DemandAction | undefined {
  const n = v.nodes.find((x) => x.id === id);
  if (!n?.parent || id === target.id) return;
  if (zone !== "inside" && target.parent === n.parent) {
    const siblings = v.nodes.filter((x) => x.parent === n.parent);
    const before =
      zone === "before" ? target : siblings[siblings.indexOf(target) + 1];
    if (before === n || siblings[siblings.indexOf(n) + 1] === before) return;
    return {
      kind: "改计划",
      changes: [
        {
          op: "排序",
          node: id,
          before: before?.id,
          why: "拖动调整同级顺序，保留执行依赖",
        },
      ],
    };
  }
  if (n.parent === target.id) return;
  let ancestor: DemandNode | undefined = target;
  while (ancestor) {
    if (ancestor.id === id) return;
    const parent: string | undefined = ancestor.parent;
    ancestor = v.nodes.find((x) => x.id === parent);
  }
  return editNode(n, n.name, target.id);
}

/** 从当前节点逐级回到根目标，名称重复时仍以身份区分。 */
export function trail(v: DemandView, id: string) {
  const byId = new Map(v.nodes.map((n) => [n.id, n]));
  const result: DemandNode[] = [];
  for (let n = byId.get(id); n; n = n.parent ? byId.get(n.parent) : undefined)
    result.unshift(n);
  return result;
}

/** 画布可直接进入节点讨论，移动和重命名始终作用于原节点编号。 */
export function DemandMap({
  v,
  filter,
  links,
  expanded,
  move,
  select,
  change,
  edit,
  annotate,
  add,
  disabled,
}: {
  v: DemandView;
  filter: string;
  links: boolean;
  expanded: boolean;
  move: (p: Partial<DemandPosition>) => void;
  select: (id: string) => void;
  change: (a: DemandAction) => void;
  edit: (id: string) => void;
  annotate: (id: string) => void;
  add: (node: DemandNode) => void;
  disabled: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [area, size] = useState({ width: 0, height: 0 });
  const [drag, dragging] = useState("");
  const [drop, aim] = useState<{ id: string; zone: string }>();
  const [rename, label] = useState<{ id: string; text: string }>();
  const { zoom, focus, fold } = v.position;
  const visible = visibleTasks(v, filter);
  const { points, width, height } = positionTree(visible, area.width < 620, expanded);
  const scale =
    zoom * Math.max(0.8, Math.min(1, area.width / width, area.height / height));
  const path = new Set(trail(v, focus).map((n) => n.id));
  const parents = new Set(v.nodes.map((n) => n.parent));
  const branches = new Set(v.rooms.filter((r) => r.fork).map((r) => r.node));
  const states = new Map(v.progress.states.map((s) => [s.id, s]));
  const questions = new Map(openQuestions(v.annotations).map(q=>[q.node,q.text]));
  const {doc} = useManuscript(v.id, expanded && v.marks.some(m=>!m.name) ? v.revision : undefined);
  const decisions = new Map(doc?.decisions.filter(d=>d.state==="有效").map(d=>[d.node,d.text]));
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect: r }]) =>
      size({ width: r.width, height: r.height }),
    );
    observer.observe(box.current!.parentElement!);
    return () => observer.disconnect();
  }, []);
  /** 只有当前画布内的拖动可以进入预览，外部文件或文本不能触发变更。 */
  function over(e: DragEvent, n: DemandNode) {
    if (!drag || disabled) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect(),
      y = (e.clientY - r.top) / r.height;
    const same = n.parent === v.nodes.find((x) => x.id === drag)?.parent;
    const zone =
      same && y < 0.27 ? "before" : same && y > 0.73 ? "after" : "inside";
    if (drop?.id !== n.id || zone !== drop.zone) aim({ id: n.id, zone });
    e.dataTransfer.dropEffect = dropAction(v, drag, n, zone) ? "move" : "none";
  }
  return (
    <div
      ref={box}
      className="orbit-tree"
      data-expanded={expanded}
      style={{ zoom: scale, width, height }}
    >
      <svg width="100%" height="100%" aria-hidden="true">
        <defs>
          <marker
            id="dm-arrow"
            markerWidth="6"
            markerHeight="6"
            refX="6"
            refY="3"
            orient="auto"
          >
            <path d="M0 0 6 3 0 6Z" fill="var(--accent)" />
          </marker>
        </defs>
        {visible.flatMap((n) =>
          [n.parent, ...(links ? n.deps : [])].map((id, i) => {
            const a = id && points.get(id),
              b = points.get(n.id)!;
            if (!a) return null;
            const x = a.x + a.width,
              mid = (x + b.x) / 2;
            const d =
              i && b.x <= a.x
                ? "M" +
                  x +
                  " " +
                  a.y +
                  " C" +
                  (width + 36) +
                  " " +
                  a.y +
                  "," +
                  (width + 36) +
                  " " +
                  b.y +
                  "," +
                  (b.x + b.width) +
                  " " +
                  b.y
                : "M" +
                  x +
                  " " +
                  a.y +
                  " C" +
                  mid +
                  " " +
                  a.y +
                  "," +
                  mid +
                  " " +
                  b.y +
                  "," +
                  b.x +
                  " " +
                  b.y;
            const active = !i && path.has(n.id);
            return (
              <path
                key={n.id + i}
                d={d}
                stroke={i || active ? "var(--accent)" : b.tone}
                strokeWidth={active ? 2.4 : 1.5}
                opacity={active || i ? 1 : 0.55}
                fill="none"
                strokeDasharray={i ? "5 4" : undefined}
                markerEnd={i ? "url(#dm-arrow)" : undefined}
              />
            );
          }),
        )}
      </svg>
      {visible.map((n) => {
        const p = points.get(n.id)!,
          s = states.get(n.id)!;
        const attempt =
          s.attempt && v.work?.attempts.find((a) => a.id === s.attempt);
        const paused = v.work?.deferred.includes(n.id),
          pending = needsReview(s);
        const Icon = s.passed
          ? CheckCircle2
          : pending
            ? Clock3
            : paused
              ? PauseCircle
              : s.stage === "进行中"
                ? Loading
                : n.deps.some((id) => !states.get(id)?.passed)
                  ? LockKeyhole
                  : Circle;
        const state = s.passed
          ? "已通过"
          : pending
            ? "待确认"
            : paused
              ? "已暂缓"
              : s.stage;
        const hint = [
          state,
          questions.has(n.id) && "有待澄清问题",
          attempt && "第 " + attempt.generation + " 代 · " + attempt.state,
          s.review,
          ...s.blocked,
        ]
          .filter(Boolean)
          .join(" · ");
        const symbol = branches.has(n.id) ? (
          <GitFork size={16} />
        ) : !n.parent ? (
          <MessagesSquare size={17} />
        ) : parents.has(n.id) ? (
          <Layers3 size={16} />
        ) : null;
        const result = decisions.get(n.id);
        const pendingQuestion = questions.get(n.id);
        const conclusion = result ? "决定 · " + result : n.goal && n.goal!==n.name ? n.goal :
          n.delivery ? "交付 · " + n.delivery : n.scope || "目标待明确";
        const detail = pendingQuestion ? "待澄清 · " + pendingQuestion : n.check ? "验收 · " + n.check : "验收待明确";
        return (
          <div
            key={n.id}
            data-node={n.id}
            className={"dm-tile" + (focus === n.id ? " chosen" : "")}
            data-root={!n.parent}
            data-zone={drop?.id === n.id ? drop.zone : undefined}
            style={{ left: p.x, top: p.y, width: p.width, color: p.tone }}
            title={n.name + " · " + hint + (expanded ? "\n"+conclusion+"\n"+detail : "")}
            onContextMenu={(e) => {
              e.preventDefault();
              edit(n.id);
            }}
            onDragOver={(e) => over(e, n)}
            onDrop={(e) => {
              e.preventDefault();
              if (disabled || drop?.id !== n.id) return;
              const action = dropAction(v, drag, n, drop.zone);
              if (action) change(action);
              dragging("");
              aim(undefined);
            }}
          >
            {rename?.id === n.id ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const name = rename.text.trim();
                  if (name && name !== n.name && !disabled)
                    change(editNode(n, name));
                  label(undefined);
                }}
              >
                <input
                  autoFocus
                  aria-label="节点名称"
                  maxLength={180}
                  value={rename.text}
                  onFocus={(e) => e.currentTarget.select()}
                  onBlur={() => label(undefined)}
                  onChange={(e) => label({ ...rename, text: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") label(undefined);
                  }}
                />
              </form>
            ) : (
              <button
                type="button"
                aria-label={n.name}
                aria-pressed={focus === n.id}
                onClick={() => select(n.id)}
                onDoubleClick={() => {
                  if (!disabled) label({ id: n.id, text: n.name });
                }}
                draggable={!!n.parent && !disabled}
                onDragStart={(e) => {
                  dragging(n.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("application/x-orbit-node", n.id);
                }}
                onDragEnd={() => {
                  dragging("");
                  aim(undefined);
                }}
              >
                {symbol && (
                  <i style={{ color: n.parent ? p.tone : "white" }}>{symbol}</i>
                )}
                <span>{n.name}</span>
                <Icon
                  size={15}
                  style={{
                    color: !n.parent
                      ? "white"
                      : s.passed
                        ? "var(--good)"
                        : pending
                          ? "#df8415"
                          : s.stage === "进行中"
                            ? "var(--accent)"
                            : "var(--sub)",
                  }}
                />
                <small className="orbit-access">{hint}</small>
                {expanded && <div className="dm-tile-conclusion">
                  <div>{conclusion}</div><div data-open={!!pendingQuestion}>{detail}</div>
                </div>}
              </button>
            )}
            {questions.has(n.id) && <button className="dm-tile-note" title="查看待澄清问题"
              aria-label={"待澄清 · " + n.name} onClick={()=>annotate(n.id)}><CircleHelp size={14}/></button>}
            {!disabled && !n.binding && <button className="dm-tile-add" title="添加子项"
              aria-label={"为"+n.name+"添加子项"} onClick={()=>add(n)}><Plus size={14}/></button>}
            {parents.has(n.id) && (
              <button
                className="orbit-fold"
                aria-label={(fold.includes(n.id) ? "展开 " : "收起 ") + n.name}
                aria-expanded={!fold.includes(n.id)}
                onClick={() =>
                  move({
                    fold: fold.includes(n.id)
                      ? fold.filter((x) => x !== n.id)
                      : [...fold, n.id],
                  })
                }
              >
                {fold.includes(n.id) ? <Plus size={11} /> : <Minus size={11} />}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
