// 引擎约每 60ms 通知一次。略多留半个周期吸收收包抖动，积压大时直接追齐。
const playbackMs = 96;
const burstLimit = 256;

/** 按真实经过时间匀速推进一批文字，不把高刷新率或掉帧变成播放速度差异。 */
export function streamEnd(text: string, start: number, elapsed: number) {
  const pending = text.length - start;
  if (pending >= burstLimit || elapsed >= playbackMs) return text.length;
  const count = Math.max(1, Math.ceil((pending * elapsed) / playbackMs));
  const end = Math.min(text.length, start + count);
  // UTF-16 下不能把 emoji 的高、低代理项拆到两帧。
  return /[\uD800-\uDBFF]/.test(text.charAt(end - 1)) && end < text.length
    ? end + 1
    : end;
}

// 小段合并后再缓存，限制长回复中的 React 节点数。
const minBlock = 512;

/** 只在顶层段落之间拆分预览。整表、围栏和列表续项留在同一个解析上下文中。 */
export function streamBlocks(text: string): string[] {
  // 跨段引用、脚注和原始 HTML 依赖全文上下文，交给原有的完整解析器处理。
  if (needsContext(text)) return [text];
  const blocks: string[] = [];
  let start = 0;
  let fence = "";
  let blank = false;
  for (const line of text.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    const value = line[1];
    if (fence) {
      if (
        value.trimStart().startsWith(fence) &&
        /^ {0,3}(`+|~+)\s*$/.test(value)
      )
        fence = "";
      continue;
    }
    if (!value.trim()) {
      blank = true;
      continue;
    }
    if (
      blank &&
      (line.index - start >= minBlock ||
        /^(?:\||~{3,}|\x60{3,})/.test(value) ||
        /^(?:\||~{3,}|\x60{3,})/.test(text.slice(start, start + 3))) &&
      !/^(?:\s|[-+*>]|\d+[.)])/.test(value)
    ) {
      blocks.push(text.slice(start, line.index));
      start = line.index;
    }
    blank = false;
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(value)?.[1] ?? "";
  }
  blocks.push(text.slice(start));
  return blocks;
}

/** 跨段引用、原始 HTML 和块级公式保留全文解析语境。 */
function needsContext(text: string) {
  return /^ {0,3}(?:\[.+?\]:|<|\$\$)/m.test(text);
}

export type Preview = {
  text: string;
  blocks: string[];
  tail: number;
  whole: boolean;
};

/** 仅在连续追加时复用前缀。新增引用定义或正文替换时回退，避免沿用旧分段。 */
export function nextPreview(text: string, last?: Preview): Preview {
  const append = last && text.startsWith(last.text) ? last : undefined;
  const offset = append?.tail ?? 0;
  const tail = text.slice(offset);
  const whole = append?.whole || needsContext(tail);
  const blocks = whole
    ? [text]
    : [...(append?.blocks.slice(0, -1) ?? []), ...streamBlocks(tail)];
  return {
    text,
    blocks,
    tail: text.length - blocks[blocks.length - 1].length,
    whole,
  };
}
