import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as tick } from "node:timers/promises";
import { Store } from "../../apps/engine/src/store";
import {
  request,
  type ChatThread,
  type ChatTurn,
} from "../../packages/protocol/src";

/** 临时文件库模拟重启与迁移，所有样本均为人工构造。 */
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "orbit-sessions-"));
  const file = join(root, "hub.sqlite");
  let db = new Store(file);
  const thread: ChatThread = {
    id: randomUUID(),
    title: "旧对话",
    updated: 1,
    archived: false,
    pinned: false,
    choice: {
      providerId: randomUUID(),
      host: "https://example.invalid",
      model: "a",
      mode: "chat",
      protocol: "chat",
      effort: "auto",
    },
  };
  const turn: ChatTurn = {
    id: randomUUID(),
    time: 1,
    providerName: "测试接口",
    choice: thread.choice,
    status: "已完成",
    input: {
      text: "第一行\n第二行",
      files: [{ name: "材料.txt", type: "text", data: "材料" }],
    },
    reply: "助手回答",
    stats: { toolCalls: 1 },
    operations: { 0: { kind: "view", state: "done", previewIndexes: [0] } },
    activity: ["查看图片"],
    generatedImages: ["data:image/png;base64,YQ=="],
    activityImages: ["data:image/jpeg;base64,Yg=="],
  };
  const path = join(root, "sessions", "1970", "01", "01", thread.id);
  const log = join(path, "conversation.jsonl");
  /** 通过事件循环等待待办处理，避免硬编码落盘耗时。 */
  async function settled() {
    for (let n = 0; n < 10; n++) await tick();
  }
  /** 只在关闭旧连接后操作旧版表结构。 */
  function reopen(change?: (sql: DatabaseSync) => void) {
    db.close();
    if (change) {
      const sql = new DatabaseSync(file);
      try {
        change(sql);
      } finally {
        sql.close();
      }
    }
    db = new Store(file);
    return db;
  }
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, root, path, log, thread, turn, settled, reopen };
}

test("对话副本 · 升级前保护旧库，混合模型按顺序回填，附件和图片独立保存，丢失可重建", async (t) => {
  const { db, root, path, thread, turn, log, settled, reopen } = fixture(t);
  db.putChatThread(thread);
  db.putChatTurn(thread.id, { ...turn, imageError: "Output blocked. (moderation_blocked)" });
  db.putChatTurn(thread.id, {
    ...turn,
    id: randomUUID(),
    providerName: "独立登录",
    choice: { ...turn.choice, model: "b", protocol: "codex" },
    status: "生成中",
  });
  db.putNativeBinding(thread.id, turn.id, {
    threadId: "private-thread",
    account: "private-account",
    owner: thread.id,
    turnId: "private-turn",
    files: 1,
    attachments: true,
    references: [],
  });
  const next = reopen((sql) => sql.exec("DROP TABLE chat_session_files"));
  await settled();
  assert.equal(
    fs.readdirSync(root).filter((n) => n.includes("backup-")).length,
    1,
  );
  assert.equal(next.chatTurns(thread.id)[1].status, "已停止");
  const text = fs.readFileSync(log, "utf8");
  const entries = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    entries.map((x) => x.role),
    ["user", "tool", "assistant", "user", "tool", "assistant"],
  );
  assert.equal(entries[0].content, turn.input.text);
  assert.equal(entries[2].content, turn.reply);
  assert.equal(entries[2].imageError, "Output blocked. (moderation_blocked)");
  assert.equal(entries[3].model, "b");
  assert.equal(entries[5].status, "已停止");
  assert.equal(
    fs.readFileSync(join(path, entries[0].attachments[0].path), "utf8"),
    "材料",
  );
  assert.equal(fs.readFileSync(join(path, entries[1].images[0]), "utf8"), "b");
  assert.equal(fs.readFileSync(join(path, entries[2].images[0]), "utf8"), "a");
  assert.doesNotMatch(
    text + fs.readFileSync(join(path, "metadata.json"), "utf8"),
    /private-|base64|example.invalid/,
  );
  if (process.platform !== "win32")
    assert.equal(fs.statSync(log).mode & 0o077, 0);
  fs.unlinkSync(log);
  reopen();
  await settled();
  assert.equal(fs.readFileSync(log, "utf8"), text);
});

test("对话副本 · 回滚不落盘，更新标题、清理附件、替换末轮和删除只作用于对应会话", async (t) => {
  const { db, path, thread, turn, log, settled } = fixture(t);
  assert.throws(() =>
    db.tx(() => {
      db.putChatThread(thread);
      throw Error("回滚");
    }),
  );
  await settled();
  assert(!fs.existsSync(path));
  const branch = { ...thread, id: randomUUID(), parentId: thread.id };
  for (const current of [thread, branch]) {
    db.putChatThread(current);
    db.putChatTurn(current.id, turn);
  }
  await settled();
  assert(fs.existsSync(join(path, "attachments")));
  db.tx(() => {
    db.putChatThread({ ...thread, title: "新标题", updated: 86400001 });
    db.removeChatTurn(thread.id, turn.id);
    db.putChatTurn(thread.id, {
      ...turn,
      id: randomUUID(),
      reply: "重试",
      input: { text: "问题", files: [] },
    });
  });
  await settled();
  assert(!fs.existsSync(join(path, "attachments")));
  assert.equal(
    JSON.parse(fs.readFileSync(join(path, "metadata.json"), "utf8")).title,
    "新标题",
  );
  assert.doesNotMatch(fs.readFileSync(log, "utf8"), /助手回答/);
  db.removeChatThread(thread.id);
  await settled();
  assert(!fs.existsSync(path));
  assert(fs.existsSync(join(path, "..", branch.id, "conversation.jsonl")));
});

test(
  "对话副本 · 目录链接拒绝写入，故障不影响 SQLite，重启自动补写",
  { skip: process.platform === "win32" },
  async (t) => {
    const { db, path, thread, turn, root, settled, reopen } = fixture(t);
    const outside = join(root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, join(root, "sessions"));
    db.putChatThread(thread);
    db.putChatTurn(thread.id, turn);
    await settled();
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(db.chatTurns(thread.id)[0].reply, turn.reply);
    fs.unlinkSync(join(root, "sessions"));
    reopen();
    await settled();
    assert(fs.existsSync(join(path, "conversation.jsonl")));
  },
);

/** 临时外部目录和数据库各自独立，避免使用真实项目或登录目录。 */
function storageFolder(t: TestContext) {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "orbit-location-")),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("存储位置 · 选择后重建 JSONL、附件和图片，重启沿用，恢复默认只清理受管文件", async (t) => {
  const { db, thread, turn, root, log, settled, reopen } = fixture(t);
  const dest = storageFolder(t);
  const before = db.chatStorage("read");
  assert.equal(before.custom, false);
  assert.equal(before.path, join(fs.realpathSync.native(root), "sessions"));
  assert.ok(!fs.existsSync(before.path));
  assert.equal(db.chatStorage("open").path, before.path);
  assert(fs.existsSync(before.path));
  db.putChatThread(thread);
  db.putChatTurn(thread.id, turn);
  await settled();
  const original = fs.readFileSync(log, "utf8");
  const newRoot = join(dest, "Orbit Sessions");
  const changed = db.chatStorage("pick", dest);
  assert.equal(changed.path, newRoot);
  assert.equal(changed.pending, 1);
  assert(fs.existsSync(log));
  await settled();
  assert(!fs.existsSync(log));
  const target = join(newRoot, "1970", "01", "01", thread.id);
  assert.equal(
    fs.readFileSync(join(target, "conversation.jsonl"), "utf8"),
    original,
  );
  assert.equal(fs.readdirSync(join(target, "attachments")).length, 1);
  assert.equal(fs.readdirSync(join(target, "images")).length, 2);
  assert.equal(db.chatStorage("read").cleanup, 0);
  const next = reopen();
  assert.equal(next.chatStorage("read").path, newRoot);
  assert.equal(next.codexRoot(), join(root, "codex", "accounts"));
  assert.equal(next.chatTurns(thread.id).length, 1);
  next.putChatTurn(thread.id, { ...turn, id: randomUUID(), reply: "新回复" });
  await settled();
  assert.match(
    fs.readFileSync(join(target, "conversation.jsonl"), "utf8"),
    /新回复/,
  );
  fs.writeFileSync(join(newRoot, "我的文件.txt"), "原样保留");
  assert.equal(next.chatStorage("reset").path, before.path);
  await settled();
  assert.match(fs.readFileSync(log, "utf8"), /新回复/);
  assert.deepEqual(fs.readdirSync(newRoot), ["我的文件.txt"]);
  assert.equal(reopen().chatStorage("read").custom, false);
});

test("存储位置 · 仅接受系统选择，拒绝路径注入、凭据目录、嵌套和覆盖", (t) => {
  const { db, root } = fixture(t);
  const dest = storageFolder(t);
  assert(
    !request.safeParse({ op: "chatStorage", action: "pick", path: dest })
      .success,
  );
  assert.throws(() => db.chatStorage("pick"), /系统选择/);
  assert.throws(() => db.chatStorage("pick", root), /应用数据/);
  const credentials = join(dest, ".codex");
  fs.mkdirSync(credentials);
  assert.throws(() => db.chatStorage("pick", credentials), /凭据/);
  const occupied = join(dest, "Orbit Sessions");
  fs.mkdirSync(occupied);
  fs.writeFileSync(join(occupied, "已有文件"), "保持不变");
  assert.throws(() => db.chatStorage("pick", dest), /非空/);
  assert.equal(db.chatStorage("read").custom, false);
  assert.equal(fs.readFileSync(join(occupied, "已有文件"), "utf8"), "保持不变");
  const active = db.chatStorage("pick", storageFolder(t));
  assert.throws(() => db.chatStorage("pick", active.path), /副本/);
  assert.equal(db.chatStorage("read").path, active.path);
});

test("存储位置 · 目标被替换时保留旧副本，磁盘接回可重试，离线能恢复默认", async (t) => {
  const { db, thread, turn, log, settled } = fixture(t);
  const dest = storageFolder(t);
  db.putChatThread(thread);
  db.putChatTurn(thread.id, turn);
  await settled();
  const { path } = db.chatStorage("pick", dest);
  const old = path + "-移走";
  fs.renameSync(path, old);
  fs.mkdirSync(path);
  await settled();
  assert.equal(db.chatStorage("read").failed, 1);
  assert.equal(db.chatStorage("read").available, false);
  assert.throws(() => db.chatStorage("open"), /目录/);
  assert(fs.existsSync(log));
  assert.deepEqual(fs.readdirSync(path), []);
  fs.rmdirSync(path);
  fs.renameSync(old, path);
  db.chatStorage("retry");
  await settled();
  assert(!fs.existsSync(log));
  assert.equal(db.chatStorage("read").failed, 0);
  fs.renameSync(path, old);
  db.chatStorage("reset");
  await settled();
  assert(fs.existsSync(log));
  assert.equal(db.chatStorage("read").cleanup, 1);
  fs.renameSync(old, path);
  assert.equal(db.chatStorage("retry").cleanup, 0);
  assert.deepEqual(fs.readdirSync(path), []);
});

test("存储位置 · 重启补回单独缺失或等长受损的资源，保留用户文件", async (t) => {
  const { db, thread, turn, reopen, settled } = fixture(t);
  const { path } = db.chatStorage("pick", storageFolder(t));
  db.putChatThread(thread);
  db.putChatTurn(thread.id, turn);
  await settled();
  const dir = join(path, "1970", "01", "01", thread.id);
  const log = join(dir, "conversation.jsonl");
  const [user, tool, assistant] = fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const attachment = join(dir, user.attachments[0].path);
  const preview = join(dir, tool.images[0]);
  const picture = join(dir, assistant.images[0]);
  const other = join(dir, "images", "个人文件.txt");
  fs.writeFileSync(other, "保留");
  fs.unlinkSync(attachment);
  fs.writeFileSync(preview, "x");
  const before = fs.statSync(picture, { bigint: true }).ino;
  const next = reopen();
  await settled();
  assert.equal(fs.readFileSync(attachment, "utf8"), "材料");
  assert.equal(fs.readFileSync(preview, "utf8"), "b");
  assert.equal(fs.statSync(picture, { bigint: true }).ino, before);
  assert.equal(fs.readFileSync(other, "utf8"), "保留");
  assert.equal(next.chatStorage("read").failed, 0);
});

test("存储位置 · 原目录丢失后仅允许手动重选空目录重建，拒绝接管同名非空目录", async (t) => {
  const { db, thread, turn, settled } = fixture(t);
  const dest = storageFolder(t);
  const { path } = db.chatStorage("pick", dest);
  db.putChatThread(thread);
  db.putChatTurn(thread.id, turn);
  await settled();
  fs.renameSync(path, path + "-旧");
  assert.equal(db.chatStorage("read").available, false);
  assert(!fs.existsSync(path));
  fs.mkdirSync(path);
  const other = join(path, "我的文件");
  fs.writeFileSync(other, "保留");
  assert.throws(() => db.chatStorage("pick", dest), /非空/);
  assert.equal(db.chatStorage("read").available, false);
  fs.unlinkSync(other);
  fs.rmdirSync(path);
  assert.equal(db.chatStorage("pick", dest).pending, 1);
  await settled();
  assert.equal(db.chatStorage("read").cleanup, 0);
  assert(
    fs.existsSync(
      join(path, "1970", "01", "01", thread.id, "conversation.jsonl"),
    ),
  );
});
