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
