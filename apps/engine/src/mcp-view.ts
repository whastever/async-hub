import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import type { McpSection } from "../../../packages/protocol/src/server-settings";

// 仅支持可直接呈现的内容。表单、链接、远端资源和脚本无法控制 Orbit。
const formats = [
  "p",
  "b",
  "em",
  "ul",
  "ol",
  "li",
  "details",
  "summary",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "pre",
  "code",
  "strong",
  "br",
] as const;
const wrappers = [
  "div",
  "section",
  "main",
  "span",
  "article",
  "body",
  "header",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "output",
];
/** 以纯数据解析应用的静态文档，并在主机绘制可折叠详情、表格、列表。未知标签及其子树全部丢弃。 */
export function viewSections(source: string, filter: (v: string) => string) {
  if (Buffer.byteLength(source) > 65536 || filter(source) !== source) return [];
  let remaining = 480;
  /** 只构建新的白名单节点，限制递归和数量。绝不复制外部节点或属性。 */
  function project(
    node: DefaultTreeAdapterTypes.ChildNode,
    depth: number,
  ): McpSection[] {
    if (depth > 16 || --remaining < 0) return [];
    if (node.nodeName === "#text" && "value" in node)
      return [filter(node.value)];
    if (
      !("tagName" in node) ||
      node.namespaceURI !== "http://www.w3.org/1999/xhtml"
    )
      return [];
    const tag = formats.find((t) => t === node.tagName);
    if (!tag && !wrappers.includes(node.tagName)) return [];
    const children = node.childNodes.flatMap((c) => project(c, depth + 1));
    if (tag) return [{ tag, children }];
    return node.tagName.startsWith("h")
      ? [{ tag: "strong", children }]
      : children;
  }
  return parseFragment(source).childNodes.flatMap((c) => project(c, 0));
}
/** 资源地址只通过已授权的同一个 MCP 连接读取，禁止网络地址、跳转或跨服务取件。 */
export async function appView(
  meta: unknown,
  read: (uri: string) => Promise<unknown>,
  filter: (v: string) => string,
) {
  const ui = z
    .object({ ui: z.object({ resourceUri: z.string().max(512) }) })
    .safeParse(meta).data?.ui;
  if (
    !ui ||
    !/^ui:\/\/[\w.\/-]+$/.test(ui.resourceUri) ||
    ui.resourceUri.includes("..")
  )
    return;
  const result = z
    .object({
      contents: z
        .array(
          z.object({ uri: z.string(), mimeType: z.string(), text: z.string() }),
        )
        .length(1),
    })
    .parse(await read(ui.resourceUri));
  const item = result.contents[0];
  if (
    item.uri !== ui.resourceUri ||
    !/^text\/html;\s*profile=mcp-app$/i.test(item.mimeType)
  )
    return [];
  return viewSections(item.text, filter);
}
