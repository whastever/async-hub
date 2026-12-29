import { Loading } from "./loading";
import { useImperativeHandle, useLayoutEffect, useRef, useState, type DragEvent, type MouseEvent } from "react";
import {
  CheckCircle2,
  Circle,
  Clock3,
  CircleHelp,
  CornerDownLeft,
  Layers3,
  LockKeyhole,
  MessagesSquare,
  Minus,
  PencilLine,
  Plus,
  GitFork,
  PauseCircle,
} from "lucide-react";
import type { DemandView, DemandNode, DemandPosition, DemandAction } from "../../../../packages/protocol/src";
import { visibleTasks } from "./demand-filter";
import { openQuestions } from "../../../../packages/protocol/src/demand-manuscript";
import { useManuscript } from "./demand-document";

import { useMemo, type RefObject, type PointerEvent } from "react";
import {
  Crosshair,
  Scan,
  Redo2,
  Undo2,
  BoxSelect,
  Maximize,
  Ellipsis,
  ChevronDown,
  ChevronUp,
  X,
  Sparkles,
  MessageSquarePlus,
} from "lucide-react";
import { descendants, groupDrop, positionTree, project, type Density } from "./demand-layout";
import { useDemandViewport } from "./demand-viewport";
import { Compare } from "./demand-compare";
import { fields, type Field, type Review } from "./demand-suggestions";

/** 编辑只携带允许变更的字段，不复制绑定、验证版本或执行授权。 */
export function editNode(
  n: DemandNode,
  name = n.name,
  parent = n.parent,
): Extract<DemandAction, { kind: "编辑" }> {
  const { goal, scope, delivery, check, required, kind, tool, agent, deps, when, inputs } = n;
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
    const before = zone === "before" ? target : siblings[siblings.indexOf(target) + 1];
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
  for (let n = byId.get(id); n; n = n.parent ? byId.get(n.parent) : undefined) result.unshift(n);
  return result;
}

type Editor = { id: string; field: Field; text: string; parent?: string; revision: number };
type Selection = { x: number; y: number; endX: number; endY: number; append: boolean };
const prompts = {
  "AI 讨论": "",
  继续拆解:
    "请只围绕选中节点，把尚未拆清的工作分成可独立交付、可验收的子项。复用已有内容，给出建议供我确认。",
  补充验收: "请逐项检查选中节点的当前验收，补上有依据的前置条件、操作、可观察结果和异常边界，给出修改建议。",
  核对冲突: "请核对选中节点之间的冲突、遗漏与重复。引用对应条款，解释影响，提出可以逐项确认的最小修改建议。",
};
type Props = {
  v: DemandView;
  filter: string;
  links: boolean;
  rich: boolean;
  density?: Density;
  display: (value: Density) => void;
  map: RefObject<HTMLDivElement | null>;
  locate: RefObject<((id: string) => void) | null>;
  move: (p: Partial<DemandPosition>) => void;
  select: (id: string) => void;
  change: (a: DemandAction) => void;
  edit: (id: string) => void;
  add: (node: DemandNode) => void;
  disabled: boolean;
  review?: Review;
  preview: (a: DemandAction) => void;
  coverage: () => void;
  ask: (ids: string[], question: string) => void;
  toggleLinks: () => void;
  clearFilter: () => void;
};
/** 画布的选择、缩放和草稿只改变工作视图。正式变更统一走引擎预览。 */
export function DemandMap({
  v,
  filter,
  links,
  rich,
  density,
  display,
  map,
  locate,
  move,
  select,
  change,
  edit,
  add,
  disabled,
  review,
  preview,
  coverage,
  ask,
  toggleLinks,
  clearFilter,
}: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [area, size] = useState({ width: 0, height: 0 });
  const [drag, dragging] = useState(""),
    [drop, aim] = useState<{ id: string; zone: string }>();
  const [editor, label] = useState<Editor>();
  const level = density ?? (rich ? "标准" : "精简");
  const [details, detail] = useState(new Set<string>());
  const [picked, pick] = useState<string[]>([]),
    [lasso, draw] = useState<Selection>();
  const [boxing, enableBox] = useState(false),
    [more, menu] = useState(false),
    [solo, isolate] = useState("");
  const [note, annotate] = useState(""),
    [tip, warn] = useState("");
  const [mini, overviewOpen] = useState(true);
  const { focus, fold } = v.position;
  const diff = review?.stage !== undefined ? review : undefined;
  const draft = useMemo(() => (diff ? project(v, diff) : undefined), [diff, v.nodes]);
  const byId = useMemo(() => new Map(v.nodes.map((n) => [n.id, n])), [v.nodes]);
  const branch = useMemo(
    () => (solo && byId.has(solo) ? descendants(v.nodes, [solo]) : undefined),
    [solo, byId],
  );
  const visible = useMemo(() => {
    if (draft) return draft.nodes;
    const items = visibleTasks(v, filter);
    return branch ? items.filter((n) => branch.has(n.id)) : items;
  }, [draft, branch, v.nodes, v.annotations, v.rooms, v.marks, v.progress, filter, focus, fold]);
  const { points, width, height } = useMemo(
    () => positionTree(visible, area.width < 620, level, details),
    [visible, area.width < 620, level, details],
  );
  const selected = picked.filter((id) => points.has(id) && byId.has(id));
  const primary = byId.get(selected.at(-1) ?? focus) ?? v.nodes[0];
  const chosen = new Set(selected.length ? selected : [focus]);
  const parents = useMemo(() => new Set(v.nodes.map((n) => n.parent)), [v.nodes]);
  const path = useMemo(() => new Set(trail(v, focus).map((n) => n.id)), [focus, v.nodes]);
  const branches = useMemo(() => new Set(v.rooms.filter((r) => r.fork).map((r) => r.node)), [v.rooms]);
  const states = useMemo(() => new Map(v.progress.states.map((s) => [s.id, s])), [v.progress]);
  const notes = useMemo(() => new Set(v.annotations?.map((n) => n.node)), [v.annotations]);
  const questions = useMemo(() => openQuestions(v.annotations), [v.annotations]);
  const pending = useMemo(() => new Map(questions.map((q) => [q.node, q.text])), [questions]);
  const { doc } = useManuscript(
    v.id,
    (level !== "精简" || details.size > 0) && v.marks.some((m) => !m.name) ? v.revision : undefined,
  );
  const decisions = useMemo(
    () => new Map(doc?.decisions.filter((d) => d.state === "有效").map((d) => [d.node, d])),
    [doc],
  );
  const { view, fit, fitAll, magnify, centerAt, beginPan, pan, finish } = useDemandViewport(
    map,
    area,
    { width, height },
    v.position,
    move,
    filter,
  );
  const scale = view.k;
  const overview = scale < 0.3;
  // 可见区域和缩略图使用同一套相对图原点的屏幕坐标，允许越过任意边界。
  const port = { x: -view.x, y: -view.y };
  const canUndo = !disabled && !!v.history?.past.length && !v.pending.length;
  const canRedo = !disabled && !!v.history?.future.length && !v.pending.length;
  const large = visible.length > 80;
  const cursor = diff?.proposal.changes[diff.stage!];
  const compareId =
    cursor && cursor.op !== "合并" ? (cursor.op === "新增" ? cursor.id : cursor.node) : undefined;
  const centerTarget = useRef("");
  const previous = useRef(focus);
  const lastComparison = useRef<string | undefined>(undefined);
  /** 定位使用布局坐标，目标节点即便尚未挂载也可以到达。 */
  function center(id: string, factor?: number) {
    const p = points.get(id);
    if (!p) return;
    if (!area.width || !area.height) {
      centerTarget.current = id;
      return;
    }
    centerAt({ x: p.x + p.width / 2, y: p.y }, factor);
  }
  useImperativeHandle(locate, () => center);
  useLayoutEffect(() => {
    const el = map.current!;
    /** 首次绘制前量取真实尺寸，避免切回画布时先闪现左上角。 */
    function resize() {
      const width = el.clientWidth,
        height = el.clientHeight;
      size((old) => (old.width === width && old.height === height ? old : { width, height }));
    }
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [map]);
  useLayoutEffect(() => {
    if (previous.current !== focus) {
      previous.current = focus;
      if (branch && !branch.has(focus)) isolate("");
      if (!picked.includes(focus)) {
        pick([]);
        annotate("");
        menu(false);
      }
      if (!points.has(focus) || !picked.includes(focus)) centerTarget.current = focus;
    }
    if (!area.width || !area.height) return;
    if (compareId !== lastComparison.current) {
      lastComparison.current = compareId;
      centerTarget.current = compareId ?? focus;
    }
    const target = centerTarget.current;
    if (target && points.has(target)) {
      center(target);
      centerTarget.current = "";
    }
  }, [focus, points, scale, compareId, area]);
  useLayoutEffect(() => {
    pick([]);
    menu(false);
    warn("");
    annotate("");
  }, [filter, v.revision]);
  /** 所有改变正文的输入都绑定开始输入时的修订。 */
  function begin(n: DemandNode, field: Field = "name", parent?: string) {
    if (disabled || diff || editor || n.binding) return;
    const p = points.get(n.id);
    // 通过快捷键编辑视野外的节点时带回原节点，双击可见内容则保留画布位置。
    if (
      p &&
      ((p.x + p.width) * scale < port.x ||
        p.x * scale > port.x + area.width ||
        (p.y + p.height / 2) * scale < port.y ||
        (p.y - p.height / 2) * scale > port.y + area.height)
    ) {
      center(n.id);
    }
    menu(false);
    warn("");
    pick([n.id]);
    annotate("");
    label({ id: n.id, field, text: parent ? "" : n[field], parent, revision: v.revision });
  }
  /** 回车保存或取消，冲突时让用户保留现有输入。 */
  function save() {
    if (!editor || disabled || diff) return;
    const { id, field, parent, revision } = editor,
      n = byId.get(id),
      value = editor.text.trim();
    if (!n || revision !== v.revision) return warn("画布已更新，请复制输入并重新核对");
    if (field === "goal" && !n.parent && !value) return warn("请填写根节点目标");
    if (field === "name" && !value) return warn("请填写节点名称");
    if (
      field === "name" &&
      v.nodes.some((x) => x.parent === (parent ?? n.parent) && x.name === value && (!!parent || x.id !== id))
    )
      return warn("同一上级下已有这个名称");
    closeEditor();
    if (parent) {
      const id = crypto.randomUUID();
      centerTarget.current = id;
      change({
        kind: "改计划",
        changes: [
          {
            op: "新增",
            parent,
            id,
            name: value,
            goal: "",
            delivery: "",
            check: "",
            deps: [],
            required: true,
            why: "画布快速新增",
          },
        ],
      });
    } else if (n[field] !== value) {
      const action = editNode(n);
      action.details[field] = value;
      change(action);
    }
  }
  /** 多选只改变工作集，单击才切换讨论，防止把房间草稿一起切走。 */
  function choose(id: string, multiple = false) {
    if (editor) return;
    menu(false);
    annotate("");
    warn("");
    if (diff) {
      const item = draft?.changes.get(id);
      if (item) diff.compare(item.index);
      return;
    }
    if (multiple) {
      pick((current) => {
        const list = current.filter((x) => points.has(x));
        return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
      });
    } else {
      pick([id]);
      if (focus !== id || v.position.room !== id) select(id);
    }
  }
  /** 标题、摘要和详细字段共用选择规则。双击的第二次点击不再重复切换讨论。 */
  function fieldEvents(n: DemandNode, field: Field, inspect?: () => void) {
    const editable = !inspect && !disabled && !diff && !n.binding && !editor;
    // 名称沿用整张卡片的完整提示，避免长标题被截断后无法查阅。
    const title = editable && field !== "name" ? "双击编辑" + fields[field] : undefined;
    return {
      title: inspect ? (field === "check" ? "查看问题" : "查看决定和依据") : title,
      onClick: (e: MouseEvent<HTMLButtonElement>) => {
        if (e.detail >= 2) return;
        const multiple = e.shiftKey || e.ctrlKey || e.metaKey || boxing;
        if (inspect && !multiple && !disabled && !diff && !editor) inspect();
        else choose(n.id, multiple);
      },
      onDoubleClick: (e: MouseEvent<HTMLButtonElement>) => {
        if (editable && !e.shiftKey && !e.ctrlKey && !e.metaKey && !boxing) begin(n, field);
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
        // 标题沿用 Enter 新建同级和 F2 改名。正文按钮保留键盘激活入口。
        if (field === "name" || !editable || boxing || e.shiftKey || e.ctrlKey || e.metaKey) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          begin(n, field);
        }
      },
    };
  }
  /** 关闭编辑后把键盘焦点还给画布，连续新增和方向键操作可直接接续。 */
  function closeEditor() {
    label(undefined);
    warn("");
    map.current?.focus({ preventScroll: true });
  }
  /** 编辑层按屏幕像素贴近原节点，独立于树的缩放和卡片按钮样式，并为窄窗留出边距。 */
  function renderEditor(editing: Editor) {
    const { id, field, parent, text } = editing;
    const p = points.get(id);
    const x = p ? view.x + (p.x + p.width / 2) * scale : area.width / 2;
    const y = p ? view.y + p.y * scale : area.height / 2;
    const width = Math.min(332, area.width - 24);
    const height = Math.min(field === "name" ? 164 : 236, area.height - 24);
    const title = parent ? (parent === id ? "新增子项" : "新增同级") : "编辑" + fields[field];
    const limit = field === "name" ? 180 : 4000;
    const context = byId.get(id)?.name;
    return (
      <div
        className="dm-in-place"
        role="group"
        aria-label={title}
        style={{
          width,
          height,
          left: Math.max(12, Math.min(x - width / 2, area.width - width - 12)),
          top: Math.max(12, Math.min(y - height / 2, area.height - height - 12)),
        }}
      >
        <div className="dm-edit-heading">
          {parent ? <Plus size={15} /> : <PencilLine size={15} />}
          <b>{title}</b>
          <span title={context}>{context}</span>
        </div>
        <textarea
          autoFocus
          aria-label={parent ? "新节点名称" : "节点" + fields[field]}
          placeholder={parent ? "输入新节点名称" : "填写" + fields[field]}
          maxLength={limit}
          value={text}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => label({ ...editing, text: e.target.value })}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              e.preventDefault();
              closeEditor();
            } else if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              save();
            }
          }}
        />
        <div className="dm-edit-actions">
          <small>{text.length} / {limit}</small>
          <button type="button" className="btn" title="取消 (Esc)" onClick={closeEditor}>
            取消
          </button>
          <button type="button" className="btn primary" title="保存 (Enter)" disabled={disabled} onClick={save}>
            保存 <CornerDownLeft size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }
  /** 无修订的局部折叠只更新位置，聚焦时仍保留面包屑以便返回。 */
  function foldNodes(ids: string[], collapsed: boolean, deep = false) {
    const targets = deep ? descendants(v.nodes, ids) : new Set(ids);
    const next = new Set(fold);
    for (const id of targets) if (parents.has(id)) collapsed ? next.add(id) : next.delete(id);
    if (next.size > 256) return warn("一次最多保留 256 个折叠位置，请先展开部分分支");
    // 收起很长的分支会使整棵树变短，保留操作节点，避免视口停在原图下方的空白处。
    centerTarget.current = ids[0];
    move({ fold: [...next] });
    menu(false);
  }
  /** 详细卡片逐个展开，其他节点保持当前密度。 */
  function expandOne(id: string) {
    const next = new Set(details);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    centerTarget.current = id;
    detail(next);
  }
  /** 定位缺口时展开完整归属链。 */
  function navigate(id: string) {
    clearFilter();
    isolate("");
    annotate("");
    pick([id]);
    centerTarget.current = id;
    move({ fold: fold.filter((x) => !trail(v, id).some((n) => n.id === x)) });
    select(id);
  }
  /** 仅在画布持有焦点时接管快捷键，文本编辑保留系统撤销和输入法行为。 */
  function shortcuts(e: React.KeyboardEvent) {
    if (
      (e.target as Element).closest("input,textarea,select,[contenteditable=true]") ||
      e.nativeEvent.isComposing
    )
      return;
    const mod = e.ctrlKey || e.metaKey,
      key = e.key.toLowerCase();
    if (key === "escape") {
      if (diff) diff.compare(undefined);
      else if (editor) closeEditor();
      else if (more) menu(false);
      else if (note) annotate("");
      else if (selected.length) pick([]);
      else isolate("");
      warn("");
      enableBox(false);
      draw(undefined);
      return;
    }
    if (mod && ["0", "=", "+", "-"].includes(key)) {
      e.preventDefault();
      magnify(key === "0" ? 1 : scale + (key === "-" ? -0.1 : 0.1));
      return;
    }
    if (diff || disabled || editor) return;
    if (mod && (key === "z" || key === "y")) {
      e.preventDefault();
      const redo = key === "y" || e.shiftKey;
      if (redo ? canRedo : canUndo) change({ kind: redo ? "重做" : "撤销" });
      return;
    }
    if (mod && key === "a") {
      e.preventDefault();
      pick(visible.filter((n) => n.parent).map((n) => n.id));
      return;
    }
    if ((e.target as Element).closest("button:not(.dm-node-title)")) return;
    if (mod || e.altKey || e.shiftKey) return;
    if ((key === "enter" || key === "tab") && selected.length <= 1 && points.has(primary.id)) {
      e.preventDefault();
      begin(primary, "name", key === "tab" ? primary.id : (primary.parent ?? primary.id));
    } else if (key === "f2") {
      e.preventDefault();
      begin(primary);
    } else if (key === "delete" || key === "backspace") {
      e.preventDefault();
      remove();
    } else if (key.startsWith("arrow")) {
      const siblings = visible.filter((n) => n.parent === primary.parent);
      const target =
        key === "arrowleft"
          ? primary.parent
          : key === "arrowright"
            ? visible.find((n) => n.parent === primary.id)?.id
            : siblings[siblings.indexOf(primary) + (key === "arrowup" ? -1 : 1)]?.id;
      if (target) {
        e.preventDefault();
        choose(target);
        centerTarget.current = target;
        map.current?.focus({ preventScroll: true });
      }
    }
  }
  /** 删除和跨级移动必须先展示影响。 */
  function remove() {
    if (chosen.has(v.id) || chosen.size > 60) return warn("请选择 1 至 60 个非根节点");
    change({
      kind: "改计划",
      changes: [...chosen].map((node) => ({ op: "删除", node, why: "画布选中删除" })),
    });
    menu(false);
  }
  /** 同一组拖动按起始选择计算，不把其他拖动并入。 */
  function dragAction(n: DemandNode, zone: string) {
    return selected.includes(drag) && selected.length > 1
      ? groupDrop(v, selected, n, zone)
      : dropAction(v, drag, n, zone);
  }
  /** 拖动边缘排序，中央调整归属。仅内部拖动可投递。 */
  function over(e: DragEvent, n: DemandNode) {
    if (!drag || disabled || diff) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect(),
      y = (e.clientY - r.top) / r.height;
    const same = n.parent === byId.get(drag)?.parent;
    const zone = same && y < 0.27 ? "before" : same && y > 0.73 ? "after" : "inside";
    const valid = dragAction(n, zone);
    e.dataTransfer.dropEffect = valid ? "move" : "none";
    if (!valid) aim(undefined);
    else if (drop?.id !== n.id || zone !== drop.zone) aim({ id: n.id, zone });
  }
  /** 按变换后的图原点还原逻辑坐标，平移和缩放后仍可精确框选。 */
  function pointer(e: PointerEvent) {
    const r = box.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  }
  /** 框选以节点矩形相交为准，保留组合键加入的已有选择。 */
  function release() {
    if (!lasso) return;
    const { x, y, endX, endY, append } = lasso;
    const ids = visible
      .filter((n) => {
        const p = points.get(n.id)!;
        return (
          p.x <= Math.max(x, endX) &&
          p.x + p.width >= Math.min(x, endX) &&
          p.y - p.height / 2 <= Math.max(y, endY) &&
          p.y + p.height / 2 >= Math.min(y, endY)
        );
      })
      .map((n) => n.id);
    pick([...new Set([...(append ? selected : []), ...ids])]);
    draw(undefined);
    enableBox(false);
  }
  const rendered = !large
    ? visible
    : visible.filter((n) => {
        const p = points.get(n.id)!;
        return (
          [focus, drag, compareId].includes(n.id) ||
          ((p.x + p.width) * scale > port.x - 240 &&
            p.x * scale < port.x + area.width + 240 &&
            p.y * scale > port.y - 360 &&
            p.y * scale < port.y + area.height + 360)
        );
      });
  const waiting = byId.get(note);
  const showTools = !diff && !editor && selected.length > 0;
  const targets = [...chosen];
  const incomplete = v.nodes.filter((n) => !n.check.trim());
  const questionsAt = [...pending.keys()];
  /** 每次点击前往下一个缺口，经过末尾后回到第一项。 */
  function cycle(ids: string[], comment = false) {
    const id = ids[(ids.indexOf(focus) + 1) % ids.length];
    navigate(id);
    if (comment) annotate(id);
  }

  return (
    <div className="dm-studio" data-revision={v.revision} onKeyDown={shortcuts}>
      {(showTools || solo || diff || tip) && (
        <div className="dm-selection-bar" aria-label="选中节点操作">
          {tip && <button onClick={() => warn("")}>{tip} ×</button>}
          {solo && !diff && (
            <button
              onClick={() => {
                isolate("");
                centerTarget.current = solo;
              }}
            >
              ← 完整画布
            </button>
          )}
          {diff ? (
            <>
              <b>图上预演</b>
              <span data-op="新增">新增</span>
              <span data-op="调整">调整</span>
              <span data-op="删除">删除</span>
              <small>{draft?.invalid ? "请选回缺失的上级变更" : "虚线为拟变更关系"}</small>
            </>
          ) : (
            showTools && (
              <>
                {selected.length > 60 && <small>单次讨论或批量更改最多 60 项</small>}
                <b title={selected.map((id) => byId.get(id)?.name).join("、")}>
                  {selected.length > 1 ? "已选 " + selected.length + " 项" : primary.name}
                </b>
                {(Object.keys(prompts) as (keyof typeof prompts)[]).map((k) => (
                  <button
                    key={k}
                    disabled={disabled || selected.length > 60}
                    onClick={() => ask(selected, prompts[k])}
                  >
                    {k === "AI 讨论" && <Sparkles size={13} />}
                    {k}
                  </button>
                ))}
                {selected.length === 1 && (
                  <button
                    title="就地批注与回应"
                    aria-label="节点批注"
                    onClick={() => annotate(note ? "" : primary.id)}
                  >
                    <MessageSquarePlus size={15} />
                  </button>
                )}
                <button aria-expanded={more} aria-label="更多节点操作" onClick={() => menu(!more)}>
                  <Ellipsis size={16} />
                </button>
                <button
                  aria-label="清除选择"
                  onClick={() => {
                    pick([]);
                    annotate("");
                    menu(false);
                  }}
                >
                  <X size={14} />
                </button>
              </>
            )
          )}
        </div>
      )}
      {showTools && more && (
        <div className="dm-node-menu">
          {selected.length === 1 && (
            <>
              <button
                onClick={() => {
                  isolate(primary.id);
                  clearFilter();
                  foldNodes([primary.id], false);
                  centerTarget.current = primary.id;
                }}
              >
                聚焦此分支
              </button>
              <button disabled={disabled} onClick={() => begin(primary)}>
                重命名　F2
              </button>
              <button disabled={disabled} onClick={() => begin(primary, "name", primary.id)}>
                新增子项　Tab
              </button>
              {primary.parent && (
                <button disabled={disabled} onClick={() => begin(primary, "name", primary.parent)}>
                  新增同级　Enter
                </button>
              )}
              <button
                onClick={() => {
                  edit(primary.id);
                  menu(false);
                }}
              >
                高级操作
              </button>
            </>
          )}
          <button onClick={() => foldNodes(targets, false, true)}>展开所选分支</button>
          <button onClick={() => foldNodes(targets, true)}>收起所选分支</button>
          <button
            onClick={() => {
              detail(new Set([...details, ...targets]));
              menu(false);
            }}
          >
            查看所选详情
          </button>
          <button disabled={disabled || chosen.has(v.id) || chosen.size > 60} onClick={remove}>
            预览删除
          </button>
          <small>⌘ / Ctrl 或 Shift 多选 · 拖动空白平移 · Shift 拖动框选</small>
        </div>
      )}
      <div
        className="dm-map"
        ref={map}
        tabIndex={0}
        aria-label="节点关系图"
        data-boxing={boxing}
        style={{
          backgroundSize: Math.max(10, 22 * scale) + "px " + Math.max(10, 22 * scale) + "px",
          backgroundPosition: view.x + "px " + view.y + "px",
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as Element).closest(".dm-tile,button,[data-locate]")) return;
          if (editor || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          e.currentTarget.focus({ preventScroll: true });
          e.preventDefault();
          menu(false);
          annotate("");
          warn("");
          if (!diff && (e.shiftKey || boxing)) {
            const { x, y } = pointer(e);
            draw({ x, y, endX: x, endY: y, append: e.metaKey || e.ctrlKey });
          } else {
            pick([]);
            beginPan(e);
          }
        }}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          if (lasso) {
            const { x, y } = pointer(e);
            draw({ ...lasso, endX: x, endY: y });
          } else pan(e);
        }}
        onPointerUp={release}
        onLostPointerCapture={() => {
          finish();
          draw(undefined);
        }}
      >
        <div
          className="orbit-tree"
          ref={box}
          style={{
            width,
            height,
            transform: "translate(" + view.x + "px," + view.y + "px) scale(" + scale + ")",
          }}
        >
          <svg width={width} height={height} aria-hidden="true">
            <defs>
              <marker id="dm-arrow" markerWidth="6" markerHeight="6" refX="6" refY="3" orient="auto">
                <path d="M0 0 6 3 0 6Z" fill="var(--accent)" />
              </marker>
            </defs>
            {visible.flatMap((n) =>
              [n.parent, ...(links ? n.deps : [])].map((id, i) => {
                const a = id && points.get(id),
                  b = points.get(n.id)!;
                if (!a) return null;
                if (
                  large &&
                  (Math.max(a.y, b.y) * scale < port.y - 180 ||
                    Math.min(a.y, b.y) * scale > port.y + area.height + 180)
                )
                  return null;
                const x = a.x + a.width,
                  back = i && b.x <= a.x,
                  mid = back ? width + 26 : (x + b.x) / 2;
                const active = !i && path.has(n.id),
                  item = draft?.changes.get(n.id);
                return (
                  <path
                    key={n.id + i}
                    d={["M", x, a.y, "C", mid, a.y, mid, b.y, back ? b.x + b.width : b.x, b.y].join(" ")}
                    stroke={i || active ? "var(--accent)" : b.tone}
                    strokeWidth={active ? 2.4 : 1.5}
                    opacity={active || i ? 1 : 0.55}
                    fill="none"
                    strokeDasharray={i || item?.included ? "5 4" : undefined}
                    markerEnd={i ? "url(#dm-arrow)" : undefined}
                  />
                );
              }),
            )}
            {overview &&
              visible.map((n) => {
                const p = points.get(n.id)!;
                return (
                  <rect
                    key={n.id}
                    data-locate={n.id}
                    style={{ pointerEvents: "all", cursor: "zoom-in" }}
                    x={p.x}
                    y={p.y - p.height / 2}
                    width={p.width}
                    height={p.height}
                    fill={chosen.has(n.id) ? "var(--accent)" : p.tone}
                    onClick={() => center(n.id, 1)}
                  />
                );
              })}
          </svg>
          {lasso && (
            <div
              className="dm-lasso"
              style={{
                left: Math.min(lasso.x, lasso.endX),
                top: Math.min(lasso.y, lasso.endY),
                width: Math.abs(lasso.x - lasso.endX),
                height: Math.abs(lasso.y - lasso.endY),
              }}
            />
          )}
          {!overview &&
            rendered.map((n) => {
              if (editor?.id === n.id) return null;
              const p = points.get(n.id)!,
                s = states.get(n.id),
                id = n.id;
              const attempt = s?.attempt && v.work?.attempts.find((a) => a.id === s.attempt);
              const paused = v.work?.deferred.includes(id),
                due = s && needsReview(s);
              const Icon = s?.passed
                ? CheckCircle2
                : due
                  ? Clock3
                  : paused
                    ? PauseCircle
                    : s?.stage === "进行中"
                      ? Loading
                      : n.deps.some((id) => !states.get(id)?.passed)
                        ? LockKeyhole
                        : Circle;
              const status = s?.passed
                ? "已通过"
                : due
                  ? "待确认"
                  : paused
                    ? "已暂缓"
                    : (s?.stage ?? "拟新增");
              const hint = [
                status,
                pending.has(id) && "有待澄清问题",
                attempt && "第 " + attempt.generation + " 代 · " + attempt.state,
                s?.review,
                ...(s?.blocked ?? []),
              ]
                .filter(Boolean)
                .join(" · ");
              const symbol = branches.has(id) ? (
                <GitFork size={16} />
              ) : !n.parent ? (
                <MessagesSquare size={17} />
              ) : parents.has(id) ? (
                <Layers3 size={16} />
              ) : null;
              const result = decisions.get(id),
                question = pending.get(id);
              const conclusion = result
                ? "决定 · " + result.text
                : n.goal && n.goal !== n.name
                  ? n.goal
                  : n.delivery
                    ? "交付 · " + n.delivery
                    : n.scope || "目标待明确";
              const info = question ? "待澄清 · " + question : n.check ? "验收 · " + n.check : "验收待明确";
              const summaryKey =
                n.goal && n.goal !== n.name ? "goal" : n.delivery ? "delivery" : n.scope ? "scope" : "goal";
              const diffItem = draft?.changes.get(id);
              const active = diff ? compareId === id : chosen.has(id);
              return (
                <div
                  key={id}
                  data-node={id}
                  className={"dm-tile" + (active ? " chosen" : "")}
                  data-root={!n.parent}
                  data-density={p.density}
                  data-op={diffItem?.step.op}
                  data-skipped={diffItem && !diffItem.included}
                  data-zone={drop?.id === id ? drop.zone : undefined}
                  style={{ left: p.x, top: p.y, width: p.width, height: p.height, color: p.tone }}
                  title={
                    n.name + " · " + hint + (p.density !== "精简" ? "\n" + conclusion + "\n" + info : "")
                  }
                  onContextMenu={(e) => {
                    if (diff || editor) return;
                    e.preventDefault();
                    if (!selected.includes(id)) pick([id]);
                    menu(true);
                  }}
                  onDragOver={(e) => over(e, n)}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (!drag || disabled || drop?.id !== id) return;
                    const a = dragAction(n, drop.zone);
                    if (a) change(a);
                    dragging("");
                    aim(undefined);
                  }}
                >
                  <button
                    className="dm-node-title"
                    type="button"
                    aria-label={n.name}
                    aria-pressed={active}
                    {...fieldEvents(n, "name")}
                    draggable={!!n.parent && !disabled && !diff && !editor}
                    onDragStart={(e) => {
                      dragging(id);
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("application/x-orbit-node", id);
                    }}
                    onDragEnd={() => {
                      dragging("");
                      aim(undefined);
                    }}
                  >
                    {symbol && <i style={{ color: n.parent ? p.tone : "white" }}>{symbol}</i>}
                    <span>{n.name}</span>
                    <Icon
                      size={15}
                      style={{
                        color: !n.parent
                          ? "white"
                          : s?.passed
                            ? "var(--good)"
                            : due
                              ? "#df8415"
                              : s?.stage === "进行中"
                                ? "var(--accent)"
                                : "var(--sub)",
                      }}
                    />
                    <small className="orbit-access">{hint}</small>
                  </button>
                  {p.density === "标准" && (
                    <div className="dm-tile-conclusion">
                      <button {...fieldEvents(n, summaryKey, result ? () => expandOne(id) : undefined)}>
                        {conclusion}
                      </button>
                      <button
                        data-open={!!question}
                        {...fieldEvents(
                          n,
                          "check",
                          question
                            ? () => {
                                pick([id]);
                                annotate(id);
                              }
                            : undefined,
                        )}
                      >
                        {info}
                      </button>
                    </div>
                  )}
                  {p.density === "详细" && (
                    <div className="dm-details">
                      {(["goal", "scope", "delivery", "check"] as const).map((key) => (
                        <button
                          key={key}
                          aria-label={fields[key] + " · " + n.name}
                          {...fieldEvents(n, key)}
                        >
                          <b>{fields[key]}</b>
                          {n[key] || (disabled || diff || n.binding ? "待补充" : "双击补充")}
                        </button>
                      ))}
                      {doc?.decisions
                        .filter((d) => d.state === "有效" && d.node === id)
                        .map((d) => (
                          <p key={d.id}>
                            决定 · {d.text}
                            <br />
                            依据 · {d.reason || "待补充"}
                          </p>
                        ))}
                      {question && <p>待澄清 · {question}</p>}
                    </div>
                  )}
                  {diffItem && (
                    <button className="dm-change-flag" onClick={() => choose(id)}>
                      {diffItem.included ? diffItem.step.op : "已排除"}
                    </button>
                  )}
                  {!diff && (
                    <>
                      {level !== "详细" && !editor && (
                        <button
                          className="dm-node-detail"
                          aria-label={(details.has(id) ? "精简此项 · " : "查看详情 · ") + n.name}
                          onClick={() => expandOne(id)}
                        >
                          {details.has(id) ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        </button>
                      )}
                      {notes.has(id) && (
                        <button
                          className="dm-tile-note"
                          title="查看批注和问题"
                          aria-label={(question ? "待澄清 · " : "查看批注 · ") + n.name}
                          onClick={() => {
                            pick([id]);
                            annotate(id);
                          }}
                        >
                          {question ? <CircleHelp size={14} /> : <MessageSquarePlus size={14} />}
                        </button>
                      )}
                      {!disabled && !n.binding && (
                        <button
                          className="dm-tile-add"
                          title="添加子项"
                          aria-label={"为" + n.name + "添加子项"}
                          onClick={() => add(n)}
                        >
                          <Plus size={14} />
                        </button>
                      )}
                      {parents.has(id) && (
                        <button
                          className="orbit-fold"
                          aria-label={(fold.includes(id) ? "展开 " : "收起 ") + n.name}
                          aria-expanded={!fold.includes(id)}
                          onClick={() => foldNodes([id], !fold.includes(id))}
                        >
                          {fold.includes(id) ? <Plus size={11} /> : <Minus size={11} />}
                        </button>
                      )}
                    </>
                  )}
                </div>
              );
            })}
        </div>
        {editor && renderEditor(editor)}
      </div>
      {large && !diff && !editor && !waiting && !fit && !overview && (
        <aside className="dm-mini" data-open={mini}>
          <button aria-label={mini ? "收起缩略图" : "显示缩略图"} onClick={() => overviewOpen(!mini)}>
            {mini ? "收起" : "缩略图"}
          </button>
          {mini && (
            <svg
              viewBox="0 0 128 110"
              role="img"
              aria-label="点击缩略图定位"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                centerAt({
                  x: ((e.clientX - rect.left) / rect.width) * width,
                  y: ((e.clientY - rect.top) / rect.height) * height,
                });
              }}
            >
              {visible.map((n) => {
                const p = points.get(n.id)!;
                return (
                  <rect
                    key={n.id}
                    x={(128 * p.x) / width}
                    y={(110 * (p.y - p.height / 2)) / height}
                    width={(128 * p.width) / width}
                    height={Math.max(0.5, (110 * p.height) / height)}
                    rx={1}
                    opacity={0.65}
                    fill={p.tone}
                  />
                );
              })}
              <rect
                x={(128 * port.x) / (width * scale)}
                y={(110 * port.y) / (height * scale)}
                width={Math.max(4, (128 * area.width) / (width * scale))}
                height={Math.max(4, (110 * area.height) / (height * scale))}
                stroke="var(--accent)"
                strokeWidth={1.5}
                fill="var(--accent)"
                fillOpacity={0.18}
              />
            </svg>
          )}
        </aside>
      )}
      {diff ? (
        <Compare review={diff} disabled={disabled} invalid={draft?.invalid} preview={preview} />
      ) : (
        waiting && (
          <Notes
            key={note + v.revision}
            v={v}
            node={waiting}
            change={change}
            disabled={disabled}
            close={() => annotate("")}
          />
        )
      )}
      {!diff && (
        <div className="dm-control-row">
          <div role="group" aria-label="画布工具">
            <button
              title="撤销 ⌘/Ctrl Z"
              aria-label="撤销画布编辑"
              disabled={!canUndo}
              onClick={() => change({ kind: "撤销" })}
            >
              <Undo2 size={15} />
            </button>
            <button
              title="重做 ⌘/Ctrl Shift Z"
              aria-label="重做画布编辑"
              disabled={!canRedo}
              onClick={() => change({ kind: "重做" })}
            >
              <Redo2 size={15} />
            </button>
            <button
              title="框选节点 · Shift 拖动"
              aria-label="框选节点"
              aria-pressed={boxing}
              onClick={() => enableBox(!boxing)}
            >
              <BoxSelect size={15} />
            </button>
            <select
              aria-label="信息密度"
              value={level}
              onChange={(e) => {
                centerTarget.current = primary.id;
                display(e.target.value as Density);
                detail(new Set());
              }}
            >
              <option>精简</option>
              <option>标准</option>
              <option>详细</option>
            </select>
            <button
              className="dm-conclusions"
              aria-pressed={level !== "精简"}
              onClick={() => {
                centerTarget.current = primary.id;
                display(level === "精简" ? "标准" : "精简");
                detail(new Set());
              }}
            >
              结论
            </button>
            <button aria-label="依赖" title="显示依赖连线" aria-pressed={links} onClick={toggleLinks}>
              <GitFork size={14} />
            </button>
          </div>
          <div role="group" aria-label="画布缩放">
            <button aria-label="缩小" disabled={scale <= 0.5} onClick={() => magnify(scale - 0.1)}>
              <Minus size={14} />
            </button>
            <button title="恢复 100%" onClick={() => magnify(1)}>
              {scale < 0.01 ? "<1" : Math.round(scale * 100)}%
            </button>
            <button aria-label="放大" disabled={scale >= 2} onClick={() => magnify(scale + 0.1)}>
              <Plus size={14} />
            </button>
            <button
              aria-label="适应画布"
              title="适应全部可见节点"
              aria-pressed={fit}
              onClick={() => {
                if (fit) center(primary.id, v.position.zoom);
                else fitAll();
              }}
            >
              <Scan size={15} />
            </button>
            <button
              aria-label="定位当前节点"
              title="回到当前节点"
              onClick={() => {
                if (!points.has(focus)) navigate(focus);
                else if (fit || scale < 0.5) center(focus, 1);
                else center(focus);
              }}
            >
              <Crosshair size={15} />
            </button>
          </div>
        </div>
      )}
      {!diff && !waiting && (
        <div className="dm-counts">
          <span>
            {visible.length} / {v.nodes.length} 节点
          </span>
          <button disabled={!questionsAt.length} onClick={() => cycle(questionsAt, true)}>
            待澄清 {questions.length}
          </button>
          <button disabled={!incomplete.length} onClick={() => cycle(incomplete.map((n) => n.id))}>
            缺验收 {incomplete.length}
          </button>
          <button title="检查原始要求及未关联任务" onClick={coverage}>
            要求 {v.coverage.rows.length} · 未关联 {v.coverage.extra.length}
          </button>
          <button title="展开所有分支" disabled={!fold.length} onClick={() => move({ fold: [] })}>
            <Maximize size={12} /> 展开全部
          </button>
        </div>
      )}
    </div>
  );
}

/** 本地批注只关联原节点，回应必须引用尚未回答的问题。 */
function Notes({
  v,
  node,
  disabled,
  change,
  close,
}: {
  v: DemandView;
  node: DemandNode;
  disabled: boolean;
  change: Props["change"];
  close: () => void;
}) {
  const [text, write] = useState(""),
    [kind, category] = useState("补充");
  const list = v.annotations?.filter((a) => a.node === node.id) ?? [];
  const replies = new Map(list.map((n) => [n.replyTo, n.text]));
  return (
    <section className="dm-compare dm-quick-note" aria-label="节点批注与回应">
      <header>
        <b>批注 · {node.name}</b>
        <small>仅保存在本机</small>
        <button aria-label="关闭批注" onClick={close}>
          <X size={14} />
        </button>
      </header>
      {list.length > 0 && (
        <div className="dm-compare-rows">
          {list
            .filter((n) => !n.replyTo)
            .map((n) => (
              <p key={n.id}>
                {n.kind} · {n.text}
                {replies.has(n.id) ? (
                  <strong>　回应 · {replies.get(n.id)}</strong>
                ) : (
                  n.kind === "待澄清" && (
                    <button className="link" onClick={() => category(n.id)}>
                      回应此问题
                    </button>
                  )
                )}
              </p>
            ))}
        </div>
      )}
      <footer>
        <select aria-label="批注类型" value={kind} onChange={(e) => category(e.target.value)}>
          <option>补充</option>
          <option>待澄清</option>
          {openQuestions(list).map((q) => (
            <option key={q.id} value={q.id}>
              回应 · {q.text.slice(0, 14)}
            </option>
          ))}
        </select>
        <textarea
          rows={2}
          aria-label="就地批注"
          placeholder="补充说明或提出问题"
          maxLength={4000}
          value={text}
          onChange={(e) => write(e.target.value)}
        />
        <button
          disabled={disabled || !text.trim()}
          onClick={() =>
            change({
              kind: "批注",
              node: node.id,
              category: kind === "待澄清" || kind === "补充" ? kind : "回应",
              at: v.revision,
              text,
              replyTo: kind === "待澄清" || kind === "补充" ? undefined : kind,
            })
          }
        >
          保存批注
        </button>
      </footer>
    </section>
  );
}
