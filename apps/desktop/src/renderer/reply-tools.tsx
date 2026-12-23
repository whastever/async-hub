import { useEffect, useState, useRef, type ReactNode } from "react";
import {
  Copy,
  Check,
  ExternalLink,
  FolderSearch,
  Download,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from "lucide-react";
import { Icon, Sheet } from "./components";
import type { Repository } from "../../../../packages/protocol/src";
/** 只在用户点击时写入剪贴板。失败时提示手动复制，不在错误消息中拼接原文。 */
export function CopyButton({
  text,
  label = "复制消息",
}: {
  text: string;
  label?: string;
}) {
  const [state, set] = useState("");
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => set(""), 1800);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <Icon
      i={state === "已复制" ? Check : Copy}
      label={state || label}
      size={14}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          set("已复制");
        } catch {
          set("请手动复制");
        }
      }}
    >
      {state === "请手动复制" && <span role="alert">{state}</span>}
    </Icon>
  );
}

// 允许随消息到达的图片数据，绝不自动读取模型指定的网络或本地路径。
export const embeddedImage =
  /^data:image\/(?:svg\+xml|png|jpeg|gif|webp|avif)(?:;(?:charset=utf-8|utf8))?(?:;base64)?,/i;

/** SVG 始终通过浏览器的图片解码器展示，不注入页面或在独立文档中执行。 */
export function ReplyImage({ src, alt }: { src?: string; alt: string }) {
  const [broken, fail] = useState(false);
  const [preview, open] = useState(false);
  const [zoom, scale] = useState(1);
  const image = useRef<HTMLImageElement>(null);
  if (!src || !embeddedImage.test(src) || broken) {
    return (
      <span className="chat-image-note">
        {alt} · {broken ? "图片数据无法解析" : "未提供内嵌图片"}
        {src && /^https?:\/\//i.test(src) && (
          <CopyButton text={src} label="复制图片链接" />
        )}
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        className="chat-reply-image"
        aria-label={"放大查看 " + alt}
        onClick={() => {
          scale(1);
          open(true);
        }}
      >
        <img
          src={src}
          alt={alt}
          onLoad={(e) => (e.currentTarget.dataset.loaded = "true")}
          onError={() => fail(true)}
        />
      </button>
      {preview && (
        <Sheet title={alt} center wide close={() => open(false)}>
          <div className="reply-bar">
            <Icon
              i={ZoomOut}
              label="缩小图片"
              disabled={zoom <= 0.5}
              onClick={() => scale(zoom - 0.25)}
            />
            <button type="button" onClick={() => scale(1)}>
              {zoom * 100}%
            </button>
            <Icon
              i={ZoomIn}
              label="放大图片"
              disabled={zoom >= 4}
              onClick={() => scale(zoom + 0.25)}
            />
            <Action
              icon={Download}
              label="下载 PNG"
              run={() => savePicture(image.current!)}
            />
          </div>
          <div className="reply-zoom">
            <img
              ref={image}
              className="chat-image-large"
              style={{ width: zoom * 100 + "%", maxHeight: zoom * 65 + "vh" }}
              alt={alt}
              src={src}
            />
          </div>
        </Sheet>
      )}
    </>
  );
}

/** 以画布快照导出，限制最大像素边长，避免超大内嵌图耗尽内存。 */
async function savePicture(image: HTMLImageElement) {
  const canvas = document.createElement("canvas");
  const { naturalWidth: w, naturalHeight: h } = image;
  if (!w || !h) throw Error("图片尚未就绪");
  const ratio = Math.min(
    4096 / Math.max(w, h),
    image.src.startsWith("data:image/svg") ? 2 : 1,
  );
  canvas.width = Math.max(1, Math.round(w * ratio));
  canvas.height = Math.max(1, Math.round(h * ratio));
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return window.hub.call({
    op: "replySave",
    format: "png",
    content: canvas.toDataURL("image/png").split(",")[1],
  });
}

/** 统一反馈另存、复制与打开操作，错误提示不拼接模型提供的正文或地址。 */
export function Action({
  icon,
  label,
  run,
}: {
  icon: LucideIcon;
  label: string;
  run: () => Promise<unknown>;
}) {
  const [status, set] = useState("");
  const [busy, wait] = useState(false);
  useEffect(() => {
    if (!status) return;
    const id = setTimeout(() => set(""), 3000);
    return () => clearTimeout(id);
  }, [status]);
  return (
    <span className="reply-action">
      <Icon
        type="button"
        disabled={busy}
        i={status === "已完成" ? Check : icon}
        size={15}
        label={label}
        onClick={async () => {
          wait(true);
          try {
            const result = await run();
            set(result === false ? "" : "已完成");
          } catch (e) {
            set(
              e instanceof Error && !(e instanceof DOMException)
                ? e.message
                : "操作失败，请重试",
            );
          } finally {
            wait(false);
          }
        }}
      />
      {status && status !== "已完成" && <span role="alert">{status}</span>}
    </span>
  );
}

/** 仅响应显式点击。相对路径由用户选择所属仓库，主进程另行核对真实路径。 */
export function ReplyLink({
  href,
  children,
}: {
  href?: string;
  children?: ReactNode;
}) {
  const [repos, select] = useState<Repository[]>();
  if (!href) return <>{children}</>;
  const web = /^https?:\/\//i.test(href);
  const local =
    !/^(?:#|\/\/|[a-z][a-z\d+.-]*:)/i.test(href) || /^[a-z]:[\\/]/i.test(href);
  const file = href
    .replace(/#L\d+(?:-L?\d+)?$/i, "")
    .replace(/:\d+(?::\d+)?$/, "");
  return (
    <span className="chat-url" title={href}>
      {children}
      {web && (
        <Action
          icon={ExternalLink}
          label="在浏览器打开"
          run={() => window.hub.call({ op: "replyBrowse", url: href })}
        />
      )}
      {local && (
        <Action
          icon={FolderSearch}
          label="定位文件"
          run={async () => {
            select((await window.hub.call({ op: "workIndex" })).repos);
            return false;
          }}
        />
      )}
      <CopyButton text={href} label="复制链接" />
      {repos && (
        <Sheet center title="在仓库中定位文件" close={() => select(undefined)}>
          <p className="reply-path">{file}</p>
          {!repos.length && <p>请先在工作区添加本地仓库。</p>}
          {repos.map((repo) => (
            <div key={repo.id} className="reply-path">
              <Action
                icon={FolderSearch}
                label={"在 " + repo.name + " 中定位"}
                run={async () => {
                  await window.hub.call({
                    op: "replyReveal",
                    repo: repo.id,
                    file: decodeURIComponent(file),
                  });
                  select(undefined);
                }}
              />
              {repo.path}
            </div>
          ))}
        </Sheet>
      )}
    </span>
  );
}
