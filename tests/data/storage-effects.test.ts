import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ChatThread,
  ChatTurn,
  DiskReport,
} from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";
import { identity } from "../../apps/engine/src/development/project-folders";
import { agentFixture } from "../agent/agent-fixture";
import {
  archiveSources,
  archiveDescription,
} from "../../apps/desktop/src/renderer/settings/data/archive-order";
import { storageEstimate } from "../../apps/desktop/src/renderer/data/storage-estimate";

/** 所有目录和聊天只在隔离样例中存在，不接触用户的聊天副本或外部任务系统。 */
function setup(t: TestContext) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "orbit-storage-")),
  );
  const db = new Store(join(root, "test.sqlite"));
  const engine = new Engine(db, {
    notify() {},
    refresh() {},
    open() {},
    async seal() {
      return "";
    },
    async unlock() {
      return "";
    },
  });
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  /** 已导入记录只携带不可逆的合成来源键，不能用于连接或复用身份。 */
  function add(origin?: ChatThread["origin"]) {
    const item: ChatThread = {
      id: randomUUID(),
      origin,
      pinned: false,
      title: "测试",
      updated: 1700000000000,
      archived: true,
      choice: {
        providerId: randomUUID(),
        mode: "chat",
        protocol: "codex",
        host: "codex://local",
        model: "demo",
        effort: "auto",
      },
    };
    db.putChatThread(item);
    return item;
  }
  return { root, db, engine, add };
}
test("10 本机归档 · 同名来源、任务索引、旧导入及失效项目目录", (t) => {
  const { add, db } = setup(t);
  const local = add();
  const first = add({
    source: "同名",
    sourceKey: "instance-A",
    taskKey: "daily-A",
    scheduled: true,
  });
  add({
    source: "同名",
    sourceKey: "instance-B",
    taskKey: "daily-B",
    scheduled: true,
  });
  add({ source: "同名", scheduled: true });
  const rows = db.chatThreads();
  assert.deepEqual(
    archiveSources(rows, "仅本机", "全部内容", "").rows.map((r) => r.id),
    [local.id],
  );
  const tasks = archiveSources(rows, "仅导入", "定时任务", "");
  assert.equal(tasks.tasks.size, 2);
  assert.equal(tasks.rows.length, 3);
  assert.equal(tasks.sources.size, 3);
  assert.deepEqual(
    archiveSources(rows, "archive:instance-A", "定时任务", "daily-A").rows.map(
      (r) => r.id,
    ),
    [first.id],
  );
  assert.equal(
    archiveSources(rows, "archive:instance-B", "定时任务", "daily-A").rows
      .length,
    0,
  );
  assert.match(
    archiveDescription({ ...first, projectId: randomUUID() }, []),
    /项目已移除/,
  );
});
test("11 已发布及未发布明细 · 来源父子、编排重试、未知归属、图片去重与图表源码", async (t) => {
  const { db, add } = setup(t);
  const parent = add({ source: "外部", agentKey: "root" });
  const child = add({ source: "外部", agentParent: "root" });
  const orphan = add({ source: "外部", agentParent: "missing" });
  const branch = add();
  db.putChatThread({ ...branch, parentId: parent.id });
  const retry = add();
  db.putRecord("flow", "sample", {
    steps: [{ thread: randomUUID(), attempts: [{ thread: retry.id }] }],
  });
  const image = "data:image/png;base64,AQID";
  const turn: ChatTurn = {
    id: randomUUID(),
    input: { files: [], text: "描述" },
    time: parent.updated,
    choice: parent.choice,
    providerName: "合成",
    status: "已完成",
    reply: "~~~mermaid\ngraph TD\n~~~\n~~~svg\n<svg/>\n~~~\n~~~mermaid\n未闭合",
    generatedImages: [image],
    activityImages: [image],
  };
  db.putChatTurn(child.id, turn);
  const initial = db.chatInventory();
  assert.equal(initial.missingSteps, 1);
  const rows = new Map(initial.items.map((i) => [i.id, i]));
  assert.deepEqual(rows.get(parent.id)?.children, [child.id]);
  assert.equal(rows.get(child.id)?.parent, parent.id);
  assert.equal(rows.get(branch.id)?.agent, false);
  assert(rows.get(orphan.id)?.parentMissing);
  assert(rows.get(retry.id)?.workflow);
  const draft = rows.get(child.id)!;
  assert.equal(draft.publication, "待首次发布");
  assert.equal(draft.generated, 1);
  assert.equal(draft.previews, 1);
  assert.equal(draft.sourceImageBytes, Buffer.byteLength(image) * 2);
  assert.equal(draft.diagrams, 2);
  assert.equal(draft.diagramBytes, Buffer.byteLength("graph TD<svg/>"));
  /** 仅等候当前临时库的一次发布，不依赖真实的后台任务。 */
  const usage = () => db.chatInventory().items.find((i) => i.id === child.id)!;
  for (let i = 0; i < 100 && usage().mirror === undefined; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  const active = usage();
  assert.equal(active.publication, "已发布");
  assert.equal(active.images, 1);
  assert.equal(active.visualBytes, 3);
  db.putChatTurn(child.id, { ...turn, reply: "新版本" });
  const stale = usage();
  assert.equal(stale.publication, "待更新");
  assert.equal(stale.mirror, undefined);
  assert.equal(stale.previousMirror, active.mirror);
  assert.notEqual(stale.stamp, active.stamp);
});
test("11 子智能体记录 · 独立计量子任务修订，主任务不重复归入", (t) => {
  const { db } = setup(t);
  const { task } = agentFixture();
  const parent = db.agentHistory.create(task);
  const child = db.agentHistory.create({
    ...task,
    taskId: randomUUID(),
    sourceKey: randomUUID(),
    parentId: parent.taskId,
    source: "delegate",
  });
  const changed = db.agentHistory.create({
    ...child,
    revision: 2,
    goal: "第二版",
  });
  const tasks = db.chatInventory().tasks;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].parent, parent.taskId);
  assert.equal(tasks[0].missingParent, false);
  assert.equal(
    tasks[0].bytes,
    Buffer.byteLength(JSON.stringify(child) + JSON.stringify(changed)),
  );
});
test("11 本机总占用 · 独立聊天目录、跨目录硬链接及目录失效保护", async (t) => {
  const { root, engine, db } = setup(t);
  const a = join(root, "separateA"),
    b = join(root, "separateB");
  for (const path of [a, b]) {
    mkdirSync(path);
    db.putRecord("standalone-allowed", path, identity(path));
    db.putRecord("standalone-session", randomUUID(), {
      path,
      stamp: identity(path),
    });
  }
  writeFileSync(join(a, "shared"), "hello");
  linkSync(join(a, "shared"), join(b, "shared"));
  writeFileSync(join(b, "own"), "!!");
  const before = (await engine.handle({ op: "diskReport" })) as DiskReport;
  assert.equal(before.standalone?.length, 2);
  assert.equal(before.sharedFiles?.length, 1);
  assert.deepEqual(storageEstimate(before), {
    bytes: before.database.bytes! + before.protection.bytes + 7,
    partial: false,
  });
  renameSync(a, a + "-old");
  mkdirSync(a);
  writeFileSync(join(a, "new"), "替换目录");
  const after = (await engine.handle({ op: "diskReport" })) as DiskReport;
  assert.equal(
    after.standalone?.find((item) => item.path === a)?.usage,
    undefined,
  );
  assert.deepEqual(storageEstimate(after), {
    bytes: after.database.bytes! + after.protection.bytes + 7,
    partial: true,
  });
});
