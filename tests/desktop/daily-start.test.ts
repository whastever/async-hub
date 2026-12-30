import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// 直接加载命令的切换逻辑。测试只模拟应用进程返回值，不启动日用实例。
const launcher = resolve("scripts/start-daily.mjs");

test("日用启动 · 占锁后用户可取消，当前构建只清理一次", async (t) => {
  const { startDaily } = await import(pathToFileURL(launcher).href);
  const cleanup = t.mock.fn();
  const launch = t.mock.fn(async () => 75);
  const retry = t.mock.fn(async () => false);
  await startDaily({ cleanup }, launch, retry);
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(retry.mock.callCount(), 1);
  assert.equal(cleanup.mock.callCount(), 1);
});

test("日用启动 · 应用异常和启动失败都不自动重试，不遗留本次产物", async (t) => {
  const { startDaily } = await import(pathToFileURL(launcher).href);
  const retry = t.mock.fn(async () => true);
  for (const result of [1, 83, "SIGTERM", new Error("未启动")]) {
    const cleanup = t.mock.fn();
    const launch = t.mock.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    await assert.rejects(startDaily({ cleanup }, launch, retry), /异常退出|未启动/);
    assert.equal(launch.mock.callCount(), 1);
    assert.equal(cleanup.mock.callCount(), 1);
  }
  assert.equal(retry.mock.callCount(), 0);
});

test("日用启动 · 构建前拒绝指定用户目录，避免误用开发目录", () => {
  const result = spawnSync(process.execPath, [launcher, "--user-data-dir=other"], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /不接受额外启动参数/);
  assert.doesNotMatch(result.stdout, /正在独立构建/);
});
