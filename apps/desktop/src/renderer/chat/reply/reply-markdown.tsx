import { Loading } from "../../shared/loading";
import { Source, ReplyState } from "./reply-state";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useContext,
  useRef,
  useState,
  Children,
  isValidElement,
  type ReactNode,
} from "react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import gfm from "remark-gfm";
import { nextPreview, type Preview } from "../chat-stream";
import { previewMarkdown, standaloneFence } from "./reply-format.mjs";
import { ReplyImage, ReplyLink, embeddedImage } from "./reply-tools";
import { CodeBlock } from "./reply-code";
import { plainTable, ReplyTable } from "./reply-table";
import "./reply.css";

type MathPlugins = typeof import("./reply-math").math;
const notices: Record<string, string> = {
  NOTE: "说明",
  TIP: "提示",
  WARNING: "警告",
  IMPORTANT: "重要",
  CAUTION: "注意",
};

/** 将 GitHub 提示块的首行转成中文标签，保留引用中的富文本与嵌套。 */
function Quote({ children }: { children?: ReactNode }) {
  let kind = "";
  const content = Children.map(children, (child) => {
    if (
      kind ||
      !isValidElement<{ children: ReactNode }>(child) ||
      child.type !== "p"
    )
      return child;
    const body = Children.toArray(child.props.children);
    if (typeof body[0] !== "string") return child;
    const marker = /^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\](?:\r?\n|$)/.exec(
      body[0],
    );
    if (!marker) return child;
    kind = marker[1];
    return (
      <>
        <strong>{notices[kind]}</strong>
        <p>
          {body[0].slice(marker[0].length)}
          {body.slice(1)}
        </p>
      </>
    );
  });
  return <blockquote data-notice={kind || undefined}>{content}</blockquote>;
}

/** 从 Markdown 的源码位置提取表格原文和代码围栏状态，禁用原始 HTML 与网络图片。 */
const components: Components = {
  /** 标出自带勾叉的列表项，供画布省去重复圆点。原文、复制内容和有序编号保持不变。 */
  li: function ListItem({ node, children, ...props }) {
    const first = node?.children[0];
    const start = first?.type === "element" && first.tagName === "p" ? first.children[0] : first;
    const icon = start?.type === "text" && ["✅", "❌", "☑", "✔"].some(symbol => start.value.startsWith(symbol));
    return <li {...props} data-list-icon={icon || undefined}>{children}</li>;
  },
  pre: function Code({ node, children }) {
    const { text, streaming } = useContext(Source);
    const code = node?.children[0];
    if (code?.type !== "element" || code.tagName !== "code")
      return <pre>{children}</pre>;
    const source = text.slice(
      node?.position?.start.offset,
      node?.position?.end.offset,
    );
    const fence = /^(\x60{3,}|~{3,})/.exec(source)?.[1];
    const ready =
      !streaming ||
      !fence ||
      (source.includes("\n") &&
        new RegExp(
          "\\n {0,3}" + fence[0] + "{" + fence.length + ",}[ \\t]*$",
        ).test(source));
    const language = String(code.properties.className ?? "").match(
      /language-([^\s,]+)/,
    )?.[1];
    const value = code.children
      .map((c) => (c.type === "text" ? c.value : ""))
      .join("")
      .replace(/\n$/, "");
    return (
      <CodeBlock
        position={node?.position?.start.offset}
        language={language}
        text={value}
        ready={ready}
      />
    );
  },
  blockquote: Quote,
  img: ({ src, alt }) =>
    src === "streamdown:incomplete-image" ? (
      <span className="reply-placeholder"><Loading>正在接收图片…</Loading></span>
    ) : (
      <ReplyImage key={src} src={src} alt={alt || "图片"} />
    ),
  a: ({ href, children }) => <ReplyLink href={href}>{children}</ReplyLink>,
  table: function Table({ children, node }) {
    const { text } = useContext(Source);
    return (
      <ReplyTable
        position={node?.position?.start.offset}
        source={text.slice(
          node?.position?.start.offset,
          node?.position?.end.offset,
        )}
      >
        {children}
      </ReplyTable>
    );
  },
};

/** 只在存在数学语法时加载插件和字体，公式失败时仍可查看原文。 */
function Parsed({ text }: { text: string }) {
  const needsMath = /\$[^\n$]+\$|\$\$|^(?:\x60{3,}|~{3,})math\b/m.test(text);
  const [plugins, set] = useState<MathPlugins>();
  useEffect(() => {
    if (needsMath && !plugins)
      void import("./reply-math").then((m) => set(m.math)).catch(() => {});
  }, [needsMath, plugins]);
  return (
    <Markdown
      skipHtml
      components={components}
      remarkPlugins={plugins ? [gfm, plugins.remarkMath] : [gfm]}
      rehypePlugins={
        plugins
          ? [
              [
                plugins.rehypeKatex,
                { trust: false, maxSize: 12, maxExpand: 300, strict: "ignore" },
              ],
            ]
          : []
      }
      urlTransform={(url, key, node) => {
        if (
          key === "src" &&
          node.tagName === "img" &&
          (embeddedImage.test(url) || url === "streamdown:incomplete-image")
        )
          return url;
        if (key === "href" && /^[a-z]:[\\/]/i.test(url)) return url;
        return defaultUrlTransform(url);
      }}
    >
      {text}
    </Markdown>
  );
}

/** 简单表格和独立围栏在流式阶段按行复用，其他内容仅修补正在生成的末段。 */
const MarkdownBlock = memo(function MarkdownBlock({
  text,
  streaming,
  tail,
  offset,
}: {
  text: string;
  streaming: boolean;
  tail: boolean;
  offset: number;
}) {
  return (
    <Source.Provider value={{ text, offset, streaming: tail }}>
      <Content text={text} streaming={streaming} tail={tail} />
    </Source.Provider>
  );
});

/** 仅对尾段应用临时补全，表格复制保留原始内容。 */
function Content({
  text,
  streaming,
  tail,
}: {
  text: string;
  streaming: boolean;
  tail: boolean;
}) {
  if (streaming) {
    const code = standaloneFence(text);
    if (code) return <CodeBlock {...code} />;
    const table = plainTable(text);
    if (table) return table;
  }
  if (tail && /^\s*<svg[\s>]/i.test(text) && !/<\/svg>\s*$/i.test(text))
    return <div className="reply-placeholder"><Loading>正在接收图形…</Loading></div>;
  return <Parsed text={tail ? previewMarkdown(text) : text} />;
}

/** 定稿始终按原文整篇解析。缓存仅在本次预览提交后更新，切换会话不共享正文。 */
export const Answer = memo(function Answer({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const svg = /^\s*<svg[\s>]/i.test(text) && /<\/svg>\s*$/i.test(text);
  const source = svg ? "~~~~svg\n" + text + "\n~~~~" : text;
  const last = useRef<Preview | undefined>(undefined);
  const preview = streaming ? nextPreview(source, last.current) : undefined;
  useLayoutEffect(() => {
    last.current = preview;
  }, [preview]);
  const blocks = preview?.blocks ?? [source];
  const [state] = useState(() => new Map<string, boolean | string>());
  let offset = 0;
  return (
    <ReplyState.Provider value={state}>
      <div className="chat-answer">
        {blocks.map((block, i) => {
          const start = offset;
          offset += block.length;
          return (
            <MarkdownBlock
              key={start}
              offset={start}
              text={block}
              streaming={streaming}
              tail={streaming && i === blocks.length - 1}
            />
          );
        })}
      </div>
    </ReplyState.Provider>
  );
});
