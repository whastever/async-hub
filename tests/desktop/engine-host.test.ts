import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  statSync,
  symlinkSync,
  linkSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  engineBeatMs,
  request,
  type EngineBeat,
} from "../../packages/protocol/src";
import { EngineMonitor } from "../../apps/desktop/src/main/app/engine-host";
import {
  acquireEngineLease,
  EngineLeaseError,
} from "../../apps/engine/src/data/engine-lease";
import { DevelopmentProfileError } from "../../apps/engine/src/data/development-store";

/** 从可控时钟生成只含运行身份的采样，不需要等待真实超时。 */
function sample(instance: string, sequence: number): EngineBeat {
  return {
    instance,
    sequence,
    pid: 27,
    at: Date.now(),
    work: [{ kind: "对话", id: "a", stage: "执行中" }],
  };
}

test("引擎宿主 · 超时只标延迟，旧心跳、旧进程及不同进程号都不能接管", () => {
  let elapsed = 0;
  const monitor = new EngineMonitor(() => elapsed);
  const id = monitor.start();
  assert.equal(monitor.status().state, "启动中");
  assert.ok(monitor.accept(sample(id, 1)));
  elapsed += engineBeatMs * 3 - 1;
  assert.equal(monitor.status().state, "正常");
  assert.equal(monitor.accept(sample(id, 1)), false);
  elapsed += 1;
  assert.equal(monitor.status().state, "心跳延迟");
  assert.equal(monitor.accept({ ...sample(id, 2), pid: 29 }), false);
  assert.throws(() => monitor.start());
  assert.deepEqual(monitor.status().current?.work, sample(id, 1).work);
  assert.ok(monitor.accept(sample(id, 3)));
  assert.equal(monitor.status().state, "正常");
  monitor.exit(id, 1);
  assert.equal(monitor.status().state, "失联");
  const next = monitor.start();
  assert.notEqual(next, id);
  assert.equal(monitor.accept(sample(id, 9)), false);
  monitor.exit(id, 1);
  assert.equal(monitor.status().current?.instance, next);
  monitor.exit(next, 2);
  const third = monitor.start();
  assert.ok(
    monitor.accept({ ...sample(third, 1), work: [] }, [
      { kind: "对话", id: "a", stage: "结果待核对" },
    ]),
  );
  assert.equal(monitor.status().previous?.instance, id);
  assert.equal(monitor.status().previous?.work[0].id, "a");
  assert.equal(monitor.status().recovered[0].stage, "结果待核对");
  assert.equal(monitor.status().current?.work.length, 0);
  monitor.stop();
  monitor.exit(third, 0);
  assert.equal(monitor.status().state, "退出中");
  assert.equal(monitor.accept(sample(third, 10)), false);
  assert.throws(() => monitor.start());
});

test("引擎宿主 · 状态是无参只读操作，不能经渲染进程选择锁文件、重启或冒认心跳", () => {
  assert.ok(request.safeParse({ op: "engineStatus" }).success);
  for (const ext of [
    { file: "other" },
    { restart: true },
    { beat: sample("old", 4) },
  ])
    assert.equal(
      request.safeParse({ op: "engineStatus", ...ext }).success,
      false,
    );
});

test("引擎宿主 · 空旁库独占、不同目录独立、释放后可重启且业务库未被打开", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orbit-owner-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "hub.sqlite");
  const a = acquireEngineLease(file);
  try {
    assert.throws(() => acquireEngineLease(file), EngineLeaseError);
    assert.equal(existsSync(file+".writer-journal"),false);
    acquireEngineLease(join(root, "separate.sqlite")).close();
    assert.throws(() => acquireEngineLease(file), EngineLeaseError);
  } finally {
    a.close();
  }
  assert.equal(statSync(file + ".writer").size, 0);
  acquireEngineLease(file).close();
  assert.equal(existsSync(file), false);
});

test("引擎宿主 · 开发库身份不符、非空文件、链接与不明日志拒绝使用，原文件不变", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orbit-foreign-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "hub.sqlite");
  assert.throws(
    () => acquireEngineLease(file, { id: "other", root }),
    DevelopmentProfileError,
  );
  assert.equal(existsSync(file + ".writer"), false);
  const stranger = file + ".writer";
  writeFileSync(stranger, "保留原文件");
  const empty = join(root, "empty");
  writeFileSync(empty, "");
  symlinkSync(empty, file + "-link.writer");
  linkSync(empty, file + "-hard.writer");
  writeFileSync(file + "-other.writer-journal", "旧日志");
  for (const suffix of ["", "-link", "-hard", "-other"])
    assert.throws(() => acquireEngineLease(file + suffix), EngineLeaseError);
  assert.equal(readFileSync(stranger, "utf8"), "保留原文件");
  assert.equal(statSync(empty).size, 0);
});
