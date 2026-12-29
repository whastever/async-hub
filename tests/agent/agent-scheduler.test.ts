import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { parseAgentTurn } from "../../apps/engine/src/agent/agent-boundary";
import { Engine, type Host } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import { defaults, type Connection } from "../../packages/protocol/src";
import {
  approveAgent,
  dispatchFixture,
  seedAgent,
  testLimits,
  type Example,
} from "./agent-dispatch-fixture";

const host: Host = {
  refresh: () => {},
  open: () => {},
  notify: () => {},
  unlock: async () => "synthetic",
  seal: async () => "fixture",
};
/** 任务引擎使用测试时钟，N 只用于复现过载与等待条件。 */
function engineFixture(t: TestContext, n: number, file = ":memory:") {
  const db = new Store(file);
  const clock = { now: 5 };
  const engine = new Engine(db, host, () => clock.now);
  t.after(() => engine.close());
  const scheduler = engine.agents;
  scheduler.configure({
    ...testLimits,
    parallel: n,
    perAccount: n,
    perTool: n,
  });
  return { db, engine, scheduler, clock, ledger: db.agentHistory.ledger };
}
/** 在所有槽位均被智能体占用时，实际提交五项监控并检测原有三路限制和同任务互斥。 */
async function monitors(engine: Engine, db: Store) {
  const c: Connection = {
    s: 0,
    id: randomUUID(),
    name: "合成服务",
    authId: randomUUID(),
    host: "https://example.test/git",
    uid: "8",
    user: "demo",
    active: true,
    tested: 1,
  };
  db.putAuth({ ...c, id: c.authId, cipher: "fixture" });
  db.putConn(c);
  let count = 0,
    peak = 0,
    calls = 0;
  engine.register("fixture", async () => {
    calls++;
    count++;
    peak = Math.max(peak, count);
    await turn();
    count--;
    return [];
  });
  const ids = Array.from({ length: 5 }, (_, i) =>
    engine.save({ ...defaults, conn: c.id, name: "监控" + i }),
  );
  const runs = ids.map((id) =>
    engine.trigger(id, "手动", undefined, "fixture"),
  );
  assert.equal(engine.trigger(ids[0]), runs[0]);
  for (
    let i = 0;
    i < 50 && runs.some((id) => db.run(id).end === undefined);
    i++
  )
    await turn();
  assert.deepEqual(
    runs.map((id) => db.run(id).result),
    Array(5).fill("成功"),
  );
  assert.deepEqual({ peak, calls }, { peak: 3, calls: 5 });
}
/** 用外部门闩控制真实异步执行器的完成顺序。 */
function gate() {
  let open!: () => void;
  const done = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { done, open };
}
for (const n of [3, 5]) {
  test(
    "智能体 A24 占槽对照、等待释放、子任务抢额与监控共存 N=" + n,
    async (t) => {
      const { db, engine, scheduler, ledger, clock } = engineFixture(t, n);
      const parents = Array.from({ length: n }, () => dispatchFixture());
      const barrier = gate();
      const retained = parents.map((f) => {
        f.spec.budget.actions = 2;
        seedAgent(db, f);
        return scheduler.submit(approveAgent(db, f), async () => {
          await barrier.done;
          return f.outcome;
        });
      });
      await turn();
      const high = dispatchFixture();
      seedAgent(db, high);
      const order: string[] = [];
      const front = scheduler.submit(
        approveAgent(db, high, "foreground"),
        async () => {
          order.push("front");
          return high.outcome;
        },
      );
      for (let i = 0; i < 3; i++) await turn();
      assert.equal(scheduler.status().active.length, n);
      assert.equal(scheduler.status().queued.length, 1);
      assert.equal(order.length, 0);
      await monitors(engine, db);
      clock.now = 9;
      barrier.open();
      await Promise.all(retained);
      await front;
      for (const p of parents) ledger.wait(p.action.attemptId, "待子任务", 10);
      assert.equal(scheduler.status().active.length, 0);
      clock.now = 12;
      const children = parents.map((p) => {
        const f = dispatchFixture();
        seedAgent(db, f, p);
        return f;
      });
      const last = dispatchFixture();
      seedAgent(db, last, parents[0]);
      const running = children.map((f) =>
        scheduler.submit(approveAgent(db, f), async () => {
          order.push("child");
          await turn();
          return f.outcome;
        }),
      );
      const extra = scheduler.submit(approveAgent(db, last), async () => {
        order.push("extra");
        return last.outcome;
      });
      await assert.rejects(extra, /预算/);
      await Promise.all(running);
      assert.deepEqual(order, ["front", ...Array(n).fill("child")]);
      for (const p of parents) {
        ledger.wait(p.action.attemptId, "待启动", 20);
        assert.equal(ledger.spent(p.task.taskId).actions, 2);
        assert.equal(
          db.agentHistory.events(p.action.runId, 0).at(-1)?.elapsedMs,
          10,
        );
      }
      assert.deepEqual(scheduler.status(), { active: [], queued: [] });
    },
  );
}

test("智能体 A24 持续前台到达时定时请求提升，同级先进先出", async (t) => {
  const { db, scheduler } = engineFixture(t, 1);
  const order: number[] = [];
  const submits: Promise<unknown>[] = [];
  /** 前台每完成一步就加入另一个新请求，保持定时任务面临持续争用。 */
  function add(i: number) {
    const f = dispatchFixture();
    seedAgent(db, f);
    submits.push(
      scheduler.submit(
        approveAgent(db, f, i === -1 ? "scheduled" : "foreground"),
        async () => {
          order.push(i);
          if (i >= 0 && i < 8) add(i + 2);
          return f.outcome;
        },
      ),
    );
  }
  add(-1);
  add(0);
  add(1);
  await turn();
  await Promise.all(submits);
  assert.deepEqual(order, [0, 1, -1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test("智能体 A03/A24 取消父任务传递到子树，阻止队列和新预留，晚到结果只核账", async (t) => {
  const { db, ledger, scheduler } = engineFixture(t, 1);
  const p = dispatchFixture();
  seedAgent(db, p);
  ledger.wait(p.action.attemptId, "待子任务", 2);
  const children = [dispatchFixture(), dispatchFixture(), dispatchFixture()];
  const ids = children.map((f) => {
    seedAgent(db, f, p);
    return approveAgent(db, f);
  });
  const block = gate();
  let calls = 0,
    aborted = false;
  const inFlight = scheduler.submit(ids[0], async (_, signal) => {
    calls++;
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    await block.done;
    return children[0].outcome;
  });
  const next = scheduler.submit(ids[1], async () => {
    calls++;
    return children[1].outcome;
  });
  await turn();
  scheduler.cancel(p.task.taskId);
  assert.equal(aborted, true);
  assert.equal(scheduler.status().active.length, 1);
  assert.equal(await next, "cancelled");
  assert.throws(() => ledger.reserve(ids[2], testLimits, 6));
  block.open();
  await inFlight;
  assert.equal(calls, 1);
  assert.equal(ledger.spent(p.task.taskId).actions, 1);
  assert.equal(ledger.get(ids[0]).receipt?.results.length, 0);
  assert.throws(() => approveAgent(db, children[1]));
  assert.equal(
    db.agentHistory.read(children[0].action.attemptId).checkpoint.state,
    "已取消",
  );
  assert.equal(
    db.agentHistory.read(p.action.attemptId).checkpoint.state,
    "已取消",
  );
});

test("智能体 A25 退出握手等待可取消动作，超时结果待核实，迟到回执不写已关闭库", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-stop-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, "data.sqlite");
  const { engine, scheduler, db, clock } = engineFixture(t, 2, file);
  const block = gate();
  const slow = dispatchFixture(),
    fast = dispatchFixture(),
    queued = dispatchFixture();
  /** 三项使用同一引擎，分别模拟未应答、正常停止和尚未派发。 */
  const prepare = (f: Example) => {
    seedAgent(db, f);
    return approveAgent(db, f);
  };
  let cancelled = 0;
  const a = scheduler.submit(prepare(slow), async (_, signal) => {
    signal.addEventListener("abort", () => cancelled++);
    await block.done;
    return slow.outcome;
  });
  const b = scheduler.submit(prepare(fast), async (_, signal) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => {
        cancelled++;
        resolve();
      }),
    );
    return fast.outcome;
  });
  const c = scheduler.submit(prepare(queued), async () =>
    assert.fail("不可开始"),
  );
  await turn();
  clock.now = 18;
  const stopping = engine.shutdown(20);
  assert.equal(stopping, engine.shutdown(20));
  assert.throws(
    () => scheduler.submit("other", async () => slow.outcome),
    /停止/,
  );
  await assert.rejects(engine.handle({ op: "state" }), /停止/);
  await stopping;
  assert.equal(cancelled, 2);
  assert.deepEqual(await Promise.all([a, b, c]), [
    "unknown",
    "settled",
    "released",
  ]);
  const reopened = new Store(file);
  try {
    const h = reopened.agentHistory;
    assert.deepEqual(h.ledger.recover(29), [slow.action.actionId]);
    assert.equal(h.read(slow.action.attemptId).checkpoint.state, "结果待核实");
    assert.equal(h.events(fast.action.runId, 0).at(-1)?.phase, "shutdown");
    assert.equal(h.ledger.spent(queued.task.taskId).actions, 0);
    const events = h.events(slow.action.runId, 0);
    assert.deepEqual(
      events.map((x) => x.sequence),
      [1, 2, 3, 4, 5],
    );
    assert.equal(events.at(-1)?.category, "close");
    assert.equal(events.at(-1)?.elapsedMs, 13);
    assert.deepEqual(h.events(slow.action.runId, 3), events.slice(3));
    assert.doesNotMatch(JSON.stringify(events), /MARKER|gitlab|owner/);
    block.open();
    await turn();
    assert.deepEqual(h.events(slow.action.runId, 0), events);
  } finally {
    reopened.close();
  }
});

test("智能体 A20/A23 合法轮次只发送一次，模型仅收到选定字段，审批不可迁移", async (t) => {
  const { db, scheduler, ledger } = engineFixture(t, 2);
  const f = dispatchFixture();
  const proposal = parseAgentTurn(f.turn, f.end);
  assert.equal(proposal.action.type, "tool_call");
  if (proposal.action.type !== "tool_call") throw Error("缺少预期行动");
  assert.deepEqual(f.action.operation, proposal.action.tool);
  const received: string[] = [];
  seedAgent(db, f);
  const read = approveAgent(db, f);
  await scheduler.submit(read, async (payload) => {
    assert.equal(payload.kind, "read");
    assert.equal(
      payload.resource,
      proposal.action.type === "tool_call" ? proposal.action.resource : "",
    );
    return f.outcome;
  });
  assert.throws(() => scheduler.submit(read, async () => f.outcome));
  const actionId = randomUUID(),
    roundId = randomUUID();
  Object.assign(f.action, {
    actionId,
    roundId,
    grantId: randomUUID(),
    reservationId: randomUUID(),
    operation: { id: "model", version: 1 },
  });
  Object.assign(f.material, {
    kind: "model",
    account: "account",
    receiver: "receiver",
    outbound: true,
    capabilities: f.turn.capabilities,
  });
  assert.throws(() => scheduler.submit(actionId, async () => f.outcome));
  f.receipt = {
    ...f.receipt,
    actionId,
    roundId,
    results: [],
    usage: { input: 9, output: 4, costMicros: 2 },
  };
  const send = approveAgent(db, f);
  await scheduler.submit(send, async (payload) => {
    received.push(JSON.stringify(payload.fields));
    return { receipt: f.receipt, artifacts: [] };
  });
  assert.throws(() => scheduler.submit(send, async () => f.outcome));
  assert.deepEqual(received, ['[{"name":"version","value":"ALLOWED_MARKER"}]']);
  assert.equal(ledger.spent(f.task.taskId).models, 1);
  assert.deepEqual(
    db.agentHistory.events(f.action.runId, 0).at(-1)?.usage,
    f.receipt.usage,
  );
});

test("智能体 A24 同账号模型限流，阻塞者可查，其他资源仍能推进", async (t) => {
  const { db, scheduler } = engineFixture(t, 3);
  scheduler.configure({ ...testLimits, perAccount: 1 });
  const barrier = gate(),
    order: number[] = [];
  const actions = [dispatchFixture(), dispatchFixture(), dispatchFixture()];
  const jobs = actions.map((f, i) => {
    if (i < 2) {
      f.action.operation = { id: "model", version: 1 };
      Object.assign(f.material, {
        kind: "model",
        account: "account",
        receiver: "receiver",
        outbound: true,
        capabilities: f.turn.capabilities,
      });
    }
    seedAgent(db, f);
    return scheduler.submit(approveAgent(db, f), async () => {
      order.push(i);
      if (!i) await barrier.done;
      return f.outcome;
    });
  });
  await turn();
  assert.deepEqual(order, [0, 2]);
  assert.equal(scheduler.status().queued[0].holder, actions[0].action.actionId);
  barrier.open();
  await Promise.all(jobs);
  assert.deepEqual(order, [0, 2, 1]);
});
