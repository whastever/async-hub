/** 只标记可见的字面文本，保留原始大小写，支持编排名称与版本分词。 */
export function highlightMatch(text: string, query?: string) {
  if (!query || !text) return text;
  const words = query.split(/\s+/).sort((a, b) => b.length - a.length);
  const pattern = words
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return text
    .split(new RegExp("(" + pattern + ")", "giu"))
    .map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}
