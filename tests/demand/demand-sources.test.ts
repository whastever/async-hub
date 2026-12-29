import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Store, DatabaseUpgradeError } from "../../apps/engine/src/store";
import {
  sourceTriggers,
  type SourceRefKey,
} from "../../apps/engine/src/demand/demand-sources";

/** 临时文件库用于故障注入、保护副本和真实关闭重开。 */
function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-sources-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { file: join(dir, "test.sqlite"), dir };
}
/** 生成仅含合成材料的模型回包与来源，写入采用正式消息相同的事务。 */
function turn(
  db: Store,
  sources: string[] = [],
  resources: SourceRefKey[] = [],
) {
  const id = randomUUID(),
    row = {
      id,
      room: randomUUID(),
      time: 1,
      revision: 1,
      question: "PRIVATE",
      answer: "COPY",
      proof: { sources, resources },
    };
  db.tx(() => {
    db.demandSources.index(row);
    db.putRecord("demandTurn", id, row);
  });
  return id;
}
test("T6.21 解除关联只影响实际消费者，受保护证据须先解除引用", (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const a = turn(db),
    b = turn(db, [a]),
    c = turn(db, [a, b]),
    d = turn(db);
  const graph = db.demandSources;
  graph.protect(c, "报告 V1", true);
  assert.deepEqual(new Set(graph.impact(a).turns), new Set([a, b, c]));
  assert.throws(() => graph.detach(a), /报告 V1/);
  assert.equal(graph.denied(a), false);
  graph.protect(c, "报告 V1", false);
  graph.detach(a);
  for (const id of [a, b, c]) {
    assert.equal(graph.denied(id), true);
    assert.doesNotMatch(
      JSON.stringify(db.record("demandTurn", id)),
      /PRIVATE|COPY|proof/,
    );
  }
  assert.equal(graph.denied(d), false);
  assert.match(JSON.stringify(db.record("demandTurn", d)), /PRIVATE/);
});
test("T6.21 撤权先持久阻断，模拟清理中断，重启继续，独立数据保留", (t) => {
  const { file } = temporary(t);
  let db = new Store(file);
  const key = randomUUID();
  db.putRecord("kbSource", key, { id: key });
  const a = turn(db, [], [`kbSource:${key}`]),
    b = turn(db, [a]),
    other = turn(db);
  db.demandSources.protect(b, "待核实", true);
  db.dropRecord("kbSource", key);
  assert.equal(db.demandSources.denied(b), true);
  const raw = new DatabaseSync(file);
  try {
    raw.exec(
      "CREATE TRIGGER inject_error BEFORE UPDATE ON orbit_records WHEN old.kind='demandTurn' BEGIN SELECT RAISE(ABORT,'中断'); END",
    );
    assert.throws(() => db.demandSources.clean(), /中断/);
    assert.equal(db.demandSources.resumeCleanup(), false);
    assert.equal(db.demandSources.denied(other), false);
    assert.equal(db.demandSources.denied(a), true);
    raw.exec("DROP TRIGGER inject_error");
  } finally {
    raw.close();
    db.close();
  }
  db = new Store(file);
  try {
    for (const id of [a, b])
      assert.doesNotMatch(
        JSON.stringify(db.record("demandTurn", id)),
        /COPY|PRIVATE/,
      );
    assert.deepEqual(db.demandSources.impact(a).protectedBy, ["待核实"]);
    assert.match(JSON.stringify(db.record("demandTurn", other)), /COPY/);
  } finally {
    db.close();
  }
});
test("T6.21 记忆撤权和删除连续触发不重复处置，旧版不可经新回复复用", (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const key = randomUUID();
  db.putRecord("kbMemory", key, { revision: 1 });
  const first = turn(db, [], [`kbMemory:${key}`]);
  db.putRecord("kbMemory", key, { revision: 2 });
  assert.equal(db.demandSources.denied(first), true);
  const second = turn(db, [], [`kbMemory:${key}`]);
  assert.equal(db.demandSources.denied(second), false);
  db.putRecord("kbBlocked", key, {});
  db.dropRecord("kbMemory", key);
  assert.equal(db.demandSources.denied(second), true);
  assert.equal(db.demandSources.denied(turn(db, [first])), true);
});
test("T6.21 缺表升级先保护，冲突回滚原库，重试补回旧引用", (t) => {
  const { dir, file } = temporary(t),
    db = new Store(file);
  const a = turn(db),
    b = turn(db, [a]);
  db.close();
  const raw = new DatabaseSync(file);
  for (const key of sourceTriggers) raw.exec("DROP TRIGGER " + key);
  raw.exec(
    "DROP TABLE demand_links;CREATE INDEX demand_links ON orbit_records(id)",
  );
  raw.close();
  assert.throws(
    () => new Store(file),
    (e) => e instanceof DatabaseUpgradeError && e.protectedCopy,
  );
  const backups = readdirSync(dir).filter((x) => x.includes(".backup-"));
  assert.equal(backups.length, 1);
  for (const path of [file, join(dir, backups[0])]) {
    const stored = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        stored
          .prepare(
            "SELECT count(*) n FROM orbit_records WHERE kind='demandTurn'",
          )
          .get()?.n,
        2,
      );
      assert.equal(
        stored
          .prepare("SELECT type FROM sqlite_master WHERE name='demand_links'")
          .get()?.type,
        "index",
      );
    } finally {
      stored.close();
    }
  }
  const repair = new DatabaseSync(file);
  repair.exec("DROP INDEX demand_links");
  repair.close();
  const reopened = new Store(file);
  try {
    assert.ok(reopened.demandSources.impact(a).turns.includes(b));
  } finally {
    reopened.close();
  }
});

test("T8.5 A75 授权来源的清理延伸至子项回复，保留独立消耗",t=>{
 const db=new Store(":memory:");t.after(()=>db.close());
 const source=turn(db),action=randomUUID();
 db.demandSources.indexChild(action,[source]);
 db.putRecord("demandChild",action,{action,answer:"PRIVATE_CHILD",usage:{input:4}});
 db.demandSources.detach(source);
 const saved=db.record<{answer?:string,usage:{input:number}}>("demandChild",action)!;
 assert.equal(saved.answer,undefined);assert.equal(saved.usage.input,4);
 assert.ok(db.demandSources.denied(action));
});
