import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createElement as h } from "react";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import { Download, ZoomIn } from "lucide-react";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const folder = join(root, "docs/operation manual");
export const version = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
).version;

/** 统一从中文标题得到文件内的 Markdown 锚点，保留空格对应的短横线。 */
function anchor(label) {
  return label
    .replace(/[^\p{L}\p{N}\- _]/gu, "")
    .toLowerCase()
    .replaceAll(" ", "-");
}

/** 标题只读正文，避免把操作样例中的井号当成章节。 */
function pageSource(file, label, group, detail) {
  const id = file === "README.md" ? "home" : file.slice(0, -3);
  // Git 可按系统换行检出 Markdown。统一换行后再划分目录、标题与示例。
  const md = readFileSync(join(folder, file), "utf8").replaceAll("\r\n", "\n");
  const blocks = md.split(/^```[^\n]*$/gm);
  assert(blocks.length % 2 === 1, file + " 代码围栏没有配对");
  const headings = [
    ...blocks
      .filter((_, i) => i % 2 === 0)
      .join("\n")
      .matchAll(/^(#{1,3}) (.+)$/gm),
  ];
  assert(
    headings[0]?.[1] === "#" &&
      headings.filter((hd) => hd[1] === "#").length === 1,
    file + " 只能有一个主标题",
  );
  const title = headings[0][2];
  const serial = id.slice(0, 2);
  if (id !== "home")
    assert(
      title.startsWith(serial + " ") && label.startsWith(serial + " "),
      file + " 章节号不一致",
    );
  const sections = headings.slice(1).map(([, marks, text]) => ({
    id: id + "-" + anchor(text),
    level: marks.length,
    text,
  }));
  assert.equal(
    new Set(sections.map((s) => s.id)).size,
    sections.length,
    file + " 小节标题重复",
  );
  return {
    file,
    id,
    md,
    title,
    sections,
    group,
    detail,
    label: id === "home" ? label : label.slice(3),
    serial,
  };
}

/** 首页就是目录，新增、删除、改名或漏登记章节时在生成阶段报告。 */
export function readBook() {
  const home = pageSource("README.md", "手册首页", "概览", "");
  assert(
    home.md.includes("**适用版本 " + version + "　"),
    "手册封面版本与应用不符",
  );
  const catalog = home.md.split("\n## 分章目录\n");
  assert.equal(catalog.length, 2, "首页需要一个分章目录");
  const groups = [];
  const pages = [home];
  for (const row of catalog[1].split("\n").filter(Boolean)) {
    if (row.startsWith("### ")) {
      groups.push({ name: row.slice(4), chapters: [] });
      continue;
    }
    const entry = /^- \[(\d\d .+?)\]\((\d\d-[\w-]+\.md)\)　(.+)$/.exec(row);
    const group = groups.at(-1);
    assert(entry && group, "无法识别目录行 " + row);
    const page = pageSource(entry[2], entry[1], group.name, entry[3]);
    assert.equal(+page.serial, pages.length, "核对章节顺序 " + row);
    group.chapters.push(page);
    pages.push(page);
  }
  assert(
    groups.length && groups.every((g) => g.chapters.length),
    "目录分组为空",
  );
  assert.deepEqual(
    pages.map((p) => p.file).sort(),
    readdirSync(folder)
      .filter((f) => f.endsWith(".md"))
      .sort(),
    "手册章节与目录不一致",
  );
  const byFile = new Map(pages.map((p) => [p.file, p]));
  const pictures = new Map();
  let links = 0;
  for (const page of pages) {
    for (const [, image, caption, url] of page.md.matchAll(
      /(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/gu,
    )) {
      assert(caption.trim(), page.file + " 缺少链接说明");
      links++;
      if (image) {
        assert(
          /^images\/[\w-]+\.png$/.test(url),
          page.file + " 请使用本地 PNG 配图 " + url,
        );
        if (pictures.has(url)) continue;
        const png = readFileSync(join(folder, url));
        assert.equal(
          png.subarray(0, 8).toString("hex"),
          "89504e470d0a1a0a",
          url,
        );
        const width = png.readUInt32BE(16),
          height = png.readUInt32BE(20);
        assert(width && height, url + " 图像尺寸无效");
        pictures.set(url, { width, height, png });
      } else {
        const [filename, slug] = decodeURIComponent(url).split("#");
        const dest = byFile.get(filename || page.file);
        assert(
          dest &&
            (!slug || dest.sections.some((s) => s.id === dest.id + "-" + slug)),
          page.file + " 目标不存在 " + url,
        );
      }
    }
  }
  assert.deepEqual(
    [...pictures.keys()].sort(),
    readdirSync(join(folder, "images"))
      .filter((f) => f.endsWith(".png"))
      .map((f) => "images/" + f)
      .sort(),
    "存在没有被引用的截图",
  );
  return { pages, groups, pictures, byFile, links };
}

/** 将文内的 Markdown 跳转改为同一个 HTML 内的章节或小节。 */
function localHref(book, page, url) {
  const [file, slug] = decodeURIComponent(url).split("#");
  const dest = book.byFile.get(file || page.file);
  assert(dest, page.file + " 无法映射 " + url);
  return "#" + dest.id + (slug ? "-" + slug : "");
}

/** 输出保留宽高和可读图注的截图。分发版内嵌文件，不依赖原图目录。 */
function screenshot(book, src, alt, inline) {
  const picture = book.pictures.get(src);
  assert(picture, src);
  const { width, height, png } = picture;
  return h(
    "button",
    { type: "button", className: "figure", "aria-label": "放大截图　" + alt },
    h("img", {
      src: inline ? "data:image/png;base64," + png.toString("base64") : src,
      alt,
      width,
      height,
      loading: "lazy",
      decoding: "async",
    }),
    h("span", null, h(ZoomIn, { size: 16, "aria-hidden": true }), alt),
  );
}

/** 文件下载只来自手册中的纯文本样例，终端命令仅供复制。 */
function sample(node, page) {
  const code = node.children[0];
  const lang = code.properties.className[0].replace("language-", "");
  // 去掉围栏渲染附加的末尾换行，让保存、复制和手动选择得到同一份文本。
  const value = code.children[0].value.replace(/\n$/, "");
  if (lang === "json") JSON.parse(value);
  const file =
    lang === "markdown"
      ? "SKILL.md"
      : lang === "json"
        ? page.id + ".json"
        : lang === "text"
          ? page.id + ".txt"
          : null;
  return h(
    "div",
    { className: "sample" },
    h(
      "div",
      { className: "sample-tools" },
      h("b", null, file || "终端命令"),
      file &&
        h(
          "a",
          {
            href: "data:text/plain;charset=utf-8," + encodeURIComponent(value),
            download: file,
          },
          h(Download, { size: 15, "aria-hidden": true }),
          "保存示例",
        ),
      h(
        "button",
        { type: "button", className: "copy", "aria-live": "polite" },
        "复制",
      ),
    ),
    h(
      "pre",
      { tabIndex: 0 },
      h("code", { className: "language-" + lang }, value),
    ),
  );
}

/** 用同一份章节数据生成正文与定位标题，正文不接受内嵌 HTML。 */
export function content(book, page, inline) {
  /** 标题显示正常中文，永久链接在不同章节中互不冲突。 */
  function heading({ node, children }) {
    const id = page.id + "-" + anchor(children);
    assert(
      page.sections.some((s) => s.id === id),
      page.file + " 标题格式与目录不符 " + children,
    );
    return h(
      node.tagName,
      { id, tabIndex: -1 },
      h("a", { href: "#" + id }, children),
    );
  }
  return h(
    Markdown,
    {
      remarkPlugins: [gfm],
      skipHtml: true,
      components: {
        h1: () =>
          h("h1", null, page.id === "home" ? page.title : page.title.slice(3)),
        h2: heading,
        h3: heading,
        a: ({ href, children }) =>
          h("a", { href: localHref(book, page, href) }, children),
        img: ({ src, alt }) => screenshot(book, src, alt, inline),
        pre: ({ node }) => sample(node, page),
        table: ({ children }) =>
          h(
            "div",
            {
              className: "table-wrap",
              tabIndex: 0,
              role: "region",
              "aria-label": "对照表，可横向滚动",
            },
            h("table", null, children),
          ),
      },
    },
    page.md,
  );
}
