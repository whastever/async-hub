import assert from "node:assert/strict";
import test from "node:test";
import { chatRelativeTime } from "../../apps/desktop/src/renderer/chat/chat-time";

test("对话侧栏按完整分钟、小时、天、周和年显示，跨日不提前进位", () => {
  const now = new Date(2026, 11, 25, 0, 1).getTime();
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  for (const [elapsed, expected] of [
    [0, "刚刚"],
    [minute - 1, "刚刚"],
    [minute, "1分钟前"],
    [hour - 1, "59分钟前"],
    [hour, "1小时前"],
    [day - 1, "23小时前"],
    [day, "1天前"],
    [7 * day - 1, "6天前"],
    [7 * day, "1周前"],
    [31 * day, "4周前"],
    [365 * day - 1, "52周前"],
    [365 * day, "1年前"],
    [730 * day, "2年前"],
  ] as const) {
    assert.equal(chatRelativeTime(now - elapsed, now), expected);
  }
});

test("对话侧栏保留无时间占位，更新时间略超前时不显示负数", () => {
  const now = Date.now();
  assert.equal(chatRelativeTime(0, now), "—");
  assert.equal(chatRelativeTime(NaN, now), "—");
  assert.equal(chatRelativeTime(now + 1000, now), "刚刚");
});
