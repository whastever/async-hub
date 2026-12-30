import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { Store } = require("../../../apps/engine/src/store.ts");
const {
  TurnRestore,
} = require("../../../apps/engine/src/development/turn-restore.ts");
const {
  identity,
} = require("../../../apps/engine/src/development/project-folders.ts");
// 外层用例只传入本次新建的空目录，原件与日志都在该目录内。
const base = process.argv[2];
assert.deepEqual(fs.readdirSync(base), []);
const root = join(base, "project");
fs.mkdirSync(root);
const a = join(root, "README.md"),
  b = join(root, "AGENTS.md");
const target = { id: randomUUID(), identity: identity(root), path: root };
const db = new Store(join(base, "hub.sqlite"));
const restore = new TurnRestore(
  db.changes,
  join(process.cwd(), "resources/patch.node"),
);
const grant = {
  source: target,
  view: {
    direct: "user",
    folderId: target.id,
    keepChanges: true,
    id: randomUUID(),
    projectId: randomUUID(),
    version: randomUUID(),
    providerId: randomUUID(),
    account: "fixture",
  },
  plan: { root: target, account: { key: "fixture", fallback: [] }, base },
};
const { id, projectId, version } = grant.view;
const turn = randomUUID(),
  attempt = randomUUID();
const choice = {
  providerId: grant.view.providerId,
  model: "fixture",
  protocol: "codex",
  host: "codex://local",
  mode: "chat",
  effort: "auto",
};
db.putChatThread({
  id,
  projectId,
  choice,
  title: "staged",
  updated: 0,
  pinned: false,
  archived: false,
});
db.putChatTurn(id, {
  id: turn,
  providerName: "临时测试",
  choice,
  status: "已完成",
  time: 0,
  reply: "完成",
  input: { text: "测试", files: [] },
});
fs.writeFileSync(a, "用户原有修改\nA0\n");
fs.writeFileSync(b, "B0\n");
const cap = db.changes.start(grant, root, id, turn, attempt);
const signal = new AbortController().signal;
await cap.begin(signal);
cap.events.receive("item/completed", {
  item: {
    id: "patch",
    type: "fileChange",
    status: "completed",
    changes: [
      { kind: { type: "update" }, path: a, diff: "@@ -2 +2 @@\n-A0\n+A1\n" },
    ],
  },
});
fs.writeFileSync(a, "用户原有修改\nA1\n");
fs.writeFileSync(b, "B1\n");
await cap.seal(signal);
db.tx(() => db.changes.finish(cap.record, grant));

const addon = require(join(process.cwd(), "resources/patch.node"));
const saved = addon.step;
// 模拟交换刚完成时的进程崩溃，故意不给恢复日志确认或清理的机会。
addon.step = (...args) => {
  const result = saved(...args);
  if (args[0] === 1 && result) process.exit(86);
  return result;
};
const cmd = {
  id,
  turn,
  version,
  projectId,
  op: "chatTurnApply",
  attempt,
  index: 0,
  direction: "undo",
};
const { ticket } = await restore.submit(grant, cmd, "preview", () => {});
await restore.submit(grant, cmd, "accept:" + ticket, () => {});
assert.fail("没有发生预期的文件交换");
