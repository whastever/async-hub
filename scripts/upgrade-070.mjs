import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import fixtures from "../tests/data/portable-fixture.ts";
import storage from "../apps/engine/src/store.ts";
import current from "../apps/engine/src/engine.ts";
import { randomUUID } from "node:crypto";

// 只接受明确指定的旧版源码副本，旧库与本机数据隔离。
if (!process.argv[2]) throw new Error("请指定本仓库 0.7.0 的干净源码副本");
const root = resolve(process.argv[2]);
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
assert.equal(manifest.name, "async-hub");
assert.equal(manifest.version, "0.7.0");
/** 同时兼容 tsx 加载历史工程时的 CommonJS 和 ESM 出口。 */
async function loadLegacy(file) {
  const imported = await import(pathToFileURL(join(root, file)).href);
  return imported.default ?? imported;
}
const old = await loadLegacy("apps/engine/src/store.ts");
const legacy = await loadLegacy("apps/engine/src/engine.ts");
const template = await loadLegacy("tests/flow-fixture.ts");
const directory = mkdtempSync(join(tmpdir(), "orbit-test-070-")),
  file = join(directory, "hub.sqlite");
// 模拟系统接口只计数，数据库里不放可用的凭据或真实网络地址。
const sends = [];
const host = {
  refresh: () => {},
  notify: () => sends.push("通知"),
  open: () => sends.push("外链"),
  unlock: async () => {
    sends.push("授权");
    throw Error("不得读取");
  },
  seal: async () => {
    throw Error("不得保存");
  },
};
/** 用原版引擎生成真实的计划、未完成运行，保留异常退出时的构建和对话。 */
async function seed() {
  const db = new old.Store(file);
  const engine = new legacy.Engine(db, host);
  try {
    const data = fixtures.migrationFixture(db);
    db.putTask({ ...data.task, on: false });
    const plan = await engine.handle({
      op: "flowSave",
      plan: template.examplePlan(["web"]),
    });
    const view = await engine.handle({
      op: "flowPreview",
      id: plan.id,
      version: plan.version,
    });
    const run = await engine.handle({
      op: "flowStart",
      token: view.token,
      grants: view.permissions.map((x) => ({ id: x.node, logs: false })),
    });
    const ci = randomUUID();
    db.putBuild({
      ...db.builds()[0],
      id: ci,
      status: "提交中",
      number: undefined,
    });
    return { ...data, plan, run, ci };
  } finally {
    engine.close();
  }
}
/** 在相同文件上连续打开两次，核对数据和活动状态，不启动真实调度。 */
async function inspect({ task, rows, space, plan, run, ci, preset, thread }) {
  const db = new storage.Store(file);
  const engine = new current.Engine(db, host);
  try {
    assert.deepEqual(db.list(task.id), rows);
    assert(db.conn(task.conn).active);
    assert.equal(db.buildPresets()[0].id, preset.id);
    assert.equal(db.build(ci).status, "提交未确认");
    assert.equal(db.chatTurns(thread)[0].status, "已停止");
    assert.equal(db.record("workspace", space.id).runs.length, 2);
    const restored = await engine.handle({ op: "flowRead", id: run.id });
    assert.equal(restored.plan.id, plan.id);
    assert.equal(restored.phase, "已暂停");
    assert.equal(db.summaries.legacy().length, 0);
    assert.equal(
      readdirSync(directory).filter((s) => s.startsWith("hub.sqlite.backup-"))
        .length,
      1,
    );
    assert.deepEqual(sends, []);
  } finally {
    engine.close();
  }
}
try {
  const data = await seed();
  await inspect(data);
  await inspect(data);
  console.log(
    "PASS 0.7.0 → 1.0.0 · 两次开库、一次备份、原基准和引用、未确认动作未发出",
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
