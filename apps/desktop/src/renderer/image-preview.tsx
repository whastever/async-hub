import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Download,
  Eraser,
  ExternalLink,
  Images,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Minus,
  PenLine,
  Plus,
  Redo2,
  ScanLine,
  Undo2,
  Unlock,
  X,
  ArrowUp,
  RotateCcw,
  Blend,
} from "lucide-react";
import type { ChatFile } from "../../../../packages/protocol/src";
import { Sheet } from "./components";
import {
  addComment,
  clearBackground,
  imageLimit,
  rasterSize,
  stroke,
  type Point,
  type Size,
} from "./image-edit";
import "./image-preview.css";

// 只在当前可编辑的普通对话内提供回填入口，归档和其他只读页面也能独立预览。
export const ImageDraft = createContext<
  | {
      files: ChatFile[];
      apply: (image: ChatFile, note: string, original?: ChatFile) => void;
    }
  | undefined
>(undefined);

const tools = [
  ["标注", PenLine],
  ["添加评论", MessageSquarePlus],
  ["移除背景", Blend],
  ["擦除", Eraser],
  ["调整大小", ScanLine],
] as const;
type Tool = (typeof tools)[number][0];
type Props = {
  src: string;
  name: string;
  close: () => void;
  file?: ChatFile;
  choose?: (file: ChatFile) => void;
  error?: string;
};
type Frame = HTMLCanvasElement | undefined;

/** 输入像素尺寸，默认保持宽高比，在提交前复核两个边长。 */
function ResizeControls({
  size,
  apply,
}: {
  size: Size;
  apply: (value: Size) => void;
}) {
  const [locked, lock] = useState(true);
  const [value, change] = useState(size);
  /** 按当前画面的比例联动另一边，允许清空后重新输入。 */
  function field(axis: keyof Size) {
    const other = axis === "width" ? "height" : "width";
    return (
      <input
        type="number"
        aria-label={axis === "width" ? "图片宽度" : "图片高度"}
        min={1}
        max={imageLimit}
        value={value[axis] || ""}
        onChange={(e) => {
          const length = Number(e.target.value);
          change({
            ...value,
            [axis]: length,
            [other]: locked
              ? Math.max(1, Math.round((length * size[other]) / size[axis]))
              : value[other],
          });
        }}
      />
    );
  }
  const Icon = locked ? Lock : Unlock;
  return (
    <>
      {field("width")}
      <button
        aria-label="锁定宽高比"
        aria-pressed={locked}
        onClick={() => {
          lock(!locked);
          if (!locked) change(size);
        }}
      >
        <Icon size={15} />
      </button>
      {field("height")} px
      <button
        className="picture-primary"
        disabled={
          ![value.width, value.height].every(
            (n) => Number.isInteger(n) && n >= 1 && n <= imageLimit,
          )
        }
        onClick={() => apply(value)}
      >
        应用尺寸
      </button>
    </>
  );
}

/** 用原生模态层承接键盘焦点，隔离消息排版、滚动区域和草稿表单。 */
export function ImagePreview({ src, name, close, file, choose, error }: Props) {
  const draft = useContext(ImageDraft);
  const original = file && draft?.files.includes(file) ? file : undefined;
  const modal = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [source, loaded] = useState<Size>();
  const [failed, fail] = useState(false);
  const [space, measure] = useState({ width: 1, height: 1 });
  const [zoom, setZoom] = useState<number>();
  const [tool, select] = useState<Tool>();
  const [menu, show] = useState<"图像" | "缩放">();
  const [brush, setBrush] = useState(6);
  const [eraser, setEraser] = useState(32);
  const [color, paint] = useState("#ed4141");
  const [tolerance, adjust] = useState(36);
  const [pin, place] = useState<Point>();
  const [comment, write] = useState("");
  const [note, describe] = useState("");
  const [message, report] = useState("");
  const [busy, wait] = useState(false);
  const [discard, confirm] = useState(false);
  // 空帧代表原图，浏览时保留动画，首次编辑或导出时才栅格化。
  const [history, record] = useState<Frame[]>([undefined]);
  const [index, seek] = useState(0);
  const frame = history[index];
  const [saved, markSaved] = useState<Frame>();
  const size = frame ?? source ?? { width: 1, height: 1 };
  const fit = Math.min(space.width / size.width, space.height / size.height);
  const scale = zoom ?? fit;
  const gesture = useRef<{
    id: number;
    start: Point;
    canvas?: HTMLCanvasElement;
  }>(undefined);
  useLayoutEffect(() => {
    const dialog = modal.current!,
      area = viewport.current!;
    dialog.showModal();
    const observer = new ResizeObserver(() =>
      measure({ width: area.clientWidth, height: area.clientHeight }),
    );
    observer.observe(area);
    return () => {
      observer.disconnect();
      dialog.close();
    };
  }, []);
  useLayoutEffect(() => {
    surface.current!.replaceChildren(...(frame ? [frame] : []));
    image.current!.hidden = !!frame;
  }, [frame]);
  useLayoutEffect(() => {
    const area = viewport.current!;
    area.scrollLeft = (area.scrollWidth - area.clientWidth) / 2;
    area.scrollTop = (area.scrollHeight - area.clientHeight) / 2;
  }, [zoom, size.width, size.height]);

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => report(""), 3500);
    return () => clearTimeout(timer);
  }, [message]);

  /** 新操作绘制到独立画布，撤销时不需要读取或重新编码外部文件。 */
  function copy(target: Size = size) {
    const canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const context = canvas.getContext("2d")!;
    context.imageSmoothingQuality = "high";
    context.drawImage(
      frame ?? image.current!,
      0,
      0,
      target.width,
      target.height,
    );
    return canvas;
  }

  /** 一次笔划只保存一帧，按像素总量和帧数限制撤销内存，始终可回到原图。 */
  function commit(canvas: HTMLCanvasElement) {
    const next = [...history.slice(0, index + 1), canvas];
    let pixels = 0;
    for (let i = next.length - 1; i > 0; i--) {
      const item = next[i]!;
      pixels += item.width * item.height;
      if (pixels > 32 * 1024 * 1024 || next.length - i > 30) {
        next.splice(1, i);
        break;
      }
    }
    record(next);
    seek(next.length - 1);
    report("");
    place(undefined);
  }

  /** 回到查看模式时清理工具的临时选区。 */
  function switchTool(next?: Tool) {
    select(next);
    place(undefined);
    report("");
  }

  /** 将指针换算到原始画布坐标，避免缩放、滚动和高分屏导致笔迹偏移。 */
  function point(e: PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(
        0,
        Math.min(
          size.width - 0.01,
          ((e.clientX - rect.left) * size.width) / rect.width,
        ),
      ),
      y: Math.max(
        0,
        Math.min(
          size.height - 0.01,
          ((e.clientY - rect.top) * size.height) / rect.height,
        ),
      ),
    };
  }

  /** 点选评论位置或背景色，其余模式开始拖动图片或绘制。 */
  function begin(e: PointerEvent<HTMLDivElement>) {
    if (!source || busy || menu || gesture.current || e.button !== 0) return;
    e.preventDefault();
    const start = point(e);
    if (tool === "添加评论") {
      place(start);
      modal.current
        ?.querySelector<HTMLInputElement>('[aria-label="评论内容"]')
        ?.focus();
      return;
    }
    if (tool === "移除背景") {
      const canvas = copy(),
        ctx = canvas.getContext("2d")!;
      const pixels = ctx.getImageData(0, 0, size.width, size.height);
      if (!clearBackground(pixels, start, tolerance))
        return report("请点选有颜色的背景区域");
      ctx.putImageData(pixels, 0, 0);
      commit(canvas);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    const area = viewport.current!;
    if (tool === "标注" || tool === "擦除") {
      const canvas = copy();
      image.current!.hidden = true;
      surface.current!.replaceChildren(canvas);
      gesture.current = { id: e.pointerId, start, canvas };
      move(e);
    } else {
      gesture.current = {
        id: e.pointerId,
        start: {
          x: e.clientX + area.scrollLeft,
          y: e.clientY + area.scrollTop,
        },
      };
    }
  }

  /** 拖动时直接更新活动笔迹，不为每个移动事件创建快照。 */
  function move(e: PointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (!active || active.id !== e.pointerId) return;
    if (active.canvas) {
      const to = point(e);
      stroke(
        active.canvas.getContext("2d")!,
        active.start,
        to,
        color,
        tool === "擦除" ? eraser : brush,
        tool === "擦除",
      );
      active.start = to;
    } else {
      viewport.current!.scrollTo(
        active.start.x - e.clientX,
        active.start.y - e.clientY,
      );
    }
  }

  /** 捕获结束时提交当前笔划，指针离开图像也不会丢失释放事件。 */
  function finish(e: PointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (active?.id !== e.pointerId) return;
    gesture.current = undefined;
    if (active.canvas) commit(active.canvas);
  }

  /** 切换历史版本时清理定位点和上一步的反馈。 */
  function restore(position: number) {
    if (busy || gesture.current) return;
    place(undefined);
    report("");
    seek(Math.max(0, Math.min(history.length - 1, position)));
  }

  /** 在当前画面固定文字，导出、引用和加入草稿使用完全相同的结果。 */
  function annotate() {
    if (!pin || !comment.trim()) return;
    const canvas = copy();
    addComment(canvas.getContext("2d")!, pin, comment.trim());
    commit(canvas);
    write("");
  }

  /** 仅编码图像内容，视口缩放和透明区域的棋盘底纹不会写入 PNG。 */
  function png() {
    return (frame ?? copy()).toDataURL("image/png").split(",")[1];
  }

  /** 仅把重新编码的 PNG 交给原生保存框，取消时不标为已保存。 */
  async function save(open = false) {
    wait(true);
    report("");
    try {
      const content = png();
      if (content.length > 16 * 1024 * 1024)
        throw Error("图片过大，请调整大小后重试");
      if (
        await window.hub.call({
          op: "replySave",
          format: "png",
          content,
          ...(open ? { open: true } : {}),
        })
      ) {
        markSaved(frame);
        report(open ? "已保存并打开" : "已保存 PNG");
      }
    } catch (e) {
      report((e as Error).message);
    } finally {
      wait(false);
    }
  }

  /** 原样引用不转码，编辑后只交回新的 PNG 副本，不在预览内直接发送。 */
  function apply() {
    try {
      const item: ChatFile =
        file && !frame
          ? file
          : {
              name: file
                ? file.name.replace(/\.[^.]+$/, "").slice(0, 240) + "-编辑.png"
                : "Orbit-图片.png",
              type: "image/png",
              data: png(),
            };
      if (choose) return choose(item);
      draft!.apply(item, note.trim(), original);
      close();
    } catch (e) {
      report((e as Error).message);
    }
  }

  /** 仅在存在未保存的内容时拦截关闭，防止误触丢失编辑。 */
  function requestClose() {
    if (busy) return;
    if ((frame && frame !== saved) || note.trim() || comment.trim())
      confirm(true);
    else close();
  }

  /** 缩放按原像素百分比显示，适应窗口时始终跟随视口大小。 */
  function magnify(value?: number) {
    setZoom(
      value === undefined
        ? undefined
        : Math.min(Math.max(8, fit * 4), Math.max(Math.min(0.1, fit), value)),
    );
    show(undefined);
  }

  const ready = !!source && !busy;
  const pending = !!comment.trim();
  const width = tool === "擦除" ? eraser : brush;
  const zoomLabel =
    zoom === undefined ? "适应窗口" : Math.round(zoom * 100) + "%";
  return createPortal(
    <dialog
      ref={modal}
      className="picture-view"
      aria-label={"图像预览 " + name}
      onPointerDown={(e) => {
        if (!(e.target as Element).closest(".picture-menu,.picture-area"))
          show(undefined);
      }}
      onClick={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.stopPropagation();
        e.preventDefault();
        if (menu) show(undefined);
        else requestClose();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (
          e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement ||
          !ready ||
          gesture.current
        )
          return;
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
          e.preventDefault();
          restore(index + (e.shiftKey ? 1 : -1));
        }
        if (e.key === "+" || e.key === "=") magnify(scale * 1.25);
        if (e.key === "-") magnify(scale / 1.25);
        if (e.key === "0") magnify();
      }}
    >
      <div
        className="picture-header"
        data-mac={navigator.platform.includes("Mac")}
      >
        <div className="picture-pill picture-menu">
          <button
            aria-expanded={menu === "图像"}
            onClick={() => show(menu === "图像" ? undefined : "图像")}
          >
            <Images size={16} />
            图像
            <ChevronDown size={13} />
          </button>
          {menu === "图像" && (
            <div className="picture-dropdown">
              <strong>{name}</strong>
              {source && (
                <span>
                  输出尺寸　{size.width} × {size.height} px
                </span>
              )}
              <button
                disabled={!frame || busy || pending}
                onClick={() => {
                  restore(0);
                  switchTool();
                  show(undefined);
                  magnify();
                }}
              >
                <RotateCcw size={15} />
                恢复原图
              </button>
            </div>
          )}
        </div>
        <div className="picture-heading">
          {name}
          {source && (
            <span>
              {size.width} × {size.height}
            </span>
          )}
        </div>
        <div className="picture-pill picture-menu">
          <button
            aria-label="缩小图片"
            disabled={!ready}
            onClick={() => magnify(scale / 1.25)}
          >
            <Minus size={15} />
          </button>
          <button
            aria-expanded={menu === "缩放"}
            disabled={!ready}
            onClick={() => show(menu === "缩放" ? undefined : "缩放")}
          >
            {zoomLabel}
            <ChevronDown size={13} />
          </button>
          <button
            aria-label="放大图片"
            disabled={!ready}
            onClick={() => magnify(scale * 1.25)}
          >
            <Plus size={15} />
          </button>
          {menu === "缩放" && (
            <div className="picture-dropdown">
              <button onClick={() => magnify()}>
                <Maximize2 size={15} />
                适应窗口
              </button>
              {[0.5, 1, 1.5, 2, 4].map((n) => (
                <button key={n} onClick={() => magnify(n)}>
                  {n * 100}%{n === 1 ? " · 实际大小" : ""}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="picture-pill">
          <button
            title="另存 PNG 并用默认应用打开"
            disabled={!ready || pending}
            onClick={() => void save(true)}
          >
            <ExternalLink size={15} />
            打开
          </button>
          <button
            aria-label="下载 PNG"
            title="下载 PNG"
            disabled={!ready || pending}
            onClick={() => void save()}
          >
            <Download size={16} />
          </button>
        </div>
        <button
          className="picture-pill"
          aria-label="关闭"
          disabled={busy}
          onClick={requestClose}
        >
          <X size={17} />
        </button>
      </div>
      <div
        ref={viewport}
        className="picture-area"
        onClick={(e) => {
          if (menu) show(undefined);
          else if (e.target === e.currentTarget) requestClose();
        }}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey)
            magnify(scale * Math.exp(-e.deltaY / 300));
        }}
      >
        <div
          className="chat-image-large"
          data-tool={tool}
          data-pan={scale > fit}
          style={{
            width: size.width * scale,
            height: size.height * scale,
            visibility: source ? "visible" : "hidden",
          }}
          onPointerDown={begin}
          onPointerMove={move}
          onLostPointerCapture={finish}
          onDoubleClick={() => {
            if (!tool)
              magnify(zoom === undefined ? Math.max(1, fit * 2) : undefined);
          }}
        >
          <img
            ref={image}
            draggable={false}
            alt={name}
            src={src}
            onError={() => fail(true)}
            onLoad={(e) =>
              loaded(
                rasterSize(
                  e.currentTarget.naturalWidth,
                  e.currentTarget.naturalHeight,
                  /^data:image\/svg/i.test(src),
                ),
              )
            }
          />
          <div ref={surface} />
          {pin && (
            <i
              style={{
                left: (pin.x / size.width) * 100 + "%",
                top: (pin.y / size.height) * 100 + "%",
              }}
            />
          )}
        </div>
      </div>
      {failed && <p role="alert">图片数据无法解析</p>}
      {(message || error) && (
        <div className="picture-status" role="status">
          {message || error}
        </div>
      )}
      {source && (
        <div className="picture-footer" inert={busy}>
          {tool && (
            <div className="picture-pill picture-options">
              {(tool === "标注" || tool === "擦除") && (
                <>
                  {tool === "标注" && (
                    <input
                      aria-label="标注颜色"
                      type="color"
                      value={color}
                      onChange={(e) => paint(e.target.value)}
                    />
                  )}
                  {tool === "擦除" ? "橡皮" : "画笔"}
                  <input
                    aria-label="笔刷大小"
                    type="range"
                    min="1"
                    max={tool === "擦除" ? 200 : 48}
                    value={width}
                    onChange={(e) =>
                      (tool === "擦除" ? setEraser : setBrush)(
                        Number(e.target.value),
                      )
                    }
                  />
                  {width} px
                </>
              )}
              {tool === "添加评论" && (
                <>
                  {pin ? "已选位置" : "点击图像选择位置"}
                  <input
                    aria-label="评论内容"
                    placeholder="输入评论"
                    value={comment}
                    maxLength={60}
                    onChange={(e) => write(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing)
                        annotate();
                    }}
                  />
                  <button disabled={!pin || !pending} onClick={annotate}>
                    添加
                  </button>
                </>
              )}
              {tool === "移除背景" && (
                <>
                  点击背景，移除相连的相近颜色
                  <label>
                    容差{" "}
                    <input
                      aria-label="背景容差"
                      type="range"
                      min="0"
                      max="128"
                      value={tolerance}
                      onChange={(e) => adjust(Number(e.target.value))}
                    />
                    {tolerance}
                  </label>
                </>
              )}
              {tool === "调整大小" && (
                <ResizeControls
                  key={size.width + "-" + size.height}
                  size={size}
                  apply={(value) => {
                    commit(copy(value));
                    magnify();
                    switchTool();
                  }}
                />
              )}
              <button
                aria-label="退出工具"
                onClick={() => {
                  switchTool();
                  write("");
                }}
              >
                <X size={15} />
              </button>
            </div>
          )}
          <div className="picture-pill picture-tools">
            {tools.map(([label, Icon]) => (
              <button
                key={label}
                aria-pressed={tool === label}
                disabled={busy || pending}
                onClick={() => switchTool(tool === label ? undefined : label)}
              >
                <Icon size={16} />
                {label}
              </button>
            ))}
            <span />
            <button
              aria-label="撤销"
              title="撤销"
              disabled={!index || busy}
              onClick={() => restore(index - 1)}
            >
              <Undo2 size={16} />
            </button>
            <button
              aria-label="重做"
              title="重做"
              disabled={index === history.length - 1 || busy}
              onClick={() => restore(index + 1)}
            >
              <Redo2 size={16} />
            </button>
          </div>
          {choose ? (
            <button
              className="picture-primary"
              disabled={!ready || pending}
              onClick={apply}
            >
              <Check size={15} />
              加入引用
            </button>
          ) : (
            draft && (
              <div className="picture-pill picture-draft">
                <textarea
                  rows={1}
                  aria-label="图片说明"
                  placeholder="和 Orbit 一起工作"
                  value={note}
                  onChange={(e) => describe(e.target.value)}
                />
                <button
                  className="picture-primary"
                  disabled={
                    !ready || pending || !!(original && !frame && !note.trim())
                  }
                  onClick={apply}
                >
                  {original ? "更新草稿" : "加入草稿"}
                  <ArrowUp size={15} />
                </button>
              </div>
            )
          )}
        </div>
      )}
      {discard && (
        <Sheet
          center
          title="放弃未保存的编辑？"
          close={() => confirm(false)}
          foot={
            <>
              <button className="btn" onClick={() => confirm(false)}>
                继续编辑
              </button>
              <button className="btn primary" onClick={close}>
                放弃更改
              </button>
            </>
          }
        >
          <p>关闭后，未保存的编辑和说明将丢失。</p>
        </Sheet>
      )}
    </dialog>,
    document.body,
  );
}
