import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  linkSync,
  realpathSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, importKinds, type ChatRequest, type ImportState } from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";

/** 合成两个应用、三个档案和临时数据库，任何外部操作都会使测试失败。 */
function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "orbit-import-profile-")));
  const folder = join(root, "export"),
    a = join(folder, "Codex", "profiles", "A"),
    b = join(folder, "Codex", "profiles", "B"),
    other = join(folder, "Claude", "Default");
  for (const d of [a, b, other, join(root, "app")]) mkdirSync(d, { recursive: true });
  const db = new Store(join(root, "app", "hub.sqlite"));
  /** 对外访问不属于导入权限。 */
  const forbidden = () => assert.fail("不应调用外部操作");
  const engine = new Engine(db, {
    refresh: () => {},
    open: forbidden,
    notify: forbidden,
    seal: async () => forbidden(),
    unlock: async () => forbidden(),
  });
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  /** 原生确认标记通过引擎独立通道注入，模拟系统选择器。 */
  const call = async (
    action: Extract<ChatRequest, { op: "dataImport" }>["action"],
    approval?: string,
  ) => (await engine.handle(request.parse({ op: "dataImport", action }), approval)) as ImportState;
  const first = JSON.stringify({
    session_id: "session",
    agent_id: "agent",
    scheduled_task_id: "schedule",
    text: "first",
  });
  writeFileSync(join(a, "history.jsonl"), first);
  writeFileSync(join(b, "history.jsonl"), first);
  writeFileSync(join(other, "CLAUDE.md"), "instruction");
  writeFileSync(join(a, "auth.json"), "do-not-read");
  writeFileSync(
    join(a, "settings.json"),
    '{"ui":{"zoom":"110%","accent":"green"},"token":"excluded"}',
  );
  return { folder, a, b, other, db, call, first };
}

test("档案导入 09.01.01、02 · 原生授权仅识别清单，换档、外部路径、陈旧令牌和变化文件受限", async (t) => {
  const { folder, a, b, db, call } = fixture(t);
  mkdirSync(join(a, "agents"));
  writeFileSync(join(a, "agents", "credentials.json"), "do-not-read");
  symlinkSync(join(b, "history.jsonl"), join(a, "history.json"));
  linkSync(join(b, "history.jsonl"), join(a, "chats.jsonl"));
  symlinkSync(b, join(a, "skills"));
  assert(!request.safeParse({ op: "dataImport", action: { kind: "scan", path: a } }).success);
  await assert.rejects(call({ kind: "scan" }));
  const data = await call({ kind: "scan" }, folder);
  assert.equal(data.profiles?.length, 3);
  assert(!JSON.stringify(data).includes("first"));
  assert(!JSON.stringify(data).includes("auth.json"));
  assert(!JSON.stringify(data).includes("credentials.json"));
  const source = data.profiles!.find((p) => p.label.endsWith(" / A"))!;
  assert.equal(source.application, "Codex");
  assert(data.profiles!.some((p) => p.application === "Claude"));
  assert.equal(source.files.filter((f) => f.issue).length, 2);
  const valid = source.files.find((f) => f.category === "聊天" && !f.issue)!;
  const pull = { kind: "pull" as const, profile: source.id, files: [valid.id] };
  await assert.rejects(call(pull));
  await assert.rejects(
    call(
      { ...pull, files: [data.profiles!.find((p) => p.application === "Claude")!.files[0].id] },
      "confirmed",
    ),
  );
  await assert.rejects(
    call({ ...pull, files: [source.files.find((f) => f.issue)!.id] }, "confirmed"),
  );
  assert.match((await call(pull, "preview")).preview!, /聊天 1 份/);
  assert.equal(db.chatThreads().length, 0);
  writeFileSync(join(a, "history.jsonl"), '{"text":"changed"}');
  assert.match((await call(pull, "confirmed")).reports[0], /变化/);
  assert.equal(db.chatThreads().length, 0);
  await call({ kind: "clear" });
  await assert.rejects(call(pull, "confirmed"), /过期/);
  const fresh = await call({ kind: "scan" }, a);
  renameSync(a, a + "-old");
  mkdirSync(a);
  await assert.rejects(call({ ...pull, profile: fresh.profiles![0].id }, "confirmed"), /失权/);
});

test("档案导入 09.02.03 · 设置只补缺失的显示字段并报告不兼容项，不写凭据和已有偏好", async (t) => {
  const { call, db } = fixture(t);
  db.setPrefs({ ...db.settings(), accent: "blue", editorTips: false });
  const item = await call({
    kind: "file",
    source: "测试",
    category: "设置",
    name: "settings.json",
    text: JSON.stringify({
      locale: "ja-JP",
      ui: {
        interface_font_size: 16,
        accent: "green",
        fullWidth: true,
        zoom: "110%",
        density: "compact",
        motion: "reduce",
      },
      editorTips: true,
      header: "excluded",
      token: "excluded",
      access: "allow",
      voiceInput: true,
      contrastMode: "invalid",
      theme: { private: "excluded" },
    }),
  });
  assert.match(item.reports[0], /可补充 8 项，跳过 6 项/);
  assert(!JSON.stringify(item).includes("excluded"));
  assert.equal(db.settings().zoom, undefined);
  const result = await call({ kind: "accept", id: item.records[0].id });
  assert.match(result.reports[0], /已补充 6 项，保留本机偏好 2 项/);
  const current = db.settings();
  assert.equal(current.interfaceSize, 16);
  assert.equal(current.appliedPreferences?.language, "日本語");
  assert.equal(current.zoom, "110");
  assert.equal(current.density, "compact");
  assert.equal(current.fullWidth, true);
  assert.equal(current.motion, "reduce");
  assert.equal(current.accent, "blue");
  assert.equal(current.editorTips, false);
  assert.equal(current.voiceInput, undefined);
  const toml = await call({
    kind: "file",
    category: "设置",
    source: "测试",
    name: "config.toml",
    text: '[ui]\ncontext_usage=false\npage_size=19\n[private]\nsecret="excluded"',
  });
  assert.match(toml.reports[0], /可补充 2 项，跳过 1 项/);
  await call({ kind: "accept", id: toml.records[0].id });
  assert.equal(db.settings().contextUsage, false);
  assert.equal(db.settings().pageSize, 19);
});

test("档案导入 09.03.01、03 · 手工与持续同步同源去重，跨档案隔离，聊天仅增量追加，不读取其他类别", async (t) => {
  const { folder, a, call, db, first } = fixture(t);
  const history = join(a, "sessions", "2026", "12", "23");
  mkdirSync(history, { recursive: true });
  writeFileSync(
    join(history, "rollout-1.jsonl"),
    JSON.stringify({ session_id: "child", parent_agent_id: "agent", text: "child" }),
  );
  mkdirSync(join(a, "commands"));
  writeFileSync(join(a, "commands", "check.md"), "sample");
  const profiles = (await call({ kind: "scan" }, folder)).profiles!;
  const p = profiles.find((v) => v.label.endsWith(" / A"))!;
  const files = p.files.filter((v) => v.category === "聊天").map((v) => v.id);
  assert.equal(files.length, 2);
  const pull = { kind: "pull" as const, profile: p.id, files };
  await call(pull, "confirmed");
  assert.equal(db.chatThreads().length, 2);
  const chat = {
    kind: "sync" as const,
    scope: "chat" as const,
    categories: ["聊天" as const],
    profile: p.id,
  };
  await assert.rejects(call(chat));
  await assert.rejects(call({ ...chat, categories: ["聊天", "命令"] }, "confirmed"));
  assert((await call(chat, "preview")).preview!.endsWith("/A"));
  assert.equal((await call(chat, "confirmed")).records.length, 0);
  assert.equal(db.chatThreads().length, 2);
  const parent = db.chatThreads().find((t) => t.origin?.scheduled)!,
    child = db.chatThreads().find((t) => t.origin?.agentParent)!;
  assert.equal(parent.origin!.agentKey, child.origin!.agentParent);
  assert.equal(parent.origin!.sourceKey, child.origin!.sourceKey);
  assert(parent.origin!.taskKey && !parent.origin!.taskKey.includes("schedule"));
  writeFileSync(
    join(a, "history.jsonl"),
    first + "\n" + JSON.stringify({ session_id: "session", text: "second" }),
  );
  await call({ kind: "check" });
  assert.equal(db.chatTurns(parent.id).length, 2);
  await call({ kind: "check" });
  assert.equal(db.chatTurns(parent.id).length, 2);
  const profile = profiles.find((v) => v.label.endsWith(" / B"))!;
  await call({ ...pull, profile: profile.id, files: [profile.files[0].id] }, "confirmed");
  assert.equal(db.chatThreads().length, 3);
  assert.equal(new Set(db.chatThreads().map((t) => t.origin?.sourceKey)).size, 2);
  assert.equal((await call({ kind: "stop" })).sync, undefined);
});

test("档案导入 09.03.02、04 · 自定义按类别授权，全部不含未来项，停用、旧版首层与重复确认安全", async (t) => {
  const { a, db, call } = fixture(t);
  mkdirSync(join(a, "commands"));
  writeFileSync(join(a, "commands", "check.md"), "sample");
  const p = (await call({ kind: "scan" }, a)).profiles![0];
  const custom = {
    kind: "sync" as const,
    scope: "custom" as const,
    categories: ["命令" as const],
    profile: p.id,
  };
  await assert.rejects(call({ ...custom, categories: [] }, "confirmed"));
  await assert.rejects(call({ ...custom, categories: ["命令", "命令"] }, "confirmed"));
  await assert.rejects(call({ ...custom, scope: "all" }, "confirmed"));
  const old = await call({ kind: "sync", categories: ["命令"] }, a);
  assert.equal(old.records.length, 0);
  const first = await call(custom, "confirmed");
  assert.deepEqual(
    first.records.map((r) => r.category),
    ["命令"],
  );
  assert.equal(db.chatThreads().length, 0);
  const pull = { kind: "pull" as const, profile: p.id, files: p.files.map((f) => f.id) };
  const again = await call(pull, "confirmed");
  assert.equal(again.records.length, 2);
  const all = await call({ ...custom, scope: "all", categories: [...importKinds] }, "confirmed");
  assert.equal(all.records.length, 2);
  assert.equal(db.chatThreads().length, 1);
  const prev = db.record<Record<string, unknown>>("dataImport", "sync")!;
  db.putRecord("dataImport", "sync", {
    ...prev,
    categories: importKinds.filter((k) => k !== "命令"),
  });
  writeFileSync(join(a, "commands", "new.md"), "pending");
  const future = await call({ kind: "check" });
  assert.deepEqual(future.sync?.pending, ["命令"]);
  assert.equal(future.records.length, 2);
  assert.equal(
    (await call({ ...custom, scope: "all", categories: [...importKinds] }, "confirmed")).records
      .length,
    3,
  );
  await call({ kind: "stop" });
  writeFileSync(join(a, "commands", "third.md"), "stopped");
  assert.equal((await call({ kind: "check" })).records.length, 3);
});
