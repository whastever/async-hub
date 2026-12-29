import { tileSize, type XY } from "../../../../packages/protocol/src";

const { width, height } = tileSize;
/** 以两端端口为锚点。直连使用贝塞尔曲线，回折和跨层依赖走卡片之外的空档。 */
export function route(a: XY, b: XY, all: XY[], lane = 0) {
  const sx = a.x + width,
    sy = a.y + height / 2,
    tx = b.x,
    ty = b.y + height / 2;
  const start = "M" + sx + " " + sy,
    end = " " + tx + " " + ty;
  const span = tx - sx;
  const through = all.filter(
    (p) => p !== a && p !== b && p.x + width > sx && p.x < tx,
  );
  if (
    span > 40 &&
    !through.some(
      (p) =>
        p.y <= Math.max(sy, ty) + 8 && p.y + height >= Math.min(sy, ty) - 8,
    )
  ) {
    const d = Math.max(28, span * 0.46);
    return {
      path:
        start + " C" + (sx + d) + " " + sy + " " + (tx - d) + " " + ty + end,
      x: (sx + tx) / 2,
      y: (sy + ty) / 2,
    };
  }
  const elbow = 24;
  const between = all.filter(
    (p) =>
      p.x + width >= Math.min(sx, tx) - elbow &&
      p.x <= Math.max(sx, tx) + elbow,
  );
  // 选择不穿过节点的最近水平通道，手动挪动后同样适用。
  const low = Math.min(...between.map((p) => p.y), a.y, b.y);
  const high = Math.max(...between.map((p) => p.y), a.y, b.y) + height;
  const middle = (sy + ty) / 2;
  const candidates = [
    ...new Set([
      ...between.map((p) => p.y - 19),
      ...between.map((p) => p.y + height + 19),
      low - 20,
      high + 20,
    ]),
  ].sort((u, v) => Math.abs(u - middle) - Math.abs(v - middle));
  const pass =
    candidates.find(
      (y) => !between.some((p) => p.y - 12 < y && y < p.y + height + 12),
    ) ?? low - 20;
  const y = pass + ((lane % 3) - 1) * 4;
  const f = sx + elbow,
    t = tx - elbow;
  const h = t > f ? 1 : -1,
    from = y < sy ? -1 : 1,
    to = y < ty ? 1 : -1;
  const rad = Math.min(
    10,
    Math.abs(t - f) / 2,
    Math.abs(y - sy) / 2,
    Math.abs(ty - y) / 2,
  );
  const path =
    start +
    " H" +
    (f - rad) +
    " Q" +
    f +
    " " +
    sy +
    " " +
    f +
    " " +
    (sy + rad * from) +
    " V" +
    (y - rad * from) +
    " Q" +
    f +
    " " +
    y +
    " " +
    (f + h * rad) +
    " " +
    y +
    " H" +
    (t - rad * h) +
    " Q" +
    t +
    " " +
    y +
    " " +
    t +
    " " +
    (y + rad * to) +
    " V" +
    (ty - rad * to) +
    " Q" +
    t +
    " " +
    ty +
    " " +
    (t + rad) +
    " " +
    ty +
    " L" +
    end;
  return { path, x: (sx + tx) / 2, y };
}

/** 视口只负责视图，不把缩放与滚动写进计划或新增版本。 */
export type View = XY & { k: number };
/** 将浏览器局部位置还原为画布坐标，保证拖放和缩放不会错位。 */
export function world(point: XY, v: View): XY {
  return { x: (point.x - v.x) / v.k, y: (point.y - v.y) / v.k };
}
/** 在各画布允许的比例内缩放，鼠标或视口中心所指向的逻辑位置保持不动。 */
export function zoom(v: View, anchor: XY, factor: number, minimum = 0.12): View {
  const p = world(anchor, v),
    k = Math.max(minimum, Math.min(2, v.k * factor));
  return { x: anchor.x - p.x * k, y: anchor.y - p.y * k, k };
}
/** 首次打开和主动整理时预留端口及工具栏空间。 */
export function fit(points: XY[], w: number, h: number): View {
  if (!points.length || !w || !h) return { x: 0, y: 0, k: 1 };
  const left = Math.min(...points.map((p) => p.x)),
    top = Math.min(...points.map((p) => p.y));
  const right = Math.max(...points.map((p) => p.x)) + width,
    bottom = Math.max(...points.map((p) => p.y)) + height;
  const k = Math.max(
    0.12,
    Math.min(1.05, (w - 60) / (right - left), (h - 136) / (bottom - top)),
  );
  return {
    k,
    x: (w - (left + right) * k) / 2,
    y: (h - (top + bottom) * k) / 2 - 4,
  };
}
