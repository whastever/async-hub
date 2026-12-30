import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Store } from "../../apps/engine/src/store";
import { Engine, type Host } from "../../apps/engine/src/engine";
import type { ChatReplies, ChatRequest, Result } from "@orbit/protocol";

/** 用一次性根目录隔离 WAL、保护副本和会话镜像。 */
function location(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orbit-outbox-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "hub.sqlite");
}

/** 用实际关闭后重开的引擎接收命令，所有请求只进入内存中的协议替身。 */
function open(t: TestContext, file: string) {
  const db = new Store(file);
  const engine = new Engine(db, {
    refresh: () => {},
    notify: () => {},
    open: () => {},
  } as unknown as Host);
  t.after(() => engine.close());
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)).messages.at(-1).content);
      return Response.json({
        choices: [{ message: { content: "完成" }, finish_reason: "stop" }],
      });
    },
  );
  /** 对齐引擎运行时的请求和回执类型。 */
  async function call<T extends ChatRequest>(command: T) {
    return (await engine.handle(command)) as Result<T>;
  }
  /** 等待当前会话的实际终态，不使用固定网络延时。 */
  async function idle(id: string): Promise<ChatReplies["chatRead"]> {
    for (let i = 0; i < 100; i++) {
      const data = await call({ op: "chatRead", id });
      if (data.turns.at(-1)?.status !== "生成中") return data;
      await tick();
    }
    throw Error("指定会话没有结束");
  }
  return { db, call, idle, calls };
}

/** 从独立进程在握手各阶段直接退出，保留写前日志以复核真实外发计数。 */
function crash(file: string, phase: string) {
  execFileSync(
    process.execPath,
    ["--import", "tsx", "tests/chat/fixtures/interrupt-queue.mjs", file, phase],
    { timeout: 15000, stdio: "pipe" },
  );
  return readFileSync(file + ".calls", "utf8")
    .trim()
    .split("\n");
}

for (const phase of ["queued", "prepared", "writing", "accepted"])
  test(
    "对话派发 · 三条排队消息在 " + phase + " 中断，重启不重放并按原序恢复",
    async (t) => {
      const path = location(t);
      const written = phase === "writing" || phase === "accepted";
      assert.deepEqual(crash(path, phase), written ? ["首轮", "一"] : ["首轮"]);
      const { db, call, calls, idle } = open(t, path);
      const [{ id, choice }] = db.chatThreads();
      const data = await idle(id);
      const last = data.turns.at(-1)!;
      const receipt = db.interrupted.filter((row) => row.kind === "对话");
      assert.equal(receipt.length, 1);
      assert.equal(receipt[0].target, id);
      assert.equal(
        receipt[0].stage,
        phase === "prepared"
          ? "未发送，已退回队列"
          : phase === "accepted"
            ? "已送达，答复未完整"
            : "结果待核对",
      );
      assert.doesNotMatch(JSON.stringify(receipt), /部分正文|首轮/);
      const usage = await call({
        op: "chatUsage",
        range: { from: 0, to: Date.now() + 60000 },
      });
      assert.equal(usage.count, written ? 2 : 1);
      assert.equal(
        usage.rows.filter((row) => row.state === "中断待核实").length,
        phase === "queued" || written ? 1 : 0,
      );
      if (phase === "queued" || phase === "writing")
        assert.equal(last.delivery, "结果待核对");
      if (phase === "writing") assert.equal(last.progress?.stage,"连接服务");
      if (phase === "accepted") {
        assert.equal(last.delivery, "已送达，答复未完整");
        assert.equal(last.reply, "中断前收到的部分正文");
      }
      if (phase === "prepared") assert.equal(last.status, "已完成");
      const queue = data.queue!;
      assert.ok(queue.restored && queue.paused);
      const pending = written ? ["二", "三"] : ["一", "二", "三"];
      assert.deepEqual(
        queue.items.map((i) => i.text),
        pending,
      );
      assert.equal(calls.length, 0);
      const other = await call({
        op: "chatSend",
        choice,
        input: { text: "另一个会话", files: [] },
      });
      await idle(other);
      assert.deepEqual(calls, ["另一个会话"]);
      const command = {
        op: "chatQueue" as const,
        id,
        item: queue.items[0].id,
        version: queue.version,
      };
      const paused = await call({ ...command, action: "pause" });
      for (const action of ["up", "down", "remove", "edit", "resume"] as const)
        await assert.rejects(
          call({ ...command, action, text: "过期" }),
          /已变化/,
        );
      await assert.rejects(call({ ...command, op: "chatQueueTake" }), /已变化/);
      await call({ ...command, action: "resume", version: paused.version });
      const done = await idle(id);
      assert.equal(done.queue, undefined);
      assert.deepEqual(calls, ["另一个会话", ...pending]);
      assert.equal(done.turns.at(-1)?.status, "已完成");
      assert.deepEqual(
        done.turns.map((t) => t.input.text),
        ["首轮", "一", "二", "三"],
      );
    },
  );

test("对话派发 · 同一提交可多次尝试，重复和迟到回执不得确认其他轮次", (t) => {
  const file = location(t);
  const db = new Store(file);
  const id = randomUUID();
  db.putChatThread({
    id,
    choice: {
      protocol: "chat",
      providerId: randomUUID(),
      host: "https://model.test",
      model: "demo",
      mode: "chat",
      effort: "auto",
    },
    title: "隔离",
    archived: false,
    pinned: false,
    updated: 1,
  });
  const first = db.delivery.start(id, "first", "target", "send");
  assert.equal(db.delivery.record(first, "writing"), true);
  assert.throws(() => db.delivery.record(first, "writing"), /失效/);
  assert.equal(
    db.delivery.record({ ...first, turn: "wrong" }, "accepted"),
    false,
  );
  db.delivery.finish(first, false);
  const retry = db.delivery.start(
    id,
    "second",
    "target",
    "retry",
    undefined,
    "first",
  );
  assert.equal(retry.submission, first.submission);
  assert.notEqual(retry.id, first.id);
  db.delivery.record(retry, "writing");
  assert.equal(db.delivery.record(first, "accepted"), false);
  assert.ok(db.delivery.record(retry, "rejected"));
  assert.equal(db.delivery.record(retry, "accepted"), false);
  db.delivery.finish(retry, false);
  const proof = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(
    proof
      .prepare("SELECT stage FROM chat_delivery ORDER BY rowid")
      .all()
      .map((r) => r.stage),
    ["unknown", "rejected"],
  );
  db.removeChatThread(id);
  assert.equal(
    proof.prepare("SELECT count(*) n FROM chat_delivery").get()?.n,
    0,
  );
  proof.close();
  db.close();
});

test("对话派发 · 升级前保护副本可打开，旧库的历史和设置保持一致", (t) => {
  const file = location(t);
  const original = new Store(file);
  original.setPrefs({ ...original.settings(), alerts: false });
  original.close();
  const legacy = new DatabaseSync(file);
  legacy.exec(
    "DROP TABLE chat_outbox_files;DROP TABLE chat_outbox;DROP TABLE chat_delivery;DROP TABLE model_requests",
  );
  legacy.close();
  const upgraded = new Store(file);
  assert.equal(upgraded.settings().alerts, false);
  upgraded.close();
  const path = join(file, "..");
  const backup = readdirSync(path).find((p) =>
    p.startsWith("hub.sqlite.backup-"),
  );
  assert.ok(backup);
  const saved = new DatabaseSync(join(path, backup), { readOnly: true });
  assert.equal(
    saved
      .prepare("SELECT 1 FROM sqlite_master WHERE name='chat_delivery'")
      .get(),
    undefined,
  );
  saved.close();
  const recovered = new Store(join(path, backup));
  assert.equal(recovered.settings().alerts, false);
  assert.equal(recovered.delivery.restore().size, 0);
  assert.equal(
    recovered.usage.report({ op: "chatUsage", range: { from: 0, to: 1 } })
      .count,
    0,
  );
  recovered.close();
});

test("对话派发 · 损坏的待发内容保持封存，不拦截其他会话", async (t) => {
  const path = location(t);
  crash(path, "queued");
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE chat_outbox SET data=?").run("broken");
  raw.close();
  const { db, call, idle, calls } = open(t, path);
  const [{ id, choice }] = db.chatThreads();
  const view = await idle(id);
  assert.ok(view.queue?.revoked);
  assert.match(view.queue!.paused!, /不可读/);
  await assert.rejects(call({ op: "chatDelete", id }), /排队/);
  const other = await call({
    op: "chatSend",
    choice,
    input: { text: "其他会话", files: [] },
  });
  assert.equal((await idle(other)).turns[0].status, "已完成");
  assert.deepEqual(calls, ["其他会话"]);
});

test("对话派发 · 领取未写时队尾损坏保留未发原件，不能阻断其他会话启动", async (t) => {
  const file = location(t);
  assert.deepEqual(crash(file, "prepared"), ["首轮"]);
  const raw = new DatabaseSync(file);
  raw.prepare("UPDATE chat_outbox SET data=?").run("broken");
  raw.close();
  const { db, call, idle, calls } = open(t, file);
  const [{ id, choice }] = db.chatThreads();
  const data = await idle(id);
  assert.deepEqual(
    data.turns.map((row) => row.input.text),
    ["首轮", "一"],
  );
  assert.equal(data.turns.at(-1)?.delivery, "未发送");
  assert.ok(data.queue?.revoked);
  assert.equal(
    db.interrupted.find((row) => row.target === id)?.stage,
    "未发送",
  );
  const other = await call({
    op: "chatSend",
    choice,
    input: { text: "隔离恢复", files: [] },
  });
  assert.equal((await idle(other)).turns.at(-1)?.status, "已完成");
  assert.deepEqual(calls, ["隔离恢复"]);
});

for (const invalid of [
  "broken",
  '{"status":"已完成","input":null,"retainedReferences":true}',
])
  test(
    "对话派发 · 已受理后的异常检查点不能覆盖原输入或伪造完成 " + invalid.length,
    async (t) => {
      const file = location(t);
      assert.deepEqual(crash(file, "accepted"), ["首轮", "一"]);
      const raw = new DatabaseSync(file);
      raw
        .prepare("UPDATE chat_delivery SET checkpoint=? WHERE closed IS NULL")
        .run(invalid);
      raw.close();
      const { db, idle, calls } = open(t, file);
      const [{ id }] = db.chatThreads();
      const turn = (await idle(id)).turns.at(-1)!;
      assert.equal(turn.status, "已停止");
      assert.equal(turn.input.text, "一");
      assert.equal(turn.delivery, "已送达，答复未完整");
      assert.equal(turn.retainedReferences, undefined);
      assert.equal(turn.reply, "中断前收到的部分正文");
      assert.deepEqual(calls, []);
    },
  );

test("对话派发 · 领取后队尾附件缺失仍可恢复其余消息，损坏项不发空文件", async (t) => {
  const file = location(t);
  assert.deepEqual(crash(file, "prepared-file"), ["首轮"]);
  const raw = new DatabaseSync(file);
  assert.equal(raw.prepare("DELETE FROM chat_outbox_files").run().changes, 1);
  raw.close();
  const { db, call, idle, calls } = open(t, file);
  const [{ id }] = db.chatThreads();
  const queue = (await idle(id)).queue!;
  assert.deepEqual(
    queue.items.map((item) => item.text),
    ["一", "二", "三"],
  );
  const first = await call({
    op: "chatQueueTake",
    id,
    item: queue.items[0].id,
    version: queue.version,
  });
  assert.equal(first.input.text, "一");
  assert.equal((await idle(id)).queue!.items.length,3);
  await call({op:"chatQueue",action:"remove",id,item:queue.items[0].id,version:first.queueVersion});
  const next = (await idle(id)).queue!;
  assert.deepEqual(next.items[0].files, ["附件.txt"]);
  await call({
    op: "chatQueue",
    action: "resume",
    id,
    item: next.items[0].id,
    version: next.version,
  });
  const blocked = (await idle(id)).queue!;
  assert.match(blocked.paused!, /附件已失效/);
  await call({
    op: "chatQueue",
    action: "remove",
    id,
    item: blocked.items[0].id,
    version: blocked.version,
  });
  assert.deepEqual(
    (await idle(id)).queue!.items.map((x) => x.text),
    ["三"],
  );
  assert.deepEqual(calls, []);
});

test("对话派发 · 首段正文前进程退出，保留最新公开阶段，不保存搜索内容或重放", (t) => {
  const file = location(t);
  assert.deepEqual(crash(file, "progress"), ["首轮"]);
  const raw = new DatabaseSync(file);
  const row = raw
    .prepare("SELECT stage,partial,checkpoint FROM chat_delivery WHERE closed IS NULL")
    .get()!;
  raw.close();
  assert.equal(row.stage, "accepted");
  assert.equal(row.partial, "");
  assert.doesNotMatch(String(row.checkpoint), /不应进入检查点|web_search_call/);
  const { db, calls } = open(t, file);
  const turn = db.chatTurns(db.chatThreads()[0].id)[0];
  assert.equal(turn.progress?.stage, "联网搜索");
  assert.equal(turn.reply, "");
  assert.deepEqual(calls, []);
});

test("对话派发 · 超长计划不挤掉阶段，未写出和已结束的尝试不能保存检查点", (t) => {
  const file = location(t);
  const { db } = open(t, file);
  const thread = randomUUID(),
    id = randomUUID();
  const choice = {
    providerId: randomUUID(),
    mode: "chat" as const,
    effort: "auto",
    protocol: "responses" as const,
    host: "https://example.test",
    model: "demo",
  };
  const turn = {
    id,
    choice,
    providerName: "测试",
    status: "生成中" as const,
    input: { text: "", files: [] },
    time: 0,
    reply: "",
    progress: { stage: "等待响应" as const, since: 1, reasoningMs: 0 },
    plan: Array.from({ length: 12 }, () => ({
      step: "文".repeat(1600),
      status: "inProgress" as const,
    })),
  };
  db.putChatThread({
    id: thread,
    choice,
    title: "检查点",
    pinned: false,
    archived: false,
    updated: 1,
  });
  db.putChatTurn(thread, turn);
  const attempt = db.delivery.start(thread, id, "临时", "send");
  assert.equal(db.delivery.checkpoint(attempt, turn), false);
  db.delivery.record(attempt, "writing");
  assert.equal(db.delivery.checkpoint(attempt, turn), true);
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    const row = raw.prepare("SELECT checkpoint FROM chat_delivery WHERE id=?").get(attempt.id)!;
    assert.deepEqual(JSON.parse(String(row.checkpoint)), { progress: turn.progress });
  } finally {
    raw.close();
  }
  db.delivery.finish(attempt, false);
  assert.equal(db.delivery.checkpoint(attempt, turn), false);
});
