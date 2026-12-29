import {
  redact,
  type CodeLanguage,
  type NavigationHit,
} from "../../../packages/protocol/src";

type Definition = {
  extensions: string[];
  declarations: string[];
  comment: string;
};
const typescript = [
  "function",
  "const",
  "let",
  "var",
  "class",
  "interface",
  "enum",
  "namespace",
  "type",
  "module",
];
// 由 Orbit 随应用分发的声明规则。磁盘副本必须逐字节匹配，不接受外部可执行文件或插件。
export const definitions: Record<CodeLanguage, Definition> = {
  JavaScript: {
    extensions: ["js", "cjs", "mjs", "jsx"],
    declarations: ["class", "function", "const", "let", "var"],
    comment: "//",
  },
  TypeScript: {
    extensions: ["ts", "cts", "mts", "tsx"],
    declarations: typescript,
    comment: "//",
  },
  Java: {
    extensions: ["java"],
    declarations: ["class", "interface", "enum", "record"],
    comment: "//",
  },
  Kotlin: {
    extensions: ["kt", "kts"],
    declarations: [
      "class",
      "interface",
      "object",
      "fun",
      "typealias",
      "val",
      "var",
    ],
    comment: "//",
  },
  Python: {
    extensions: ["py", "pyi"],
    declarations: ["def", "class"],
    comment: "#",
  },
  Rust: {
    extensions: ["rs"],
    declarations: [
      "fn",
      "enum",
      "trait",
      "type",
      "mod",
      "static",
      "struct",
      "union",
      "const",
      "let",
      "mut",
    ],
    comment: "//",
  },
  Swift: {
    extensions: ["swift"],
    declarations: [
      "func",
      "class",
      "actor",
      "struct",
      "enum",
      "protocol",
      "typealias",
      "let",
      "var",
    ],
    comment: "//",
  },
  LaTeX: {
    extensions: ["tex", "sty", "cls"],
    declarations: [
      "newcommand",
      "renewcommand",
      "providecommand",
      "def",
      "label",
      "newenvironment",
    ],
    comment: "%",
  },
};

/** 跳过字符串和注释，保留原始 UTF-16 列。只定位候选，不依据同名符号推断类型和作用域。 */
function lexical(
  line: string,
  language: CodeLanguage,
  state: { close: string },
) {
  const comment = definitions[language].comment;
  let value = "";
  for (let i = 0; i < line.length;) {
    if (state.close) {
      if (line.startsWith(state.close, i)) {
        i += state.close.length;
        value += " ".repeat(state.close.length);
        state.close = "";
        continue;
      }
      const skip =
        state.close !== "*/" && line[i] === "\\" && i + 1 < line.length ? 2 : 1;
      value += " ".repeat(skip);
      i += skip;
      continue;
    }
    if (
      line.startsWith(comment, i) &&
      !(language === "LaTeX" && line[i - 1] === "\\")
    )
      break;
    const c = line[i];
    if (comment === "//" && line.startsWith("/*", i)) {
      state.close = "*/";
      value += "  ";
      i += 2;
      continue;
    }
    if (language !== "LaTeX" && (c === '"' || c === "'" || c === "\x60")) {
      state.close =
        language === "Python" && line.startsWith(c.repeat(3), i)
          ? c.repeat(3)
          : c;
      if (language === "Rust" && c === "'" && line[i + 2] !== "'")
        state.close = "";
      const n = state.close.length || 1;
      i += n;
      value += " ".repeat(n);
      continue;
    }
    value += c;
    i++;
  }
  if (state.close.length === 1 && state.close !== "\x60") state.close = "";
  return value;
}

/** 针对语言核对声明上下文，引用只取非声明的完整标识符。 */
export function symbolHits(
  source: string,
  path: string,
  language: CodeLanguage,
  symbol: string,
  definition: boolean,
  limit: number,
) {
  const grammar = definitions[language],
    state = { close: "" },
    hits: NavigationHit[] = [];
  const lines = source.split(/\r\n?|\n/);
  for (const [number, line] of lines.entries()) {
    const code = lexical(line, language, state);
    if (!code.includes(symbol)) continue;
    for (const found of code.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) {
      if (found[0] !== symbol) continue;
      const before = code
        .slice(Math.max(found.index - 256, 0), found.index)
        .trimEnd();
      const after = code
        .slice(found.index + symbol.length, found.index + symbol.length + 256)
        .trimStart();
      const previous = before.match(/[\p{L}_$][\p{L}\p{N}_$]*$/u)?.[0] ?? "";
      let declared =
        grammar.declarations.includes(previous) &&
        !before.endsWith("." + previous);
      if (language === "Java")
        declared ||=
          !!previous &&
          !["return", "throw", "new", "case", "yield"].includes(previous) &&
          /^[=(;,]/.test(after);
      if (language === "Python")
        declared ||=
          (before === "" || before.endsWith("self.")) && /^=(?!=)/.test(after);
      if (language === "LaTeX") {
        const cmd = before.match(/\\([a-zA-Z]+)\s*\{?\\?$/)?.[1] ?? "";
        if (!cmd && !before.endsWith("\\")) continue;
        declared = grammar.declarations.includes(cmd);
      }
      if (declared !== definition) continue;
      const snippet = redact(line);
      hits.push({
        path,
        language,
        line: number + 1,
        column: found.index + 1,
        snippet:
          snippet === line
            ? line.slice(
                Math.max(0, found.index - 100),
                found.index + symbol.length + 100,
              )
            : "该行包含疑似敏感信息，已隐藏",
      });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}
