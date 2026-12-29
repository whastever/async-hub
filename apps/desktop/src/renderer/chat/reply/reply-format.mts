import remend from "remend";

/** 避免电子表格把不可信文本当作公式执行，CSV 保留引号与内嵌换行。 */
export function spreadsheet(rows: string[][], delimiter: "," | "\t") {
  return rows
    .map((row) =>
      row
        .map((value) => {
          const cell =
            delimiter === "\t" ? value.replace(/[\r\n\t]+/g, " ") : value;
          const safe =
            /^[\s\u200b\ufeff]*[=+\-@＝＋－＠]/u.test(cell) &&
            !/^-\d+(?:\.\d+)?$/.test(cell)
              ? "'" + cell
              : cell;
          return delimiter === ","
            ? '"' + safe.replace(/"/g, '""') + '"'
            : safe;
        })
        .join(delimiter),
    )
    .join("\r\n");
}

/** 预览修补不写回原文，未收到完整地址时只显示链接文字。 */
export function previewMarkdown(text: string) {
  if (!text || text.length > 32000) return text;
  return remend(text, {
    linkMode: "text-only",
    katex: false,
    comparisonOperators: false,
  });
}

/** 单独的围栏走逐行渲染，混排内容和复杂缩进交给标准解析器。 */
export function standaloneFence(text: string) {
  const first = /^(\x60{3,}|~{3,})[ \t]*([\w#+.-]*)[ \t]*\r?\n/.exec(text);
  if (!first || first[2] === "math") return;
  const body = text.slice(first[0].length);
  const marker = first[1];
  const end = new RegExp(
    "^ {0,3}" + marker[0] + "{" + marker.length + ",}[ \\t]*\\r?$",
    "m",
  ).exec(body);
  if (end && body.slice(end.index + end[0].length).trim()) return;
  return {
    language: first[2],
    text: (end ? body.slice(0, end.index) : body).replace(/\r?\n$/, ""),
    ready: !!end,
  };
}
