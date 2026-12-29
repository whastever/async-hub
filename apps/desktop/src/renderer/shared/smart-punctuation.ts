// 仅在连续输入最后一个字符时处理，保留代码段、链接、命令和粘贴原文。
const pairs = [
  ["<->", "↔"],
  ["->", "→"],
  ["<-", "←"],
  ["=>", "⇒"],
  ["<=", "≤"],
  [">=", "≥"],
  ["!=", "≠"],
  ["+-", "±"],
  ["...", "…"],
  ["--", "—"],
  ["←>", "↔"],
] as const;

/** 只替换光标前的标点，后方正文和选区以输入框实时值为准。 */
export function punctuationEdit(text: string, end: number) {
  const prefix = text.slice(0, end);
  const line = prefix.slice(prefix.lastIndexOf("\n") + 1);
  if (
    /^\s*(?:[\x60~]{3}|\$ |\/\w|(?:npm|pnpm|git|yarn|node|curl|sudo|python3?|bash|sh|npx|cd)\s|(?:const|let|var|function|import)\s)/.test(
      line,
    ) ||
    (prefix.match(/^(?:\s*)(?:\x60{3}|~~~)/gm) ?? []).length % 2 ||
    (line.match(/\x60/g) ?? []).length % 2 ||
    /(?:https?:\/\/|www\.)\S*$/i.test(line)
  )
    return;
  const pair = pairs.find(([source]) => line.endsWith(source));
  if (pair) return { start: end - pair[0].length, value: pair[1] };
  const mark = line.at(-1);
  if (mark !== '"' && mark !== "'") return;
  const prev = line.at(-2);
  const opening =
    !prev ||
    /[\s(\[\{（【「：，。、！？“‘]/u.test(prev) ||
    (/[\p{Script=Han}]/u.test(prev) &&
      prefix.lastIndexOf(mark === '"' ? "“" : "‘") <= prefix.lastIndexOf(mark === '"' ? "”" : "’"));
  return { start: end - 1, value: mark === '"' ? (opening ? "“" : "”") : opening ? "‘" : "’" };
}

/** 浏览器完成真实键入后、React 读取新值前执行。输入法、替换、撤销和粘贴一律跳过。 */
export function formatDocumentInput(event: import("react").FormEvent<HTMLElement>) {
  const field = event.target;
  const input = event.nativeEvent as InputEvent;
  if (
    !(field instanceof HTMLTextAreaElement) ||
    input.inputType !== "insertText" ||
    input.isComposing ||
    input.data?.length !== 1 ||
    field.selectionEnd !== field.selectionStart
  )
    return;
  const edit = punctuationEdit(field.value, field.selectionEnd);
  if (edit) field.setRangeText(edit.value, edit.start, field.selectionEnd, "end");
}
