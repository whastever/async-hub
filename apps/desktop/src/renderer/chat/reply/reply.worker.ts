// 独立线程只做纯文本布局和分词，不注入 HTML。较大的语法和布局引擎按请求加载。
import type { RenderJob } from "./reply-worker";
import type { HighlighterCore } from "shiki/core";

const languages = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
};
let highlighter: HighlighterCore | undefined;

/** 使用 JS 正则引擎和本地双主题，避免在渲染进程开放 WASM 或执行动态脚本。 */
async function highlight({ text, lang, light, dark }: RenderJob) {
  if (!Object.hasOwn(languages, lang)) return;
  if (!highlighter) {
    const { createHighlighterCore } = await import("shiki/core");
    const { createJavaScriptRegexEngine } =
      await import("shiki/engine/javascript");
    highlighter = await createHighlighterCore({
      engine: createJavaScriptRegexEngine(),
      themes: [
        import("shiki/themes/github-light.mjs"),
        import("shiki/themes/github-dark.mjs"),
      ],
      langs: [],
    });
  }
  if (!highlighter.getLoadedLanguages().includes(lang))
    await highlighter.loadLanguage(languages[lang as keyof typeof languages]());
  const themes = {
    light:
      light === "solarized"
        ? "solarized-light"
        : light === "github-contrast"
          ? "github-light-high-contrast"
          : "github-light",
    dark:
      dark === "solarized"
        ? "solarized-dark"
        : dark === "github-contrast"
          ? "github-dark-high-contrast"
          : "github-dark",
  };
  const extra = {
    "solarized-light": () => import("shiki/themes/solarized-light.mjs"),
    "solarized-dark": () => import("shiki/themes/solarized-dark.mjs"),
    "github-light-high-contrast": () => import("shiki/themes/github-light-high-contrast.mjs"),
    "github-dark-high-contrast": () => import("shiki/themes/github-dark-high-contrast.mjs"),
  };
  for (const name of Object.values(themes)) {
    if (Object.hasOwn(extra, name) && !highlighter.getLoadedThemes().includes(name))
      await highlighter.loadTheme(extra[name as keyof typeof extra]());
  }
  return highlighter
    .codeToTokensWithThemes(text, {
      lang,
      themes,
    })
    .map((row) =>
      row.map((t) => ({
        text: t.content,
        light: t.variants.light.color,
        dark: t.variants.dark.color,
      })),
    );
}

/** 图表仅作为图片解码，移除排版库默认生成的网络字体声明。 */
async function diagram(text: string) {
  if (
    !/^\s*(?:(?:%%[^\n]*\n)\s*)*(?:graph|flowchart|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram)\b/.test(
      text,
    )
  )
    return;
  // ELK 在无 document 的 Worker 内会接管 onmessage，且布局封装会改写只读 self。
  // 仅在此线程初始化布局时选择它的内嵌模式，保留 Orbit 自己的消息通道。
  const original = Object.getOwnPropertyDescriptor(globalThis, "self");
  const schedule = globalThis.setTimeout;
  Object.defineProperty(globalThis, "self", {
    configurable: true,
    writable: true,
    value: globalThis,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: null,
  });
  try {
    const { renderMermaidSVG } = await import("beautiful-mermaid");
    const svg = renderMermaidSVG(text, {
      accent: "#435cec",
      fg: "#202945",
    }).replace(/@import\s+url\([^)]*\);/gi, "");
    // 只对生成的图表配色。模型返回的 SVG 始终保持原图。
    return svg.replace(
      "<style>",
      "<style>@media (prefers-color-scheme: dark){svg{--bg:#272d3e!important;--fg:#e6eaff!important;--accent:#91a3ff!important}}",
    );
  } finally {
    globalThis.setTimeout = schedule;
    Reflect.deleteProperty(globalThis, "document");
    if (original) Object.defineProperty(globalThis, "self", original);
    else Reflect.deleteProperty(globalThis, "self");
  }
}

/** 每次只执行一个任务，失败时由正文组件保留源码。 */
self.onmessage = async ({ data }: MessageEvent<RenderJob>) => {
  try {
    self.postMessage(
      data.lang === "mermaid" ? await diagram(data.text) : await highlight(data),
    );
  } catch {
    self.postMessage(undefined);
  }
};
