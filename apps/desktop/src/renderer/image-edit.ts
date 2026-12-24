export type Point = { x: number; y: number };
export type Size = { width: number; height: number };

// 沿用图片导出的边长限制，避免由消息内容分配无限大的画布。
export const imageLimit = 4096;

/** 位图保留原分辨率，矢量图默认按两倍栅格化。 */
export function rasterSize(
  width: number,
  height: number,
  vector: boolean,
): Size {
  const scale = Math.min(imageLimit / Math.max(width, height), vector ? 2 : 1);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** 从点击像素向四邻域扩展。始终对比起始色，避免沿渐变逐步侵入主体。 */
export function clearBackground(
  { width, height, data }: ImageData,
  point: Point,
  tolerance: number,
) {
  const start = Math.floor(point.y) * width + Math.floor(point.x);
  if (!data[start * 4 + 3]) return false;
  const r = data[start * 4],
    g = data[start * 4 + 1],
    b = data[start * 4 + 2];
  // 入队时清除透明度兼作访问标记，禁止重复入队或穿过已有透明区域。
  const queue = new Uint32Array(width * height);
  let end = 0;
  /** 只接纳与取样色相近的可见像素。 */
  function visit(i: number) {
    const offset = i * 4;
    if (
      !data[offset + 3] ||
      Math.abs(data[offset] - r) > tolerance ||
      Math.abs(data[offset + 1] - g) > tolerance ||
      Math.abs(data[offset + 2] - b) > tolerance
    )
      return;
    data[offset + 3] = 0;
    queue[end++] = i;
  }
  visit(start);
  for (let head = 0; head < end; head++) {
    const i = queue[head];
    if (i % width) visit(i - 1);
    if (i % width !== width - 1) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i + width < width * height) visit(i + width);
  }
  return true;
}

/** 在原图坐标上绘制一段连续笔迹，擦除使用透明像素，单击也可留下圆点。 */
export function stroke(
  context: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  color: string,
  width: number,
  erase: boolean,
) {
  context.save();
  context.globalCompositeOperation = erase ? "destination-out" : "source-over";
  context.strokeStyle = color;
  context.lineCap = "round";
  context.lineWidth = width;
  context.beginPath();
  if (from.x === to.x && from.y === to.y) {
    context.fillStyle = color;
    context.arc(to.x, to.y, width / 2, 0, Math.PI * 2);
    context.fill();
  } else {
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
  }
  context.restore();
}

/** 把评论和定位点一并写入副本，气泡在靠边时向图内翻转。 */
export function addComment(
  context: CanvasRenderingContext2D,
  point: Point,
  text: string,
) {
  const { width, height } = context.canvas;
  const unit = Math.max(
    1,
    Math.min(width / 16, height / 10, Math.max(width, height) / 45),
  );
  context.save();
  context.font = "500 " + unit + "px system-ui, sans-serif";
  context.textBaseline = "middle";
  const lines = [""];
  for (const letter of text) {
    const line = lines.at(-1)! + letter;
    if (context.measureText(line).width > Math.min(18 * unit, width - 2 * unit))
      lines.push(letter);
    else lines[lines.length - 1] = line;
  }
  const w =
    Math.max(...lines.map((line) => context.measureText(line).width)) +
    unit * 1.5;
  const h = lines.length * unit * 1.35 + unit * 0.8;
  const x = Math.max(0, Math.min(width - w, point.x - unit));
  const y =
    point.y + unit + h <= height
      ? point.y + unit
      : Math.max(0, point.y - h - unit);
  context.fillStyle = "#334ed8";
  context.beginPath();
  context.roundRect(x, y, w, h, unit * 0.45);
  context.fill();
  context.beginPath();
  context.arc(point.x, point.y, unit * 0.44, 0, 2 * Math.PI);
  context.fill();
  context.strokeStyle = "white";
  context.lineWidth = unit * 0.1;
  context.stroke();
  context.fillStyle = "white";
  lines.forEach((line, i) =>
    context.fillText(line, x + 0.75 * unit, y + (1.075 + 1.35 * i) * unit),
  );
  context.restore();
}
