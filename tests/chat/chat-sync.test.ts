import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ChatStream, endedFrame } from "../../apps/engine/src/chat/chat-stream";
import { ChatUpdates } from "../../apps/engine/src/chat/chat-updates";
import { mergeProgress } from "../../apps/desktop/src/renderer/chat/chat-sync";
import {
  type ChatReplies,
  type ChatSyncCursor,
  type ChatTurn,
} from "@orbit/protocol";

/** 用不可变的窗口副本分离引擎与 UI 的对象身份，避免测试靠共享引用自动通过。 */
function replay() {
  const stream = new ChatStream(),
    thread = randomUUID();
  const turn: ChatTurn = {
    id: randomUUID(),
    time: 1,
    providerName: "本机",
    status: "生成中",
    choice: {
      providerId: randomUUID(),
      host: "https://example.test",
      model: "a",
      effort: "auto",
      mode: "chat",
      protocol: "chat",
    },
    reply: "前文",
    input: { text: "表头", files: [] },
  };
  let revision = 0;
  const updates = new ChatUpdates(turn, () => revision++);
  const initial: ChatReplies["chatRead"] = {
    thread: {
      id: thread,
      title: "回放",
      updated: 1,
      choice: turn.choice,
      pinned: false,
      archived: false,
    },
    turns: [structuredClone(turn)],
    epoch: stream.epoch,
    revision,
  };
  stream.remember(turn, revision);
  let view = initial;
  /** 按窗口实际保留的修订发起补读。 */
  function cursor(): ChatSyncCursor {
    return { turnId: turn.id, epoch: stream.epoch, revision: view.revision! };
  }
  /** 前进多个通知并使用真实补取和合并代码。 */
  function receive() {
    const response = structuredClone(
      stream.frame(thread, turn, ++revision, cursor()),
    );
    const next = mergeProgress(view, response);
    assert.ok(typeof next !== "string");
    view = next;
    return response;
  }
  return {
    stream,
    turn,
    thread,
    updates,
    initial,
    cursor,
    receive,
    view: () => view,
  };
}
test("对话同步 · A 到 D 逆序、丢帧、回退、迟到和补拉不重复过程或正文", () => {
  const { turn, thread, updates: u, view, receive, cursor } = replay();
  /** 真实计划回到前一步时保留原有的执行阶段。 */
  function stage(active: number) {
    u.plan(
      ["定位", "修复", "验证"].map((step, i) => ({
        step,
        status:
          i < active ? "completed" : i === active ? "inProgress" : "pending",
      })),
    );
  }
  stage(1);
  u.operation("command", "A", true, {});
  const first = receive();
  u.operation("command", "B", true, {});
  u.operation("command", "B", false, {});
  u.operation("command", "A", false, {});
  stage(2);
  u.operation("command", "C", true, {});
  stage(1);
  u.operation("command", "D", true, {});
  u.operation("command", "C", false, { exitCode: 1 });
  turn.reply += "跨帧的回复";
  const delta = receive();
  assert.equal(delta.sync?.kind, "append");
  assert.equal(delta.reply, "跨帧的回复");
  assert.equal(mergeProgress(view(), first), view());
  assert.equal(mergeProgress(view(), delta), view());
  const snapshot = view().turns[0];
  assert.equal(snapshot.reply, turn.reply);
  assert.deepEqual(snapshot.activityEntries, turn.activityEntries);
  assert.equal(snapshot.activityEntries?.filter((x) => x.returned).length, 1);
  assert.deepEqual(snapshot.operations, turn.operations);
  assert.equal(
    Object.values(snapshot.operations!).filter((x) => x.kind === "note").length,
    3,
  );
  assert.deepEqual(
    Object.values(snapshot.operations!)
      .filter((x) => x.kind === "command")
      .map((x) => x.state),
    ["done", "done", "failed", "running"],
  );
  u.operation("command", "D", false, {});
  receive();
  turn.reply += "定稿";
  const tail = receive();
  assert.equal(tail.activity, undefined);
  assert.equal(tail.sync?.sameProcess, true);
  assert.equal(tail.reply, "定稿");
  turn.reply = "更短的正式回答";
  assert.equal(receive().sync?.kind, "replace");
  assert.equal(view().turns[0].reply, turn.reply);
  assert.equal(mergeProgress(view(), endedFrame(thread, cursor())), "refresh");
  assert.equal(
    mergeProgress(view(), endedFrame(randomUUID(), cursor())),
    view(),
  );
});
test("对话同步 · 旧连接、跨轮和不连续基准不拼接，缓存过期只重取活动轮", () => {
  const { initial, stream, thread, turn, receive, view } = replay();
  const since = { epoch: stream.epoch, turnId: turn.id, revision: 0 };
  for (let i = 0; i < 21; i++) {
    turn.reply += String(i);
    receive();
  }
  const frame = stream.frame(thread, turn, 22, since);
  assert.ok(frame.sync?.expired);
  assert.equal(frame.sync?.kind, "replace");
  assert.equal(frame.reply, turn.reply);
  assert.equal(mergeProgress(view(), frame), "retry");
  const applied = mergeProgress(initial, frame);
  assert.ok(typeof applied !== "string");
  assert.equal(applied.turns[0].reply, turn.reply);
  const epoch = stream.frame(thread, turn, 23, {
    ...since,
    epoch: randomUUID(),
  });
  assert.equal(epoch.sync?.kind, "refresh");
  assert.equal(mergeProgress(view(), epoch), view());
  assert.equal(
    stream.frame(thread, turn, 23, { ...since, turnId: randomUUID() }).sync
      ?.kind,
    "refresh",
  );
  const finished = {
    ...view(),
    turns: [{ ...turn, status: "已完成" as const }],
  };
  assert.equal(mergeProgress(finished, frame), finished);
});
