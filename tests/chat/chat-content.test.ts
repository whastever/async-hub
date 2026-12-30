import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import {
  request,
  type ChatContentRef,
  type ChatThread,
  type ChatTurn,
  type CleanupPreview,
} from "@orbit/protocol";
import { Store } from "../../apps/engine/src/store";

/** 用跨越分块边界的多字节正文和多个独立字段核对每个读取范围。 */
function example() {
  const choice = {
    providerId: randomUUID(),
    protocol: "chat" as const,
    mode: "chat" as const,
    effort: "auto",
    model: "mini",
    host: "https://fixture.test",
  };
  const thread: ChatThread = {
    id: randomUUID(),
    title: "已归档",
    pinned: false,
    archived: true,
    updated: 1,
    choice,
  };
  const data = "历史字段".repeat(18000) + "只有完整内容才有的尾部";
  const turn: ChatTurn = {
    id: randomUUID(),
    time: 1,
    choice,
    status: "已完成",
    providerName: "本机",
    input: {
      text: data + "提问",
      files: [
        { name: "正文.txt", type: "text", data },
        { name: "截图.png", type: "image/png", data: "UE5H" },
      ],
    },
    reply: "a".repeat(49151) + "🌍" + data + "定稿",
    activity: ["运行工具\n" + data],
    operations: { 0: { kind: "tool", state: "done" } },
    generatedImages: ["data:image/png;base64,UE5H"],
    activityImages: ["data:image/png;base64,R0lG"],
  };
  return { thread, turn, data };
}

/** 只通过公开内容读取契约拼接，检查每片物理上限。 */
function retrieve(db: Store, id: string, turn: string, ref: ChatContentRef) {
  const pieces: Buffer[] = [];
  let offset: number | undefined = 0;
  do {
    const chunk = db.contents.read(id, turn, ref.key, offset);
    assert.ok(chunk.data.length <= 65536);
    assert.equal(chunk.bytes, ref.bytes);
    pieces.push(Buffer.from(chunk.data, "base64"));
    offset = chunk.next;
  } while (offset !== undefined);
  return Buffer.concat(pieces).toString("utf8");
}
test("对话详情 · 预览不夹带大字段，分片无损，禁止路径、越界、串轮与同号分支", (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const { thread, turn, data } = example();
  const other = { ...thread, id: randomUUID(), parentId: thread.id };
  for (const item of [thread, other]) {
    db.putChatThread(item);
    db.putChatTurn(item.id, turn);
  }
  const summary = db.chatPage(thread.id).turns[0];
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 6000);
  assert.doesNotMatch(
    JSON.stringify(summary),
    /只有完整内容|base64|UE5H|完整内容才有/,
  );
  assert.equal(summary.content?.length, 7);
  const target = summary.content!.find((r) => r.kind === "reply")!;
  const cmd = {
    op: "chatContent",
    id: thread.id,
    turn: turn.id,
    key: target.key,
    offset: 0,
  };
  assert.ok(request.safeParse(cmd).success);
  for (const changed of [
    { offset: -1 },
    { path: "/tmp/other" },
    { kind: "reply" },
    { key: "../else" },
    { offset: 1.5 },
  ])
    assert.ok(!request.safeParse({ ...cmd, ...changed }).success);
  for (const offset of [-1, 1, target.bytes + 1, Number.MAX_SAFE_INTEGER])
    assert.throws(
      () => db.contents.read(thread.id, turn.id, target.key, offset),
      /位置/,
    );
  for (const [id, tid, key] of [
    [other.id, turn.id, target.key],
    [thread.id, randomUUID(), target.key],
    [thread.id, turn.id, randomUUID()],
  ])
    assert.throws(() => db.contents.read(id, tid, key, 0), /失效/);
  for (const ref of summary.content!) {
    const raw = retrieve(db, thread.id, turn.id, ref);
    if (ref.kind === "question") assert.equal(raw, turn.input.text);
    if (ref.kind === "reply") assert.equal(raw, turn.reply);
    if (ref.kind === "file") assert.equal(raw, ref.index === 0 ? data : "UE5H");
    if (ref.kind === "process")
      assert.deepEqual(JSON.parse(raw), {
        activity: turn.activity,
        operations: turn.operations,
      });
    if (ref.kind === "preview") assert.equal(raw, turn.activityImages?.[0]);
    if (ref.kind === "image") assert.equal(raw, turn.generatedImages?.[0]);
  }
  assert.ok(db.saveChatSuggestion(thread.id, turn.id, "继续"));
  assert.equal(retrieve(db, thread.id, turn.id, target), turn.reply);
  const page = db.contents.read(thread.id, turn.id, target.key, 0);
  db.putChatTurn(thread.id, { ...turn, reply: turn.reply.slice(1) + "b" });
  assert.throws(
    () => db.contents.read(thread.id, turn.id, target.key, page.next!),
    /失效/,
  );
  const peer = db
    .chatPage(other.id)
    .turns[0].content!.find((r) => r.kind === "reply")!;
  db.removeChatThread(thread.id);
  assert.equal(retrieve(db, other.id, turn.id, peer), turn.reply);
  assert.equal(retrieve(db, other.id, turn.id, peer), turn.reply);
});

test("对话详情 · 归档清理按会话和轮次保护分支、需求引用，已清理的附件立即失效", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orbit-content-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "hub.sqlite");
  const { thread, turn, data } = example();
  const peer = { ...thread, id: randomUUID(), parentId: thread.id };
  const held = { ...thread, id: randomUUID() };
  const db = new Store(file);
  t.after(() => db.close());
  for (const item of [thread, peer, held]) {
    db.putChatThread(item);
    db.putChatTurn(item.id, turn);
  }
  const refs = [thread, peer, held].map((item) =>
    db.chatPage(item.id).turns[0].content!.find((r) => r.kind === "file")!,
  );
  const extra = new DatabaseSync(file);
  extra
    .prepare("INSERT INTO demand_links(source,turn) VALUES(?,?)")
    .run("chat:" + held.id + ":" + turn.id, randomUUID());
  extra.close();
  const now = Date.now();
  const preview = db.retention.handle(
    { op: "cleanupInspect", kind: "attachments", days: 30 },
    db,
    now,
  ) as CleanupPreview;
  assert.equal(preview.count, 1);
  assert.ok(preview.kept.some((row) => row.reason.includes("需求讨论")));
  const next = db.contents.read(peer.id, turn.id, refs[1].key, 0).next!;
  db.retention.handle(
    { op: "cleanupApply", ticket: preview.ticket },
    db,
    now + 1,
  );
  assert.throws(
    () => db.contents.read(peer.id, turn.id, refs[1].key, next),
    /失效/,
  );
  assert.equal(db.chatPage(peer.id).turns[0].input.files.length, 0);
  assert.equal(retrieve(db, thread.id, turn.id, refs[0]), data);
  assert.equal(retrieve(db, held.id, turn.id, refs[2]), data);
  db.removeChatThread(peer.id);
  assert.equal(retrieve(db, thread.id, turn.id, refs[0]), data);
});

test("对话详情 · 旧版只在首次查看时补摘要，迁移前副本可恢复，内嵌位图不随预览传入", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orbit-legacy-parts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "hub.sqlite");
  const { thread, turn } = example();
  turn.reply = "图像 ![附件](data:image/png;base64,YWJjZA==)";
  const initial = new Store(file);
  initial.putChatThread(thread);
  initial.putChatTurn(thread.id, turn);
  initial.close();
  const old = new DatabaseSync(file);
  old.exec(
    "DROP TRIGGER chat_preview_invalidate; DROP TABLE chat_turn_previews",
  );
  old.close();
  const migrated = new Store(file);
  const sql = new DatabaseSync(file, { readOnly: true });
  assert.equal(
    sql.prepare("SELECT count(*) n FROM chat_turn_previews").get()?.n,
    0,
  );
  const summary = migrated.chatPage(thread.id).turns[0];
  assert.doesNotMatch(JSON.stringify(summary), /YWJjZA|base64/);
  const reply = summary.content!.find((r) => r.kind === "reply")!;
  assert.equal(retrieve(migrated, thread.id, turn.id, reply), turn.reply);
  assert.equal(
    sql.prepare("SELECT count(*) n FROM chat_turn_previews").get()?.n,
    1,
  );
  sql.close();
  migrated.close();
  const reopened = new Store(file);
  assert.equal(retrieve(reopened, thread.id, turn.id, reply), turn.reply);
  reopened.close();
  const backup = readdirSync(root).find((x) =>
    x.startsWith("hub.sqlite.backup-"),
  )!;
  const restored = join(root, "restored.sqlite");
  copyFileSync(join(root, backup), restored);
  const db = new Store(restored);
  assert.deepEqual(db.chatTurns(thread.id), [turn]);
  db.close();
});
