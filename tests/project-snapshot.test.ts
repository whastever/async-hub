import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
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
} from "../apps/engine/src/project-development";
import { copyRuntimeTree } from "../apps/engine/src/project-toolchain";
import { snapshotBytes } from "../packages/protocol/src";
import {
  captureProject,
  readPlan,
  recoverSnapshots,
} from "../apps/engine/src/project-snapshot";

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
  async function open() {
    const plan = f.plan(),
      snapshot = await f.copy();
    const dev = new Development(
      snapshot,
      plan,
      { ...developmentPlan(plan, "review-test", id, false, false), tools: {} },
      id,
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
