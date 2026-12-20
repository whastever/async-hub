import {
  useId,
  useLayoutEffect,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ArrowRight,
  Blocks,
  Bot,
  Braces,
  ChevronRight,
  ClipboardCheck,
  FileText,
  Flag,
  GitMerge,
  GitPullRequest,
  HardHat,
  Info,
  Link2,
  Link2Off,
  ListTree,
  Maximize2,
  Minus,
  MousePointer2,
  Network,
  Play,
  Plus,
  Scan,
  UserRound,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  dependency,
  layoutOf,
  lineage,
  rerunImpact,
  skippedBy,
  moved,
  resolveSkills,
  skillFit,
  tileSize,
  exchange,
  grades,
  type XY,
  type FlowNode,
  type AgentConfig,
  type FlowPlan,
  type FlowRun,
  type Step,
  type FlowSkill,
  type CanvasKind,
  type Grade,
} from "../../../../packages/protocol/src";
import { NativeSelect } from "./components";
import { TransferFields } from "./flow-compose";
import { fit, world, route, zoom, type View } from "./flow-routes";
import "./flow-canvas.css";

export const nodeIcons: Record<FlowNode["kind"], LucideIcon> = {
  范围: Play,
  审核: GitPullRequest,
  构建: HardHat,
  缺陷: Flag,
  单端检查: Braces,
  补充验证: ClipboardCheck,
  分析: Bot,
  组合验收: GitMerge,
  报告: FileText,
};
const colors: Record<FlowNode["kind"], string> = {
  范围: "teal",
  审核: "accent",
  构建: "orange",
  缺陷: "orange",
  单端检查: "violet",
  补充验证: "accent",
  分析: "violet",
  组合验收: "teal",
  报告: "good",
};
type Edge = { from: string; to: string };
type Props = {
  plan: FlowPlan;
  agents: AgentConfig[];
  book: FlowSkill[];
  focus: string;
  select: (id: string) => void;
  run?: FlowRun;
  edit?: {
    set: (p: FlowPlan) => void;
    add: (kind: CanvasKind, point?: XY, agent?: AgentConfig) => void;
    split: () => void;
  };
};
// pointer capture 期间以手势起点计算相对量，避免不同缩放下漂移。拖动中的坐标不写草稿。
type Gesture = {
  id: number;
  point: XY;
  origin: XY;
  mode: "pan" | "move" | "wire";
  node?: string;
  dragged?: boolean;
};
const { width, height } = tileSize;
/** 根据实际引擎状态着色。失败、等待用户操作与执行中分别呈现。 */
function phase(s?: Step) {
  if (!s) return "";
  if (s.state === "已完成")
    return s.current?.grade === "通过" ? "good" : "orange";
  if (s.state === "执行中") return "accent";
  if (
    ["受阻", "已失效", "待授权", "待发送", "待举证", "待复核"].includes(s.state)
  )
    return "orange";
  return "sub";
}
/** 展示单条连接真正传递的字段、条件、运行反馈；仅允许在编辑稿上改线。 */
function Connection({
  props,
  edge,
  close,
  disconnect,
}: {
  props: Props;
  edge: Edge;
  close: () => void;
  disconnect: () => void;
}) {
  const { plan, run, edit, select } = props,
    dep = plan.nodes.find((v) => v.id === edge.from),
    n = plan.nodes.find((v) => v.id === edge.to);
  if (!dep || !n || !n.deps.includes(dep.id)) return null;
  const mapped = n.transfers?.filter((t) => t.from === dep.id) ?? [];
  const when = n.when?.from === dep.id ? n.when : undefined;
  const accepts = ["补充验证", "分析"].includes(n.kind);
  const optional =
    !n.required || plan.alternatives?.some((g) => g.nodes.includes(n.id));
  const from = run?.steps.find((s) => s.id === dep.id),
    to = run?.steps.find((s) => s.id === n.id);
  /** 每次仅更新接收节点的字段，断线则由统一的依赖操作清理。 */
  function update(patch: Partial<FlowNode>) {
    edit?.set({
      ...plan,
      nodes: plan.nodes.map((v) => (v.id === edge.to ? { ...v, ...patch } : v)),
    });
  }
  return (
    <div className="connection-info" aria-label="连接详情">
      <div className="connection-title">
        <Link2 size={15} />
        <b>连接详情</b>
        <button aria-label="关闭连接详情" onClick={close}>
          <X size={15} />
        </button>
      </div>
      <p className="connection-caption">
        <button
          onClick={() => {
            select(dep.id);
            close();
          }}
        >
          {dep.name}
        </button>
        <ArrowRight size={14} />
        <button
          onClick={() => {
            select(n.id);
            close();
          }}
        >
          {n.name}
        </button>
      </p>
      <small>上游产物　{dep.output}</small>
      {edit && accepts ? (
        <>
          <b>传给下游的字段</b>
          <TransferFields n={n} dep={dep} update={update} />
          {!mapped.length && (
            <small>仅等待上游完成。勾选后才传递相应内容。</small>
          )}
          {optional ? (
            <label>
              执行条件{" "}
              <NativeSelect
                aria-label="连线执行条件"
                value={when?.grade ?? ""}
                onChange={(e) =>
                  update({
                    when: e.target.value
                      ? { from: dep.id, grade: e.target.value as Grade }
                      : undefined,
                  })
                }
              >
                <option value="">
                  {n.when && !when ? "沿用其他前置条件" : "前置完成"}
                </option>
                {grades.map((g) => (
                  <option key={g} value={g}>
                    上游结论为{g}
                  </option>
                ))}
              </NativeSelect>
            </label>
          ) : (
            <small>必需节点不可跳过。参考项或等价备选可按上游结论触发。</small>
          )}
        </>
      ) : (
        <>
          {from && (
            <span>
              上游 · {from.current?.grade || from.state}　下游 · {to?.state}
            </span>
          )}
          {when && <small>上游结论为「{when.grade}」时执行</small>}
          {mapped.map((m) => (
            <p key={m.field}>
              {exchange[m.field][0]} ·{" "}
              {to?.received?.find(
                (v) => v.from === dep.id && v.field === m.field,
              )?.value ?? "尚未交接"}
            </p>
          ))}
          {!mapped.length && (
            <small>
              {n.kind === "组合验收"
                ? "汇合本项证据，核对验收条件"
                : n.kind === "报告"
                  ? "根据组合验收结论生成报告"
                  : "仅等待上游完成，无额外交接字段"}
            </small>
          )}
        </>
      )}
      {edit && n.kind !== "报告" && (
        <button className="btn" onClick={disconnect}>
          <Link2Off size={14} />
          断开连接
        </button>
      )}
      {edit && (mapped.length > 0 || when) && (
        <small>断开时一并清除本线的字段与条件，可撤销。</small>
      )}
    </div>
  );
}
/** 列出所选项的直接依赖和下游，标示重查影响，执行时附带每一项的即时反馈。 */
export function Neighbours({
  plan,
  node,
  select,
  run,
}: {
  plan: FlowPlan;
  node: FlowNode;
  select: (id: string) => void;
  run?: FlowRun;
}) {
  const tail = run
    ? new Set(rerunImpact(run, [node.id]).filter((id) => id !== node.id))
    : lineage(plan, node.id).after;
  const links = [
    plan.nodes.filter((x) => node.deps.includes(x.id)),
    plan.nodes.filter((x) => x.deps.includes(node.id)),
  ];
  return (
    <div className="flow-neighbours">
      {links.map((list, i) =>
        !list.length ? null : (
          <div key={i}>
            <b>
              {i ? "下游" : "前置"} · {list.length}
            </b>
            {list.map((x) => {
              const from = i ? node : x,
                to = i ? x : node;
              const fields = to.transfers
                ?.filter((t) => t.from === from.id)
                .map((t) => exchange[t.field][0]);
              const step = run?.steps.find((t) => t.id === x.id);
              return (
                <button key={x.id} onClick={() => select(x.id)}>
                  <span>
                    {x.name}
                    {!!fields?.length && (
                      <small>交接 {fields.join("、")}</small>
                    )}
                    {to.when?.from === from.id && (
                      <small>条件 · {to.when.grade}</small>
                    )}
                  </span>
                  {step && (
                    <em data-tone={phase(step)}>
                      {step.current?.grade || step.state}
                    </em>
                  )}
                  <ChevronRight size={13} />
                </button>
              );
            })}
          </div>
        ),
      )}
      {tail.size > 0 && (
        <details className="dev-lines">
          <summary>
            {run ? "重新执行将影响" : "下游关联"} {tail.size} 个节点
          </summary>
          {plan.nodes
            .filter((x) => tail.has(x.id))
            .map((x) => (
              <button key={x.id} onClick={() => select(x.id)}>
                {x.name}
                <ChevronRight size={13} />
              </button>
            ))}
        </details>
      )}
    </div>
  );
}
/** 编辑与运行共用同一张图。运行视图允许平移、缩放和查看连线，不能改变原计划。 */
export function FlowCanvas(props: Props) {
  const { plan, agents, book, run, select, focus, edit } = props;
  const frame = useRef<HTMLDivElement>(null),
    gesture = useRef<Gesture | undefined>(undefined),
    id = useId().replace(/:/g, "");
  const [v, view] = useState<View>({ x: 0, y: 0, k: 1 }),
    [ghost, move] = useState<XY & { id: string }>(),
    [wire, source] = useState(""),
    [end, pointer] = useState<XY>(),
    [edge, inspect] = useState<Edge>(),
    [notice, tell] = useState(""),
    [list, outline] = useState(false);
  const [expanded, expand] = useState(false);
  const ids = plan.nodes.map((n) => n.id).join(" ");
  const saved = useMemo(() => layoutOf(plan), [plan.nodes, plan.layout]);
  const points = useMemo(() => {
    if (!ghost) return saved;
    const p = new Map(saved);
    p.set(ghost.id, ghost);
    return p;
  }, [saved, ghost]);
  const reach = useMemo(() => lineage(plan, focus), [plan.nodes, focus]);
  const names = new Map(plan.nodes.map((x) => [x.id, x.name]));
  const steps = new Map(run?.steps.map((s) => [s.id, s]));
  const roles = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  // 拖动一帧不重复遍历全量技能依赖。角色、节点或技能变更后统一重算。
  const hints = useMemo(
    () =>
      new Map(
        plan.nodes.map((n) => [
          n.id,
          {
            count: n.skills?.length
              ? resolveSkills(book, n.skills, n.tool).items.length
              : 0,
            issue: run ? undefined : skillFit(n, roles.get(n.agent), book)[0],
          },
        ]),
      ),
    [plan.nodes, book, roles, !!run],
  );
  const start = points.get(wire);
  const edges = useMemo(() => {
    const all = [...points.values()];
    return plan.nodes.flatMap((n) =>
      n.deps.flatMap((from, i) => {
        const a = points.get(from),
          b = points.get(n.id);
        if (!a || !b) return [];
        const count = n.transfers?.filter((t) => t.from === from).length;
        const label = [
          n.when?.from === from ? n.when.grade : "",
          count ? count + " 项" : "",
        ]
          .filter(Boolean)
          .join(" · ");
        return [{ ...route(a, b, all, i), from, to: n.id, label }];
      }),
    );
  }, [points, plan.nodes]);
  /** 根据当前的可用宽高展示全图，不动任何卡片或依赖。 */
  function fitAll() {
    const el = frame.current;
    if (el) view(fit([...saved.values()], el.clientWidth, el.clientHeight));
  }
  // 仅在节点增删、容器改变或主动整理时适配。流式反馈与普通选中不能打断平移。
  const latest = useRef(saved);
  latest.current = saved;
  useLayoutEffect(() => {
    const el = frame.current!;
    let w = 0,
      h = 0;
    /** 在第一帧即可看见完整图，避免初次观察回调时偏移鼠标落点或覆盖滚轮缩放。 */
    function resize() {
      if (
        !el.clientWidth ||
        !el.clientHeight ||
        (w === el.clientWidth && h === el.clientHeight)
      )
        return;
      w = el.clientWidth;
      h = el.clientHeight;
      view(fit([...latest.current.values()], w, h));
    }
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ids]);
  useEffect(() => {
    const el = frame.current!;
    /** 普通滚轮平移，按住修饰键或使用触控板捏合时沿当前指针缩放。 */
    function wheel(e: WheelEvent) {
      if ((e.target as HTMLElement).closest(".canvas-overlay,.connection-info"))
        return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey)
        view((old) =>
          zoom(
            old,
            { x: e.clientX - rect.left, y: e.clientY - rect.top },
            Math.exp(-e.deltaY * 0.006),
          ),
        );
      else
        view((old) => ({
          ...old,
          x: old.x - (e.shiftKey ? e.deltaY : e.deltaX),
          y: old.y - (e.shiftKey ? 0 : e.deltaY),
        }));
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  /** 从任务树或详情跳转时，保证所选卡片在视口中可读。 */
  function locate(key: string) {
    const pt = saved.get(key),
      el = frame.current;
    if (!el || !pt) return;
    const k = Math.max(v.k, 0.86);
    view({
      k,
      x: el.clientWidth / 2 - (pt.x + width / 2) * k,
      y: el.clientHeight / 2 - (pt.y + height / 2) * k,
    });
  }
  useLayoutEffect(() => {
    const pt = saved.get(focus),
      el = frame.current;
    if (!pt || !el) return;
    const x = pt.x * v.k + v.x,
      y = pt.y * v.k + v.y;
    if (
      x < 0 ||
      x + width * v.k > el.clientWidth ||
      y < 0 ||
      y + height * v.k > el.clientHeight
    )
      locate(focus);
  }, [focus]);
  /** 在画布中心放大或缩小，保留用户查看的区域。 */
  function scale(factor: number) {
    const el = frame.current!;
    view(zoom(v, { x: el.clientWidth / 2, y: el.clientHeight / 2 }, factor));
  }
  /** 将鼠标位置转换成画布局部坐标，用于拖放和连接端点。 */
  function local(e: { clientX: number; clientY: number }) {
    const rect = frame.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  /** 重置临时交互，不影响已保存的图。 */
  function cancel() {
    gesture.current = undefined;
    source("");
    pointer(undefined);
    move(undefined);
  }
  /** 支持端口拖线和先后点选两个节点，错误时保留原图并显示原因。 */
  function link(from: string, to: string) {
    cancel();
    if (!edit) return;
    try {
      edit.set(dependency(plan, from, to, true));
      tell("");
      select(to);
      inspect({ from, to });
    } catch (e) {
      tell((e as Error).message);
    }
  }
  /** 切断选中的一条依赖，不影响其他线和其他来源的字段。 */
  function disconnect() {
    if (!edit || !edge) return;
    try {
      edit.set(dependency(plan, edge.from, edge.to, false));
      inspect(undefined);
      tell("");
    } catch (e) {
      tell((e as Error).message);
    }
  }
  /** 记录一次平移、卡片拖动或拉线，其他操作仍交给浏览器原生点击。 */
  function begin(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || gesture.current) return;
    const target = e.target as Element;
    if (
      target.closest(
        ".canvas-overlay,.connection-info,.flow-edge,.canvas-controls",
      )
    )
      return;
    const node = target.closest<HTMLElement>("[data-node]")?.dataset.node;
    tell("");
    outline(false);
    inspect(undefined);
    const port = target.closest<HTMLElement>("[data-port]")?.dataset.port;
    if (node && edit && wire && port !== "out") {
      e.preventDefault();
      link(wire, node);
      return;
    }
    if (port === "in") {
      tell("先从上游右侧的圆点拉出连线");
      return;
    }
    if (node && !edit) {
      select(node);
      return;
    }
    if (!node) cancel();
    const mode = port === "out" ? "wire" : node ? "move" : "pan";
    if (node) {
      select(node);
      if (mode === "wire") {
        source(node);
        pointer(undefined);
      }
    }
    const origin = node ? saved.get(node)! : { x: v.x, y: v.y };
    gesture.current = { id: e.pointerId, point: local(e), origin, mode, node };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus({ preventScroll: true });
    e.preventDefault();
  }
  /** 在缩放后的世界坐标展示临时位置，松手后一次性提交。 */
  function drag(e: ReactPointerEvent<HTMLDivElement>) {
    const g = gesture.current,
      p = local(e);
    if (wire) pointer(world(p, v));
    if (!g || g.id !== e.pointerId) return;
    const dx = p.x - g.point.x,
      dy = p.y - g.point.y;
    if (Math.hypot(dx, dy) < 3 && !g.dragged) return;
    g.dragged = true;
    if (g.mode === "pan")
      view({ ...v, x: g.origin.x + dx, y: g.origin.y + dy });
    if (g.mode === "move")
      move({ id: g.node!, x: g.origin.x + dx / v.k, y: g.origin.y + dy / v.k });
  }
  /** 结束拖拽，用真实落点查找目标，避免捕获指针后事件始终指向起点。 */
  function finish(e: ReactPointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    gesture.current = undefined;
    if (g.mode === "wire" && g.dragged) {
      const to = document
        .elementFromPoint(e.clientX, e.clientY)
        ?.closest<HTMLElement>("[data-node]")?.dataset.node;
      if (to) link(g.node!, to);
      else cancel();
    }
    if (g.mode === "move" && g.dragged && edit) {
      const p = local(e);
      edit.set(
        moved(plan, g.node!, {
          x: g.origin.x + (p.x - g.point.x) / v.k,
          y: g.origin.y + (p.y - g.point.y) / v.k,
        }),
      );
    }
    move(undefined);
  }

  /** 通过定位按钮还原按实际依赖计算的分层，始终支持撤销。 */
  function tidy() {
    if (!edit) return;
    const p = { ...plan, layout: undefined };
    edit.set(p);
    inspect(undefined);
    cancel();
    tell("");
    const el = frame.current!;
    view(fit([...layoutOf(p).values()], el.clientWidth, el.clientHeight));
  }
  /** 任务树按归属关系展示，坏数据中的循环由集合截断。 */
  function outlineRows() {
    const result: { n: FlowNode; level: number }[] = [],
      seen = new Set<string>();
    /** 先列出本节点，再逐级展示拆分项。 */
    function visit(n: FlowNode, level: number) {
      if (seen.has(n.id)) return;
      seen.add(n.id);
      result.push({ n, level });
      plan.nodes
        .filter((x) => x.parent === n.id)
        .forEach((x) => visit(x, level + 1));
    }
    plan.nodes.filter((x) => !x.parent).forEach((x) => visit(x, 0));
    plan.nodes.forEach((x) => visit(x, 0));
    return result;
  }
  /** 键盘操作与鼠标操作使用同一条连线逻辑。 */
  function activate(key: string) {
    if (wire) link(wire, key);
    else {
      select(key);
      inspect(undefined);
      tell("");
    }
  }
  const active =
    edge &&
    plan.nodes.some((n) => n.id === edge.to && n.deps.includes(edge.from))
      ? edge
      : undefined;
  return (
    <div
      ref={frame}
      className={
        "flow-graph orbit-scene" +
        (wire ? " wiring" : "") +
        (expanded ? " is-expanded" : "")
      }
      aria-label={edit ? "任务画布" : "执行画布"}
      tabIndex={0}
      style={{
        backgroundSize:
          Math.max(10, 22 * v.k) + "px " + Math.max(10, 22 * v.k) + "px",
        backgroundPosition: v.x + "px " + v.y + "px",
      }}
      onPointerDown={begin}
      onPointerMove={drag}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onDragOver={(e) => {
        if (edit && e.dataTransfer.types.includes("application/x-orbit-task")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      }}
      onDrop={(e) => {
        if (!edit) return;
        const kind = e.dataTransfer.getData(
          "application/x-orbit-task",
        ) as CanvasKind;
        if (!["补充验证", "分析", "审核", "构建", "缺陷"].includes(kind))
          return;
        e.preventDefault();
        const pos = world(local(e), v);
        const key = e.dataTransfer.getData("application/x-orbit-agent");
        const agent = key ? roles.get(key) : undefined;
        if (key && !agent) {
          tell("智能体已变化，请重新选择");
          return;
        }
        edit.add(kind, { x: pos.x - width / 2, y: pos.y - height / 2 }, agent);
      }}
      onKeyDown={(e) => {
        if ((e.target as Element).closest("input,textarea,select")) return;
        if (
          e.key === "Escape" &&
          (active || wire || list || expanded || notice || gesture.current)
        ) {
          e.preventDefault();
          e.stopPropagation();
          if (expanded && !active && !wire && !list && !notice) expand(false);
          cancel();
          inspect(undefined);
          outline(false);
          tell("");
        }
        if (active && edit && ["Backspace", "Delete"].includes(e.key)) {
          e.preventDefault();
          disconnect();
        }
        if (e.target === e.currentTarget) {
          if (e.key === "+" || e.key === "=") scale(1.2);
          if (e.key === "-") scale(1 / 1.2);
          if (e.key === "0") fitAll();
        }
      }}
    >
      <div
        className={
          "canvas-world" +
          (v.k < 0.43
            ? " compact overview tiny"
            : v.k < 0.56
              ? " compact overview"
              : v.k < 0.72
                ? " compact"
                : v.k < 0.91
                  ? " medium"
                  : "")
        }
        style={{
          transform:
            "translate(" + v.x + "px," + v.y + "px) scale(" + v.k + ")",
        }}
      >
        <svg className="canvas-lines" width="1" height="1" overflow="visible">
          <defs>
            {["sub", "accent", "teal", "good", "orange"].map((t) => (
              <marker
                key={t}
                id={id + t}
                orient="auto"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
              >
                <path d="M0 1 L10 5 L0 9 L2 5Z" fill={"var(--" + t + ")"} />
              </marker>
            ))}
          </defs>
          {edges.map((e) => {
            const traced =
              (e.from === focus || reach.after.has(e.from)) &&
              reach.after.has(e.to);
            const back =
              (e.to === focus || reach.before.has(e.to)) &&
              reach.before.has(e.from);
            const on = active?.from === e.from && active.to === e.to;
            const status = steps.get(e.from),
              tone = on
                ? "accent"
                : run
                  ? phase(status) || "sub"
                  : back
                    ? "teal"
                    : traced
                      ? "accent"
                      : "sub";
            const caption = names.get(e.from) + " → " + names.get(e.to);
            /** 选中线后可直接设置交接，右侧属性同步展开接收节点。 */
            const choose = () => {
              cancel();
              select(e.to);
              inspect({ from: e.from, to: e.to });
              tell("");
              outline(false);
            };
            return (
              <g
                className={
                  "flow-edge" +
                  (on ? " selected" : "") +
                  (back || traced ? " adjacent" : "") +
                  (steps.get(e.to)?.state === "执行中" ? " active" : "")
                }
                key={e.from + ":" + e.to}
                data-from={e.from}
                data-to={e.to}
                style={{ color: "var(--" + tone + ")" }}
                onClick={choose}
                role="button"
                tabIndex={0}
                aria-label={"连接 " + caption}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter") {
                    ev.preventDefault();
                    choose();
                  }
                }}
              >
                <title>
                  {caption}
                  {e.label ? " · " + e.label : ""}
                </title>
                <path
                  className="edge-wire"
                  d={e.path}
                  stroke="currentColor"
                  fill="none"
                  strokeWidth={on ? 3 : 2}
                  markerEnd={"url(#" + id + tone + ")"}
                />
                <path
                  className="edge-hit"
                  d={e.path}
                  stroke="transparent"
                  strokeWidth="20"
                  fill="none"
                />
                {e.label && (
                  <g transform={"translate(" + e.x + " " + e.y + ")"}>
                    <rect
                      x={-e.label.length * 6 - 7}
                      y="-11"
                      width={e.label.length * 12 + 14}
                      height="22"
                      rx="7"
                      stroke="currentColor"
                      fill="var(--paper)"
                    />
                    <text textAnchor="middle" y="4" fill="currentColor">
                      {e.label}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
          {start && end && (
            <path
              className="wire-preview"
              d={route(start, { x: end.x, y: end.y - height / 2 }, []).path}
              fill="none"
              stroke="var(--accent)"
              strokeWidth="2.2"
              strokeDasharray="6 4"
            />
          )}
        </svg>
        {plan.nodes.map((n) => {
          const pt = points.get(n.id);
          if (!pt) return null;
          const agent = roles.get(n.agent),
            s = steps.get(n.id),
            Icon = nodeIcons[n.kind];
          const { count, issue } = hints.get(n.id)!;
          const text = s
            ? (skippedBy(s) === "取消"
                ? "已取消"
                : s.reused
                  ? "已复用"
                  : s.state) +
              (s.current && s.state === "已完成"
                ? " · " + s.current.grade
                : s.state === "等待依赖" && n.deps.length > 1
                  ? " · " +
                    n.deps.filter((d) => {
                      const prev = steps.get(d);
                      return (
                        prev?.state === "已完成" ||
                        (prev?.state === "已跳过" && skippedBy(prev) !== "取消")
                      );
                    }).length +
                    "/" +
                    n.deps.length
                  : "")
            : issue
              ? "待配置"
              : n.tool;
          const info = s?.error || s?.current?.actual || issue || n.output;
          const dim =
            !run &&
            focus !== n.id &&
            !reach.before.has(n.id) &&
            !reach.after.has(n.id);
          const tone = issue ? "orange" : phase(s);
          return (
            <div
              key={n.id}
              data-node={n.id}
              className={
                "canvas-tile" +
                (focus === n.id ? " is-focus" : "") +
                (dim ? " muted" : "") +
                (wire === n.id ? " source" : "") +
                (ghost?.id === n.id ? " moving" : "")
              }
              style={{
                width,
                height,
                left: pt.x,
                top: pt.y,
                color: "var(--" + colors[n.kind] + ")",
              }}
            >
              <button
                className="flow-node"
                aria-pressed={focus === n.id}
                title={n.name + " · " + text + "\n" + info}
                onClick={(e) => {
                  if (e.detail === 0) activate(n.id);
                }}
              >
                <span className="canvas-card-title">
                  <i>
                    <Icon size={17} />
                  </i>
                  <b>{n.name || "未命名任务"}</b>
                </span>
                <span className="canvas-owner">
                  <UserRound size={13} />
                  <span>
                    {s?.grant?.binding === "manual"
                      ? "本人接管"
                      : agent?.name || "需改派"}
                  </span>
                  {count > 0 && (
                    <span>
                      <Blocks size={12} /> {count}
                    </span>
                  )}
                </span>
                <span
                  className="canvas-status"
                  data-tone={tone}
                  data-live={s?.state === "执行中"}
                >
                  <em />
                  {text}
                  {!s && <small>{n.required ? "必需" : "参考"}</small>}
                </span>
              </button>
              {edit && n.kind !== "范围" && n.kind !== "报告" && (
                <button
                  data-port="in"
                  className="canvas-port in"
                  aria-label={"输入 " + n.name}
                  title="作为下游接收结果"
                  onClick={(e) => {
                    if (!e.detail) activate(n.id);
                  }}
                />
              )}
              {edit && n.kind !== "组合验收" && n.kind !== "报告" && (
                <button
                  data-port="out"
                  className="canvas-port out"
                  aria-label={"输出 " + n.name}
                  title="拖向下游或点击后选择下游"
                  onClick={(e) => {
                    if (!e.detail) {
                      source(n.id);
                      select(n.id);
                    }
                  }}
                />
              )}
            </div>
          );
        })}
      </div>
      <div className="canvas-controls scene-top">
        <button
          aria-label="任务树"
          title="按层级定位任务"
          aria-pressed={list}
          onClick={() => {
            outline(!list);
            inspect(undefined);
          }}
        >
          <ListTree size={16} />
          任务树
        </button>
        {edit && (
          <button onClick={tidy} title="按依赖重新排列节点">
            <Network size={15} />
            自动布局
          </button>
        )}
      </div>
      <div className="canvas-controls scene-right">
        <button
          aria-label={expanded ? "退出全屏画布" : "全屏画布"}
          title={expanded ? "退出全屏画布" : "全屏画布"}
          onClick={() => expand(!expanded)}
        >
          <Maximize2 size={15} />
        </button>
      </div>
      {list && (
        <div className="canvas-overlay tree-menu">
          {outlineRows().map(({ n, level }) => (
            <button
              style={{ paddingLeft: 10 + Math.min(level, 5) * 12 }}
              key={n.id}
              aria-pressed={n.id === focus}
              onClick={() => {
                activate(n.id);
                locate(n.id);
                outline(false);
              }}
            >
              {n.name}
              <small>{steps.get(n.id)?.state || n.kind}</small>
            </button>
          ))}
        </div>
      )}
      {active && (
        <Connection
          props={props}
          edge={active}
          close={() => inspect(undefined)}
          disconnect={disconnect}
        />
      )}
      <div className="canvas-controls scene-bottom">
        <button aria-label="缩小画布" onClick={() => scale(1 / 1.2)}>
          <Minus size={15} />
        </button>
        <button aria-label="还原为百分之百" onClick={() => scale(1 / v.k)}>
          <code>{Math.round(v.k * 100)}%</code>
        </button>
        <button aria-label="放大画布" onClick={() => scale(1.2)}>
          <Plus size={15} />
        </button>
        <button aria-label="适应画布" title="适应画布" onClick={fitAll}>
          <Scan size={16} />
        </button>
        <button
          aria-label="定位当前任务"
          title="定位当前任务"
          onClick={() => locate(focus)}
        >
          <MousePointer2 size={15} />
        </button>
      </div>
      {edit && plan.free && plan.nodes.length === 3 && (
        <div className="canvas-overlay start-help">
          <b>先拆解目标，或拖入智能体</b>
          <button onClick={edit.split}>添加任务清单 →</button>
        </div>
      )}
      <div className="canvas-tip">
        {edit ? "拖动节点 · 从右侧圆点连线" : "选择节点或连线查看结果"}
      </div>
      {(notice || wire) && (
        <div role="status" className="canvas-overlay canvas-message">
          <Info size={14} />
          {notice || "请选择下游节点，按 Esc 取消"}
          <button
            aria-label="取消连线提示"
            onClick={() => {
              cancel();
              tell("");
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
