import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Images,
  ChevronDown,
  RotateCcw,
  Maximize2,
  Minus,
  Plus,
  ExternalLink,
  Download,
  X,
  GripVertical,
  Copy,
} from "lucide-react";
import type { Size, Point } from "./image-edit";

export type PictureMenu = "图像" | "缩放" | "打开";

/** 将文件信息和缩放档位收入菜单，保留标题栏空白供拖动窗口。 */
export function PictureHeader({
  menu,
  show,
  name,
  size,
  ready,
  busy,
  modified,
  pending,
  zoom,
  scale,
  magnify,
  reset,
  save,
  copy,
  close,
}: {
  menu?: PictureMenu;
  show: (menu?: PictureMenu) => void;
  name: string;
  size?: Size;
  ready: boolean;
  busy: boolean;
  modified: boolean;
  pending: boolean;
  zoom?: number;
  scale: number;
  magnify: (value?: number) => void;
  reset: () => void;
  save: (open?: boolean) => void;
  copy: () => void;
  close: () => void;
}) {
  /** 同一时间只打开一个菜单。 */
  function toggle(next: PictureMenu) {
    show(next === menu ? undefined : next);
  }
  const blocked = !ready || pending;
  return (
    <div
      className="picture-header"
      data-mac={navigator.platform.includes("Mac")}
    >
      <div className="picture-pill picture-menu">
        <button aria-expanded={menu === "图像"} onClick={() => toggle("图像")}>
          <Images size={16} />
          图像
          <ChevronDown size={12} />
        </button>
        {menu === "图像" && (
          <div className="picture-dropdown">
            <strong>{name}</strong>
            {size && (
              <span>
                输出尺寸　{size.width} × {size.height} px
              </span>
            )}
            <button disabled={!modified || blocked} onClick={reset}>
              <RotateCcw size={15} />
              恢复原图
            </button>
            <button disabled={blocked} onClick={copy}>
              <Copy size={15} />
              复制图像
            </button>
          </div>
        )}
      </div>
      <div className="picture-pill picture-menu">
        <button
          aria-expanded={menu === "缩放"}
          disabled={!ready}
          onClick={() => toggle("缩放")}
        >
          {zoom === undefined ? "适应窗口" : Math.round(zoom * 100) + "%"}
          <ChevronDown size={12} />
        </button>
        {menu === "缩放" && (
          <div className="picture-dropdown">
            <button onClick={() => magnify()}>
              <Maximize2 size={15} />
              适应窗口
            </button>
            <button onClick={() => magnify(scale * 1.25)}>
              <Plus size={15} />
              放大图片
            </button>
            <button onClick={() => magnify(scale / 1.25)}>
              <Minus size={15} />
              缩小图片
            </button>
            {[0.5, 1, 1.5, 2, 4].map((n) => (
              <button key={n} onClick={() => magnify(n)}>
                {n * 100}%{n === 1 ? " · 实际大小" : ""}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="picture-pill picture-menu picture-open">
        <button
          title="另存 PNG 并用默认应用打开"
          disabled={blocked}
          onClick={() => save(true)}
        >
          <ExternalLink size={15} />
          打开
        </button>
        <button
          aria-label="打开选项"
          disabled={blocked}
          aria-expanded={menu === "打开"}
          onClick={() => toggle("打开")}
        >
          <ChevronDown size={13} />
        </button>
        {menu === "打开" && (
          <div className="picture-dropdown">
            <button onClick={() => save(true)}>
              <ExternalLink size={15} />
              另存并用默认应用打开
            </button>
            <button onClick={() => save()}>
              <Download size={15} />
              下载 PNG
            </button>
            <button onClick={copy}>
              <Copy size={15} />
              复制图像
            </button>
          </div>
        )}
      </div>
      <button
        className="picture-pill"
        aria-label="关闭"
        disabled={busy}
        onClick={close}
      >
        <X size={17} />
      </button>
    </div>
  );
}

/** 手柄移动工具条，缩放窗口后回到停靠位置，避免工具被留在窗口外。 */
export function PictureTools({ children }: { children: ReactNode }) {
  const bar = useRef<HTMLDivElement>(null);
  const start = useRef<Point | undefined>(undefined);
  const [offset, place] = useState({ x: 0, y: 0 });
  /** 双击或键盘激活手柄可还原位置。 */
  function reset() {
    place({ x: 0, y: 0 });
  }
  useLayoutEffect(() => {
    window.addEventListener("resize", reset);
    return () => window.removeEventListener("resize", reset);
  }, []);
  return (
    <div
      className="picture-pill picture-tools"
      ref={bar}
      style={{ transform: "translate(" + offset.x + "px," + offset.y + "px)" }}
    >
      <button
        className="picture-grip"
        aria-label="移动工具栏"
        title="拖动工具栏，双击复位"
        onDoubleClick={reset}
        onClick={(e) => {
          if (e.detail === 0) reset();
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = { x: e.clientX - offset.x, y: e.clientY - offset.y };
        }}
        onPointerMove={(e) => {
          if (!start.current || !e.currentTarget.hasPointerCapture(e.pointerId))
            return;
          const box = bar.current!.getBoundingClientRect();
          const x = e.clientX - start.current.x,
            y = e.clientY - start.current.y;
          place({
            x: Math.max(
              offset.x - box.left + 8,
              Math.min(x, offset.x + innerWidth - box.right - 8),
            ),
            y: Math.max(
              offset.y - box.top + 56,
              Math.min(y, offset.y + innerHeight - box.bottom - 8),
            ),
          });
        }}
        onLostPointerCapture={() => {
          start.current = undefined;
        }}
      >
        <GripVertical size={15} />
      </button>
      {children}
    </div>
  );
}
