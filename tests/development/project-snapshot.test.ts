import { ProjectRecovery } from "../../apps/engine/src/development/project-recovery";
import { Store } from "../../apps/engine/src/store";
import {
  readJournal,
  savePrivate,
  witnessPath,
} from "../../apps/engine/src/development/project-journal";
import { fingerprint } from "../../apps/engine/src/agent/agent-access";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  withPair,
  writeStep,
  type WriteStep,
} from "../../apps/engine/src/development/project-write-files";
import type { PublishRequest } from "../../apps/engine/src/development/project-write";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Development,
  developmentPlan,
} from "../../apps/engine/src/development/project-development";
import { copyRuntimeTree } from "../../apps/engine/src/development/project-toolchain";
import { snapshotBytes } from "../../packages/protocol/src";
import {
  captureProject,
  readPlan,
  recoverSnapshots,
} from "../../apps/engine/src/development/project-snapshot";

/** 仅使用新建的数据目录、合成 Git 根、登录目录与已登记的单个子项目。 */
function source(t: TestContext) {
  const dir = realpathSync.native(
    mkdtempSync(join(tmpdir(), "orbit-capture-")),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo"),
    path = join(repo, "sub", "project"),
    base = join(dir, "data"),
    home = join(dir, "login");
  for (const p of [base, home, path, join(repo, ".git")])
    mkdirSync(p, { recursive: true });
  const st = lstatSync(path, { bigint: true });
  const root = {
    path,
    id: randomUUID(),
    identity: [st.dev, st.ino, st.birthtimeNs].join("/"),
  };
  const account = {
    key: "synthetic",
    home,
    label: "demo",
    fallback: ["RULES.md"],
    maxBytes: 32768,
    disabled: [],
  };
  /** 每次预检都重新发现生效的说明。 */
  const plan = () => readPlan(root, account, base);
  /** 快照上限复用本机材料限制，不读取外部项目。 */
  const copy = () => captureProject(plan(), "test", AbortSignal.timeout(10000));
  return { dir, repo, path, home, base, account, root, plan, copy };
}

test("项目快照 · 只复制选定子目录、唯一普通文件和已确认的多层说明", async (t) => {
  const { dir, repo, path, home, base, plan, copy } = source(t);
  const guides = [
    join(home, "AGENTS.md"),
    join(repo, "AGENTS.override.md"),
    join(repo, "sub", "RULES.md"),
    join(path, "AGENTS.override.md"),
  ];
  guides.forEach((p, i) => writeFileSync(p, "rule" + i));
  for (const file of [
    join(repo, "AGENTS.md"),
    join(repo, "other"),
    join(path, "AGENTS.md"),
    join(path, ".env"),
    join(path, "prod.env.local"),
    join(path, "key.pem"),
    join(path, "credentials.json"),
  ])
    writeFileSync(file, "excluded");
  for (const name of [".git", ".codex", "node_modules", "dist"])
    mkdirSync(join(path, "child", name), { recursive: true });
  const shared = join(dir, "shared");
  writeFileSync(shared, "exclude");
  linkSync(shared, join(path, "hard"));
  symlinkSync(shared, join(path, "link"), "file");
  const file = join(path, "src.ts");
  writeFileSync(file, "first");
  assert.deepEqual(
    plan().guides.map((g) => g.file),
    guides,
  );
  const snap = await copy();
  assert.deepEqual(
    snap.sources.map((p) => readFileSync(p, "utf8")),
    ["rule0", "rule1", "rule2", "rule3"],
  );
  assert.deepEqual(snap.extra, [snap.marker, ...snap.sources.slice(1, 3)]);
  assert.deepEqual(readdirSync(snap.cwd).sort(), [
    "AGENTS.override.md",
    "child",
    "src.ts",
  ]);
  assert.deepEqual(readdirSync(join(snap.cwd, "child")), []);
  assert.equal(snap.info.files, 2);
  assert.equal(snap.info.excluded, 11);
  const staged = join(snap.cwd, "src.ts");
  assert.notEqual(lstatSync(file).ino, lstatSync(staged).ino);
  writeFileSync(file, "later");
  linkSync(shared, join(path, "new-link"));
  await snap.verify();
  assert.equal(readFileSync(staged, "utf8"), "first");
  assert.ok(!existsSync(join(snap.cwd, "new-link")));
  const newer = await copy();
  assert.notEqual(snap.key, newer.key);
  newer.close();
  writeFileSync(staged, "unexpected");
  await assert.rejects(snap.verify(), /失效/);
  snap.close();
  snap.close();
  assert.deepEqual(readdirSync(base), []);
  assert.equal(readFileSync(file, "utf8"), "later");
});

test("项目快照 · 拦截说明变化、链接、超限与目录身份替换", async (t) => {
  const { repo, path, base, account, plan, copy } = source(t);
  const guide = join(repo, "AGENTS.md");
  writeFileSync(guide, "approved");
  const snap = await copy();
  writeFileSync(guide, "changed");
  await assert.rejects(snap.verify(), /变化/);
  snap.close();
  account.maxBytes = 3;
  assert.throws(plan, /上限/);
  account.maxBytes = 32768;
  linkSync(guide, join(path, "other"));
  assert.throws(plan, /链接/);
  rmSync(guide);
  account.fallback = ["../other"];
  assert.throws(plan, /文件名/);
  account.fallback = [];
  const plan1 = plan();
  writeFileSync(guide, "new");
  await assert.rejects(
    captureProject(plan1, "scope", AbortSignal.timeout(2000)),
    /变化/,
  );
  const s = await copy();
  renameSync(path, path + "-original");
  mkdirSync(path);
  await assert.rejects(s.verify(), /失效/);
  s.close();
  assert.throws(plan, /项目目录/);
  assert.deepEqual(readdirSync(base), []);
});

test("项目快照 · 禁止覆盖数据和凭据目录，超限、中断与异常退出清理", async (t) => {
  const { root, path, base, account, plan, copy } = source(t);
  assert.throws(() => readPlan(root, account, path), /项目目录/);
  assert.throws(
    () => readPlan(root, { ...account, home: path }, base),
    /项目目录/,
  );
  const big = join(path, "big");
  writeFileSync(big, "");
  truncateSync(big, snapshotBytes + 1);
  await assert.rejects(copy(), /64 MiB/);
  await assert.rejects(captureProject(plan(), "test", AbortSignal.abort()));
  assert.deepEqual(readdirSync(base), []);
  if (process.platform !== "darwin") return;
  truncateSync(big, 1);
  const orphan = await copy();
  mkdirSync(join(base, "orbit-read-v1-ABC123"));
  recoverSnapshots(base);
  assert.ok(!existsSync(orphan.cwd));
  assert.deepEqual(readdirSync(base), ["orbit-read-v1-ABC123"]);
});

test("项目开发 · 停止、并发、硬链接与异常轮次均保留上次版本", async (t) => {
  const f = source(t),
    id = randomUUID();
  const file = "未提交.ts",
    signal = AbortSignal.timeout(15000);
  writeFileSync(join(f.path, file), "未提交");
  writeFileSync(join(f.repo, "AGENTS.md"), "上级");
  /** 用空工具清单验证版本管理，不借用真实项目的任何依赖。 */
  async function open() {
    const plan = f.plan(),
      snapshot = await f.copy();
    const options = developmentPlan(plan, "local", id, false, false);
    const dev = new Development(snapshot, plan, { ...options, tools: {} }, id);
    await dev.prepare(signal);
    return dev;
  }
  const dev = await open();
  const other = await open();
  await dev.run(id, false, signal, async (copy) => {
    await assert.rejects(
      other.run(id, false, signal, async () => {}),
      /重叠/,
    );
    assert.equal(readFileSync(join(copy.cwd, file), "utf8"), "未提交");
    writeFileSync(join(copy.cwd, file), "第一版");
    writeFileSync(join(copy.cwd, ".env"), "不保留");
    mkdirSync(join(copy.cwd, "out"));
    writeFileSync(join(copy.cwd, "out", "构建"), "不保留");
  });
  other.snapshot.close();
  const stopped = new AbortController();
  await assert.rejects(
    dev.run(id, false, stopped.signal, async (copy) => {
      writeFileSync(join(copy.cwd, file), "已停止");
      stopped.abort();
    }),
    /abort/i,
  );
  await assert.rejects(
    dev.run(id, false, signal, async (copy) => {
      linkSync(join(copy.cwd, file), join(copy.cwd, "链接"));
    }),
    /链接/,
  );
  await assert.rejects(
    dev.run(id, false, signal, async (copy) => {
      symlinkSync(join(f.path, file), join(copy.cwd, "外部"));
    }),
    /链接/,
  );
  await assert.rejects(
    dev.run(id, false, signal, async (copy) => {
      writeFileSync(join(copy.cwd, file), "出错");
      throw Error("执行失败");
    }),
    /执行失败/,
  );
  dev.snapshot.close();
  assert.equal(readFileSync(join(f.path, file), "utf8"), "未提交");
  writeFileSync(join(f.path, file), "原件变化");
  const next = await open();
  assert.equal(next.snapshot.info.development?.revision, 1);
  await next.run(id, true, signal, async (copy) => {
    assert.deepEqual(readdirSync(copy.cwd), [file]);
    assert.equal(readFileSync(join(copy.cwd, file), "utf8"), "第一版");
    writeFileSync(join(copy.cwd, file), "不保存");
  });
  await next.run(id, false, signal, async (copy) => {
    assert.equal(readFileSync(join(copy.cwd, file), "utf8"), "第一版");
    renameSync(join(copy.cwd, file), join(copy.cwd, "新版.ts"));
  });
  assert.equal(next.snapshot.info.development?.revision, 2);
  assert.throws(
    () => developmentPlan(f.plan(), "local", randomUUID(), true, false),
    /没有/,
  );
  assert.throws(
    () => developmentPlan(f.plan(), "另一个供应商", id, true, false),
    /没有/,
  );
  next.snapshot.close();
  const [record] = readdirSync(f.base);
  const dir = join(f.base, record);
  const baseline = JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8"));
  assert.equal(readFileSync(join(dir, baseline.token, file), "utf8"), "未提交");
  assert.equal(readdirSync(dir).length, 4);
  const latest = JSON.parse(readFileSync(join(dir, "current.json"), "utf8"));
  writeFileSync(join(dir, latest.token, "新版.ts"), "外部损坏");
  const damaged = await open();
  await assert.rejects(
    damaged.run(id, false, signal, async () => assert.fail()),
    /成果/,
  );
  damaged.snapshot.close();
  recoverSnapshots(f.base);
  assert.deepEqual(readdirSync(f.base), [record]);
});

test("项目开发 · 验证依赖只保留闭合相对链接并拒绝共享文件", async (t) => {
  const { path, base, dir } = source(t),
    signal = AbortSignal.timeout(10000);
  const deps = join(path, "node_modules"),
    to = join(base, "copy");
  mkdirSync(deps);
  writeFileSync(join(deps, "tool"), "离线工具");
  writeFileSync(join(deps, ".npmrc"), "忽略");
  writeFileSync(join(dir, "outside"), "不复制");
  symlinkSync("tool", join(deps, "内部"));
  symlinkSync(join(dir, "outside"), join(deps, "外部"));
  symlinkSync("外部", join(deps, "间接外部"));
  await copyRuntimeTree(deps, to, signal, true);
  assert.deepEqual(readdirSync(to).sort(), ["tool", "内部"]);
  writeFileSync(join(to, "内部"), "副本");
  assert.equal(readFileSync(join(deps, "tool"), "utf8"), "离线工具");
  linkSync(join(dir, "outside"), join(deps, "共享"));
  await assert.rejects(
    copyRuntimeTree(deps, join(base, "bad"), signal, true),
    /硬链接/,
  );
});

/** 根据真实开发副本创建可恢复的审阅对象，不启动 Codex 或访问真实项目。 */
async function reviewFixture(
  t: TestContext,
  original: Record<string, string>,
  edit: (cwd: string) => void,
) {
  const f = source(t),
    id = randomUUID(),
    signal = AbortSignal.timeout(15000);
  for (const [name, data] of Object.entries(original))
    writeFileSync(join(f.path, name), data);
  /** 模拟关闭后重新授权同一开发目录。 */
  async function open(writer: WriteStep | undefined = nativeWrite) {
    const plan = f.plan(),
      snapshot = await f.copy();
    const dev = new Development(
      snapshot,
      plan,
      { ...developmentPlan(plan, "review-test", id, false, false), tools: {} },
      id,
      writer,
    );
    t.after(() => snapshot.close());
    await dev.prepare(signal);
    return dev;
  }
  const dev = await open();
  await dev.run(id, false, signal, async (copy) => edit(copy.cwd));
  return { ...f, id, signal, dev, open };
}

test("项目开发差异 · 三方十二种状态，区分空文件与缺失，排除原件独有改动", async (t) => {
  const states = [
    "aaa",
    "aba",
    "aac",
    "abb",
    "abc",
    "-b-",
    "-bc",
    "a-a",
    "a-c",
    "ab-",
    "a--",
    "-0-",
  ];
  const original = Object.fromEntries(
    states.filter((k) => k[0] !== "-").map((k) => [k, k[0]]),
  );
  const f = await reviewFixture(t, original, (cwd) => {
    for (const key of states) {
      if (key[1] === "-") rmSync(join(cwd, key));
      else writeFileSync(join(cwd, key), key[1] === "0" ? "" : key[1]);
    }
  });
  for (const key of states) {
    if (key[2] === "-") rmSync(join(f.path, key), { force: true });
    else writeFileSync(join(f.path, key), key[2]);
  }
  const index = join(f.repo, ".git", "index");
  writeFileSync(index, "unchanged");
  const list = await f.dev.diff(1);
  assert(list.kind === "list");
  assert.deepEqual(
    Object.fromEntries(list.changes.map((c) => [c.path, c.kind + c.state])),
    {
      aba: "修改待审阅",
      abb: "修改已一致",
      abc: "修改冲突",
      "-b-": "新增待审阅",
      "-bc": "新增冲突",
      "a-a": "删除待审阅",
      "a-c": "删除冲突",
      "ab-": "修改冲突",
      "a--": "删除已一致",
      "-0-": "新增待审阅",
    },
  );
  for (const change of list.changes) {
    const detail = await f.dev.diff(1, {
      scan: list.scan,
      index: change.index,
    });
    assert(detail.kind === "detail");
    const [b, w, o] = [...change.path].map((c) =>
      c === "-" ? undefined : c === "0" ? "" : c,
    );
    assert.deepEqual(
      [detail.baseline?.text, detail.saved?.text, detail.original?.text],
      [b, w, o],
    );
    assert.equal(existsSync(join(f.path, change.path)), o !== undefined);
    if (o !== undefined)
      assert.equal(readFileSync(join(f.path, change.path), "utf8"), o);
  }
  assert.equal(readFileSync(index, "utf8"), "unchanged");
  assert(!JSON.stringify(list).includes(f.dir));
});

test("项目开发差异 · 仅关联唯一非空同内容改名，隐藏敏感、二进制及超限正文", async (t) => {
  const f = await reviewFixture(
    t,
    { old: "move", a: "dup", b: "dup" },
    (cwd) => {
      renameSync(join(cwd, "old"), join(cwd, "new"));
      renameSync(join(cwd, "a"), join(cwd, "c"));
      rmSync(join(cwd, "b"));
      writeFileSync(join(cwd, "binary"), Buffer.from([0, 255]));
      writeFileSync(join(cwd, "oversize"), "x".repeat(131073));
      writeFileSync(join(cwd, "settings"), "password = synthetic-value");
      writeFileSync(join(cwd, ".env"), "excluded");
      writeFileSync(join(cwd, "ignored.key"), "excluded");
    },
  );
  const list = await f.dev.diff(1);
  assert(list.kind === "list");
  assert.equal(list.changes.length, 8);
  for (const c of list.changes) {
    if (c.path === "old" || c.path === "new")
      assert.equal(
        list.changes[c.peer!].path,
        c.path === "old" ? "new" : "old",
      );
    else assert.equal(c.peer, undefined);
    if (!["binary", "oversize", "settings"].includes(c.path)) continue;
    const file = await f.dev.diff(1, { scan: list.scan, index: c.index });
    assert(file.kind === "detail");
    assert.equal(file.saved?.text, undefined);
    assert(file.saved?.reason);
    assert(!JSON.stringify(file).includes("synthetic-value"));
  }
});

test("项目开发差异 · 原件链接、跨层链接、目录占位与新增硬链接不能进入详情", async (t) => {
  const f = await reviewFixture(t, {}, (cwd) => {
    for (const name of ["dir", "hard", "link"])
      writeFileSync(join(cwd, name), "new");
    mkdirSync(join(cwd, "sub"));
    writeFileSync(join(cwd, "sub", "outside"), "new");
  });
  const outside = join(f.dir, "outside");
  writeFileSync(outside, "private-marker");
  mkdirSync(join(f.path, "dir"));
  linkSync(outside, join(f.path, "hard"));
  symlinkSync(outside, join(f.path, "link"));
  symlinkSync(f.dir, join(f.path, "sub"));
  const list = await f.dev.diff(1);
  assert(list.kind === "list");
  assert.equal(list.changes.length, 4);
  for (const c of list.changes) {
    assert.equal(c.state, "待核实");
    const detail = await f.dev.diff(1, { scan: list.scan, index: c.index });
    assert(detail.kind === "detail");
    assert(detail.issue);
    assert.equal(detail.original, undefined);
    assert.equal(detail.saved?.text, "new");
    assert(!JSON.stringify(detail).includes("private-marker"));
  }
});

test("项目开发差异 · 同内容替换、伪造序号、并发刷新、后台作业、撤权和基准损坏禁止复用", async (t) => {
  const f = await reviewFixture(t, { file: "old" }, (cwd) =>
    writeFileSync(join(cwd, "file"), "next"),
  );
  const list = await f.dev.diff(1);
  assert(list.kind === "list");
  const file = join(f.path, "file");
  renameSync(file, join(f.path, "saved"));
  writeFileSync(file, "old");
  await assert.rejects(f.dev.diff(1, { scan: list.scan, index: 0 }), /刷新/);
  await assert.rejects(f.dev.diff(2));
  const older = f.dev.diff(1),
    newer = f.dev.diff(1);
  await assert.rejects(older);
  const latest = await newer;
  assert(latest.kind === "list");
  await assert.rejects(f.dev.diff(1, { scan: list.scan, index: 0 }));
  const fresh = await f.dev.diff(1);
  assert(fresh.kind === "list");
  await assert.rejects(f.dev.diff(1, { scan: fresh.scan, index: 100 }));
  await f.dev.run(f.id, true, f.signal, async (copy) => {
    writeFileSync(join(copy.cwd, "file"), "temporary");
    await assert.rejects(f.dev.diff(1));
  });
  const pending = f.dev.diff(1);
  f.dev.snapshot.close();
  await assert.rejects(pending);
  const restored = await f.open();
  const after = await restored.diff(1);
  assert(after.kind === "list");
  const details = await restored.diff(1, { scan: after.scan, index: 0 });
  assert(details.kind === "detail");
  assert.equal(details.saved?.text, "next");
  const dir = join(
    f.base,
    readdirSync(f.base).find((n) => n.startsWith("orbit-dev-v1-"))!,
  );
  const baseline = JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8"));
  writeFileSync(join(dir, baseline.token, "file"), "changed");
  await assert.rejects(restored.diff(1), /成果/);
  assert.equal(readFileSync(file, "utf8"), "old");
});

test("项目开发差异 · 还原基准内容后清单为空，不计入验证轮和生成物", async (t) => {
  const f = await reviewFixture(t, { file: "old" }, (cwd) =>
    writeFileSync(join(cwd, "file"), "new"),
  );
  await f.dev.run(f.id, false, f.signal, async (copy) => {
    writeFileSync(join(copy.cwd, "file"), "old");
    mkdirSync(join(copy.cwd, "dist"));
    writeFileSync(join(copy.cwd, "dist", "bundle"), "ignored");
  });
  const list = await f.dev.diff(2);
  assert(list.kind === "list");
  assert.deepEqual(list.changes, []);
});

test("项目开发差异 · 未变更版本可查看空清单，指针被替换后不得继续读取", async (t) => {
  const f = await reviewFixture(t, { file: "old" }, () => {});
  const list = await f.dev.diff(0);
  assert(list.kind === "list");
  assert.deepEqual(list.changes, []);
  await f.dev.run(f.id, false, f.signal, async (copy) => {
    writeFileSync(join(copy.cwd, "file"), "new");
  });
  const changed = await f.dev.diff(1);
  assert(changed.kind === "list");
  const dir = join(
    f.base,
    readdirSync(f.base).find((n) => n.startsWith("orbit-dev-v1-"))!,
  );
  const pointer = join(dir, "baseline.json");
  const record = JSON.parse(readFileSync(pointer, "utf8"));
  writeFileSync(pointer, JSON.stringify({ ...record, files: 0 }));
  await assert.rejects(f.dev.diff(1, { scan: changed.scan, index: 0 }), /失效/);
  await assert.rejects(f.dev.diff(1), /成果/);
});

test("项目开发差异 · 大小写别名、疑似敏感路径均不能展开或误报为无冲突", async (t) => {
  const f = await reviewFixture(t, { "Case.ts": "old" }, (cwd) => {
    rmSync(join(cwd, "Case.ts"));
    writeFileSync(join(cwd, "case.ts"), "new");
    writeFileSync(join(cwd, "password=synthetic"), "sensitive");
  });
  const list = await f.dev.diff(1);
  assert(list.kind === "list");
  assert.equal(list.changes.length, 3);
  assert(!JSON.stringify(list).includes("synthetic"));
  for (const change of list.changes) {
    assert.equal(change.state, "待核实");
    const detail = await f.dev.diff(1, {
      scan: list.scan,
      index: change.index,
    });
    assert(detail.kind === "detail");
    assert(detail.issue);
    assert.equal(detail.baseline, undefined);
    assert.equal(detail.saved, undefined);
    assert.equal(detail.original, undefined);
  }
});
const nativeWrite = writeStep(join(process.cwd(), "resources/patch.node"));
const macWrite = { skip: process.platform !== "darwin" };

/** 通过真实已保存版本获取当前清单，不向发布端传递测试夹具的文件路径。 */
async function publishSelection(
  dev: Development,
  names: string[] | "continue" | "restore",
  revision = 1,
) {
  const list = await dev.diff(revision);
  assert(list.kind === "list" && list.writable);
  const action: PublishRequest["action"] = Array.isArray(names)
    ? {
        kind: "apply",
        indices: names.map((path) =>
          list.changes.findIndex((c) => c.path === path),
        ),
      }
    : { kind: names, batch: list.recovery!.batch };
  const m: PublishRequest = {
    op: "chatDevelopmentPublish",
    id: randomUUID(),
    projectId: randomUUID(),
    version: randomUUID(),
    revision,
    scan: list.scan,
    action,
  };
  const send = (decision: string) => dev.publish(m, decision, () => {});
  const preview = await send("preview");
  assert("ticket" in preview);
  return {
    list,
    confirm: () => send("accept:" + preview.ticket),
    cancel: () => send("cancel:" + preview.ticket),
  };
}

test(
  "项目开发回写 · 部分发布、连续修改、改回初始基准、空文件和改名两端不触碰索引",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "A", b: "B", old: "move" }, (cwd) => {
      writeFileSync(join(cwd, "a"), "A2");
      writeFileSync(join(cwd, "b"), "B2");
      writeFileSync(join(cwd, "empty"), "");
      renameSync(join(cwd, "old"), join(cwd, "new"));
    });
    const file = join(f.path, "a"),
      index = join(f.repo, ".git", "index");
    writeFileSync(index, "keep");
    const first = await publishSelection(f.dev, ["a", "old", "new", "empty"]);
    await first.confirm();
    assert.equal(readFileSync(file, "utf8"), "A2");
    assert.equal(readFileSync(join(f.path, "b"), "utf8"), "B");
    assert.equal(readFileSync(join(f.path, "new"), "utf8"), "move");
    assert(!existsSync(join(f.path, "old")));
    assert.equal(lstatSync(join(f.path, "empty")).size, 0);
    assert.equal(lstatSync(join(f.path, "empty")).mode & 0o777, 0o600);
    await assert.rejects(first.confirm);
    await f.dev.run(f.id, false, f.signal, async (copy) =>
      writeFileSync(join(copy.cwd, "a"), "A"),
    );
    const next = await publishSelection(await f.open(), ["a", "b"], 2);
    assert.equal(
      next.list.changes.find((c) => c.path === "a")?.state,
      "待审阅",
    );
    await next.confirm();
    assert.equal(readFileSync(file, "utf8"), "A");
    assert.equal(readFileSync(index, "utf8"), "keep");
    assert(!readdirSync(f.path).some((s) => s.startsWith(".orbit-")));
  },
);

test(
  "项目开发回写 · 取消、换对象、硬链接、父目录替换、敏感和超限文本均不能越过整批预检",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "A", b: "B" }, (cwd) => {
      for (const name of ["a", "b", "RULES.md"])
        writeFileSync(join(cwd, name), "changed");
      writeFileSync(join(cwd, "large"), "a".repeat(131073));
      writeFileSync(join(cwd, "binary"), "\0");
      writeFileSync(join(cwd, "secret.txt"), "api_key=sk-" + "a".repeat(32));
      mkdirSync(join(cwd, "sub"));
      writeFileSync(join(cwd, "sub", "c"), "C");
    });
    const a = join(f.path, "a"),
      b = join(f.path, "b"),
      sub = join(f.path, "sub");
    for (const name of ["RULES.md", "large", "binary", "secret.txt", "sub/c"])
      await assert.rejects(publishSelection(f.dev, ["a", name]));
    const cancel = await publishSelection(f.dev, ["a"]);
    await cancel.cancel();
    await assert.rejects(cancel.confirm);
    const replaced = await publishSelection(f.dev, ["a", "b"]);
    renameSync(b, b + "0");
    writeFileSync(b, "B");
    await assert.rejects(replaced.confirm);
    const linked = await publishSelection(f.dev, ["a", "b"]);
    linkSync(b, b + "1");
    await assert.rejects(linked.confirm);
    mkdirSync(sub);
    const changed = await publishSelection(f.dev, ["a", "sub/c"]);
    renameSync(sub, sub + "0");
    mkdirSync(sub);
    await assert.rejects(changed.confirm);
    const revoked = await publishSelection(f.dev, ["a"]);
    f.dev.snapshot.close();
    await assert.rejects(revoked.confirm);
    assert.equal(readFileSync(a, "utf8"), "A");
    assert(!existsSync(join(sub, "c")));
  },
);

test(
  "项目开发回写 · 子进程真实交换后未登记退出，重新授权仅核对，逆序恢复原对象",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "A", b: "B" }, (cwd) => {
      for (const n of ["a", "b"]) writeFileSync(join(cwd, n), "changed");
    });
    const a = join(f.path, "a"),
      ino = lstatSync(a).ino;
    f.dev.snapshot.close();
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `
    const {Development,developmentPlan}=require("./apps/engine/src/development/project-development.ts");
    const {captureProject}=require("./apps/engine/src/development/project-snapshot.ts");
    const {plan,id}=JSON.parse(process.argv[1]);
    const writer=require("./resources/patch.node").step;
    (async()=>{
      const signal=AbortSignal.timeout(10000);
      const snap=await captureProject(plan,"test",signal,true);
      const dev=new Development(snap,plan,{...developmentPlan(plan,"review-test",id,false,false),tools:{}},id,(...args)=>{
        const result=writer(...args);
        if(result && args[0]===1)process.exit(73);
        return result;
      });
      await dev.prepare(signal);
      const {scan}=await dev.diff(1);
      const m={op:"chatDevelopmentPublish",id,projectId:crypto.randomUUID(),version:crypto.randomUUID(),revision:1,scan,action:{kind:"apply",indices:[0,1]}};
      const preview=await dev.publish(m,"preview",()=>{});
      await dev.publish(m,"accept:"+preview.ticket,()=>{});
    })().catch(e=>{console.error(e);process.exit(1)});
  `,
        JSON.stringify({ plan: f.plan(), id: f.id }),
      ],
      { encoding: "utf8", timeout: 15000 },
    );
    assert.equal(child.status, 73, child.stderr);
    const reopened = await f.open();
    await assert.rejects(
      reopened.run(f.id, false, f.signal, async () => {}),
      /中断/,
    );
    const restore = await publishSelection(reopened, "restore");
    assert.deepEqual(
      restore.list.recovery?.items.map((i) => i.state),
      ["已写入", "未写入"],
    );
    assert.equal(readFileSync(a, "utf8"), "changed");
    assert.equal(readFileSync(join(f.path, "b"), "utf8"), "B");
    await restore.confirm();
    assert.equal(lstatSync(a).ino, ino);
    assert.equal(readFileSync(a, "utf8"), "A");
    assert(!readdirSync(f.path).some((s) => s.startsWith(".orbit-")));
  },
);

test(
  "项目开发回写 · 中断后继续不重复新增，删除恢复拒绝外部占位和临时位替换",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { old: "source" }, (cwd) =>
      renameSync(join(cwd, "old"), join(cwd, "new")),
    );
    let count = 0;
    const fail = await f.open((...args) => {
      const ok = nativeWrite!(...args);
      return args[0] === 1 && ++count === 2 ? false : ok;
    });
    const attempt = await publishSelection(fail, ["old", "new"]);
    await assert.rejects(attempt.confirm, /中断/);
    const dev = await f.open(),
      old = join(f.path, "old"),
      next = join(f.path, "new");
    const restore = await publishSelection(dev, "restore");
    writeFileSync(old, "external");
    await assert.rejects(restore.confirm);
    assert.equal(readFileSync(old, "utf8"), "external");
    rmSync(old);
    const slot = join(
      f.path,
      readdirSync(f.path).find((s) => s.startsWith(".orbit-write-"))!,
    );
    renameSync(slot, slot + "0");
    writeFileSync(slot, "source");
    await assert.rejects(publishSelection(dev, "continue"));
    rmSync(slot);
    renameSync(slot + "0", slot);
    const inode = lstatSync(next).ino;
    await (await publishSelection(dev, "continue")).confirm();
    assert.equal(lstatSync(next).ino, inode);
    assert(!existsSync(old) && !existsSync(slot));
  },
);

test(
  "项目开发回写 · 发布中未开始的文件被外部编辑，停止后仅恢复已发布项",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "A", b: "B", c: "C" }, (cwd) => {
      for (const n of ["a", "b", "c"]) writeFileSync(join(cwd, n), "changed");
    });
    const dev = await f.open((...args) => {
      const ok = nativeWrite!(...args);
      if (args[0] === 1) writeFileSync(join(f.path, "b"), "external");
      return ok;
    });
    const batch = await publishSelection(dev, ["a", "b", "c"]);
    await assert.rejects(batch.confirm, /中断/);
    const next = await f.open();
    await assert.rejects(publishSelection(next, "continue"), /外部改动/);
    const restore = await publishSelection(next, "restore");
    assert.deepEqual(
      restore.list.recovery?.items.map((i) => i.state),
      ["已写入", "外部变更", "未写入"],
    );
    await restore.confirm();
    assert.deepEqual(
      ["a", "b", "c"].map((n) => readFileSync(join(f.path, n), "utf8")),
      ["A", "external", "C"],
    );
    const diff = await next.diff(1);
    assert(diff.kind === "list");
    assert.equal(diff.changes.find((c) => c.path === "b")?.state, "冲突");
  },
);

test(
  "项目开发回写 · 关窗在文件间撤权，继续时收尾中断只能核实清理",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "A", b: "B" }, (cwd) => {
      for (const n of ["a", "b"]) writeFileSync(join(cwd, n), "changed");
    });
    const dev = await f.open((...args) => {
      const ok = nativeWrite!(...args);
      if (args[0] === 1) dev.snapshot.close();
      return ok;
    });
    const batch = await publishSelection(dev, ["a", "b"]);
    await assert.rejects(batch.confirm, /中断/);
    assert.equal(readFileSync(join(f.path, "b"), "utf8"), "B");
    const restart = await f.open((...args) => {
      const ok = nativeWrite!(...args);
      return args[0] === 2 ? false : ok;
    });
    const next = await publishSelection(restart, "continue");
    await assert.rejects(next.confirm, /中断/);
    const clean = await f.open();
    await assert.rejects(publishSelection(clean, "restore"));
    const final = await publishSelection(clean, "continue");
    assert.equal(final.list.recovery?.finish, "continue");
    await final.confirm();
    assert(!readdirSync(f.path).some((s) => s.startsWith(".orbit-")));
    assert.equal(readFileSync(join(f.path, "b"), "utf8"), "changed");
  },
);

test(
  "项目开发回写 · 新增和删除反向恢复，不清理身份未登记的临时位",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { old: "source" }, (cwd) =>
      renameSync(join(cwd, "old"), join(cwd, "new")),
    );
    const old = join(f.path, "old"),
      ino = lstatSync(old).ino;
    const fail = await f.open((...args) => {
      const ok = nativeWrite!(...args);
      return args[0] === 1 && args[2] === "old" ? false : ok;
    });
    await assert.rejects(
      (await publishSelection(fail, ["old", "new"])).confirm,
      /中断/,
    );
    await (await publishSelection(await f.open(), "restore")).confirm();
    assert.equal(lstatSync(old).ino, ino);
    assert(!existsSync(join(f.path, "new")));
    const interrupted = await f.open((...args) => {
      const ok = nativeWrite!(...args);
      return args[0] === 0 ? false : ok;
    });
    await assert.rejects(
      (await publishSelection(interrupted, ["new"])).confirm,
      /中断/,
    );
    const check = await f.open(),
      list = await check.diff(1);
    assert(list.kind === "list" && list.recovery?.items[0].state === "待核实");
    await assert.rejects(publishSelection(check, "restore"));
    await assert.rejects(publishSelection(check, "continue"));
    assert(readdirSync(f.path).some((s) => s.startsWith(".orbit-")));
  },
);

/** 复用同一数据库根，重新发现磁盘现场，不传原开发授权。 */
function recoveryFixture(t: TestContext, base: string) {
  const db = new Store(join(base, "hub.sqlite"));
  t.after(() => db.close());
  return new ProjectRecovery(db, join(process.cwd(), "resources/patch.node"));
}

/** 用两次独立核对模拟系统确认，不把票据交给页面。 */
async function recoveryAction(
  recovery: ProjectRecovery,
  action: "restore" | "cleanup" = "restore",
) {
  const row = recovery.list().find((r) => r.status !== "保留临时文件")!;
  const cmd = { op: "chatRecoverWrite" as const, action, batch: row.batch };
  const preview = await recovery.submit(cmd, "preview");
  assert("ticket" in preview);
  return () => recovery.submit(cmd, "accept:" + preview.ticket);
}

for (const pos of [1, 2])
  test(
    "项目开发回写 · 第" + pos + "项准备后未登记，仅恢复已交换项并保留未知位",
    macWrite,
    async (t) => {
      const f = await reviewFixture(t, { a: "A0", b: "B0" }, (cwd) => {
        for (const n of ["a", "b"]) writeFileSync(join(cwd, n), "new");
      });
      const inode = lstatSync(join(f.path, "a")).ino;
      let count = 0;
      const dev = await f.open((...args) => {
        const r = nativeWrite!(...args);
        return args[0] === 0 && ++count === pos ? false : r;
      });
      await assert.rejects(
        (await publishSelection(dev, ["a", "b"])).confirm,
        /中断/,
      );
      const recovery = recoveryFixture(t, f.base);
      const slot = join(
        f.path,
        readdirSync(f.path).find(
          (s) =>
            s.startsWith(".orbit-write-") &&
            readFileSync(join(f.path, s), "utf8") === "new",
        )!,
      );
      const [row] = recovery.list();
      assert.match(row.items![pos - 1].state, /未登记/);
      assert.throws(
        () => recovery.check({ ...f.root, path: f.repo, identity: "parent" }),
        /待恢复/,
      );
      assert.throws(
        () =>
          recovery.check({
            ...f.root,
            path: join(f.path, "child"),
            identity: "child",
          }),
        /待恢复/,
      );
      assert.doesNotThrow(() =>
        recovery.check({
          ...f.root,
          path: f.path + "-other",
          identity: "other",
        }),
      );
      // 预览后替换成同内容对象，旧确认无效，新确认也不能接管替身。
      const before = await recoveryAction(recovery);
      renameSync(slot, join(f.dir, "changed"));
      writeFileSync(slot, "new");
      const replacement = lstatSync(slot).ino;
      await assert.rejects(before, /清单/);
      const approve = await recoveryAction(recovery);
      await approve();
      assert.equal(lstatSync(slot).ino, replacement);
      assert.equal(lstatSync(join(f.path, "a")).ino, inode);
      assert.equal(readFileSync(join(f.path, "b"), "utf8"), "B0");
      assert.equal(recovery.list()[0].status, "保留临时文件");
      assert.doesNotThrow(() => recovery.check(f.root));
    },
  );

test(
  "项目开发回写 · 未登记项原件被同内容替换时拒绝整批恢复",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "a", b: "b" }, (cwd) => {
      for (const n of ["a", "b"]) writeFileSync(join(cwd, n), "new");
    });
    const dev = await f.open((...args) => {
      const ok = nativeWrite!(...args);
      return args[0] === 0 && args[2] === "b" ? false : ok;
    });
    await assert.rejects(
      (await publishSelection(dev, ["a", "b"])).confirm,
      /中断/,
    );
    const recovery = recoveryFixture(t, f.base);
    const confirm = await recoveryAction(recovery);
    renameSync(join(f.path, "b"), join(f.dir, "old"));
    writeFileSync(join(f.path, "b"), "b");
    await assert.rejects(confirm);
    assert.equal(recovery.list()[0].status, "待核实");
    assert.equal(readFileSync(join(f.path, "a"), "utf8"), "new");
  },
);

test(
  "项目开发回写 · 收尾只沿原方向清理，完成标记与丢失日志分开核对",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "a" }, (cwd) =>
      writeFileSync(join(cwd, "a"), "new"),
    );
    const dev = await f.open((...args) =>
      args[0] === 2 ? false : nativeWrite!(...args),
    );
    await assert.rejects((await publishSelection(dev, ["a"])).confirm, /中断/);
    const recovery = recoveryFixture(t, f.base);
    const dir = join(
      f.base,
      readdirSync(f.base).find((s) => s.startsWith("orbit-dev-v1-"))!,
    );
    const file = join(dir, "write-v1.json"),
      marker = witnessPath(dir),
      raw = readFileSync(marker);
    assert.equal(recovery.list()[0].status, "待清理");
    await assert.rejects(recoveryAction(recovery, "restore"));
    renameSync(file, join(f.dir, "hold"));
    assert.equal(recovery.list()[0].status, "待核实");
    assert.throws(() => recovery.check(f.root), /待恢复/);
    renameSync(join(f.dir, "hold"), file);
    await (
      await recoveryAction(recovery, "cleanup")
    )();
    assert.equal(readFileSync(join(f.path, "a"), "utf8"), "new");
    writeFileSync(marker, raw, { mode: 0o600 });
    assert.deepEqual(recovery.list(), []);
    assert(!existsSync(marker));
  },
);

test(
  "项目开发回写 · 旧日志不凭路径自动接管，原作用域授权后可补登记并恢复",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "a" }, (cwd) =>
      writeFileSync(join(cwd, "a"), "new"),
    );
    const dev = await f.open((...args) => {
      const ok = nativeWrite!(...args);
      return args[0] === 1 ? false : ok;
    });
    await assert.rejects((await publishSelection(dev, ["a"])).confirm, /中断/);
    const dir = join(
      f.base,
      readdirSync(f.base).find((s) => s.startsWith("orbit-dev-v1-"))!,
    );
    const book = readJournal(dir)!;
    delete book.pending!.owner;
    savePrivate(join(dir, "write-v1.json"), {
      book,
      digest: fingerprint(book),
    });
    renameSync(witnessPath(dir), join(f.dir, "marker"));
    const recovery = recoveryFixture(t, f.base);
    assert.equal(recovery.list()[0].status, "待核实");
    await assert.rejects(recoveryAction(recovery));
    const reopened = await f.open();
    const projectId = randomUUID();
    // 磁盘占位使凭据写入失败。撤去故障后，仍只能经原授权继续补登记。
    mkdirSync(witnessPath(dir));
    assert.throws(() => reopened.adopt(f.id, projectId));
    rmSync(witnessPath(dir), { recursive: true });
    assert(readJournal(dir)!.pending!.migrating);
    const resumed = recoveryFixture(t, f.base);
    assert.equal(resumed.list()[0].status, "待核实");
    await assert.rejects(recoveryAction(resumed));
    resumed.check(f.root, dir, "authorize");
    const retry = await f.open();
    assert.throws(() => retry.adopt(randomUUID(), projectId));
    retry.adopt(f.id, projectId);
    retry.adopt(f.id, projectId);
    assert(!readJournal(dir)!.pending!.migrating);
    // 凭据已发布但迁移完成标志尚未持久化时，重试只复核已有凭据。
    const marked = readJournal(dir)!;
    marked.pending!.migrating = true;
    savePrivate(join(dir, "write-v1.json"), {
      book: marked,
      digest: fingerprint(marked),
    });
    const marker = lstatSync(witnessPath(dir)).ino;
    assert.equal(recovery.list()[0].status, "待核实");
    (await f.open()).adopt(f.id, projectId);
    assert.equal(lstatSync(witnessPath(dir)).ino, marker);
    assert.equal(recovery.list()[0].status, "待恢复");
    await (
      await recoveryAction(recovery)
    )();
    assert.equal(readFileSync(join(f.path, "a"), "utf8"), "a");
  },
);

test(
  "项目开发 · 首次发布前后真实退出、旧基准修复与损坏拒绝",
  macWrite,
  async (t) => {
    const f = source(t),
      signal = AbortSignal.timeout(20000),
      id = randomUUID();
    writeFileSync(join(f.path, "a"), "original");
    /** 分别中止在整目录发布前、后，模拟新版本进程重启。 */
    function crash(code: number) {
      const script = `
     const fs=require("node:fs"),rename=fs.renameSync;
     const {plan,id,code}=JSON.parse(process.argv[1]);
     fs.renameSync=(a,b)=>{
       if(!b.includes("/orbit-dev-v1-"))return rename(a,b);
       if(code===74)process.exit(code);
       rename(a,b);
       process.exit(code);
     };
     require("node:module").syncBuiltinESMExports();
     const {Development,developmentPlan}=require("./apps/engine/src/development/project-development.ts");
     const {captureProject}=require("./apps/engine/src/development/project-snapshot.ts");
     (async()=>{
       const signal=AbortSignal.timeout(10000);
       const snap=await captureProject(plan,"test",signal);
       const dev=new Development(snap,plan,{...developmentPlan(plan,"init",id,false,false),tools:{}},id);
       await dev.run(id,false,signal,async()=>{throw Error("不应调用模型")});
     })().catch(e=>{console.error(e);process.exit(1)});
   `;
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "-e",
          script,
          JSON.stringify({ plan: f.plan(), id, code }),
        ],
        { encoding: "utf8", timeout: 15000 },
      );
      assert.equal(child.status, code, child.stderr);
      recoverSnapshots(f.base);
    }
    crash(74);
    assert.deepEqual(readdirSync(f.base), []);
    crash(75);
    const plan = f.plan(),
      options = () => developmentPlan(plan, "init", id, false, false);
    assert.equal(options().prior?.revision, 0);
    const dir = join(f.base, readdirSync(f.base)[0]),
      file = join(dir, "current.json");
    const initial = options().prior!;
    renameSync(file, join(dir, initial.token + ".json"));
    const dev = new Development(
      await f.copy(),
      plan,
      { ...options(), tools: {} },
      id,
    );
    t.after(() => dev.snapshot.close());
    await dev.repairInitial(signal);
    await dev.repairInitial(signal);
    assert.equal(options().prior?.revision, 0);
    await dev.run(id, false, signal, async (copy) =>
      writeFileSync(join(copy.cwd, "a"), "changed"),
    );
    assert.equal(options().prior?.revision, 1);
    const before = readdirSync(dir);
    writeFileSync(file, "{");
    assert.throws(options, /指针/);
    assert.deepEqual(readdirSync(dir), before);
    renameSync(file, join(f.dir, "invalid"));
    assert.throws(options, /成果/);
    assert.equal(readFileSync(join(f.path, "a"), "utf8"), "original");
  },
);

test(
  "项目开发回写 · 已登记未交换可继续，确认期间同路径换根不得恢复",
  macWrite,
  async (t) => {
    const f = await reviewFixture(t, { a: "A" }, (cwd) =>
      writeFileSync(join(cwd, "a"), "A1"),
    );
    const dev = await f.open((...args) =>
      args[0] === 1 ? false : nativeWrite!(...args),
    );
    await assert.rejects((await publishSelection(dev, ["a"])).confirm, /中断/);
    const recovery = recoveryFixture(t, f.base);
    assert.equal(recovery.list()[0].items?.[0].state, "已准备");
    const action = await recoveryAction(recovery);
    const moved = join(f.dir, "original-root");
    renameSync(f.path, moved);
    mkdirSync(f.path);
    writeFileSync(join(f.path, "a"), "replacement");
    await assert.rejects(action);
    assert.equal(readFileSync(join(f.path, "a"), "utf8"), "replacement");
    renameSync(f.path, join(f.dir, "replacement"));
    renameSync(moved, f.path);
    await (await publishSelection(await f.open(), "continue")).confirm();
    assert.equal(readFileSync(join(f.path, "a"), "utf8"), "A1");
    assert.deepEqual(recovery.list(), []);
  },
);

for (const mode of ["空文件", "缺失", "残缺"] as const)
  test(
    "项目开发回写 · 本机恢复再次中断后按磁盘恢复，未登记临时位" + mode,
    macWrite,
    async (t) => {
      const f = await reviewFixture(t, { a: "a", b: "b" }, (cwd) => {
        writeFileSync(join(cwd, "a"), "a1");
        writeFileSync(join(cwd, "b"), "b1");
        writeFileSync(join(cwd, "c"), "");
      });
      const dev = await f.open((...args) => {
        const result = nativeWrite!(...args);
        return args[0] === 0 && args[2] === "c" ? false : result;
      });
      await assert.rejects(
        (await publishSelection(dev, ["a", "b", "c"])).confirm,
        /中断/,
      );
      const recovery = recoveryFixture(t, f.base);
      const cmd = {
        op: "chatRecoverWrite" as const,
        batch: recovery.list()[0].batch,
        action: "restore" as const,
      };
      const preview = await recovery.submit(cmd, "preview");
      assert("ticket" in preview);
      const accepted = recovery.submit(cmd, "accept:" + preview.ticket);
      setImmediate(() => recovery.close());
      await assert.rejects(accepted, /中断/);
      const list = recovery.list();
      assert.equal(list[0].status, "待恢复");
      assert.equal(readFileSync(join(f.path, "a"), "utf8"), "a1");
      const original = join(
        f.path,
        readdirSync(f.path).find(
          (n) =>
            n.startsWith(".orbit-write-") && !lstatSync(join(f.path, n)).size,
        )!,
      );
      const stale = await recoveryAction(recovery);
      if (mode === "缺失") rmSync(original);
      if (mode === "残缺") writeFileSync(original, Buffer.from([0xe4, 0xb8]));
      if (mode !== "空文件") await assert.rejects(stale, /清单/);
      const check = recoveryFixture(t, f.base);
      const [row] = check.list();
      assert.equal(row.status, "待恢复");
      assert.match(row.items![2].state, mode === "缺失" ? /缺失/ : /仅保留/);
      await (
        await recoveryAction(check)
      )();
      assert.equal(readFileSync(join(f.path, "a"), "utf8"), "a");
      assert.equal(readFileSync(join(f.path, "b"), "utf8"), "b");
      assert(!existsSync(join(f.path, "c")));
      const slots = readdirSync(f.path).filter((n) =>
        n.startsWith(".orbit-write-"),
      );
      if (mode === "缺失") {
        assert.deepEqual(slots, []);
        assert.deepEqual(recovery.list(), []);
        return;
      }
      assert.equal(slots.length, 1);
      const bytes =
        mode === "残缺" ? Buffer.from([0xe4, 0xb8]) : Buffer.alloc(0);
      assert.deepEqual(readFileSync(original), bytes);
      assert.equal(recovery.list()[0].status, "保留临时文件");
      const archive = { ...cmd, action: "archive" as const };
      const cancel = await recovery.submit(archive, "preview");
      assert("ticket" in cancel);
      await recovery.submit(archive, "cancel:" + cancel.ticket);
      assert.equal(recovery.reminders(), 1);
      await assert.rejects(recovery.submit(archive, "accept:" + cancel.ticket));
      const accept = await recovery.submit(archive, "preview");
      assert("ticket" in accept);
      await recovery.submit(archive, "accept:" + accept.ticket);
      await assert.rejects(recovery.submit(archive, "accept:" + accept.ticket));
      assert.deepEqual(recoveryFixture(t, f.base).list(), []);
      assert.deepEqual(readFileSync(original), bytes);
    },
  );

for (const finish of [false, true])
  test(
    "项目开发回写 · 新批次保留确认容量，存量长清单可" +
      (finish ? "继续并清理" : "逆向恢复"),
    macWrite,
    async (t) => {
      const f = source(t),
        id = randomUUID(),
        signal = AbortSignal.timeout(20000);
      const total =
        1790 -
        [
          f.path,
          "开发版本 v1 · 共 24 项",
          "会改变原项目工作树，删除也可能涉及未跟踪文件。逐件执行，可能部分完成，不修改 Git 暂存区。",
        ].join("\n").length -
        24 * 5;
      const names = Array.from(
        { length: 24 },
        (_, i) =>
          String(i).padStart(2, "0") +
          "a".repeat(Math.floor(total / 24) - 6 + Number(i < total % 24)) +
          ".txt",
      );
      for (const n of names) writeFileSync(join(f.path, n), "A");
      const plan = f.plan(),
        snap = await f.copy();
      t.after(() => snap.close());
      let fail = 1;
      const dev = new Development(
        snap,
        plan,
        { ...developmentPlan(plan, "test", id, false, false), tools: {} },
        id,
        (...args) => {
          const ok = nativeWrite!(...args);
          return args[0] === fail ? false : ok;
        },
      );
      await dev.run(id, false, signal, async (copy) => {
        for (const n of names) writeFileSync(join(copy.cwd, n), "B");
      });
      await assert.rejects(publishSelection(dev, names), /减少文件/);
      const r = recoveryFixture(t, f.base);
      assert.equal(r.list().length, 0);
      await assert.rejects(
        (await publishSelection(dev, names.slice(0, 1))).confirm,
        /中断/,
      );
      // 补入未开始的真实文件，重建旧版本允许发布的 1790 字符批次。
      const dir = join(
        f.base,
        readdirSync(f.base).find((n) => n.startsWith("orbit-dev-v1-"))!,
      );
      const book = readJournal(dir)!,
        items = book.pending!.items;
      for (const path of names.slice(1)) {
        const e = {
          path,
          parent: items[0].parent,
          slot: ".orbit-write-" + randomUUID(),
          after: "B",
        };
        items.push({ ...e, before: withPair(f.path, e, (a) => a) });
      }
      savePrivate(join(dir, "write-v1.json"), {
        book,
        digest: fingerprint(book),
      });
      if (finish) {
        fail = 2;
        await assert.rejects(
          (await publishSelection(dev, "continue")).confirm,
          /中断/,
        );
        assert.equal(r.list()[0].status, "待清理");
      }
      await (
        await recoveryAction(r, finish ? "cleanup" : "restore")
      )();
      assert.equal(r.list().length, 0);
      for (const n of names)
        assert.equal(readFileSync(join(f.path, n), "utf8"), finish ? "B" : "A");
    },
  );

for (const kind of ["同文件更换对象", "同文件连续修改", "不同文件"] as const)
  test("项目开发回写 · 双旧批次" + kind, macWrite, async (t) => {
    const conflict = kind !== "不同文件";
    const f = source(t),
      signal = AbortSignal.timeout(20000);
    const records: { dev: Development; id: string; dir: string }[] = [];
    for (const name of ["a", "b"])
      writeFileSync(join(f.path, name), "original");
    const inodes = ["a", "b"].map((n) => lstatSync(join(f.path, n)).ino);
    // 旧版本没有跨会话开发锁。第二个副本以首批交换后的真实目录为基准。
    for (const [i, name] of ["a", conflict ? "a" : "b"].entries()) {
      if (i === 1 && kind === "同文件更换对象") {
        renameSync(join(f.path, name), join(f.dir, "saved"));
        writeFileSync(join(f.path, name), "edited0");
      }
      const id = randomUUID(),
        plan = f.plan(),
        snap = await f.copy();
      t.after(() => snap.close());
      const dev = new Development(
        snap,
        plan,
        { ...developmentPlan(plan, "test", id, false, false), tools: {} },
        id,
        (...args) => {
          const ok = nativeWrite!(...args);
          return args[0] === 1 ? false : ok;
        },
      );
      await dev.run(id, false, signal, async (copy) =>
        writeFileSync(join(copy.cwd, name), "edited" + i),
      );
      await assert.rejects(
        (await publishSelection(dev, [name])).confirm,
        /中断/,
      );
      const dir = join(
        f.base,
        readdirSync(f.base).find(
          (n) =>
            n.startsWith("orbit-dev-v1-") &&
            !records.some((r) => r.dir === join(f.base, n)),
        )!,
      );
      const book = readJournal(dir)!;
      delete book.pending!.owner;
      savePrivate(join(dir, "write-v1.json"), {
        book,
        digest: fingerprint(book),
      });
      rmSync(witnessPath(dir));
      records.push({ dev, id, dir });
    }
    const r = recoveryFixture(t, f.base);
    assert.equal(r.list().length, 2);
    assert.throws(() => r.check(f.root, undefined, "authorize"));
    for (const { dev, id, dir } of records) {
      r.check(f.root, dir, "authorize");
      dev.adopt(id, randomUUID());
      assert.throws(() => r.check(f.root, dir));
      assert.throws(() =>
        r.check(f.root, dir, readJournal(dir)!.pending!.batch),
      );
    }
    if (kind === "同文件连续修改") {
      const early = r.list().find((row) => row.status === "待核实")!;
      const late = r.list().find((row) => row.status === "待恢复")!;
      assert.match(early.note!, /先在待恢复/);
      assert.match(late.note!, /连续修改/);
      await assert.rejects(
        r.submit(
          { op: "chatRecoverWrite", batch: early.batch, action: "restore" },
          "preview",
        ),
        /后续修改/,
      );
      const cmd = {
        op: "chatRecoverWrite" as const,
        batch: late.batch,
        action: "restore" as const,
      };
      const preview = await r.submit(cmd, "preview");
      assert("ticket" in preview && preview.detail?.includes("连续修改"));
      // 较早批次的备份若在确认期间被同内容对象替换，也不能动当前原件。
      const backup = join(
        f.path,
        readJournal(records[0].dir)!.pending!.items[0].slot,
      );
      const saved = join(f.dir, "backup");
      renameSync(backup, saved);
      writeFileSync(backup, "original");
      await assert.rejects(r.submit(cmd, "accept:" + preview.ticket));
      assert.equal(readFileSync(join(f.path, "a"), "utf8"), "edited1");
      rmSync(backup);
      renameSync(saved, backup);
      const again = await r.submit(cmd, "preview");
      assert(again.ticket);
      await r.submit(cmd, "accept:" + again.ticket);
      assert.equal(readFileSync(join(f.path, "a"), "utf8"), "edited0");
      await (
        await recoveryAction(r)
      )();
      assert.equal(lstatSync(join(f.path, "a")).ino, inodes[0]);
      assert.deepEqual(r.list(), []);
    } else if (conflict) {
      for (const row of r.list()) {
        assert.equal(row.status, "待核实");
        assert.match(row.note!, /同一文件/);
        await assert.rejects(
          r.submit(
            { op: "chatRecoverWrite", batch: row.batch, action: "restore" },
            "preview",
          ),
          /同一文件/,
        );
      }
      assert.equal(readFileSync(join(f.path, "a"), "utf8"), "edited1");
    } else {
      assert(r.list().every((row) => row.status === "待恢复"));
      await (
        await recoveryAction(r)
      )();
      assert.equal(r.list().length, 1);
      assert.throws(() => r.check(f.root));
      await (
        await recoveryAction(r)
      )();
      r.check(f.root);
      assert.deepEqual(
        ["a", "b"].map((n) => lstatSync(join(f.path, n)).ino),
        inodes,
      );
    }
  });
