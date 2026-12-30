import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  mkdirSync,
  appendFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Store } from "../../apps/engine/src/store";
import { AgentBusy } from "../../apps/engine/src/agent/agent-ledger";
import {
  approveAgent,
  dispatchFixture,
  previewAgent,
  seedAgent,
  testLimits,
  type Example,
} from "./agent-dispatch-fixture";

/** 所有进程只访问本轮临时库，接收计数与提交事务互相独立。 */
function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "test.sqlite") };
}
/** 无网络的临时引擎存储。 */
function setup(t: TestContext, file = ":memory:") {
  const db = new Store(file);
  t.after(() => db.close());
  return { db, h: db.agentHistory, l: db.agentHistory.ledger };
}
/** 在另一个 Node 进程使用相同数据层争用或注入崩溃。 */
function child(file: string, phase: string, dir: string) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "tests/agent/agent-crash-child.ts", file, phase, dir],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(result.error, undefined);
  if (phase === "contend") assert.equal(result.status, 0, result.stderr);
  else assert.equal(result.signal, "SIGKILL", result.stderr);
  return result.stdout.trim();
}
test("智能体 A02/A23 分层许可、变更重检、拒绝重放与内容最小化", (t) => {
  const { db, l } = setup(t);
  const sent: string[] = [];
  for (const name of [
    "system",
    "user",
    "project",
    "agent",
    "task",
    "parent",
  ] as const) {
    for (const need of ["read", "tool", "send"] as const) {
      const f = dispatchFixture();
      seedAgent(db, f);
      f.material.outbound = true;
      f.material.policy[name].allow = f.material.policy[name].allow.filter(
        (x) => x !== need,
      );
      assert.throws(() => approveAgent(db, f), /授权/);
    }
  }
  for (const change of [
    (f: Example) => (f.material.receiver = "other"),
    (f: Example) => (f.material.account = "other"),
    (f: Example) => (f.material.model.account = "other"),
    (f: Example) => f.material.role.version++,
    (f: Example) => (f.material.policyVersion = "next"),
    (f: Example) => (f.material.fields[0].value = "altered"),
    (f: Example) => (f.material.revoked = true),
    (f: Example) => (f.material.resource = "other"),
    (f: Example) => (f.material.version = "S2"),
  ]) {
    const f = dispatchFixture();
    seedAgent(db, f);
    const id = approveAgent(db, f);
    l.reserve(id, testLimits, 4);
    change(f);
    assert.throws(() => sent.push(JSON.stringify(l.start(id, 5))));
    l.interrupt(id, 6);
    assert.equal(l.spent(f.task.taskId).actions, 0);
  }
  const f = dispatchFixture();
  seedAgent(db, f);
  const { decision } = previewAgent(db, f);
  l.decide(f.action.actionId, { ...decision, approve: false }, 3);
  assert.throws(() => l.decide(f.action.actionId, decision, 4));
  assert.throws(() => approveAgent(db, f));
  const exp = dispatchFixture();
  seedAgent(db, exp);
  const expired = approveAgent(db, exp);
  assert.throws(() => l.reserve(expired, testLimits, 800), /过期/);
  assert.equal(sent.length, 0);
  const ok = dispatchFixture();
  seedAgent(db, ok);
  Object.assign(ok.material, {
    kind: "model",
    capabilities: ok.turn.capabilities,
    account: "account",
    receiver: "receiver",
    outbound: true,
  });
  ok.action.operation = { id: "model", version: 1 };
  for (const via of ["summary", "history", "child", "next"]) {
    for (const layer of Object.values(ok.material.policy))
      if (!layer.fields.includes(via)) layer.fields.push(via);
    ok.material.fields.push({
      name: "summary",
      value: "DENIED_MARKER",
      sources: ["discussion", via],
    });
    ok.material.selected = ["summary"];
    assert.throws(() => previewAgent(db, ok), /授权/);
    ok.material.fields.at(-1)!.sources = ["version"];
    ok.material.fields.at(-1)!.value = "授权材料的摘要";
    assert.deepEqual(previewAgent(db, ok).view.requirements, ["send"]);
    ok.material.fields.pop();
  }
  ok.material.selected = ["version"];
  assert.throws(() =>
    previewAgent(db, {
      ...ok,
      input: {
        ...ok.input,
        live: () => ({ ...ok.material, autoReturn: true as never }),
      },
    }),
  );
  const id = approveAgent(db, ok);
  l.reserve(id, testLimits, 5);
  sent.push(JSON.stringify(l.start(id, 6)));
  assert.match(sent[0], /ALLOWED_MARKER/);
  assert.doesNotMatch(sent[0], /DENIED_MARKER/);
  assert.throws(() => l.start(id, 7));
  l.settle(id, ok.outcome, 8);
  assert.throws(() => approveAgent(db, ok));
});

test("智能体 A03 根任务、工作流和硬费用同时生效，未知用量与重复回执", (t) => {
  const { db, l, h } = setup(t);
  const parent = dispatchFixture();
  parent.spec.budget.actions = 1;
  parent.spec.budget.costMicros = 5;
  seedAgent(db, parent);
  l.wait(parent.action.attemptId, "待子任务", 2);
  const a = dispatchFixture(),
    b = dispatchFixture();
  seedAgent(db, a, parent);
  seedAgent(db, b, parent);
  b.material.maxCost = null;
  assert.throws(() => l.reserve(approveAgent(db, b), testLimits, 3), /预算/);
  l.interrupt(b.action.actionId, 4);
  const x = dispatchFixture();
  seedAgent(db, x, parent);
  const id = approveAgent(db, a),
    other = approveAgent(db, x);
  l.reserve(id, testLimits, 4);
  assert.throws(() => l.reserve(other, testLimits, 4), /预算/);
  l.start(id, 5);
  l.settle(id, a.outcome, 6);
  const before = h.events(a.action.runId, 0);
  l.settle(id, a.outcome, 7);
  assert.deepEqual(h.events(a.action.runId, 0), before);
  assert.equal(before.at(-1)?.usage, null);
  assert.equal(l.spent(parent.task.taskId).costMicros, 5);
  assert.equal(l.spent(parent.task.taskId).actions, 1);
  const workflow = {
    id: parent.action.runId,
    budget: { ...parent.spec.budget },
  };
  for (const index of [0, 1]) {
    const f = dispatchFixture();
    f.task.source = "workflow";
    f.spec.workflow = workflow;
    seedAgent(db, f);
    const job = approveAgent(db, f);
    if (index === 0) {
      l.reserve(job, testLimits, 3);
      l.start(job, 4);
      l.settle(job, f.outcome, 5);
    } else assert.throws(() => l.reserve(job, testLimits, 3), /预算/);
  }
});

test("智能体 A21 回执提交失败时产物、扣费、检查点共同回滚，撤权后不采纳", (t) => {
  const { db, l, h } = setup(t);
  const f = dispatchFixture();
  seedAgent(db, f);
  const id = approveAgent(db, f);
  l.reserve(id, testLimits, 3);
  l.start(id, 4);
  const before = h.read(f.action.attemptId);
  const fail = t.mock.method(h, "artifact", () => {
    throw Error("模拟提交失败");
  });
  assert.throws(() => l.settle(id, f.outcome, 5), /模拟提交失败/);
  fail.mock.restore();
  assert.equal(l.get(id).stage, "running");
  assert.deepEqual(h.read(f.action.attemptId), before);
  assert.equal(h.artifact(f.action.attemptId, "result"), undefined);
  f.material.revoked = true;
  l.settle(id, f.outcome, 6);
  assert.equal(h.read(f.action.attemptId).checkpoint.state, "已暂停");
  assert.equal(h.artifact(f.action.attemptId, "result"), undefined);
  assert.deepEqual(l.get(id).receipt?.results, []);
});

for (const phase of [
  "before",
  "reserved",
  "running",
  "sent",
  "received",
  "committed",
]) {
  test("智能体 A21 实际进程中断 " + phase, (t) => {
    const { file, dir } = folder(t);
    child(file, phase, dir);
    const f: Example = JSON.parse(readFileSync(file + ".sample", "utf8"));
    f.input.live = () => f.material;
    const { db, h, l } = setup(t, file);
    const { actionId: id, attemptId, runId } = f.action;
    /** 接收方独立持久化计数，不以数据库状态倒推是否调用。 */
    const calls = () =>
      existsSync(file + ".calls")
        ? readFileSync(file + ".calls", "utf8").length
        : 0;
    assert.equal(
      calls(),
      ["before", "reserved", "running"].includes(phase) ? 0 : 1,
    );
    const unknown = ["running", "sent", "received"].includes(phase);
    assert.deepEqual(l.recover(10), unknown ? [id] : []);
    const after = h.events(runId, 0);
    l.recover(11);
    assert.deepEqual(h.events(runId, 0), after);
    assert.throws(() => l.start(id, 12));
    if (unknown) {
      assert.equal(h.read(attemptId).checkpoint.state, "结果待核实");
      assert.equal(l.get(id).receipt, null);
      assert.equal(l.spent(f.task.taskId).actions, 1);
      assert.throws(() => l.settle(id, f.outcome, 13), /核实/);
      const resolved =
        phase === "running"
          ? {
              receipt: {
                ...f.receipt,
                status: "cancelled" as const,
                error: "not_sent",
                results: [],
              },
              artifacts: [],
            }
          : f.outcome;
      const proof = {
        by: "reviewer",
        reference: "receipt",
        notSent: phase === "running",
      };
      l.settle(id, resolved, 14, proof);
      l.settle(id, resolved, 15, proof);
      assert.equal(h.read(attemptId).checkpoint.state, "已暂停");
      assert.equal(h.artifact(attemptId, "result"), undefined);
    } else if (phase !== "committed") {
      assert.equal(l.spent(f.task.taskId).actions, 0);
      h.ledger.wait(attemptId, "待启动", 12);
      approveAgent(db, f, "background", 13);
      l.reserve(id, testLimits, 14);
      l.start(id, 15);
      appendFileSync(file + ".calls", "1");
      l.settle(id, f.outcome, 16);
    } else {
      assert.equal(l.get(id).stage, "settled");
      assert.equal(
        h.events(runId, 0).filter((e) => e.phase === "settled").length,
        1,
      );
      l.settle(id, f.outcome, 15);
    }
    assert.equal(l.get(id).stage, "settled");
    assert.equal(calls(), phase === "running" ? 0 : 1);
    assert.equal(l.spent(f.task.taskId).actions, phase === "running" ? 0 : 1);
    assert.deepEqual(l.unresolved(), []);
  });
}

test("智能体 A24 跨进程目录别名与父子写锁互斥，释放后另一进程可进入", (t) => {
  const { dir, file } = folder(t);
  const sub = join(dir, "sub"),
    alias = join(dir, "alias");
  mkdirSync(sub);
  symlinkSync(sub, alias, "dir");
  const { db, l } = setup(t, file);
  const f = dispatchFixture();
  f.material.paths = [{ path: alias, write: false }];
  seedAgent(db, f);
  const id = approveAgent(db, f);
  l.reserve(id, testLimits, 4);
  assert.equal(child(file, "contend", dir), "busy " + id);
  const other = dispatchFixture();
  seedAgent(db, other);
  other.material.paths = [{ path: sub, write: true }];
  assert.throws(
    () => l.reserve(approveAgent(db, other), testLimits, 5),
    AgentBusy,
  );
  l.interrupt(id, 6);
  assert.equal(child(file, "contend", dir), "reserved");
});

test("智能体 A03 两个独立进程同时争用最后一次工作流调用", async (t) => {
  const { file } = folder(t);
  const { l } = setup(t, file),
    scope = randomUUID();
  const children = Array.from({ length: 2 }, () =>
    spawn(
      process.execPath,
      ["--import", "tsx", "tests/agent/agent-crash-child.ts", file, "budget", scope],
      { timeout: 15000 },
    ),
  );
  const results = children.map(async (proc) => {
    const exit = once(proc, "exit");
    const [ready] = await once(proc.stdout, "data", {
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(String(ready).trim(), "ready");
    return { proc, exit };
  });
  const group = await Promise.all(results);
  const replies = group.map(async ({ proc, exit }) => {
    const output = once(proc.stdout, "data", {
      signal: AbortSignal.timeout(10000),
    });
    proc.stdin.end("go");
    const [label] = await output;
    assert.equal((await exit)[0], 0);
    return String(label).trim();
  });
  assert.deepEqual((await Promise.all(replies)).sort(), ["blocked", "settled"]);
  assert.equal(readFileSync(file + ".calls", "utf8"), "1");
  assert.equal(l.spent("workflow:" + scope).actions, 1);
});

test("智能体 A02/A22 申请模型外发前核对版本、能力和费用上限", (t) => {
  const { db, l } = setup(t);
  const f = dispatchFixture();
  f.spec.budget.costMicros = 10;
  Object.assign(f.material, {
    kind: "model",
    account: "account",
    receiver: "receiver",
    outbound: true,
  });
  f.action.operation = { id: "model", version: 1 };
  seedAgent(db, f);
  assert.throws(() => previewAgent(db, f), /能力/);
  f.material.capabilities = f.turn.capabilities;
  assert.throws(() => previewAgent(db, f), /费用/);
  f.material.capabilities.costBound = "verified";
  f.material.maxCost = null;
  const id = approveAgent(db, f);
  assert.throws(() => l.reserve(id, testLimits, 3), /预算/);
  assert.equal(l.spent(f.task.taskId).actions, 0);
  l.interrupt(id, 4);
  const next = dispatchFixture();
  seedAgent(db, next);
  const { decision } = previewAgent(db, next);
  db.agentHistory.create({ ...next.task, revision: 2, goal: "另一修订" });
  assert.throws(() => l.decide(next.action.actionId, decision, 5), /版本/);
});

test("智能体 A21/A24 未确认文件写入继续挡住重叠资源，人工核实后才释放", (t) => {
  const { dir } = folder(t);
  const { db, l } = setup(t);
  const [a, b] = [dispatchFixture(), dispatchFixture()];
  for (const f of [a, b]) {
    seedAgent(db, f);
    f.material.paths = [{ path: dir, write: true }];
  }
  const id = approveAgent(db, a),
    other = approveAgent(db, b);
  l.reserve(id, testLimits, 3);
  l.start(id, 4);
  l.interrupt(id, 5);
  assert.throws(() => l.reserve(other, testLimits, 6), AgentBusy);
  l.settle(id, a.outcome, 7, { by: "test", reference: "check" });
  l.reserve(other, testLimits, 8);
  l.interrupt(other, 9);
  assert.equal(l.spent(b.task.taskId).actions, 0);
});

test("请求台账 · 智能体行动与分层预算按关联键去重，预留不作为结算",async t=>{
  const {db,l}=setup(t);
  const f=dispatchFixture();
  Object.assign(f.material,{kind:"model",account:"account",receiver:"receiver",outbound:true,capabilities:f.turn.capabilities});
  f.spec.workflow={id:randomUUID(),budget:{...f.spec.budget}};
  f.action.operation={id:"model",version:1};
  f.outcome.receipt.usage={input:40,output:10,costMicros:3};
  seedAgent(db,f);
  const id=approveAgent(db,f);
  l.reserve(id,testLimits,3);
  l.start(id,4);
  const query={op:"chatUsage" as const,range:{from:0,to:100}};
  assert.equal(db.usage.report(query).count,0);
  l.settle(id,f.outcome,5);
  const old=db.usage.report(query);
  assert.equal(old.count,1);
  assert.equal(old.total,50);
  assert.equal(old.rows[0].settledMicros,3);
  const provider={id:randomUUID(),host:"https://test.invalid",protocol:"chat" as const};
  const meter=db.usage.meter(provider,{...provider,providerId:provider.id,model:"m",mode:"chat",effort:"auto"},{purpose:"评审",action:id,attempt:f.action.attemptId},()=>7);
  await meter.track(new AbortController().signal,async observer=>{
    observer.start();
    observer.http({usage:{prompt_tokens:40,completion_tokens:10}},40,10);
  });
  const report=db.usage.report(query);
  assert.equal(report.count,1);
  assert.equal(report.total,50);
  assert.equal(report.rows[0].purpose,"评审");
  assert.equal(report.rows[0].settledMicros,3);
  assert.equal(report.rows[0].budgetMicros,null);
  assert.equal(report.usd,undefined);
  assert.equal(l.spent(f.task.taskId).costMicros,3);
});
