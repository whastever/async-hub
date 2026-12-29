import assert from "node:assert/strict";
import test from "node:test";
import {
  streamBlocks,
  streamEnd,
} from "../../apps/desktop/src/renderer/chat/chat-stream";

test("对话流式预览按经过时间推进，积压和掉帧时追齐", () => {
  const text = "已收到" + "字".repeat(96);
  const start = 3;
  assert.equal(streamEnd(text, start, 24), start + 24);
  assert.equal(streamEnd(text, start, 48), start + 48);
  assert.equal(streamEnd(text, start, 200), text.length);
  assert.equal(streamEnd("字".repeat(300), start, 0), 300);
  assert.equal(streamEnd("已收到😀后文", start, 1), start + 2);
});

test("对话流式预览复用稳定段落，表格保留尚未换行的单元格", () => {
  const intro = "介绍".repeat(300) + "\r\n\r\n";
  const table =
    "|主题|价值|\r\n|---|---|\r\n" +
    "|工程实践|示例|\r\n".repeat(60) +
    "|工具|流式";
  assert.deepEqual(streamBlocks(intro + table), [intro, table]);
  assert.deepEqual(streamBlocks(intro + table + "展示"), [
    intro,
    table + "展示",
  ]);
});

test("对话流式预览不拆开围栏内空行、列表续项和跨段引用", () => {
  const long = "例".repeat(550);
  const code = "~~~~ts\n" + long + "\n~~~\n\nconst n = 1;\n~~~~\n\n";
  assert.deepEqual(streamBlocks(code + "后文"), [code, "后文"]);
  for (const text of [
    "```js\n" + long + "\n\nconsole.log(1)",
    "1. " + long + "\n\n2. 第二项\n\n   续写",
    "[说明][ref]" + long + "\n\n后文\n\n[ref]: https://example.test",
    "<svg>\n" + long + "\n\n内容\n</svg>",
  ])
    assert.deepEqual(streamBlocks(text), [text]);
});
