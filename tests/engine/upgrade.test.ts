import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Store, DatabaseUpgradeError } from "../../apps/engine/src/store";
import { seedDelivery } from "./iteration-fixture";

/** 仅在测试目录模拟缺失索引的旧库与升级过程中的建索引冲突。 */
function upgradeFixture(t: TestContext, conflict = false) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-upgrade-")),
    path = join(dir, "hub.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new Store(path);
  const { task, space, rows, auth } = seedDelivery(db);
  db.close();
  const old = new DatabaseSync(path);
  old.exec("DROP INDEX orbit_flow_history; DROP INDEX orbit_flow_space");
  if (conflict) old.exec("CREATE TABLE orbit_flow_space(id TEXT)");
  old.close();
  const copies = () =>
    readdirSync(dir).filter((x) => x.startsWith("hub.sqlite.backup-"));
  return { dir, path, task, space, rows, auth, copies };
}

/** 在关闭后的原库与独立副本中核对业务记录和事务回滚，避免误用升级后的数据库代替原件。 */
function verifyBefore(path: string, task: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(
      db.prepare("PRAGMA integrity_check").get()?.integrity_check,
      "ok",
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name IN ('orbit_flow_history','orbit_flow_space')",
        )
        .get()?.n,
      0,
    );
    assert.equal(
      db
        .prepare(
          "SELECT json_array_length(data) AS n FROM snapshots WHERE id=?",
        )
        .get(task)?.n,
      3,
    );
  } finally {
    db.close();
  }
}
test("1.0 升级前保护失败时不建索引，不声称已有可用副本", (t) => {
  const f = upgradeFixture(t);
  const mock = t.mock.method(Store.prototype, "protect", () => {
    throw new Error("测试目录写入失败");
  });
  assert.throws(
    () => new Store(f.path),
    (e) =>
      e instanceof DatabaseUpgradeError &&
      !e.protectedCopy &&
      !e.message.includes("测试目录"),
  );
  mock.mock.restore();
  assert.deepEqual(f.copies(), []);
  verifyBefore(f.path, f.task.id);
  const db = new Store(f.path);
  assert.deepEqual(db.list(f.task.id), f.rows);
  db.close();
  assert.equal(f.copies().length, 1);
});
test("1.0 迁移中途失败回滚，独立副本可核对、重启只升级一次且旧基准不变", (t) => {
  const f = upgradeFixture(t, true);
  assert.throws(
    () => new Store(f.path),
    (e) =>
      e instanceof DatabaseUpgradeError &&
      e.protectedCopy &&
      !e.message.includes("orbit_flow_space"),
  );
  assert.equal(f.copies().length, 1);
  verifyBefore(f.path, f.task.id);
  const copy = join(f.dir, f.copies()[0]),
    trial = join(f.dir, "isolated.sqlite");
  verifyBefore(copy, f.task.id);
  copyFileSync(copy, trial);
  // 只从独立副本撤去测试注入的冲突，模拟修正后的升级，保留原数据目录。
  const edited = new DatabaseSync(trial);
  edited.exec("DROP TABLE orbit_flow_space");
  edited.close();
  for (let i = 0; i < 2; i++) {
    const db = new Store(trial);
    try {
      assert.deepEqual(db.list(f.task.id), f.rows);
      assert.deepEqual(db.task(f.task.id), f.task);
      assert.equal(db.conn(f.task.conn).authId, f.auth.id);
      assert.equal(db.builds().length, 2);
      assert.equal(
        db.record<{ name: string }>("workspace", f.space.id)?.name,
        f.space.name,
      );
    } finally {
      db.close();
    }
  }
  assert.equal(
    readdirSync(f.dir).filter((x) => x.startsWith("isolated.sqlite.backup-"))
      .length,
    1,
  );
  verifyBefore(f.path, f.task.id);
  verifyBefore(copy, f.task.id);
});
