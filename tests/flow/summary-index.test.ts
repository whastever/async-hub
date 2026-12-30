import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../../apps/engine/src/store";
import { SummaryIndex } from "../../apps/engine/src/flow/flow-index";
import { Engine } from "../../apps/engine/src/engine";
import { runSummary, type RunSummary } from "../../packages/protocol/src";
import { examplePlan, flowFixture } from "./flow-fixture";

/** 基于同一活动运行派生已取消摘要，保留相同更新时间以覆盖排序冲突。 */
function historical(row: RunSummary) {
  return {
    ...row,
    id: randomUUID(),
    name: "退款试验",
    phase: "已取消" as const,
    action: undefined,
    due: undefined,
    pending: 0,
  };
}
test("0.8 R7 万条历史不占活动队列，稳定游标跨并发插入，查询不复制报告", async (t) => {
  const f = flowFixture(t),
    run = await f.start(await f.preview(examplePlan(["web"]))),
    base = runSummary(run),
    space = randomUUID();
  let total = 0;
  for (const n of [100, 1000, 5000, 10000]) {
    f.db.tx(() => {
      while (total < n) {
        const h = historical(base);
        f.db.putRecord("flowSummary", h.id, {
          ...h,
          space: total < 21 ? space : undefined,
          name: total === 0 ? "远处的版本%" : h.name,
        });
        total++;
      }
    });
    const measure: number[] = [],
      ticks: number[] = [];
    for (let i = 0; i < 15; i++) {
      const start = performance.now();
      const result = await f.call({ op: "flowIndex", page: { scope: "运行" } });
      measure.push(performance.now() - start);
      assert.equal(result.count, n + 1);
      assert.equal(result.runs.length, 10);
      assert(!result.plans.length && !result.agents.length);
      const tick = performance.now();
      f.engine.tick();
      ticks.push(performance.now() - tick);
    }
    const result = await f.call({ op: "flowIndex", page: { scope: "运行" } });
    const median = (values: number[]) =>
      values.sort((a, b) => a - b)[7].toFixed(3);
    t.diagnostic(
      [
        n,
        Buffer.byteLength(JSON.stringify(result)),
        median(measure),
        median(ticks),
      ].join(" | "),
    );
    assert.equal(f.db.flowHome().waiting, 1);
    assert.deepEqual(
      f.db.summaries.active(Date.now()).map((x) => x.id),
      [run.id],
    );
  }
  const page = { scope: "运行" as const, space };
  const first = f.db.summaries.page(page);
  assert.equal(first.count, 21);
  const newer = { ...historical(base), space, updated: base.updated + 5000 };
  f.db.putRecord("flowSummary", newer.id, newer);
  const second = f.db.summaries.page({ ...page, after: first.next });
  const third = f.db.summaries.page({ ...page, after: second.next });
  const ids = [...first.rows, ...second.rows, ...third.rows].map((x) => x.id);
  assert.equal(second.count, 22);
  assert.equal(ids.length, 21);
  assert.equal(new Set(ids).size, 21);
  assert(!ids.includes(newer.id));
  assert(!third.next);
  assert.equal(f.db.summaries.page({ ...page, query: "%" }).count, 1);
  assert.equal(f.db.summaries.page({ ...page, query: "已取消" }).count, 22);
  assert.throws(
    () =>
      f.db.tx(() => {
        f.db.dropRecord("flowSummary", run.id);
        throw Error("回滚");
      }),
    /回滚/,
  );
  assert.equal(f.db.flowHome().nodes, 3);
});

test("0.8 R7 旧库建索引前备份，分批补摘要，缺原文标注待核对，重启不重复迁移", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-flow-index-")),
    path = join(dir, "hub.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = flowFixture(t),
    run = await f.start(await f.preview(examplePlan(["web"])));
  const db = new Store(path);
  db.putRecord("flow", run.id, run);
  for (let i = 0; i < 102; i++) {
    const id = i === 0 ? run.id : randomUUID();
    db.putRecord("flowSummary", id, {
      ...runSummary(run),
      id,
      deadline: undefined,
    });
  }
  db.close();
  const old = new DatabaseSync(path);
  old.exec("DROP INDEX orbit_flow_history");
  old.close();
  for (let i = 0; i < 2; i++) {
    const store = new Store(path);
    const engine = new Engine(store, f.host);
    try {
      assert.equal(store.summaries.legacy().length, 0);
      assert.equal(store.summaries.active().length, 0);
      assert.equal(store.flowHome().waiting, 1);
      assert.equal(store.flowHome().rows[0].phase, "已暂停");
      assert.equal(store.flowHome().total, 102);
      const page = await engine.handle({
        op: "flowIndex",
        page: { scope: "运行" },
      });
      assert((page as { runs: RunSummary[] }).runs.some((r) => r.unavailable));
    } finally {
      engine.close();
    }
  }
  const copies = readdirSync(dir).filter((x) => x.includes(".backup-"));
  assert.equal(copies.length, 1);
  const backup = new DatabaseSync(join(dir, copies[0]), { readOnly: true });
  assert.equal(
    backup
      .prepare("SELECT * FROM sqlite_master WHERE name='orbit_flow_history'")
      .get(),
    undefined,
  );
  backup.close();
  const sql = new DatabaseSync(path, { readOnly: true });
  try {
    const plans: string[] = [];
    // 只拦截本轮临时连接的查询准备，检查执行的原 SQL，避免样例查询与实现不一致。
    const inspect = new SummaryIndex(
      new Proxy(sql, {
        get(target, key) {
          if (key === "prepare")
            return (q: string) => {
              const explain = target
                .prepare("EXPLAIN QUERY PLAN " + q)
                .all(...Array.from(q.matchAll(/\?/g), () => 1));
              plans.push(...explain.map((x) => String(x.detail)));
              return target.prepare(q);
            };
          return Reflect.get(target, key);
        },
      }),
    );
    inspect.active(Date.now());
    inspect.home();
    inspect.legacy();
    inspect.page({ scope: "运行", space: randomUUID() });
    inspect.page({ scope: "运行", query: "旧" });
    inspect.page({ scope: "计划" });
    for (const name of ["active", "due", "old", "actions", "space", "history"])
      assert(
        plans.some((p) => p.includes("orbit_flow_" + name)),
        name,
      );
    assert(
      !plans.some(
        (p) => p.includes("TEMP B-TREE") || p === "SCAN orbit_records",
      ),
      plans.join("\n"),
    );
    t.diagnostic(plans.join(" · "));
  } finally {
    sql.close();
  }
});

test("07b 建运行索引前保留完整旧时间线，可由副本重新开库且新索引不重复触发迁移",t=>{
  const dir=mkdtempSync(join(tmpdir(),"orbit-notice-index-")),file=join(dir,"hub.sqlite");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const id=randomUUID(),execution=randomUUID();
  const old=new Store(file);
  const row={id,execution,time:20,phase:"已请求",channel:"规则通知",reason:"等待回执"};
  old.putRecord("noticeTrail",id,row);old.close();
  const db=new DatabaseSync(file);
  db.exec("DROP INDEX orbit_notice_execution");
  db.close();
  for(let i=0;i<2;i++){
    const upgraded=new Store(file);
    assert.deepEqual(upgraded.traces("execution",execution),[row]);
    upgraded.close();
  }
  const copies=readdirSync(dir).filter(f=>f.includes(".backup-"));
  assert.equal(copies.length,1);
  const backup=new DatabaseSync(join(dir,copies[0]),{readOnly:true});
  assert.equal(backup.prepare("SELECT 1 FROM sqlite_master WHERE name='orbit_notice_execution'").get(),undefined);
  backup.close();
  const restored=new Store(join(dir,copies[0]));
  assert.deepEqual(restored.traces("execution",execution),[row]);
  restored.close();
});
