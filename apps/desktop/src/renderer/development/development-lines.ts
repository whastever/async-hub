/** 只匹配常用测试目录或文件约定，避免把 contest、latest 等业务文件折叠。 */
export function isTestFile(path: string) {
  const name = path.replaceAll("\\", "/");
  return (
    /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\//i.test(name) ||
    /(?:^|\/)(?:test_[^/]+|[^/]+[._-](?:test|spec)(?:\.[^/]+)?|[^/]+Tests?\.(?:java|kt|cs|swift))$/.test(
      name,
    )
  );
}

export type ChangeLine = { left?: number; right?: number; text: string };

/** 保留行尾，避免把 CRLF、无末行换行或空文件显示为相同内容。 */
function split(text: string) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** 去掉相同首尾后做行级最长公共子序列。矩阵超限时完整显示被替换区间。 */
export function developmentLines(before: string, after: string) {
  const a = split(before),
    b = split(after);
  let i = 0,
    j = 0,
    m = a.length,
    n = b.length;
  const rows: ChangeLine[] = [];
  /** 相同行共用一条记录，保留两个独立的行号。 */
  function same() {
    rows.push({ text: a[i], left: ++i, right: ++j });
  }
  while (i < m && j < n && a[i] === b[j]) same();
  while (m > i && n > j && a[m - 1] === b[n - 1]) {
    m--;
    n--;
  }
  const start = i,
    width = n - j + 1,
    cells = (m - i + 1) * width;
  // 限制矩阵在 4 MiB 内，避免大量短行造成渲染进程长时间卡顿。
  const matrix = cells <= 1024 * 1024 ? new Uint32Array(cells) : undefined;
  if (matrix) {
    for (let x = m - 1; x >= i; x--)
      for (let y = n - 1; y >= j; y--) {
        const at = (x - start) * width + y - start;
        matrix[at] =
          a[x] === b[y]
            ? matrix[at + width + 1] + 1
            : Math.max(matrix[at + width], matrix[at + 1]);
      }
  }
  let added = 0,
    removed = 0;
  while (i < m || j < n) {
    const at = (i - start) * width + j - start;
    if (i < m && j < n && a[i] === b[j]) same();
    else if (
      i < m &&
      (j === n || !matrix || matrix[at + width] >= matrix[at + 1])
    ) {
      rows.push({ text: a[i], left: ++i });
      removed++;
    } else {
      rows.push({ text: b[j], right: ++j });
      added++;
    }
  }
  while (i < a.length) same();
  return { rows, added, removed, coarse: !matrix && added > 0 && removed > 0 };
}
