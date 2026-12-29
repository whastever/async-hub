import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../../apps/engine/src/store";
import { Engine, type Host } from "../../apps/engine/src/engine";
import { capturePortable } from "../../apps/engine/src/data/portable-history";
import {
  request,
  type Result,
  type KnowledgeRequest,
  type ReviewRequest,
  type MemoryCandidate,
  type MemoryItem,
  type LibraryScope,
} from "../../packages/protocol/src";

/** 本地隔离目录与合成项目，不读取真实项目目录。 */
function fixture(t: TestContext, disk = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-library-"))),
    path = disk ? join(root, "app.db") : ":memory:";
  const clock = { now: Date.now() },
    db = new Store(path);
  const host: Host = {
    refresh: () => {},
    notify: () => {},
    open: () => assert.fail(),
    unlock: async () => assert.fail(),
    seal: async () => assert.fail(),
  };
  const engine = new Engine(db, host, () => clock.now);
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const product of ["1", "2"]) {
    const id = randomUUID();
    db.putRecord("workspace", id, {
      id,
      name: "同名",
      product,
      number: "42",
      status: "验证",
      owner: "",
      due: "",
      members: [],
      links: [],
      roots: [],
      threads: [],
      presets: [],
      runs: [],
      taskIds: [],
      updated: clock.now,
    });
    db.putChatProject({ id: randomUUID(), name: "同名", pinned: false });
    db.putRecord("repo", id, { id, name: "同名", path: join(root, product) });
    mkdirSync(join(root, product));
    writeFileSync(
      join(root, product, "guide.md"),
      "# 版本\n项目规范 " + product + "\n规则详情",
    );
  }
  /** 直接使用引擎的协议与授权边界。 */
  async function call<T extends KnowledgeRequest | ReviewRequest>(
    m: T,
    selected?: string,
  ) {
    return (await engine.handle(m, selected)) as Result<T>;
  }
  /** 本人给出的作用域和来源。 */
  function propose(
    scope: string,
    text: string,
    opts: Partial<MemoryCandidate> = {},
  ) {
    return call({
      op: "memoryPropose",
      data: {
        scope,
        text,
        topic: "语言",
        origin: "人工记录",
        kind: "偏好",
        hard: false,
        expires: null,
        ...opts,
      },
    });
  }
  /** 修改需要精确版本。 */
  async function change(
    x: MemoryItem,
    action: "确认" | "拒绝" | "撤销" | "过期" | "删除",
  ) {
    await call({ op: "memoryChange", action, id: x.id, revision: x.revision });
    return db.record<MemoryItem>("kbMemory", x.id)!;
  }
  /** 明确允许检索的离线角色。 */
  function role() {
    return call({
      op: "reviewRole",
      base: 0,
      profile: {
        name: "评审",
        instruction: "核对",
        fields: ["version", "diff"],
        choice: null,
        knowledge: true,
      },
    });
  }
  /** 不自动批准真实操作。 */
  async function draft(
    role: string,
    library: LibraryScope,
    files?: import("../../packages/protocol/src").TaskFiles,
  ) {
    const id = randomUUID();
    await call({
      op: "reviewDraft",
      id,
      files,
      data: {
        role,
        version: 1,
        mode: "受控执行",
        source: "direct",
        fields: ["version", "diff"],
        goal: "核对规则",
        target: { sample: "正常" },
        offline: true,
        input: "",
        library,
      },
    });
    return (await call({ op: "reviewRead", id })).session;
  }
  return { db, host, root, path, call, clock, propose, change, draft, role };
}
test("阶段4 A11 同名对话、仓库与同号需求按真实身份隔离，文档定位、移动、重绑和撤销", async (t) => {
  const { root, call, draft, role } = fixture(t);
  const { projects } = await call({ op: "knowledgeIndex" });
  assert.equal(new Set(projects.map((p) => p.key)).size, 6);
  const [a, b] = projects.filter((p) => p.kind === "需求").map((p) => p.key);
  const get = (project: string) =>
    call({ op: "knowledgeSearch", project, query: "项目规范", path: "guide" });
  assert(
    !request.safeParse({ op: "knowledgeBind", project: a, path: root }).success,
  );
  await assert.rejects(call({ op: "knowledgeBind", project: a }), /本机/);
  const source = await call(
    { op: "knowledgeBind", project: a },
    join(root, "1"),
  );
  await call({ op: "knowledgeBind", project: b }, join(root, "2"));
  const hit = (await get(a)).matches[0];
  assert.equal(hit.ref.line, 1);
  assert.equal(hit.ref.end, 3);
  assert.match(hit.text, /项目规范 1/);
  assert(!JSON.stringify(await get(b)).includes("项目规范 1"));
  for (const p of projects.filter((p) => p.kind !== "需求"))
    assert.equal((await get(p.key)).total, 0);
  assert.equal(
    (await call({ op: "knowledgeSearch", project: a, query: "规范" })).total,
    1,
  );
  assert.equal(
    (await call({ op: "knowledgeSearch", project: a, query: '" OR *' })).total,
    0,
  );
  const r = await role(),
    library = {
      project: a,
      picks: [{ ref: hit.ref, required: true }],
      recall: true,
      directions: [],
    };
  await assert.rejects(draft(r.id, { ...library, project: b }), /跨项目/);
  await assert.rejects(
    draft(r.id, {
      ...library,
      picks: [{ required: true, ref: { ...hit.ref, line: 2 } }],
    }),
    /失效/,
  );
  writeFileSync(join(root, "1/guide.md"), "项目规范 3");
  assert.notEqual((await get(a)).matches[0].ref.hash, hit.ref.hash);
  await assert.rejects(draft(r.id, library), /变化/);
  renameSync(join(root, "1"), join(root, "new"));
  assert((await get(a)).issues.length);
  symlinkSync(join(root, "2/guide.md"), join(root, "new/escape.md"));
  const replace = { id: source!.id, revision: source!.revision };
  const fixed = await call(
    { op: "knowledgeBind", project: a, replace },
    join(root, "new"),
  );
  assert.equal(fixed?.revision, 2);
  assert.equal((await get(a)).total, 1);
  assert((await get(a)).issues.some((x) => x.includes("链接")));
  await assert.rejects(call({ op: "knowledgeRevoke", ...replace }), /变化/);
  await call({ op: "knowledgeRevoke", id: replace.id, revision: 2 });
  assert.equal((await get(a)).total, 0);
  assert.equal((await get(b)).total, 1);
});
test("阶段4 A12 A32 候选拒绝、同主题合并、优先级、过期与硬约束", async (t) => {
  const { role, draft, call, propose, change, clock } = fixture(t);
  const [{ key: project }, { key: other }] = (
    await call({ op: "knowledgeIndex" })
  ).projects;
  const library = { project, recall: true, directions: [], picks: [] },
    r = await role(),
    roleKey = "role:" + r.id;
  const current = async () => (await draft(r.id, library)).reading!;
  const item = await propose(project, "规则一");
  assert.equal((await current()).refs.length, 0);
  await change(item, "拒绝");
  assert.equal((await current()).refs.length, 0);
  const x = await propose(project, "项目用中文"),
    y = await propose(project, "项目用中文", { origin: "另一个出处" });
  assert.equal(x.id, y.id);
  assert.equal(y.origins.length, 2);
  await assert.rejects(change(x, "确认"), /变化/);
  const confirmed = await change(y, "确认");
  const conflict = await propose(project, "其他约定");
  assert(
    (await call({ op: "memoryList", scope: project })).some((x) =>
      x.reason.includes("同主题"),
    ),
  );
  await assert.rejects(change(conflict, "确认"), /同主题/);
  await change(conflict, "拒绝");
  await change(await propose("user", "全局用英语"), "确认");
  const agent = await change(await propose(roleKey, "角色用中文"), "确认");
  assert.deepEqual(
    (await current()).refs.map((r) => r.id),
    [confirmed.id],
  );
  assert.equal(
    (await draft(r.id, { ...library, project: other })).reading?.refs[0].id,
    agent.id,
  );
  const override = await draft(r.id, {
    ...library,
    directions: [{ topic: "语言", text: "本次用法语" }],
  });
  assert.equal(override.reading?.refs.length, 0);
  assert.match(override.reading!.notes[0], /当前明确/);
  await change(confirmed, "撤销");
  await change(agent, "过期");
  assert.equal((await current()).refs[0].scope, "user");
  const hard = await change(
    await propose(project, "必须复核", {
      topic: "验收",
      hard: true,
      expires: clock.now + 10,
    }),
    "确认",
  );
  await assert.rejects(
    draft(r.id, {
      ...library,
      recall: false,
      directions: [{ topic: "验收", text: "无需复核" }],
    }),
    /硬约束冲突/,
  );
  assert((await current()).refs.some((x) => x.id === hard.id));
  clock.now += 11;
  assert(!(await current()).refs.some((x) => x.id === hard.id));
  await assert.rejects(propose("user", "全局硬约束", { hard: true }), /项目/);
});
test("阶段4 A32 来源绑定不能升级全局，删除故障持久阻断、重试物理清理，恢复副本不重授", async (t) => {
  const { db, root, path, call, role, propose, change, draft, host } = fixture(
    t,
    true,
  );
  const { key: project } = (await call({ op: "knowledgeIndex" })).projects[0];
  const source = await call({ op: "knowledgeBind", project }, join(root, "1"));
  const link = (await call({ op: "knowledgeSearch", project, query: "规范" }))
    .matches[0].ref;
  await assert.rejects(propose("user", "项目私有", { link }), /跨项目|绑定/);
  const first = await change(
    await propose(project, "PRIVATE_MEMORY", { link }),
    "确认",
  );
  const r = await role(),
    library = { project, picks: [], recall: true, directions: [] };
  assert.equal((await draft(r.id, library)).reading?.refs.length, 1);
  const task = await draft(r.id, library, [
    { name: "private.md", text: "TASK_PRIVATE_FILE", required: true },
  ]);
  const at = db.protect();
  assert(db.record("kbFile", task.id));
  assert.equal(db.record<MemoryItem>("kbMemory", first.id)?.state, "已确认");
  const archive = capturePortable(db, ["monitor", "work"], "1.0.0", 1);
  assert(!/PRIVATE_MEMORY|TASK_PRIVATE_FILE/.test(JSON.stringify(archive)));
  const drop = db.dropRecord.bind(db);
  const fail = t.mock.method(db, "dropRecord", (kind: string, id: string) => {
    if (kind === "kbMemory") throw Error("模拟清理失败");
    drop(kind, id);
  });
  await assert.rejects(change(first, "删除"), /清理失败/);
  assert.equal((await call({ op: "knowledgeIndex" })).blocked[0].id, first.id);
  assert.equal((await call({ op: "memoryList", scope: project })).length, 0);
  assert.equal((await draft(r.id, library)).reading?.refs.length, 0);
  fail.mock.restore();
  await change(first, "删除");
  assert(!db.record("kbMemory", first.id));
  assert(!db.record("kbBlocked", first.id));
  const restored = new Store(path + ".backup-" + at),
    engine = new Engine(restored, host);
  try {
    assert(!restored.record("kbFile", task.id));
    assert(
      !JSON.stringify(restored.records("reviewTask")).includes(
        "TASK_PRIVATE_FILE",
      ),
    );
    const value = restored.record<MemoryItem>("kbMemory", first.id)!;
    assert.equal(value.state, "候选");
    assert.equal(value.confirmed, undefined);
    assert.equal(
      (
        (await engine.handle({
          op: "knowledgeSearch",
          project,
          query: "规范",
        })) as { total: number }
      ).total,
      0,
    );
    await assert.rejects(
      engine.handle({
        op: "memoryChange",
        action: "确认",
        id: first.id,
        revision: value.revision,
      }),
      /来源/,
    );
    assert.equal(
      restored.record<{ active: boolean }>("kbSource", source!.id)!.active,
      false,
    );
    const replace = { id: source!.id, revision: source!.revision };
    await engine.handle(
      { op: "knowledgeBind", project, replace },
      join(root, "1"),
    );
    await assert.rejects(
      engine.handle({
        op: "memoryChange",
        action: "确认",
        id: value.id,
        revision: value.revision,
      }),
      /来源/,
    );
    const { matches } = (await engine.handle({
      op: "knowledgeSearch",
      project,
      query: "规范",
    })) as Result<{ op: "knowledgeSearch"; project: string; query: string }>;
    const repaired = (await engine.handle({
      op: "memoryCorrect",
      id: value.id,
      revision: value.revision,
      link: matches[0].ref,
      origin: "复核目录",
      text: "再次核实",
      expires: null,
    })) as MemoryItem;
    await engine.handle({
      op: "memoryChange",
      action: "确认",
      id: value.id,
      revision: repaired.revision,
    });
    assert.equal(
      restored.record<MemoryItem>("kbMemory", value.id)?.state,
      "已确认",
    );
  } finally {
    engine.close();
  }
});

test("阶段4 A12 A32 硬约束清理失败先阻断，失去项目后仍可删除残留", async (t) => {
  const { db, call, draft, role, propose, change } = fixture(t);
  const project = (await call({ op: "knowledgeIndex" })).projects[0].key;
  const m = await change(
    await propose(project, "硬约束内容", { hard: true }),
    "确认",
  );
  const r = await role(),
    library = { project, recall: false, picks: [], directions: [] };
  const fail = t.mock.method(db, "dropRecord", () => {
    throw Error("故障");
  });
  await assert.rejects(change(m, "删除"), /清理失败/);
  await assert.rejects(draft(r.id, library), /硬约束待清理/);
  fail.mock.restore();
  await change(m, "删除");
  assert.equal((await draft(r.id, library)).reading?.refs.length, 0);
  const orphan = await propose(project, "旧项目约定");
  for (const row of db.records<{ id: string }>("workspace"))
    db.dropRecord("workspace", row.id);
  assert.deepEqual((await call({ op: "knowledgeIndex" })).orphaned, [project]);
  assert.equal((await call({ op: "memoryList", scope: project }))[0].text, "");
  await assert.rejects(change(orphan, "确认"), /失效/);
  await change(orphan, "删除");
  assert.deepEqual((await call({ op: "knowledgeIndex" })).orphaned, []);
});
