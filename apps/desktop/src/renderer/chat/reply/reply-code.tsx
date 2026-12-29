import { Loading } from "../../shared/loading";
import { useBlockState } from "./reply-state";
import { memo, useState, useMemo, type ReactNode } from "react";
import { ChevronDown, ChevronUp, WrapText, Download } from "lucide-react";
import { Icon } from "../../shared/components";
import { Action, CopyButton, ReplyImage } from "./reply-tools";
import { useRendering } from "./reply-worker";
/** 高亮常见代码标记。只生成 React 文本节点，未知语言保持原文。 */
function codeTokens(text: string, language?: string) {
  if (
    !language ||
    !/^(?:js|jsx|ts|tsx|javascript|typescript|json|py|python|bash|sh|shell|zsh|sql|java|go|rust|css)$/i.test(
      language,
    )
  )
    return text;
  const tokens =
    /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`\n]*`|\/\/[^\n]*|#[^\n]*|-- [^\n]*|\b(?:const|let|var|function|class|import|export|from|as|return|if|else|for|while|in|of|async|await|new|throw|try|catch|def|fn|func|public|static|void|select|where|order|by|insert|into|update|and|or|node|npm|pnpm|echo|cd|true|false|null|none|\d+(?:\.\d+)?)\b)/gi;
  return text.split(tokens).map((part, i) => {
    if (!(i % 2)) return part;
    const kind = /^(?:#|\/\/|-- )/.test(part)
      ? "comment"
      : /^["'`]/.test(part)
        ? "string"
        : "keyword";
    return (
      <span className={"chat-token-" + kind} key={i}>
        {part}
      </span>
    );
  });
}

/** 只在完整 SVG 到达后提供预览，避免流式片段反复触发解码错误。 */
function svgSource(text: string) {
  const source = text.trim();
  if (
    !/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(source) ||
    !/<\/svg>$/i.test(source)
  )
    return;
  const normalized = source.replace(
    /<svg(?=[\s>])([^>]*)>/i,
    (tag: string, attrs: string) =>
      /\sxmlns\s*=/.test(attrs)
        ? tag
        : '<svg xmlns="http://www.w3.org/2000/svg"' + attrs + ">",
  );
  return (
    "data:image/svg+xml;charset=utf-8," +
    encodeURIComponent(normalized.replace(/[\uD800-\uDFFF]/gu, "�"))
  );
}

const aliases: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  sh: "shellscript",
  shell: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  yml: "yaml",
  svg: "xml",
};
const supported = new Set([
  "typescript",
  "javascript",
  "tsx",
  "jsx",
  "python",
  "shellscript",
  "java",
  "go",
  "rust",
  "sql",
  "json",
  "css",
  "html",
  "xml",
  "yaml",
  "mermaid",
]);

/** 复用已完成行的轻量高亮。Diff 的行首符号同时保留，用于非彩色阅读。 */
const Line = memo(function Line({
  line,
  lang,
}: {
  line: string;
  lang: string;
}) {
  if (lang === "diff" || lang === "patch") {
    const kind = /^(@@|--- |\+\+\+ |diff )/.test(line)
      ? "header"
      : line[0] === "+"
        ? "add"
        : line[0] === "-"
          ? "remove"
          : "";
    const change = kind === "add" || kind === "remove";
    return (
      <span className={"reply-diff " + kind}>
        {change ? (
          <>
            <span className="diff-prefix">{line[0]}</span>
            {line.slice(1)}
          </>
        ) : (
          line
        )}
      </span>
    );
  }
  return <>{codeTokens(line, lang)}</>;
});

/** 折叠 JSON 子树时不创建内部节点，过深的嵌套回退为文本。 */
function JsonNode({
  value,
  name,
  depth = 0,
}: {
  value: unknown;
  name?: string;
  depth?: number;
}) {
  const [open, toggle] = useState(depth < 1);
  const key = name === undefined ? "" : JSON.stringify(name) + ": ";
  if (!value || typeof value !== "object" || depth > 32)
    return (
      <div>
        {key}
        {JSON.stringify(value)}
      </div>
    );
  const rows = Object.entries(value);
  return (
    <details open={open} onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>
        {key}
        {Array.isArray(value) ? "数组" : "对象"} · {rows.length}
      </summary>
      {open &&
        rows.map(([k, v]) => (
          <JsonNode key={k} value={v} name={k} depth={depth + 1} />
        ))}
    </details>
  );
}

/** 仅为正常大小、解析成功的 JSON 展示格式化视图，保存与复制始终为原文。 */
function parseJson(text: string) {
  try {
    // 大整数和非有限数不可无损转换，保留源码避免误读编号。
    const data: unknown = JSON.parse(text, (_key, value) => {
      if (
        typeof value === "number" &&
        (!Number.isFinite(value) ||
          (Number.isInteger(value) && !Number.isSafeInteger(value)))
      )
        throw Error();
      return value;
    });
    const pretty = JSON.stringify(data, null, 2);
    if (pretty.length <= 500000) return { data, pretty };
  } catch {
    /* 不完整或过深时继续显示源码。 */
  }
}

/** 将高亮的双主题色映射到文本节点，不使用 HTML 注入。 */
export function Paint({
  lines,
}: {
  lines: { text: string; light?: string; dark?: string }[][];
}) {
  return (
    <>
      {lines.map((tokens, i) => (
        <span key={i}>
          {i > 0 ? "\n" : ""}
          {tokens.map((token, j) => (
            <span
              key={j}
              style={{
                color: "light-dark(" + token.light + "," + token.dark + ")",
              }}
              className={
                /^(const|let|var|class|function|import|return|node|pnpm|npm|echo)$/.test(
                  token.text,
                )
                  ? "chat-token-keyword"
                  : undefined
              }
            >
              {token.text}
            </span>
          ))}
        </span>
      ))}
    </>
  );
}

/** 未闭合的围栏按行预览，闭合后异步升级语法高亮或图形，失败时可直接检查源码。 */
export function CodeBlock({
  text,
  language = "",
  ready,
  position = 0,
}: {
  text: string;
  language?: string;
  ready: boolean;
  position?: number;
}) {
  const [wrap, setWrap] = useBlockState<boolean>(position, "wrap", false),
    [fold, setFold] = useBlockState<boolean>(position, "fold", false);
  const [mode, show] = useBlockState<string>(position, "view", "源码");
  const tag = language.toLowerCase();
  const lang = Object.hasOwn(aliases, tag) ? aliases[tag] : tag;
  const json = useMemo(
    () =>
      ready && lang === "json" && text.length <= 80000
        ? parseJson(text)
        : undefined,
    [ready, lang, text],
  );
  const source = mode === "格式化" && json ? json.pretty : text;
  const svg =
    ready && (!tag || tag === "xml" || tag === "svg")
      ? svgSource(text)
      : undefined;
  const result = useRendering(
    !svg && supported.has(lang) ? lang : "",
    source,
    ready,
  );
  const picture = useMemo(
    () => (typeof result === "string" ? svgSource(result) : svg),
    [result, svg],
  );
  const lines = useMemo(() => source.split("\n"), [source]);
  const body: ReactNode = fold ? null : source.length > 80000 ||
    lines.length > 4000 ? (
    source
  ) : Array.isArray(result) ? (
    <Paint lines={result} />
  ) : (
    lines.map((line, i) => (
      <span key={i}>
        {i > 0 ? "\n" : ""}
        <Line line={line} lang={tag} />
      </span>
    ))
  );
  const code = (
    <div className="chat-code">
      <div className="between reply-bar">
        <span>{language || "代码"}</span>
        {json &&
          ["源码", "格式化", "树形"].map((view) => (
            <button
              type="button"
              key={view}
              aria-pressed={view === mode}
              onClick={() => {
                show(view);
                setFold(false);
              }}
            >
              {view}
            </button>
          ))}
        <Icon
          i={WrapText}
          size={15}
          label="自动换行"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        />
        <Icon
          i={fold ? ChevronDown : ChevronUp}
          size={15}
          label={fold ? "展开代码" : "折叠代码"}
          onClick={() => setFold(!fold)}
        />
        <Action
          icon={Download}
          label="下载代码（TXT）"
          run={() =>
            window.hub.call({ op: "replySave", format: "txt", content: text })
          }
        />
        <CopyButton text={text} label="复制代码" />
      </div>
      {!fold &&
        (json && mode === "树形" ? (
          <div className="reply-json">
            <JsonNode value={json.data} />
          </div>
        ) : (
          <pre className={wrap ? "reply-wrap" : undefined}>
            <code>{body}</code>
          </pre>
        ))}
    </div>
  );
  const diagram = tag === "mermaid";
  if (picture)
    return (
      <>
        <ReplyImage src={picture} alt={diagram ? "Mermaid 图表" : "SVG 插图"} />
        <details className="chat-svg-source">
          <summary>查看 {diagram ? "Mermaid" : "SVG"} 源码</summary>
          {code}
        </details>
      </>
    );
  if (
    ((diagram || tag === "svg") && !ready) ||
    (diagram && result === undefined)
  )
    return (
      <div className="reply-placeholder" role="status">
        <Loading>{ready ? "正在绘制图表…" : "正在接收图形…"}</Loading>
      </div>
    );
  return (
    <>
      {diagram && (
        <div className="chat-image-note">
          此图表无法预览，已保留 Mermaid 源码
        </div>
      )}
      {code}
    </>
  );
}
