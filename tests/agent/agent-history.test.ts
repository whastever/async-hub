import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { agentFixture } from "./agent-fixture";
import { Store, DatabaseUpgradeError } from "../../apps/engine/src/store";
import { examplePlan, flowFixture, supply } from "../flow/flow-fixture";
import type { FlowRun } from "../../packages/protocol/src";

/** 通过旧编排入口完成规则判断与签收，向临时 v3 库写入签收快照和旧对话。 */
async function legacyHistory(t: TestContext) {
  const f = flowFixture(t);
  const run = await supply(
    await f.start(await f.preview(examplePlan())),
    f.post,
  );
  assert.equal(run.report?.grade, "通过");
  const signed = await f.call({
    op: "flowSign",
    id: run.id,
    at: run.report!.time,
    exceptions: [],
    by: "合成复核人",
    reason: "核对旧计划",
  });
  const dir = mkdtempSync(join(tmpdir(), "orbit-agent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "history.sqlite");
  const db = new Store(file);
  const thread = randomUUID();
  const choice = {
    providerId: randomUUID(),
    model: "mock",
    mode: "chat",
    effort: "auto",
    host: "https://example.test",
    protocol: "chat",
  } as const;
  try {
    db.putRecord("flow", run.id, signed);
    db.putChatThread({
      id: thread,
      choice,
      updated: 1,
      pinned: false,
      archived: false,
      title: "旧对话",
    });
    db.putChatTurn(thread, {
      id: randomUUID(),
      input: { text: "旧问题", files: [] },
      time: 1,
      providerName: "合成",
      choice,
      status: "已完成",
      reply: "旧回复",
    });
  } finally {
    db.close();
  }
  // 模拟没有新增表的 v3 旧库，保留旧引擎实际写出的历史数据。
  const old = new DatabaseSync(file);
  try {
    old.exec(
      "DROP TABLE agent_charges; DROP TABLE agent_dispatch; DROP TABLE agent_plans; DROP TABLE agent_artifacts; DROP TABLE agent_events; DROP TABLE agent_attempts; DROP TABLE agent_tasks;",
    );
  } finally {
    old.close();
  }
  const copies = () => readdirSync(dir).filter((x) => x.includes(".backup-"));
  return {
    file,
    copies,
    thread,
    signed: JSON.parse(JSON.stringify(signed)) as FlowRun,
  };
}

test("智能体基线 保留旧计划、角色、签收规则报告和历史对话", async (t) => {
  const { file, thread, signed, copies } = await legacyHistory(t);
  const db = new Store(file);
  try {
    assert.deepEqual(db.record("flow", signed.id), signed);
    assert.ok(signed.plan.agents.length);
    assert.ok(signed.signed);
    assert.equal(db.chatThread(thread).title, "旧对话");
    assert.equal(db.chatTurns(thread)[0].reply, "旧回复");
  } finally {
    db.close();
  }
  assert.equal(copies().length, 1);
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(raw.prepare("PRAGMA user_version").get()?.user_version, 3);
  } finally {
    raw.close();
  }
});

test("智能体迁移 保护失败不建表，建表冲突回滚，原库和保护副本均保留旧签收", async (t) => {
  const { file, signed, copies } = await legacyHistory(t);
  const protect = t.mock.method(Store.prototype, "protect", () => {
    throw Error("模拟写入失败");
  });
  assert.throws(
    () => new Store(file),
    (e) => e instanceof DatabaseUpgradeError && !e.protectedCopy,
  );
  protect.mock.restore();
  assert.equal(copies().length, 0);
  const old = new DatabaseSync(file);
  try {
    assert.equal(
      old.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_tasks'").get(),
      undefined,
    );
    old.exec("CREATE INDEX agent_events ON orbit_records(id)");
  } finally {
    old.close();
  }
  assert.throws(
    () => new Store(file),
    (e) => e instanceof DatabaseUpgradeError && e.protectedCopy,
  );
  assert.equal(copies().length, 1);
  for (const path of [file, join(file, "..", copies()[0])]) {
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        raw
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name LIKE 'agent_%'",
          )
          .get(),
        undefined,
      );
      assert.deepEqual(
        JSON.parse(
          String(
            raw
              .prepare(
                "SELECT data FROM orbit_records WHERE kind='flow' AND id=?",
              )
              .get(signed.id)?.data,
          ),
        ),
        signed,
      );
    } finally {
      raw.close();
    }
  }
});

test("智能体历史 检查点和事件共同提交，重启保留产物及旧计划且无可执行授权", async (t) => {
  const { file, copies } = await legacyHistory(t);
  const { task, spec, plan, checkpoint, event, artifact } = agentFixture();
  const db = new Store(file);
  const h = db.agentHistory;
  const { attemptId, runId } = checkpoint;
  const next = {
    checkpoint: {
      ...checkpoint,
      sequence: 2,
      state: "待复核" as const,
      refs: [artifact.ref],
      planRevision: 2,
    },
    plan: { ...plan, revision: 2, parent: 1, reason: "补齐覆盖" },
    event: {
      ...event,
      sequence: 2,
      state: "待复核" as const,
      category: "review" as const,
      time: 2,
      actionId: artifact.actionId,
    },
    artifacts: [artifact],
  };
  try {
    assert.deepEqual(h.create(task), task);
    const duplicate = randomUUID();
    assert.deepEqual(
      h.create({ ...task, taskId: duplicate, rootId: duplicate }),
      task,
    );
    assert.throws(() => h.create({ ...task, goal: "改动" }), /来源冲突/);
    h.begin(spec, plan, checkpoint, event);
    assert.throws(
      () => h.advance({ ...next, event: { ...next.event, sequence: 3 } }),
      /事件与检查点/,
    );
    assert.equal(h.artifact(attemptId, artifact.ref), undefined);
    assert.equal(h.events(runId, 1).length, 0);
    assert.throws(() => h.plan(attemptId, 2));
    assert.deepEqual(h.read(attemptId).checkpoint, checkpoint);
    assert.throws(() => h.advance({ ...next, artifacts: [] }), /引用无效/);
    assert.throws(
      () =>
        h.advance({
          ...next,
          checkpoint: {
            ...next.checkpoint,
            remaining: { ...spec.budget, tools: 10 },
          },
        }),
      /额度/,
    );
    h.advance(next);
    assert.throws(() => h.advance(next), /失效/);
  } finally {
    db.close();
  }
  const restored = new Store(file);
  try {
    const r = restored.agentHistory;
    assert.deepEqual(r.read(attemptId), {
      task,
      spec,
      plan: next.plan,
      checkpoint: next.checkpoint,
    });
    assert.deepEqual(r.plan(attemptId, 1), plan);
    assert.deepEqual(r.artifact(attemptId, artifact.ref), artifact);
    assert.deepEqual(r.events(runId, 0), [event, next.event]);
    assert.deepEqual(r.events(runId, 1), [next.event]);
    assert.equal(copies().length, 1);
  } finally {
    restored.close();
  }
  const raw = new DatabaseSync(file);
  try {
    raw.prepare("DELETE FROM agent_artifacts WHERE attempt=?").run(attemptId);
  } finally {
    raw.close();
  }
  const broken = new Store(file);
  try {
    assert.throws(() => broken.agentHistory.read(attemptId), /引用无效/);
  } finally {
    broken.close();
  }
});

test("智能体历史 新尝试必须衔接已结束的旧代次，迟到回调不覆盖", (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const h = db.agentHistory;
  const { task, spec, plan, checkpoint, event } = agentFixture();
  h.create(task);
  h.begin(spec, plan, checkpoint, event);
  const newAttempt = { attemptId: randomUUID(), generation: 2 };
  const begin = () =>
    h.begin(
      spec,
      { ...plan, ...newAttempt },
      { ...checkpoint, ...newAttempt, sequence: 3 },
      { ...event, ...newAttempt, sequence: 3 },
    );
  assert.throws(begin);
  const finish = {
    checkpoint: { ...checkpoint, sequence: 2, state: "已取消" as const },
    event: {
      ...event,
      sequence: 2,
      state: "已取消" as const,
      category: "close" as const,
    },
    artifacts: [],
  };
  h.advance(finish);
  begin();
  assert.throws(() => h.advance(finish), /失效/);
  assert.equal(h.read(checkpoint.attemptId).checkpoint.state, "已取消");
  assert.equal(
    h.events(checkpoint.runId, 2)[0].attemptId,
    newAttempt.attemptId,
  );
});

test("智能体历史 未核实结果不能直接恢复或换代重试", (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const h = db.agentHistory;
  const { task, spec, plan, checkpoint, event } = agentFixture();
  h.create(task);
  h.begin(spec, plan, checkpoint, event);
  h.advance({
    checkpoint: { ...checkpoint, sequence: 2, state: "结果待核实" },
    event: { ...event, sequence: 2, state: "结果待核实" },
    artifacts: [],
  });
  assert.throws(
    () =>
      h.advance({
        checkpoint: { ...checkpoint, sequence: 3, state: "执行中" },
        event: { ...event, sequence: 3, state: "执行中" },
        artifacts: [],
      }),
    /先核实/,
  );
  const retry = { attemptId: randomUUID(), generation: 2 };
  h.advance({
    checkpoint: { ...checkpoint, sequence: 3, state: "结果待核实" },
    event: { ...event, sequence: 3, state: "结果待核实" },
    artifacts: [],
  });
  assert.throws(() =>
    h.begin(
      spec,
      { ...plan, ...retry },
      { ...checkpoint, ...retry, sequence: 4 },
      { ...event, ...retry, sequence: 4 },
    ),
  );
  const other = { runId: randomUUID(), attemptId: randomUUID() };
  assert.throws(
    () =>
      h.begin(
        spec,
        { ...plan, ...other },
        { ...checkpoint, ...other },
        { ...event, ...other },
      ),
    /尚未结束/,
  );
  assert.equal(h.read(checkpoint.attemptId).checkpoint.state, "结果待核实");
});
