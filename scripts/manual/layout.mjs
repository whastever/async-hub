import { createElement as h } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BookOpen,
  ChevronDown,
  CircleHelp,
  Home,
  List,
  Menu,
  Minus,
  Moon,
  Orbit,
  Plus,
  Printer,
  Scan,
  Search,
  Sun,
  X,
} from "lucide-react";
import { content, version } from "./book.mjs";

/** 小图标的含义由同一按钮或链接的可读名称提供。 */
function icon(shape, size = 18) {
  return h(shape, { size, "aria-hidden": "true", strokeWidth: 1.75 });
}

/** 所有纯图标操作都提供可读名称和悬停说明。 */
function action(id, label, shape) {
  return h(
    "button",
    { id, type: "button", title: label, "aria-label": label },
    icon(shape, 20),
  );
}

/** 页眉在小屏也保留查找、切换目录和打印入口。 */
function bar(help) {
  return h(
    "header",
    { className: "bar" },
    h(
      "div",
      { className: "brand" },
      action("menu", "章节目录", Menu),
      h(
        "a",
        { href: "#home", "aria-label": "Orbit 操作手册首页" },
        icon(Orbit, 29),
        "Orbit",
        h("span", null, "使用指南"),
      ),
      h("small", null, "v" + version),
    ),
    h(
      "div",
      { className: "controls" },
      h(
        "button",
        {
          id: "find",
          type: "button",
          "aria-label": "搜索手册",
          "aria-keyshortcuts": "/ Control+k Meta+k",
        },
        icon(Search),
        h("span", null, "搜索章节、操作、报错…"),
        h("kbd", null, "/"),
      ),
      h(
        "a",
        { className: "help", href: "#" + help.id },
        icon(CircleHelp),
        "排查问题",
      ),
      h(
        "button",
        {
          id: "theme",
          type: "button",
          title: "切换外观",
          "aria-label": "切换外观",
        },
        icon(Moon),
        icon(Sun),
      ),
      h(
        "details",
        { id: "printing" },
        h(
          "summary",
          { title: "打印", "aria-label": "打印" },
          icon(Printer),
          h("span", null, "打印"),
          icon(ChevronDown, 14),
        ),
        h(
          "div",
          null,
          h("button", { id: "print-one", type: "button" }, "打印本章"),
          h("button", { id: "print-all", type: "button" }, "打印全部章节"),
        ),
      ),
    ),
  );
}

/** 导航简称来自首页，悬停可查看章节的完整标题。 */
function chapters(book) {
  return h(
    "nav",
    { id: "chapters", "aria-label": "全部章节" },
    h("a", { href: "#home" }, icon(Home, 17), "手册首页"),
    book.groups.map((group) =>
      h(
        "div",
        { key: group.name },
        h("strong", null, group.name),
        group.chapters.map((p) =>
          h(
            "a",
            { key: p.id, href: "#" + p.id, title: p.title },
            h("span", null, p.serial),
            p.label,
          ),
        ),
      ),
    ),
    h(
      "small",
      null,
      book.pages.length - 1,
      " 章　/　",
      book.pictures.size,
      " 张操作图",
    ),
  );
}

/** 封面用本地矢量绘制交叉轨道、交接点和刻度，不读取应用图标文件。 */
function orbitPlot() {
  return h(
    "svg",
    {
      className: "plot",
      viewBox: "0 0 226 120",
      "aria-hidden": "true",
      fill: "none",
      stroke: "currentColor",
    },
    h("path", {
      d: "M4 60h218M113 4v112",
      strokeDasharray: "2 4",
      opacity: 0.55,
    }),
    [-27, 0, 27].map((deg) =>
      h("ellipse", {
        key: deg,
        rx: 92,
        ry: 32,
        cx: 113,
        cy: 60,
        transform: "rotate(" + deg + " 113 60)",
      }),
    ),
    h("circle", { cx: 113, cy: 60, r: 10, fill: "currentColor" }),
    h("circle", {
      cx: 195,
      cy: 18,
      r: 5.5,
      stroke: "none",
      fill: "var(--mark)",
    }),
    h("circle", { cx: 21, cy: 60, r: 4, fill: "var(--sheet)", strokeWidth: 2 }),
    h("circle", { cx: 195, cy: 102, r: 4, fill: "currentColor" }),
  );
}

/** 同一个小节索引兼容桌面侧栏和小屏折叠目录。 */
function contents(page) {
  const links = page.sections.map((s) =>
    h(
      "a",
      { key: s.id, href: "#" + s.id, className: "depth" + s.level },
      s.text,
    ),
  );
  return h(
    "aside",
    null,
    h(
      "nav",
      { "aria-label": "本章内容" },
      h("strong", null, icon(List, 16), "本章内容"),
      links,
      h(
        "a",
        { className: "up", href: "#" + page.id },
        icon(ArrowUp, 14),
        "回到章首",
      ),
    ),
    h(
      "details",
      null,
      h("summary", null, icon(List, 16), "本章内容", icon(ChevronDown, 16)),
      links,
    ),
  );
}

/** 连续阅读只按首页的次序走，内部交叉引用独立跳转。 */
function turn(page, back) {
  if (!page) return null;
  return h(
    "a",
    { href: "#" + page.id, rel: back ? "prev" : "next" },
    back && icon(ArrowLeft),
    h(
      "span",
      null,
      h("small", null, back ? "上一章" : "下一章"),
      page.id === "home" ? page.label : page.serial + " " + page.label,
    ),
    !back && icon(ArrowRight),
  );
}

/** 章节自身带定位、前后翻页和目录，停用脚本时仍可纵向阅读所有正文。 */
export function article(book, index, inline) {
  const page = book.pages[index];
  const home = index === 0;
  return h(
    "article",
    {
      id: page.id,
      "data-label": page.label,
      tabIndex: -1,
      "aria-label": page.title,
    },
    h(
      "div",
      { className: "paper" },
      home && orbitPlot(),
      h(
        "div",
        { className: "folio" },
        home ? icon(BookOpen) : h("span", null, "第 " + page.serial + " 章"),
        home ? "桌面操作手册" : page.group,
      ),
      h("div", { className: "text" }, content(book, page, inline)),
      h(
        "nav",
        { className: "turn", "aria-label": "章节翻页" },
        turn(book.pages[index - 1], true),
        turn(book.pages[index + 1], false),
      ),
    ),
    contents(page),
  );
}

/** 原生对话框负责焦点限制和 Escape 返回，点击遮罩不会退出当前阅读。 */
function popup(id, label, body) {
  return h(
    "dialog",
    { id, "aria-labelledby": id + "-title" },
    h(
      "div",
      { className: "dialog-title" },
      h("strong", { id: id + "-title" }, label),
      action(id + "-close", "关闭" + label, X),
    ),
    body,
  );
}

/** 搜索与图片查看器共用一套控件，打开时才填入当前关键字或截图。 */
export function chrome(book) {
  const help = book.pages.find((p) => p.id.endsWith("-help"));
  return [
    h("a", { className: "skip", href: "#main" }, "跳至正文"),
    bar(help),
    h("div", { id: "rail" }, chapters(book)),
    popup("drawer", "章节目录", null),
    popup(
      "finder",
      "搜索手册",
      h(
        "div",
        { className: "lookup" },
        h(
          "label",
          null,
          icon(Search, 20),
          h("input", {
            id: "query",
            type: "search",
            "aria-label": "输入关键字",
            placeholder: "试试「局部重验」或「技能 依赖」",
            autoComplete: "off",
            maxLength: 120,
          }),
        ),
        h("div", { id: "counter", role: "status" }),
        h("div", { id: "hits", "aria-label": "匹配位置" }),
        h(
          "small",
          null,
          "空格分隔多个词　 ·　 ↑ ↓ 选择　 ·　 回车打开　 ·　 Esc 关闭",
        ),
      ),
    ),
    popup(
      "viewer",
      "查看截图",
      h(
        "div",
        { className: "viewer-body" },
        h(
          "div",
          { id: "stage", tabIndex: 0 },
          h("img", { id: "original", alt: "" }),
        ),
        h(
          "div",
          { className: "zoom" },
          h("span", { id: "caption" }),
          action("minus", "缩小", Minus),
          h("output", { id: "scale" }),
          action("plus", "放大", Plus),
          action("fit", "适应窗口", Scan),
        ),
      ),
    ),
  ];
}
