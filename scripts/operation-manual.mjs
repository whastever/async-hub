import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renderToStaticMarkup as render } from "react-dom/server";
import { parse } from "parse5";
import { readBook, root, folder, version } from "./manual/book.mjs";
import { article, chrome } from "./manual/layout.mjs";

/** 内联样式和交互脚本，双击 file:// 页面即可使用。 */
function asset(file) {
  return readFileSync(join(root, "scripts/manual", file), "utf8")
    .replaceAll("\r\n", "\n")
    .trim();
}

/** 按构建时的脚本内容限定执行，手册不请求远程服务。 */
function htmlFor(book, inline) {
  const css = asset("reader.css");
  const script = asset("reader.js");
  assert(
    !/<\/script/i.test(script) && !/<\/style/i.test(css),
    "内联资源中包含闭合标签",
  );
  const digest = createHash("sha256").update(script).digest("base64");
  const policy =
    "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'sha256-" +
    digest +
    "'; base-uri 'none'; form-action 'none'";
  return [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">',
    '<meta name="referrer" content="no-referrer">',
    "<title>Orbit " + version + " · 操作手册</title>",
    "<!-- 由 scripts/operation-manual.mjs 从分章 Markdown 生成，请编辑源文档。 -->",
    "<style>" + css + "</style></head><body>",
    ...chrome(book).map((part) => render(part)),
    '<main id="main" tabindex="-1">',
    ...book.pages.map((_, i) => render(article(book, i, inline))),
    "</main>",
    "<script>" + script + "</script></body></html>",
    "",
  ].join("\n");
}

/** 对最终 HTML 查重并逐一解析所有跳转，防止标题或布局变化后出现断链。 */
function validate(html, book, inline) {
  const ids = new Set();
  const links = [];
  let chapters = 0,
    photos = 0;
  const dom = parse(html, {
    onParseError: (e) => {
      throw Error("HTML 解析失败 " + e.code + " 行 " + e.startLine);
    },
  });
  /** 只检查实际生成的节点，不把读者可复制的样例当成页面标签。 */
  function walk(node) {
    if (node.attrs) {
      const attrs = Object.fromEntries(
        node.attrs.map((a) => [a.name, a.value]),
      );
      if (attrs.id) {
        assert(!ids.has(attrs.id), "重复定位 " + attrs.id);
        ids.add(attrs.id);
      }
      if (node.tagName === "article") chapters++;
      if (node.tagName === "a") {
        if (attrs.download)
          assert(
            attrs.href.startsWith("data:text/plain;charset=utf-8,"),
            attrs.download,
          );
        else links.push(attrs.href);
      }
      if (node.tagName === "img" && attrs.id !== "original") {
        assert(
          attrs.alt && Number(attrs.width) > 0 && Number(attrs.height) > 0,
          "图片缺少说明或尺寸",
        );
        assert(
          inline
            ? attrs.src.startsWith("data:image/png;base64,")
            : book.pictures.has(attrs.src),
          "图片来源与输出方式不符",
        );
        photos++;
      }
    }
    node.childNodes?.forEach(walk);
  }
  walk(dom);
  for (const href of links)
    assert(
      href.startsWith("#") && ids.has(href.slice(1)),
      "手册跳转失败 " + href,
    );
  for (const p of book.pages)
    assert(
      ids.has(p.id) && p.sections.every((s) => ids.has(s.id)),
      p.file + " 小节丢失",
    );
  assert.equal(chapters, book.pages.length);
  assert(photos >= book.pictures.size);
  return { chapters: chapters - 1, photos, links: links.length };
}

/** 默认生成相对图片版，可选携带图片的单文件版。检查模式绝不改写文件。 */
function build(args) {
  const flags = new Set(args);
  assert(
    args.every((flag) => ["--single", "--check"].includes(flag)),
    "用法 node scripts/operation-manual.mjs [--single] [--check]",
  );
  const book = readBook();
  for (const inline of flags.has("--single") ? [false, true] : [false]) {
    const file = inline
      ? join(
          root,
          "test-results/operation-manual",
          "Orbit-" + version + ".html",
        )
      : join(folder, "index.html");
    const html = htmlFor(book, inline);
    const checked = validate(html, book, inline);
    if (flags.has("--check")) {
      assert(
        readFileSync(file, "utf8").replaceAll("\r\n", "\n") === html,
        file + " 与正文或阅读器不同步，请重新生成",
      );
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, html);
    }
    console.log(
      flags.has("--check") ? "已核对" : "已生成",
      file,
      checked,
      Buffer.byteLength(html) + " bytes",
    );
  }
}
build(process.argv.slice(2));
