import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  request,
  type ChatReplies,
  type ChatThread,
  type ChatTurn,
} from "@orbit/protocol";
import { Store } from "../../apps/engine/src/store";
import {
  refreshHead,
  prependHistory,
} from "../../apps/desktop/src/renderer/chat/chat-pages";

/** 相同毫秒、不同 ID。每个副本允许复用原会话轮次编号。 */
function sample(count = 35) {
  const thread: ChatThread = {
    id: randomUUID(),
    title: "分页验证",
    choice: {
      providerId: randomUUID(),
      protocol: "chat",
      mode: "chat",
      model: "a",
      host: "https://example.test",
      effort: "auto",
    },
    pinned: false,
    archived: false,
    updated: 1,
  };
  const turns: ChatTurn[] = Array.from({ length: count }, (_, i) => ({
    id: randomUUID(),
    choice: thread.choice,
    input: { text: "问" + i, files: [] },
    time: 1,
    reply: "答" + i,
    status: "已完成",
    providerName: "本机",
  }));
  return { thread, turns };
}
/** 经公开存储入口写入，覆盖真实索引触发器。 */
function seed(db: Store, thread: ChatThread, turns: ChatTurn[]) {
  db.tx(() => {
    db.putChatThread(thread);
    for (const turn of turns) db.putChatTurn(thread.id, turn);
  });
}

test("对话分页 · 同毫秒中途追加、重写、跨会话伪造和超长单轮", (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const { thread, turns } = sample(67);
  turns[23].reply = "很长".repeat(200000);
  const branch = { ...thread, id: randomUUID() };
  seed(db, thread, turns);
  seed(db, branch, turns);
  const first = db.chatPage(thread.id);
  assert.equal(first.turns.length, 12);
  const cursor = first.page.before!;
  assert.ok(
    request.safeParse({
      op: "chatRead",
      id: thread.id,
      page: { before: cursor },
    }).success,
  );
  assert.ok(
    !request.safeParse({
      op: "chatRead",
      id: thread.id,
      page: { before: { ...cursor, position: -1 } },
    }).success,
  );
  assert.throws(() => db.chatPage(branch.id, cursor), /位置已失效/);
  assert.throws(
    () => db.chatPage(thread.id, { ...cursor, turn: turns[1].id }),
    /位置已失效/,
  );
  db.putChatTurn(thread.id, sample(1).turns[0]);
  db.putChatTurn(thread.id, { ...turns[55], status: "已停止" });
  assert.equal(db.chatPage(thread.id).page.sources, 67);
  let view = first;
  const ids = first.turns.map((t) => t.id);
  while (view.page.before) {
    view = db.chatPage(thread.id, view.page.before);
    assert.ok(view.turns.length > 0 && view.turns.length <= 12);
    ids.unshift(...view.turns.map((t) => t.id));
    assert.ok(ids.length <= turns.length);
  }
  assert.deepEqual(
    ids,
    turns.map((t) => t.id),
  );
  assert.equal(db.chatTurns(thread.id).length, 68);
  assert.equal(db.chatThreadMeta().find((m) => m.id === thread.id)?.turns, 68);
  db.removeChatThread(thread.id);
  assert.throws(() => db.chatPage(thread.id, cursor), /失效/);
  assert.equal(db.chatThreadMeta().length, 1);
  assert.deepEqual(db.chatTurns(branch.id), turns);
});

test("对话分页 · 迁移前副本可恢复，重新打开和整理数据库不改变游标", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orbit-paging-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "hub.sqlite");
  const { thread, turns } = sample();
  const initial = new Store(file);
  seed(initial, thread, turns);
  initial.close();
  const prior = new DatabaseSync(file);
  prior.exec(
    "DROP TRIGGER chat_page_add;DROP TRIGGER chat_page_edit;DROP TABLE chat_turn_index;",
  );
  prior.close();
  const upgraded = new Store(file);
  const cursor = upgraded.chatPage(thread.id).page.before!;
  upgraded.close();
  const maintenance = new DatabaseSync(file);
  maintenance.exec("VACUUM");
  maintenance.close();
  const reopened = new Store(file);
  assert.deepEqual(reopened.chatPage(thread.id).page.before, cursor);
  assert.deepEqual(
    reopened.chatPage(thread.id, cursor).turns,
    turns.slice(-24, -12),
  );
  reopened.close();
  const backups = readdirSync(root).filter((x) => x.includes(".backup-"));
  assert.equal(backups.length, 1);
  const restored = join(root, "restore.sqlite");
  copyFileSync(join(root, backups[0]), restored);
  const recovered = new Store(restored);
  assert.deepEqual(recovered.chatTurns(thread.id), turns);
  assert.deepEqual(recovered.chatPage(thread.id).turns, turns.slice(-12));
  recovered.close();
});

test("对话分页 · 异步补页、重复页和旧状态不得覆盖活动轮、提问、审批和队列", (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const { thread, turns } = sample();
  seed(db, thread, turns);
  const latest = turns.at(-1)!;
  const head: ChatReplies["chatRead"] = {
    thread,
    ...db.chatPage(thread.id, undefined, latest.id),
    revision: 8,
    queue: { version: 3, items: [] },
    questions: [],
    nativeReviews: [],
  };
  head.turns.push({ ...latest, status: "生成中", reply: "新进度" });
  assert.equal(head.turns.length, 13);
  const before = head.page!.before!;
  const more = { thread, ...db.chatPage(thread.id, before) };
  const combined = prependHistory(head, more, before)!;
  assert.equal(combined.turns.length, 25);
  assert.equal(combined.turns.at(-1)?.reply, "新进度");
  for (const key of ["questions", "queue", "nativeReviews"] as const)
    assert.equal(combined[key], head[key]);
  assert.equal(prependHistory(combined, more, before), combined);
  assert.equal(
    prependHistory(head, { ...more, thread: sample().thread }, before),
    head,
  );
  const stale = refreshHead(combined, {
    ...head,
    revision: 5,
    turns: [...head.turns.slice(0, -1), { ...latest, reply: "旧进度" }],
  });
  assert.equal(stale.revision, 8);
  assert.equal(stale.turns.at(-1)?.reply, "新进度");
  const final = refreshHead(stale, { thread, ...db.chatPage(thread.id) });
  assert.equal(final.turns.at(-1)?.status, "已完成");
  assert.equal(final.turns.length, 25);
  assert.deepEqual(final.page?.before, combined.page?.before);
});
test("对话分页 · 回填遵守权限段并跳过空提问", (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const { thread, turns } = sample(4);
  turns[2].input.text = " ";
  turns[1].segment = randomUUID();
  seed(db, thread, turns);
  assert.deepEqual(db.recallTurn(thread.id, turns[3].id, true), {
    turn: turns[0].id,
    text: "问0",
  });
  assert.deepEqual(db.recallTurn(thread.id, turns[0].id, false), {
    turn: turns[3].id,
    text: "问3",
  });
  assert.equal(db.recallTurn(thread.id, turns[1].id, true), null);
  assert.throws(() => db.recallTurn(randomUUID(), turns[3].id, true), /已失效/);
});
