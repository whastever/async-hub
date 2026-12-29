import { running } from "../../apps/engine/src/development/project-development";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  linkSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { patchFixture } from "./patch-fixture";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";
import { Patches } from "../../apps/engine/src/patches/patches";
import { publisher, sameVolume } from "../../apps/engine/src/patches/patch-files";
import {
  request,
  type DevelopmentRequest,
  type Result,
} from "../../packages/protocol/src";

/** 仅在测试夹具中进行 L2 写入和失效核对。 */
function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-patch-")));
  const db = new Store(":memory:"),
    repo = patchFixture(db, root),
    clock = { now: Date.now() };
  const patchAddon = resolve("resources/patch.node");
  const engine = new Engine(
    db,
    {
      patchAddon,
      refresh: () => {},
      notify: () => {},
      open: () => assert.fail(),
      seal: async () => assert.fail(),
      unlock: async () => assert.fail(),
    },
    () => clock.now,
  );
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  /** 使用正式协议及独立原生确认字段。 */
  async function call<M extends DevelopmentRequest>(
    cmd: M,
    confirmation?: string,
  ) {
    return (await engine.handle(cmd, confirmation)) as Result<M>;
  }
  /** 冻结两种文件与一份只作依赖的资料。 */
  function freeze(paths = ["main.txt", "src/new.txt", "lock.txt"]) {
    return call({ op: "patchFreeze", repo, paths });
  }
  const changes = [
    { path: "main.txt", text: "staged\ncurrent\nadded\n" },
    { path: "src/new.txt", text: "local change" },
  ];
  /** 保留工作树中原有编辑。 */
  async function preview() {
    return call({
      op: "patchPreview",
      base: (await freeze()).base,
      changes,
      requireTest: true,
    });
  }
  return {
    engine,
    call,
    root,
    repo,
    db,
    clock,
    patchAddon,
    freeze,
    preview,
    changes,
  };
}
test("阶段5 A10 A33 工作树冻结保留暂存和未暂存内容，重选、拒绝及过期零写入", async (t) => {
  const { call, root, freeze, clock, changes } = setup(t);
  const index = readFileSync(join(root, ".git/index"));
  const { base, files } = await freeze();
  assert(
    files[0].staged && files[0].dirty && files[0].tracked && !files[1].tracked,
  );
  const p = await call({
    op: "patchPreview",
    base,
    changes,
    requireTest: true,
  });
  assert.match(p.diff, /\+current\n\+added/);
  assert.match(p.diff, /No newline/);
  await assert.rejects(
    call({ op: "patchDecide", ticket: p.ticket, approve: true }),
    /原生/,
  );
  const next = await call({
    op: "patchPreview",
    base,
    changes: changes.slice(0, 1),
    requireTest: true,
  });
  assert.notEqual(next.target, p.target);
  await assert.rejects(call({ op: "patchInspect", ticket: p.ticket }));
  assert.equal(
    (await call({ op: "patchDecide", ticket: next.ticket, approve: false }))
      .decision,
    "已拒绝",
  );
  clock.now += 300001;
  await assert.rejects(
    call({ op: "patchPreview", base, changes, requireTest: false }),
  );
  assert.equal(
    readFileSync(join(root, "main.txt"), "utf8"),
    "staged\ncurrent\n",
  );
  assert.deepEqual(readFileSync(join(root, ".git/index")), index);
});
test("阶段5 A33 A43 拒绝隐藏资料、链接、规范化重名、子模块和无提交根目录", async (t) => {
  const { root, freeze } = setup(t);
  assert.throws(() => sameVolume(1n, 2n), /跨卷/);
  for (const path of [
    ".env",
    "../outer",
    "node_modules/a",
    "config.pem",
    ".git/config",
  ])
    await assert.rejects(freeze([path]));
  await assert.rejects(freeze(["a", "A"]), /重名/);
  await assert.rejects(freeze(["é", "e\u0301"]), /重名/);
  writeFileSync(join(root, "credential.txt"), "password=synthetic");
  await assert.rejects(freeze(["credential.txt"]), /敏感/);
  symlinkSync("main.txt", join(root, "alias"));
  await assert.rejects(freeze(["alias"]));
  linkSync(join(root, "main.txt"), join(root, "another"));
  await assert.rejects(freeze(["main.txt"]));
  writeFileSync(join(root, "src/.git"), "unselected");
  await assert.rejects(freeze(["src/new.txt"]));
  renameSync(join(root, ".git"), join(root, "meta"));
  await assert.rejects(freeze(), /可信/);
});
const mac = { skip: process.platform !== "darwin" };
test(
  "阶段5 A10 A33 A35 A53 原生排他写入、回读、人工依据与依赖失效",
  mac,
  async (t) => {
    const { root, call, preview } = setup(t);
    const index = readFileSync(join(root, ".git/index"));
    const p = await preview();
    assert(p.canWrite);
    const cmd = { op: "patchDecide" as const, ticket: p.ticket, approve: true };
    // 使用同一目录时，直接开发的执行锁在首次写入之前阻断补丁。
    running.add(root);
    try { await assert.rejects(call(cmd,p.target),/工作区正在开发/); }
    finally { running.delete(root); }
    const log = await call(cmd, p.target);
    assert.deepEqual(
      log.files.map((x) => x.state),
      ["已写入", "已写入"],
    );
    assert.equal(log.decision, "已应用");
    await assert.rejects(call(cmd, p.target));
    assert.equal(
      readFileSync(join(root, "main.txt"), "utf8"),
      "staged\ncurrent\nadded\n",
    );
    assert.deepEqual(readFileSync(join(root, ".git/index")), index);
    const manual = await call({
      op: "patchEvidence",
      id: log.id,
      note: "本人逐行核对",
    });
    assert(manual.current);
    assert.match(manual.verdict, /禁止签收/);
    writeFileSync(join(root, "lock.txt"), "dep-2");
    assert(!(await call({ op: "patchCheck", id: log.id })).current);
    assert(
      !JSON.stringify(await call({ op: "patchHistory" })).includes("current"),
    );
  },
);
test("阶段5 A33 父目录替换或并发编辑时整批不写", mac, async (t) => {
  const { root, call, preview } = setup(t);
  for (const action of ["替换", "编辑"]) {
    const p = await preview();
    if (action === "替换") {
      renameSync(join(root, "src"), join(root, "prior"));
      mkdirSync(join(root, "src"));
    }
    writeFileSync(
      join(root, "src/new.txt"),
      action === "替换" ? "local" : "parallel",
    );
    const log = await call(
      { op: "patchDecide", ticket: p.ticket, approve: true },
      p.target,
    );
    assert.equal(log.decision, "已中断");
    assert.equal(log.files[1].state, "冲突");
    assert.equal(
      readFileSync(join(root, "main.txt"), "utf8"),
      "staged\ncurrent\n",
    );
  }
});
test("阶段5 A10 A33 写入中断逐文件核实，不回滚也不重放", mac, async (t) => {
  const { repo, root, db, changes, patchAddon } = setup(t);
  const native = publisher(patchAddon)!;
  let count = 0;
  const service = new Patches(db, Date.now, (...args) => {
    if (++count === 2) {
      writeFileSync(join(root, "src/new.txt"), "parallel");
      return 0;
    }
    return native(...args);
  });
  const base = (await service.handle({
    op: "patchFreeze",
    repo,
    paths: changes.map((c) => c.path),
  })) as Result<{ op: "patchFreeze"; repo: string; paths: string[] }>;
  const p = (await service.handle({
    op: "patchPreview",
    base: base.base,
    changes,
    requireTest: false,
  })) as { ticket: string; target: string };
  const log = (await service.handle(
    { op: "patchDecide", ticket: p.ticket, approve: true },
    p.target,
  )) as import("../../packages/protocol/src").PatchLog;
  assert.deepEqual(
    log.files.map((x) => x.state),
    ["已写入", "冲突"],
  );
  assert.equal(readFileSync(join(root, "src/new.txt"), "utf8"), "parallel");
  db.putRecord("patchLog", log.id, { ...log, decision: "应用中" });
  const recovered = new Patches(db, Date.now);
  assert.deepEqual(await recovered.handle({ op: "patchHistory" }), [log]);
  assert.equal(count, 2);
});
test("阶段5 A34 A42 A47 A54 正式入口均关闭且拒绝额外命令与伪造主进程批准", async (t) => {
  const { call } = setup(t);
  for (const origin of [
    "对话",
    "工具",
    "节点",
    "S4",
    "委派",
    "模型",
    "自动化",
  ] as const) {
    for (const entry of [
      { kind: "test", id: "node-test" },
      { kind: "skill", ref: { id: "sample", version: 1 } },
    ] as const) {
      const req = { op: "labRequest", origin, entry } as const;
      assert(!request.safeParse({ ...req, shell: "none" }).success);
      assert.equal((await call(req)).enabled, false);
    }
  }
  assert(!(await call({ op: "labRevoke" })).enabled);
  assert(!(await call({ op: "labCheck" })).enabled);
});

test("阶段5 A33 写入器缺失时仅预览，内容相同的对象替换也不能沿用批准", async (t) => {
  const { root, db, repo, changes, preview, call } = setup(t);
  const disabled = new Patches(db, Date.now);
  const b = (await disabled.handle({
    op: "patchFreeze",
    repo,
    paths: ["main.txt"],
  })) as { base: string };
  const view = (await disabled.handle({
    op: "patchPreview",
    base: b.base,
    changes: changes.slice(0, 1),
    requireTest: true,
  })) as import("../../packages/protocol/src").PatchPreview;
  assert(!view.canWrite);
  await assert.rejects(
    disabled.handle(
      { op: "patchDecide", ticket: view.ticket, approve: true },
      view.target,
    ),
    /安全应用/,
  );
  const p = await preview();
  if (p.canWrite) {
    const file = join(root, "main.txt");
    renameSync(file, file + ".bak");
    writeFileSync(file, readFileSync(file + ".bak"));
    const log = await call(
      { op: "patchDecide", ticket: p.ticket, approve: true },
      p.target,
    );
    assert.equal(log.decision, "已中断");
    assert.equal(log.files[0].state, "冲突");
    assert.equal(readFileSync(join(root, "src/new.txt"), "utf8"), "local");
  }
});
test("阶段5 A34 A47 S4 检查使用真实登记版本与停用状态，脚本始终未启动", async (t) => {
  const { root, call, db, engine: service } = setup(t);
  const dir = join(root, "sample");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    "---\nname: 样本\ndescription: 合成说明\n---\n仅用于登记",
  );
  writeFileSync(join(dir, "scripts/check.js"), "mock");
  const p = (await service.handle(
    { op: "capPreview", from: { kind: "directory" } },
    dir,
  )) as { ticket: string };
  const card = (await service.handle({
    op: "capInstall",
    ticket: p.ticket,
  })) as import("../../packages/protocol/src").SkillCard;
  const ref = { id: card.id, version: card.version };
  const req = {
    op: "labRequest",
    entry: { kind: "skill", ref },
    origin: "S4",
  } as const;
  const status = await call(req);
  assert(!status.enabled && !status.reasons.join("").includes("无有效"));
  await service.handle({ op: "capToggle", ref, disabled: true });
  assert((await call(req)).reasons.join("").includes("无有效"));
  assert.equal(db.records("labLease").length, 0);
});

test(
  "阶段5 A10 A33 A63 成果绑定不接收页面伪造关联，旧分支不能写入，历史归原尝试",
  mac,
  async (t) => {
    const { db, repo, root, changes, patchAddon } = setup(t);
    const link = {
      attempt: randomUUID(),
      artifact: randomUUID(),
      revision: 1,
      node: {
        canvas: randomUUID(),
        id: randomUUID(),
        branch: randomUUID(),
        revision: 1,
      },
    };
    const service = new Patches(
      db,
      Date.now,
      publisher(patchAddon),
      () => link,
    );
    const paths = changes.map((f) => f.path);
    assert(
      !request.safeParse({ op: "patchFreeze", repo, paths, link }).success,
    );
    /** 画布替身只供引擎侧查询。 */
    async function draft() {
      const b = await service.freeze(repo, paths, link);
      return (await service.handle({
        op: "patchPreview",
        base: b.base,
        changes,
        requireTest: true,
      })) as import("../../packages/protocol/src").PatchPreview;
    }
    const v = await draft();
    const branch = link.node.branch;
    link.node.branch = randomUUID();
    await service.handle(
      { op: "patchDecide", ticket: v.ticket, approve: true },
      v.target,
    );
    const card = service.card(v.ticket);
    assert.equal(card.decision, "已中断");
    assert.equal(card.link.node?.branch, branch);
    assert(!JSON.stringify(card).includes(root));
    assert.equal(readFileSync(join(root, "src/new.txt"), "utf8"), "local");
    const fresh = await draft();
    await service.handle(
      { op: "patchDecide", ticket: fresh.ticket, approve: true },
      fresh.target,
    );
    assert.equal(service.card(fresh.ticket).decision, "已应用");
    assert.equal(
      (await service.applied(fresh.ticket)).link.attempt,
      link.attempt,
    );
    link.revision++;
    await assert.rejects(service.applied(fresh.ticket), /变化/);
    assert.equal(service.card(fresh.ticket).link.revision, 1);
  },
);
