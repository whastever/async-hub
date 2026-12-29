import test from "node:test";
import assert from "node:assert/strict";
import {
  rasterSize,
  clearBackground,
} from "../../apps/desktop/src/renderer/chat/images/image-edit";

test("图片预览按比例限制栅格大小，极长图片至少保留一个像素", () => {
  assert.deepEqual(rasterSize(500, 300, false), { width: 500, height: 300 });
  assert.deepEqual(rasterSize(500, 300, true), { width: 1000, height: 600 });
  assert.deepEqual(rasterSize(8192, 2048, true), { width: 4096, height: 1024 });
  assert.deepEqual(rasterSize(1, 10000, false), { width: 1, height: 4096 });
});

test("移除背景只清除与取样点连通的相近颜色，不绕过边界或越过透明区", () => {
  const pixels = new Uint8ClampedArray(
    [240, 245, 250, 0, 245, 0, 0, 240, 240, 240, 0, 240].flatMap((gray) => [
      gray,
      gray,
      gray,
      255,
    ]),
  );
  pixels[2 * 4 + 3] = 0;
  const image = { width: 4, height: 3, data: pixels } as ImageData;
  assert.equal(clearBackground(image, { x: 2, y: 0 }, 8), false);
  assert.equal(clearBackground(image, { x: 0.8, y: 0.3 }, 8), true);
  assert.deepEqual(
    [...pixels.filter((_, i) => i % 4 === 3)],
    [0, 0, 0, 255, 0, 255, 255, 255, 0, 0, 255, 255],
  );
});
