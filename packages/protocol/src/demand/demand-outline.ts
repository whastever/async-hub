import { canvasChildren } from "../flow/canvas-intent";

/** 只表示本人可编辑的文案。缩进决定父子关系，不从标题推测现有节点身份。 */
export type OutlineItem = {
  parent: number;
  depth: number;
  name?: string;
  goal?: string;
  scope?: string;
  delivery?: string;
  check?: string;
  questions: string[];
};
export const outlineFields = {
  name: "名称",
  goal: "目标",
  scope: "范围",
  delivery: "交付",
  check: "验收",
} as const;
const aliases = {
  ...outlineFields,
  scope: "范围|输入与范围",
  delivery: "交付|交付物",
  check: "验收|验收标准|验收条件",
} as const;
const labels = new Map(
  (Object.keys(aliases) as (keyof typeof aliases)[]).flatMap((key) =>
    aliases[key].split("|").map((name) => [name, key] as const),
  ),
);

/** 首页首段为目标，节点内只补写有内容的字段。列表、标题、字段和疑问均可在提交前改写。 */
export function parseOutline(
  input: string,
  creating = false,
  initialScope = "",
) {
  const rows: OutlineItem[] = [{ parent: -1, depth: 0, questions: [] }];
  const stack: { indent: number; index: number }[] = [];
  const names = new Set<string>();
  let count = 0;
  /** 出错时保留全部输入，由本人修改，不能截断后继续提交。 */
  function invalid(message: string, line?: number): never {
    throw new Error((line ? "第 " + line + " 行 · " : "") + message);
  }
  if (input.length > 24000) invalid("每次最多整理 24000 个字符，请分段添加");
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  // 单句里明确列出的功能可以直接转成兄弟节点，疑问、假设与否定语句仍只作原文。
  const sentence = input.trim();
  if (
    !/[\r\n?？“”「」]|不做|暂缓|别做|以后再|暂不|不要|不需要|取消|例如|如果|移除|先不|排除/.test(
      sentence,
    )
  ) {
    const list = sentence.match(
      /^(.+?)[，,]\s*(?:功能包括|需要支持|包括|包含|需要实现|主要有)[：: ]?(.+)$/,
    );
    const children = list && canvasChildren("新增" + list[2]);
    if (children && children.length >= 2)
      lines.push(...children.map((n) => "- " + n));
  }
  for (const [i, raw] of lines.entries()) {
    const line = raw.replace(/\t|　/g, "  ").trimEnd();
    if (!line) continue;
    const value = line
      .trimStart()
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .trim();
    const heading = /^(#{1,6})\s+(.+)$/.exec(value);
    if (/^(?:[-*+•]|#{1,6}|\d+[.、)])$/.test(value))
      invalid("请填写节点名称", i + 1);
    if (/^```/.test(value)) invalid("请只保留需求正文，去掉代码围栏", i + 1);
    const bullet = /^(?:[-*+•]\s+|\d+[.、)](?!\d)\s*)(.+)$/.exec(value);
    const content = (heading?.[2] ?? bullet?.[1] ?? value).trim();
    const field = /^([^：:]{1,8})[：:]\s*(.*)$/.exec(content);
    const key = field && labels.get(field[1].trim());
    const question = field && /^(待澄清|待确认|待讨论)$/.test(field[1].trim());
    if (key || question) {
      const item = rows[stack.at(-1)?.index ?? 0];
      const text = field![2].trim();
      if (!text) invalid("请补充内容，或移除空行", i + 1);
      if (question) {
        if (++count > 60) invalid("每次最多整理 60 个疑问", i + 1);
        // 大纲末尾顶格的疑问属于整体，缩进的疑问按所在层级归属，标题段落沿用当前节。
        const indent=line.length-line.trimStart().length;
        const owner=stack.findLast(s=>s.indent < indent);
        rows[owner?.index ?? 0].questions.push(text);
      } else if (key) {
        if (key === "name" && item.name)
          invalid("名称重复，请只保留一个名称", i + 1);
        item[key] = [item[key], text].filter(Boolean).join("\n");
      }
      continue;
    }
    if (heading?.[1] === "#") {
      if (rows.length > 1 || rows[0].name)
        invalid("只能在开头填写一个一级标题", i + 1);
      rows[0].name = content;
    } else if (heading || bullet) {
      // Markdown 标题独占较低的层级编号，紧随标题的无缩进列表归到该节下。
      const indent = heading
        ? heading[1].length - 7
        : line.length - line.trimStart().length;
      while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
      const parent = stack.at(-1)?.index ?? 0;
      const token = parent + "\n" + content;
      if (names.has(token)) invalid("同一上级下名称重复，请合并或改名", i + 1);
      if (rows.length > 60) invalid("每次最多整理 60 个子项", i + 1);
      if (stack.length >= 20) invalid("层级过深，请分段整理", i + 1);
      names.add(token);
      stack.push({ indent, index: rows.length });
      rows.push({ name: content, parent, depth: stack.length, questions: [] });
    } else {
      const item = rows[stack.at(-1)?.index ?? 0];
      item.goal = [item.goal, content].filter(Boolean).join("\n");
    }
  }
  if (creating) {
    rows[0].goal ||= rows[0].name;
    if (!rows[0].goal) invalid("请在列表前写下需求目标");
    // 首页已填写的限制和大纲中的范围同时展示，避免建图时静默丢弃其中一个。
    const scope = [
      ...new Set([initialScope.trim(), rows[0].scope].filter(Boolean)),
    ].join("\n");
    if (scope) rows[0].scope = scope;
  }
  for (const item of rows) {
    if ((item.name?.length ?? 0) > 180)
      invalid("名称最多 180 字，详细说明请写在目标里");
    if (
      [
        item.goal,
        item.scope,
        item.check,
        item.delivery,
        ...item.questions,
      ].some((x) => x && x.length > 4000)
    )
      invalid("单个字段最多 4000 字，请分段整理");
  }
  if (!input.trim()) invalid("请先写下想法或粘贴文案");
  return rows;
}
