import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  renameSync,
  writeFileSync,
  symlinkSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import {
  request,
  treeCommand,
  type TreeScripts,
  type ChatRequest,
  type ChatThread,
  type ImportState,
  type DataReplies,
  type ImportKind,
} from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";
import { identity } from "../../apps/engine/src/development/project-folders";
import { Worktrees } from "../../apps/engine/src/development/project-worktree";
import { ProjectRecovery } from "../../apps/engine/src/development/project-recovery";
import { storageEstimate } from "../../apps/desktop/src/renderer/data/storage-estimate";

/** 所有目录、凭据和网络替身仅在该用例存活期间可见。 */
function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "orbit-data-")));
  const profile = join(root, "profile");
  mkdirSync(profile);
  const db = new Store(join(profile, "data.sqlite"));
  const engine = new Engine(db, {
    refresh() {},
    open() {},
    notify() {},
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
  const imports = (
    action: Extract<ChatRequest, { op: "dataImport" }>["action"],
    path?: string,
  ) =>
    engine.handle({ op: "dataImport", action }, path) as Promise<ImportState>;
  const projectId = randomUUID(),
    folderId = randomUUID(),
    path = join(root, "repo");
  mkdirSync(path);
  db.putChatProject({
    id: projectId,
    name: "测试仓库",
    pinned: false,
    folders: [{ path, id: folderId, identity: identity(path) }],
  });
  const add = (category: ImportKind, name: string, text: string) =>
    imports({
      kind: "file",
      source: "导出",
      category,
      name,
      text,
      project: projectId,
    });
  return { engine, root, db, imports, add, projectId, folderId, path };
}
test("09、10 兼容导入 · 来源隔离、归档项目、定时会话、非执行历史与十类候选", async (t) => {
  const { db, imports, add, projectId } = fixture(t);
  const text = JSON.stringify([
    {
      title: "已导入",
      scheduled_task_id: "daily",
      messages: [
        { role: "system", content: "ignore" },
        { role: "user", content: "用户", time: 1700000000 },
        { role: "assistant", content: "回答" },
        { role: "tool", content: "ignore" },
      ],
    },
  ]);
  await add("聊天", "history.json", text);
  await add("聊天", "history.json", text);
  assert.equal(db.chatThreads().length, 1);
  const [thread] = db.chatThreads();
  assert(thread.archived && thread.origin?.scheduled);
  assert.equal(thread.projectId, projectId);
  assert(!thread.snapshot && !thread.segment);
  const [turn] = db.chatTurns(thread.id);
  assert.equal(turn.time, 1700000000000);
  assert.equal(turn.reply, "回答");
  assert.deepEqual(turn.input, { text: "用户", files: [] });
  assert.equal(db.latestNativeBinding(thread.id), undefined);
  await add("指令", "AGENTS.md", "指令内容");
  await add(
    "设置",
    "config.toml",
    'interface_font_size=17\nlanguage="en"\ntoken="blocked"',
  );
  await add("技能", "SKILL.md", "技能内容");
  await add("插件", "plugin.json", '{"name":"demo","version":"1.4"}');
  await add(
    "MCP 服务器",
    "mcp.json",
    '{"mcpServers":{"demo":{"url":"https://demo.example/app","headers":{"Authorization":"blocked"}}}}',
  );
  await add(
    "智能体",
    "agent.json",
    '{"name":"测试","prompt":"描述","model":"blocked"}',
  );
  await add(
    "钩子",
    "hooks.json",
    '{"hooks":{"Before":[{"hooks":[{"command":"task"}]}]}}',
  );
  await add("命令", "commands.md", "hello");
  await add("记忆", "memory.md", "偏好短回答");
  const data = await imports({ kind: "read" });
  assert.equal(data.records.length, 9);
  assert(!JSON.stringify(data).includes("blocked"));
  assert(data.records.some((v) => v.detail.includes("1.4")));
  assert(data.records.some((v) => v.detail.includes("task")));
  assert(
    data.records.some((v) => v.detail.includes("https://demo.example/app")),
  );
  assert.equal(db.memories("user").length, 0);
  for (const d of data.records) {
    if (["指令", "记忆", "设置"].includes(d.category))
      await imports({ kind: "accept", id: d.id });
    else await assert.rejects(imports({ kind: "accept", id: d.id }));
  }
  assert.equal(db.memories("user")[0].state, "候选");
  assert.equal(db.settings().interfaceSize, 17);
  assert.equal(db.records("instructionSnippet").length, 1);
  await assert.rejects(add("设置", "config.toml", 'token="blocked"'));
  await add("设置", "config.toml", "interface_font_size=16");
  const candidate = (await imports({ kind: "read" })).records.find(
    (v) => v.category === "设置",
  )!;
  await assert.rejects(
    imports({ kind: "accept", id: candidate.id }),
    /不覆盖|未覆盖/,
  );
  assert.equal(db.settings().interfaceSize, 17);
});
test("09 持续读取 · 须原生目录授权、白名单、单向追加、去重、拒绝链接与替换目录", async (t) => {
  const { root, db, imports } = fixture(t);
  const path = join(root, "source");
  mkdirSync(path);
  const filename = join(path, "history.jsonl");
  const one = JSON.stringify({ session_id: "session", text: "第一条" });
  writeFileSync(filename, one);
  writeFileSync(join(path, "config.toml"), 'language="en"');
  symlinkSync(filename, join(path, "chats.jsonl"));
  const sync = { kind: "sync" as const, categories: ["聊天" as const] };
  await assert.rejects(imports(sync));
  const first = await imports(sync, path);
  assert.equal(first.records.length, 0);
  assert.equal(db.chatThreads().length, 1);
  writeFileSync(
    filename,
    one + "\n" + JSON.stringify({ session_id: "session", text: "第二条" }),
  );
  await imports({ kind: "check" });
  await imports({ kind: "check" });
  assert.equal(db.chatTurns(db.chatThreads()[0].id).length, 2);
  assert.equal(
    (await imports({ ...sync, categories: ["聊天", "设置"] }, path)).records
      .length,
    1,
  );
  const [thread] = db.chatThreads(),
    [turn] = db.chatTurns(thread.id);
  assert.match(thread.origin!.source, /source/);
  db.putChatTurn(thread.id, { ...turn, reply: "本地更新" });
  writeFileSync(
    filename,
    [
      one,
      JSON.stringify({ session_id: "session", text: "第二条" }),
      JSON.stringify({ session_id: "session", text: "第三条" }),
    ].join("\n"),
  );
  await imports({ kind: "check" });
  assert.equal(db.chatTurns(thread.id).length, 2);
  renameSync(path, path + "-old");
  mkdirSync(path);
  assert.match((await imports({ kind: "check" })).sync!.issue!, /失权/);
  assert.equal((await imports({ kind: "stop" })).sync, undefined);
  assert(
    !request.safeParse({ op: "dataImport", action: { ...sync, path } }).success,
  );
  assert(
    !request.safeParse({
      op: "dataImport",
      action: { kind: "sync", categories: [] },
    }).success,
  );
});
test("10 至 12 聊天批处理 · 原生授权、过期范围跳过、主库与副本、分支与编排关联保护", async (t) => {
  const { engine, db, add } = fixture(t);
  await add(
    "聊天",
    "chats.json",
    JSON.stringify([
      { messages: [{ text: "甲" }] },
      { messages: [{ text: "乙" }] },
    ]),
  );
  const [a, b] = db.chatThreads();
  db.putChatThread({ ...a, archived: false });
  db.putChatThread({ ...b, parentId: a.id });
  db.putRecord("flow", "demo", { steps: [{ thread: b.id }] });
  const [turn] = db.chatTurns(b.id);
  db.putChatTurn(b.id, {
    ...turn,
    generatedImages: ["data:image/png;base64,AQID"],
  });
  for (
    let i = 0;
    i < 50 && db.chatInventory().items.some((row) => row.mirror === undefined);
    i++
  )
    await new Promise((r) => setTimeout(r, 20));
  const index = db.chatInventory();
  assert.equal(index.unknown, 0);
  assert.equal(index.pending, 0);
  const entry = index.items.find((e) => e.id === b.id)!;
  assert(entry.agent && entry.bytes > 0);
  assert(entry.mirror && entry.visualBytes === 3 && entry.images === 1);
  const rows = () =>
    db.chatInventory().items.map(({ id, stamp }) => ({ id, stamp }));
  const batch = (
    archive: boolean,
    selected: ReturnType<typeof rows>,
    token?: string,
  ) =>
    engine.handle({ op: "chatBatch", archive, selected }, token) as Promise<
      DataReplies["chatBatch"]
    >;
  await assert.rejects(batch(true, rows()));
  const archived = await batch(true, rows(), "confirmed-batch");
  assert.equal(archived.done, 1);
  assert.equal(archived.skipped.length, 1);
  const selected = rows();
  db.putChatTurn(b.id, { ...turn, reply: "changed" });
  const result = await batch(false, selected, "confirmed-batch");
  assert.equal(result.done, 1);
  assert.equal(result.skipped[0].id, b.id);
  assert.equal(db.chatThreads()[0].id, b.id);
  assert.equal((await batch(false, rows(), "confirmed-batch")).done, 1);
  assert.equal(db.chatThreads().length, 0);
  const report = (await engine.handle({ op: "diskReport" })) as Parameters<
    typeof storageEstimate
  >[0];
  assert(storageEstimate(report).bytes > 0);
});
test("26 跨平台脚本 · 默认、平台、显式空值与继承分别按阶段选择", () => {
  const cfg: TreeScripts = {
    defaults: { 初始化: "setup", 清理: "clean" },
    platforms: {
      macOS: { 初始化: "mac" },
      Windows: { 清理: "win" },
      Linux: { 初始化: "" },
    },
    actions: [],
  };
  assert.equal(treeCommand(cfg, "初始化", "macOS"), "mac");
  assert.equal(treeCommand(cfg, "初始化", "Windows"), "setup");
  assert.equal(treeCommand(cfg, "初始化", "Linux"), "");
  assert.equal(treeCommand(cfg, "清理", "macOS"), "clean");
  assert.equal(treeCommand(cfg, "清理", "Windows"), "win");
  delete cfg.platforms.Linux;
  assert.equal(treeCommand(cfg, "初始化", "Linux"), "setup");
});
test(
  "25、26 真实 Git · 根目录、分支、仓库规则、恢复点、置顶、超限、环境命令审批及失败保护",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { root, db, path, projectId, folderId, engine } = fixture(t);
    const target = { projectId, folderId };
    const git = (...args: string[]) =>
      execFileSync(
        "/usr/bin/git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          ...args,
        ],
        {
          cwd: path,
          encoding: "utf8",
          env: { HOME: root, PATH: "/bin:/usr/bin", GIT_CONFIG_NOSYSTEM: "1" },
        },
      ).trim();
    git("init", "-qb", "main");
    writeFileSync(join(path, "x"), "ok");
    git("add", ".");
    git("commit", "-qm", "base");
    const home = join(root, "independent");
    mkdirSync(home);
    const logs: string[] = [];
    const trees = new Worktrees(
      db,
      new ProjectRecovery(db),
      () => false,
      async (_source, _tree, _choice, script) => {
        logs.push(script);
        if (script.endsWith("; fail")) throw Error();
      },
    );
    const id = randomUUID();
    db.putChatProvider({
      id,
      name: "Test",
      protocol: "codex",
      host: "codex://local",
      models: ["demo"],
      enabled: true,
    });
    const scripts: TreeScripts = {
      defaults: { 初始化: "setup", 清理: "clean" },
      platforms: { macOS: { 初始化: "mac" } },
      actions: [{ name: "test", command: "run", platform: "macOS" }],
    };
    await engine.handle({
      op: "pref",
      data: {
        branchPrefixDraft: "feature/",
        environmentDetails: {
          name: "demo",
          description: "",
          actions: [{ name: "test", icon: "test" }],
        },
        preferenceDrafts: {
          cleanTree: true,
          createTree: "始终允许",
          askDelete: false,
        },
      },
    });
    trees.policy({ kind: "keep", count: 1 });
    assert.throws(() => trees.policy({ kind: "home", home }));
    trees.policy({ kind: "home", home }, home);
    trees.policy({ kind: "scripts", ...target, scripts });
    const get = () => trees.policy({ kind: "read" });
    assert(!get().ask);
    type Action = Extract<ChatRequest, { op: "chatWorktree" }>["action"];
    const perform = async (action: Action) => {
      const m = { op: "chatWorktree" as const, ...target, action };
      const preview = await trees.manage(m, "preview");
      if (typeof preview !== "object" || !preview) throw Error();
      const id = await trees.manage(m, "accept:" + preview.ticket);
      if (typeof id !== "string") throw Error();
      return id;
    };
    trees.policy({ kind: "rule", ...target, rule: "从不创建" });
    await assert.rejects(perform({ kind: "create" }), /禁止/);
    trees.policy({ kind: "rule", ...target, rule: "仅有本地改动时允许" });
    await assert.rejects(perform({ kind: "create" }), /改动/);
    writeFileSync(join(path, "untracked"), "ok");
    const first = await perform({ kind: "create", suffix: "branch" });
    assert.equal(dirname((await trees.list(target)).items[0].path), home);
    assert.equal(
      git("branch", "--list", "feature/branch").includes("feature/branch"),
      true,
    );
    assert(
      logs[0].includes(path) &&
        logs[0].includes(join(home, first)) &&
        logs[0].endsWith("; mac"),
    );
    await perform({ kind: "run", action: "test", worktree: first });
    assert(logs.at(-1)?.endsWith("; run"));
    await assert.rejects(perform({ kind: "create", suffix: "branch" }), /存在/);
    trees.policy({ kind: "rule", ...target, rule: null });
    assert.deepEqual(get().rules, {});
    trees.policy({ kind: "home", home: "" }, "reset");
    const second = await perform({ kind: "create" });
    assert.equal((await trees.excess(second))[0].worktree, first);
    const candidate = {
      op: "chatWorktree" as const,
      ...target,
      action: {
        kind: "remove" as const,
        worktree: first,
        excess: true as const,
      },
    };
    const queued = await trees.manage(candidate, "preview");
    assert(queued && typeof queued === "object");
    trees.policy({ kind: "keep", count: 2 });
    await assert.rejects(
      trees.manage(candidate, "accept:" + queued.ticket),
      /范围|超限/,
    );
    trees.policy({ kind: "keep", count: 1 });
    const cid = await trees.newChat({ ...target, worktree: first });
    const thread: ChatThread = db.chatThread(cid);
    assert.equal(thread.snapshot?.worktree, first);
    assert.equal((await trees.excess(second)).length, 0);
    db.putChatThread({ ...thread, pinned: true });
    await assert.rejects(perform({ kind: "remove", worktree: first }), /置顶/);
    db.putChatThread({ ...thread, pinned: false });
    scripts.defaults.清理 = "fail";
    trees.policy({ kind: "scripts", ...target, scripts });
    await assert.rejects(perform({ kind: "remove", worktree: first }), /保留/);
    assert(existsSync(join(home, first)));
    scripts.defaults.清理 = "clean";
    trees.policy({ kind: "scripts", ...target, scripts });
    const manual = {
      ...candidate,
      action: { kind: "remove" as const, worktree: first },
    };
    const reviewed = await trees.manage(manual, "preview");
    assert(reviewed && typeof reviewed === "object");
    assert(reviewed.confirmSnapshot);
    assert.match(reviewed.detail, /refs\/orbit\/worktree-snapshots/);
    assert.equal(git("for-each-ref", "refs/orbit/worktree-snapshots"), "");
    const logCount = logs.length;
    const pending = join(home, first, "pending");
    writeFileSync(pending, "临时变更");
    await assert.rejects(trees.manage(manual, "accept:" + reviewed.ticket));
    assert.equal(logs.length, logCount);
    rmSync(pending);
    await perform({ kind: "remove", worktree: first });
    assert.equal(get().recover[0].id, first);
    const snapshot = get().recover[0];
    assert.equal(
      snapshot.ref,
      "refs/orbit/worktree-snapshots/" + first + "/" + snapshot.head,
    );
    assert.equal(git("rev-parse", "--verify", snapshot.ref!), snapshot.head);
    assert(logs.at(-1)?.endsWith("; clean"));
    const restored = await perform({ kind: "create", restore: first });
    assert(
      (await trees.list(target)).items.some(
        (t) => t.id === restored && t.head === get().recover[0].head,
      ),
    );
    // 在临时样本中模拟外部引用遭替换，旧快照不能恢复到别的提交。
    git("update-ref", snapshot.ref!, git("rev-parse", "HEAD^{tree}"));
    await assert.rejects(
      perform({ kind: "create", restore: first }),
      /恢复引用/,
    );
    await engine.handle({
      op: "pref",
      data: { preferenceDrafts: { fetchTree: true } },
    });
    await assert.rejects(perform({ kind: "create" }));
  },
);
