import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { ProjectRecovery } from "../../apps/engine/src/development/project-recovery";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { identity } from "../../apps/engine/src/development/project-folders";
import { TurnCapture } from "../../apps/engine/src/development/turn-changes";
import { matchesEvents } from "../../apps/engine/src/development/turn-events";
import { Store } from "../../apps/engine/src/store";

/** 所有文件操作只访问本次创建的临时目录。 */
function sample(t: TestContext) {
  const path = fs.realpathSync(
    fs.mkdtempSync(join(tmpdir(), "orbit-evidence-")),
  );
  t.after(() => fs.rmSync(path, { recursive: true, force: true }));
  const root = { id: randomUUID(), identity: identity(path), path };
  const turn = new TurnCapture(root, {
    scope: {
      project: randomUUID(),
      folder: root.id,
      source: root.identity,
      tree: root.identity,
      copy: false,
      account: "fake",
    },
    thread: randomUUID(),
    turn: randomUUID(),
    attempt: randomUUID(),
    files: [],
    summary: { confirmed: 0, observed: 0, incomplete: 0, interrupted: true },
  });
  /** 用实际字节和相对路径准备工作区。 */
  const write = (name: string, value: string | Buffer) =>
    fs.writeFileSync(join(path, name), value);
  /** 使用原生事件字段驱动采集，补丁正文独立于实际文件。 */
  function event(
    name: string,
    diff: string,
    kind: object = { type: "update" },
    status = "completed",
  ) {
    turn.events.receive("item/completed", {
      item: {
        type: "fileChange",
        status,
        id: randomUUID(),
        changes: [{ path: name, diff, kind }],
      },
    });
  }
  return { turn, path, write, event, signal: new AbortController().signal };
}

test("文件证据 · 退回原状、并行改同一文件、命令、未完成以及受限路径", async (t) => {
  const { turn, write, path, event, signal } = sample(t);
  for (const name of ["a", "b", "c", "d", "e"]) write(name, "旧\n");
  await turn.begin(signal);
  for (const name of ["a", "b", "d", "e"])
    event(
      name,
      "@@ -1 +1 @@\n-旧\n+新\n",
      undefined,
      name === "e" ? "failed" : "completed",
    );
  event("b", "@@ -1 +1 @@\n-新\n+旧\n");
  event("../escape", "越界");
  event(".env", "秘密");
  event("missing", "@@ -1 +1 @@\n-旧\n+新\n");
  write("a", "新\n手工修改\n");
  write("c", "命令改动\n");
  write("d", "新\n");
  write("e", "新\n");
  write("missing", "新\n");
  fs.symlinkSync(join(path, "a"), join(path, "link"));
  event("link", "新\n");
  turn.events.receive("turn/diff/updated", { diff: "--- a/c\n+++ b/c\n" });
  await turn.seal(signal);
  const report = Object.fromEntries(turn.record.files.map((f) => [f.path, f]));
  assert.equal(report.a.evidence, "不完整");
  assert(!report.b);
  assert.equal(report.c.evidence, "期间观察到");
  assert.equal(report.c.source, "轮次摘要");
  assert.equal(report.d.evidence, "本轮改动");
  assert.equal(report.e.evidence, "不完整");
  assert.equal(report.missing.evidence, "不完整");
  assert.equal(report.link.evidence, "不完整");
  assert(turn.record.summary.limited);
  assert.doesNotMatch(JSON.stringify(report), /\.env|escape/);
});

test("文件证据 · 只有更新帧且没有成功完成、末行无换行及多段行号", async (t) => {
  const { turn, write, signal } = sample(t);
  write("a", "一\n二\n三");
  await turn.begin(signal);
  const diff =
    "@@ -1 +1 @@\n-一\n+甲\n@@ -3 +3 @@\n-三\n\\ No newline at end of file\n+丙\n\\ No newline at end of file\n";
  const item = { from: "a", to: "a", kind: "update" as const, diff };
  assert(matchesEvents([item], "一\n二\n三", "甲\n二\n丙"));
  assert(!matchesEvents([item], "一\n二\n三", "甲\n二\n丙\n"));
  assert(
    !matchesEvents(
      [{ ...item, diff: diff.replace("+3", "+2") }],
      "一\n二\n三",
      "甲\n二\n丙",
    ),
  );
  turn.events.receive("item/fileChange/patchUpdated", {
    itemId: "one",
    changes: [{ path: "a", kind: { type: "update" }, diff }],
  });
  write("a", "甲\n二\n丙");
  await turn.seal(signal);
  assert.equal(turn.record.files[0].evidence, "不完整");
});
test("文件证据 · v3 新表迁移前可回读原库，重开不重复迁移", (t) => {
  const { path } = sample(t);
  const file = join(path, "hub.sqlite");
  const db = new Store(file);
  db.putRecord("fixture", "before", "旧值");
  db.close();
  const old = new DatabaseSync(file);
  old.exec("DROP TABLE chat_turn_changes");
  old.close();
  const next = new Store(file);
  assert.equal(next.record("fixture", "before"), "旧值");
  next.close();
  const copies = fs
    .readdirSync(path)
    .filter((f) => f.startsWith("hub.sqlite.backup-"));
  assert.equal(copies.length, 1);
  const saved = new DatabaseSync(join(path, copies[0]), { readOnly: true });
  assert(
    !saved
      .prepare("SELECT 1 FROM sqlite_master WHERE name='chat_turn_changes'")
      .get(),
  );
  saved.close();
  const restored = new Store(join(path, copies[0]));
  assert.equal(restored.record("fixture", "before"), "旧值");
  restored.close();
  new Store(file).close();
  assert.equal(
    fs.readdirSync(path).filter((f) => f.startsWith("hub.sqlite.backup-"))
      .length,
    2,
  );
});

test("轮次差异 · 同名路径、账号、授权、尝试与原轮次共同约束可读版本，快照可独立重开", async (t) => {
  const { path, signal } = sample(t);
  const file = join(path, "hub.sqlite");
  const id = randomUUID(),
    projectId = randomUUID(),
    folderId = randomUUID();
  const db = new Store(file);
  const choice = {
    providerId: randomUUID(),
    model: "mock",
    protocol: "codex" as const,
    host: "codex://local",
    mode: "chat" as const,
    effort: "auto" as const,
  };
  const source = { id: folderId, path, identity: identity(path) };
  db.putChatThread({
    id,
    projectId,
    choice,
    title: "示例",
    updated: 0,
    pinned: false,
    archived: false,
  });
  /** 将具备不同目录身份的同名文件封存到同一会话的两个轮次。 */
  async function seal(name: string) {
    const dir = join(path, name);
    fs.mkdirSync(dir);
    const root = { ...source, path: dir, identity: identity(dir) };
    const turn = randomUUID();
    const grant = {
      choice,
      view: {
        id,
        version: randomUUID(),
        worktree: randomUUID(),
        keepChanges: true,
        account: "脱敏",
        projectId,
        providerId: choice.providerId,
        folderId,
        direct: "user",
      },
      plan: { root, account: { key: "first", fallback: [] } },
      source,
    } as unknown as import("../../apps/engine/src/development/project-access").Grant;
    db.putChatTurn(id, {
      id: turn,
      choice,
      time: 1,
      status: "已完成",
      input: { text: "示例", files: [] },
      reply: "完成",
      providerName: "测试",
    });
    const filename = join(dir, "app.ts");
    fs.writeFileSync(filename, name + "\n");
    const capture = db.changes.start(grant, dir, id, turn, randomUUID())!;
    await capture.begin(signal);
    fs.writeFileSync(filename, name + " 修改\n");
    capture.events.receive("item/completed", {
      item: {
        type: "fileChange",
        id: "one",
        status: "completed",
        changes: [
          {
            path: "app.ts",
            kind: { type: "update" },
            diff: "@@ -1 +1 @@\n-" + name + "\n+" + name + " 修改\n",
          },
        ],
      },
    });
    await capture.seal(signal);
    db.tx(() => db.changes.finish(capture.record, grant));
    fs.writeFileSync(filename, "后来的改动");
    return {
      grant,
      q: {
        op: "chatTurnDiff" as const,
        projectId,
        id,
        version: grant.view.version,
        turn,
        detail: {
          pair: "turn" as const,
          index: 0,
          attempt: capture.record.attempt,
        },
      },
    };
  }
  const a = await seal("a");
  const b = await seal("b");
  db.close();
  const again = new Store(file);
  try {
    for (const { grant, q } of [a, b]) {
      const result = await again.changes.review(grant, q, false);
      assert.equal(result.kind, "detail");
      assert.equal(
        result.after?.text,
        (grant === a.grant ? "a" : "b") + " 修改\n",
      );
      await assert.rejects(
        again.changes.review(
          {
            ...grant,
            plan: {
              ...grant.plan,
              account: { ...grant.plan.account, key: "other" },
            },
          },
          q,
          false,
        ),
        /变化/,
      );
    }
    await assert.rejects(
      again.changes.review(b.grant, { ...a.q, version: b.q.version }, false),
      /变化/,
    );
    await assert.rejects(
      again.changes.review(a.grant, { ...a.q, detail: b.q.detail }, false),
      /变化/,
    );
  } finally {
    again.close();
  }
  const data = new DatabaseSync(file);
  data.exec("PRAGMA foreign_keys=ON");
  data
    .prepare("DELETE FROM chat_turns WHERE thread=? AND id=?")
    .run(id, a.q.turn);
  assert.equal(
    data.prepare("SELECT count(*) n FROM chat_change_texts").get()?.n,
    1,
  );
  data.close();
});

test("轮次差异 · 改名、删除需双侧证据，二进制、敏感、超限及嵌套仓库只读降级", async (t) => {
  const { path, event, write, turn, signal } = sample(t);
  write("old.ts", "移动\n");
  write("gone.ts", "删除\n");
  write("bin", Buffer.from([1, 0, 1]));
  write("big", "A".repeat(129 * 1024));
  write("secret.key", "禁止读取");
  await turn.begin(signal);
  fs.renameSync(join(path, "old.ts"), join(path, "new.ts"));
  fs.unlinkSync(join(path, "gone.ts"));
  fs.mkdirSync(join(path, "nested", ".git"), { recursive: true });
  write("nested/app.ts", "子模块内容");
  write("bin", Buffer.from([1, 0, 2]));
  write("big", "B".repeat(129 * 1024));
  event("secret.key", "禁止读取");
  event("old.ts", "", { type: "update", move_path: "new.ts" });
  event("gone.ts", "删除\n", { type: "delete" });
  event("nested/app.ts", "子模块内容", { type: "add" });
  event("bin", "");
  event("big", "");
  await turn.seal(signal);
  const result = Object.fromEntries(turn.record.files.map((f) => [f.path, f]));
  assert.equal(result["old.ts"].kind, "改名");
  assert.equal(result["old.ts"].to, "new.ts");
  assert(!result["new.ts"]);
  assert.equal(result["gone.ts"].kind, "删除");
  for (const key of ["bin", "big", "nested/app.ts"]) {
    assert.equal(result[key].evidence, "不完整");
    assert.equal(result[key].after.text, undefined);
  }
  assert(!result["secret.key"]);
  assert(!JSON.stringify(result).includes("子模块内容"));
});

test(
  "轮次撤销 · 原生交换点强制退出后仅按原日志恢复，不自动改动原件",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { path } = sample(t);
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(process.cwd(), "tests/development/fixtures/interrupt-turn.mjs"),
        path,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(child.status, 86, child.stderr);
    const file = join(path, "project", "README.md");
    assert.equal(fs.readFileSync(file, "utf8"), "用户原有修改\nA0\n");
    const db = new Store(join(path, "hub.sqlite"));
    t.after(() => db.close());
    const recovery = new ProjectRecovery(
      db,
      join(process.cwd(), "resources/patch.node"),
    );
    const [review] = recovery.list();
    assert.equal(review?.status, "待恢复", review?.note);
    assert.match(review.note ?? "", /撤销/);
    const req = {
      op: "chatRecoverWrite" as const,
      batch: review.batch,
      action: "restore" as const,
    };
    const result = await recovery.submit(req, "preview");
    assert("ticket" in result);
    assert.equal(fs.readFileSync(file, "utf8"), "用户原有修改\nA0\n");
    await recovery.submit(req, "accept:" + result.ticket);
    assert.equal(fs.readFileSync(file, "utf8"), "用户原有修改\nA1\n");
    assert.deepEqual(recovery.list(), []);
  },
);

test("只读文件树 · 两棵工作树的同名文件独立，核实期间换树使旧请求失效",async t=>{
 const {path}=sample(t);
 const {projectSource}=await import("../../apps/engine/src/development/project-source");
 const projectId=randomUUID(),folderId=randomUUID(),id=randomUUID();
 const db=new Store(join(path,"trees.sqlite"));
 t.after(()=>db.close());
 /** 只代替已登记工作树的查找，实际文件身份和内容仍从各自的物理目录取得。 */
 function grant(name:string){
   const dir=join(path,name);
   fs.mkdirSync(dir);
   fs.writeFileSync(join(dir,"app.ts"),name);
   return {view:{projectId,id,folderId,direct:"user",version:randomUUID(),worktree:randomUUID()},
     plan:{root:{id:folderId,path:dir,identity:identity(dir)}},snapshot:{verify:async()=>{}}};
 }
 const a=grant("A"),b=grant("B");
 let current=a;
 const grants={get:()=>current,require:({version}:{version:string})=>{
   if(version!==current.view.version)throw Error("授权已变化");
   return current;
 }} as unknown as import("../../apps/engine/src/development/project-access").ProjectAccess;
 /** 固定原目标，不允许响应期间把授权替换为新树。 */
 const read=(g:typeof a)=>projectSource(db,grants,{op:"chatSourceRead",file:"app.ts",scope:{projectId,folderId,grant:{id,version:g.view.version,worktree:g.view.worktree}}});
 const first=await read(a);
 assert(typeof first==="object"&&"text" in first&&first.text==="A");
 const late=read(a);current=b;
 await assert.rejects(late,/授权/);
 await assert.rejects(read(a),/授权/);
 const other=await read(b);
 assert(typeof other==="object"&&"text" in other&&other.text==="B"&&other.version!==first.version);
});
