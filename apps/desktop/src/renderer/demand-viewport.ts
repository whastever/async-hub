import { useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import type { DemandPosition, XY } from "../../../../packages/protocol/src";
import { zoom, type View } from "./flow-routes";

type Offset = Pick<DemandPosition, "x" | "y" | "zoom">;
type Size = { width: number; height: number };

// 需求画布只持久化 50% 到 200% 的手动缩放，更小比例仅用于全图概览。
const minimumZoom = 0.5;

/** 与任务编排共用指针锚点和变换顺序。只在手势结束时把视角交给工作区保存。 */
export function useDemandViewport(
  map: RefObject<HTMLDivElement | null>,
  area: Size,
  tree: Size,
  position: DemandPosition,
  move: (change: Partial<DemandPosition>) => void,
  filter: string,
) {
  const [fit, fitting] = useState<boolean>();
  const [preview, show] = useState<Offset>();
  // 高频滚轮可能在同一帧内多次到达，每次都要接续上一次尚未绘制的位移。
  const pending = useRef<Offset | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const drag = useRef<{ id: number; start: XY; origin: Offset } | undefined>(undefined);
  const fitScale = Math.max(
    0.001,
    Math.min(1, (area.width - 58) / tree.width, (area.height - 100) / tree.height),
  );

  /** 小图沿用居中布局，大图保留原留白，使历史滚动坐标在新视口仍指向原区域。 */
  function origin(k: number) {
    return {
      x: Math.max(26, (area.width - tree.width * k) / 2),
      y: Math.max(49, (area.height - tree.height * k) / 2),
    };
  }
  /** 首次展示允许小幅自动适配，用户手动缩放后按实际比例显示。 */
  function project(p: Offset): View {
    const k = fit || (fit === undefined && p.zoom === 1 && fitScale >= 0.86) ? fitScale : p.zoom;
    const base = origin(k);
    return { x: base.x - p.x, y: base.y - p.y, k };
  }
  const viewOffset = preview ?? position;
  const view = project(viewOffset);
  const middle = { x: area.width / 2, y: area.height / 2 };

  /** 局部更新只包含位置，不能把旧的焦点或讨论房间一起写回。 */
  function stage(next: Offset) {
    pending.current = next;
    show(next);
  }
  /** 结束连续操作，取消尚未触发的滚轮保存。 */
  function finish() {
    window.clearTimeout(timer.current);
    drag.current = undefined;
    const next = pending.current;
    if (!next) return;
    pending.current = undefined;
    show(undefined);
    if (next.x !== position.x || next.y !== position.y || next.zoom !== position.zoom) move(next);
  }
  /** 将屏幕变换还原为相对默认布局的偏移。全图概览的临时比例不写入手动缩放。 */
  function place(next: View, manual = false) {
    const base = origin(next.k);
    if (manual) fitting(false);
    stage({
      x: base.x - next.x,
      y: base.y - next.y,
      zoom: manual ? next.k : (pending.current ?? position).zoom,
    });
  }
  /** 直接定位布局中的点，无论其卡片当前是否已挂载。 */
  function centerAt(point: XY, factor?: number) {
    const k = factor ?? view.k;
    place({ x: middle.x - point.x * k, y: middle.y - point.y * k, k }, factor !== undefined);
    finish();
  }
  /** 工具栏和键盘围绕视口中心缩放，保持当前位置可见。 */
  function magnify(k: number) {
    place(zoom(view, middle, k / view.k, minimumZoom), true);
    finish();
  }
  /** 适应全部节点时清除两轴偏移，平移过的概览仍可再次一键找回。 */
  function fitAll() {
    fitting(true);
    stage({ x: 0, y: 0, zoom: (pending.current ?? position).zoom });
    finish();
  }
  /** 从按下时的屏幕位置计算总位移，避免高分屏逐帧取整和缩放引入误差。 */
  function beginPan(e: PointerEvent) {
    const { x, y, zoom } = pending.current ?? position;
    finish();
    drag.current = { id: e.pointerId, start: { x: e.clientX, y: e.clientY }, origin: { x, y, zoom } };
  }
  /** 不按图的尺寸截断任何方向的拖动。 */
  function pan(e: PointerEvent) {
    const g = drag.current;
    if (g?.id !== e.pointerId) return;
    stage({
      x: g.origin.x + g.start.x - e.clientX,
      y: g.origin.y + g.start.y - e.clientY,
      zoom: g.origin.zoom,
    });
  }
  /** 保留卡片正文和输入框自身的滚动，画布滚轮与任务编排使用同一平移和缩放手势。 */
  const wheel = useEffectEvent((e: WheelEvent) => {
    const scaling = e.ctrlKey || e.metaKey;
    const inner = (e.target as Element).closest(".dm-details,textarea");
    if (!scaling && inner && (inner.matches("textarea") || inner.scrollHeight > inner.clientHeight)) return;
    e.preventDefault();
    if (drag.current) return;
    const before = project(pending.current ?? position);
    if (scaling) {
      if (e.deltaY === 0 || (e.deltaY > 0 && before.k <= minimumZoom)) return;
      const rect = map.current!.getBoundingClientRect();
      const anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      place(zoom(before, anchor, Math.exp(-e.deltaY * 0.006), minimumZoom), true);
    } else {
      place({
        ...before,
        x: before.x - (e.shiftKey ? e.deltaY : e.deltaX),
        y: before.y - (e.shiftKey ? 0 : e.deltaY),
      });
    }
    window.clearTimeout(timer.current);
    // 自定义平移没有原生 scrollend，用短暂停顿合并同一次触控板惯性滚动。
    timer.current = window.setTimeout(finish, 160);
  });
  /** 紧接滚轮切换到清单或文稿时，先保存还未到期的位移。 */
  const flush = useEffectEvent(() => {
    if (pending.current) move(pending.current);
  });
  useLayoutEffect(() => {
    const el = map.current!;
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", wheel);
      window.clearTimeout(timer.current);
      flush();
    };
  }, [map]);
  useLayoutEffect(() => {
    // 筛选会由工作区重置坐标，不能用上个范围的惯性滚动覆盖它。
    window.clearTimeout(timer.current);
    drag.current = undefined;
    pending.current = undefined;
    show(undefined);
  }, [filter]);
  const fitted = fit && !viewOffset.x && !viewOffset.y;
  return { view, fit: fitted, fitAll, magnify, centerAt, beginPan, pan, finish };
}
