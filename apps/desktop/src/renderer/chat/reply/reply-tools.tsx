import {SourceLauncher} from "../../development/source-browser";
import { externalModifier } from "../../app/desktop-commands";
import { DesktopPrefs } from "../../settings/desktop-preferences";
import { useContext, useEffect, useState, type ReactNode } from "react";
import {
  Copy,
  Check,
  ExternalLink,
  FolderSearch,
  type LucideIcon,
} from "lucide-react";
import { ImagePreview } from "../images/image-preview";
import { Icon, Sheet } from "../../shared/components";
import type { Repository } from "@orbit/protocol";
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
export function ReplyImage({ src, alt, showCompletion }: { src?: string; alt: string; showCompletion?: boolean }) {
  const [broken, fail] = useState(false);
  const [preview, open] = useState(false);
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
        onClick={() => open(true)}
      >
        <img
          src={src}
          alt={alt}
          onLoad={(e) => (e.currentTarget.dataset.loaded = "true")}
          onError={() => fail(true)}
        />
        {showCompletion && <span className="chat-image-complete">已生成 · 100%</span>}
      </button>
      {preview && <ImagePreview src={src} name={alt} close={() => open(false)} />}
    </>
  );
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
  const [preview,view]=useState<string>();
  const [repos, select] = useState<Repository[]>();
  const {browserMode, appliedPreferences} = useContext(DesktopPrefs);
  const copy = browserMode === "copy";
  const [failure,report]=useState("");
  if (!href) return <>{children}</>;
  const web = /^https?:\/\//i.test(href);
  const local =
    !/^(?:#|\/\/|[a-z][a-z\d+.-]*:)/i.test(href) || /^[a-z]:[\\/]/i.test(href);
  const file = href
    .replace(/#L\d+(?:-L?\d+)?$/i, "")
    .replace(/:\d+(?::\d+)?$/, "");
  return (
    <span className="chat-url" title={href} onClickCapture={e=>{
      if(!web||e.button!==0||!externalModifier(e,appliedPreferences?.externalClick))return;
      e.preventDefault();e.stopPropagation();report("");
      void window.hub.call({op:"replyBrowse",url:href,external:true}).catch(()=>report("无法打开链接，请核对网址和权限。"));
    }}>
      {failure&&<span role="alert">{failure}</span>}
      {children}
      {web && (
        <Action
          icon={copy ? Copy : ExternalLink}
          label={copy ? "复制网页地址" : "在浏览器打开"}
          run={() => window.hub.call({ op: "replyBrowse", url: href })}
        />
      )}
      {local&&<SourceLauncher compact file={file} line={Number(href.match(/(?:#L|:)(\d+)(?::\d+|-L?\d+)?$/i)?.[1]??1)}/>}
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
      {preview!==undefined&&<Sheet center title="文本预览" close={()=>view(undefined)}><pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{preview}</pre></Sheet>}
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
              <Action icon={ExternalLink} label={"用"+(appliedPreferences?.openFile??"系统默认应用")+"打开 "+repo.name+" 的文件"}
                run={async()=>{
                  const opened=await window.hub.call({op:"replyOpen",repo:repo.id,file:decodeURIComponent(file)});
                  select(undefined);
                  view(opened.text);
                }}/>
              {repo.path}
            </div>
          ))}
        </Sheet>
      )}
    </span>
  );
}
