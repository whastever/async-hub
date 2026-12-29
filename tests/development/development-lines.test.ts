import test from "node:test";
import assert from "node:assert/strict";
import { developmentLines } from "../../apps/desktop/src/renderer/development/development-lines";

test("项目开发差异 · 行号、上下文、空内容与末行换行可逐字还原", () => {
  const diff = developmentLines("前\n旧\n后\n", "前\n新\n后\n");
  assert.deepEqual([diff.added, diff.removed], [1, 1]);
  assert.deepEqual(
    diff.rows.map((r) => [r.left, r.right]),
    [
      [1, 1],
      [2, undefined],
      [undefined, 2],
      [3, 3],
    ],
  );
  const samples = [
    "",
    "\n",
    "第一行\n",
    "第一行",
    "第一行\r\n",
    "a\nb\na\n",
    "a\n\na\n",
    "b\na\nb",
    "😄\t\r\n",
  ];
  for (const a of samples)
    for (const b of samples) {
      const { rows } = developmentLines(a, b);
      assert.equal(
        rows
          .filter((r) => r.left)
          .map((r) => r.text)
          .join(""),
        a,
      );
      assert.equal(
        rows
          .filter((r) => r.right)
          .map((r) => r.text)
          .join(""),
        b,
      );
    }
});
test("项目开发差异 · 大量短行限制对齐内存并保留完整替换区间", () => {
  const diff = developmentLines(
    "前\n" + "a\n".repeat(4000) + "后",
    "前\n" + "b\n".repeat(5000) + "后",
  );
  assert.equal(diff.coarse, true);
  assert.equal(diff.added, 5000);
  assert.equal(diff.removed, 4000);
  assert.equal(diff.rows.length, 9002);
});
