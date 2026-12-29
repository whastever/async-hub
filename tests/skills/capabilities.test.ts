import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  symlinkSync,
  mkdirSync,
  rmSync,
  existsSync,
  linkSync,
} from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import { localLines } from "../../apps/engine/src/skills/extra-read";
import { Reader } from "../../apps/engine/src/connections/reader";
import { reviewEvidence } from "../../apps/engine/src/connections/details";
import {
  refOf,
  request,
  type CapabilityRequest,
  type ReviewRequest,
  type Result,
  type SkillSource,
  type Mount,
  type SkillRef,
} from "../../packages/protocol/src";

/** 只在独立临时目录和内存数据库中运行，禁止通知和真实账号调用。 */
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-cap-"))),
    repo = randomUUID(),
    db = new Store(":memory:");
  const engine = new Engine(db, {
    refresh: () => {},
    notify: assert.fail,
    open: assert.fail,
    unlock: async () => assert.fail(),
    seal: async () => assert.fail(),
  });
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.putRecord("repo", repo, { id: repo, path: root, name: "demo" });
  /** 通过协议校验和引擎分派，第二参数模拟主进程原生选择。 */
  async function call<T extends CapabilityRequest | ReviewRequest>(
    m: T,
    path?: string,
  ): Promise<Result<T>> {
    return (await engine.handle(m, path)) as Result<T>;
  }
  /** 临时来源只生成合成说明。 */
  function pack(name: string, meta?: object, body = "说明") {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      "---\nname: 合成\ndescription: 检查版本\nunknown: ignore\n---\n" + body,
    );
    if (meta) writeFileSync(join(dir, "orbit.json"), JSON.stringify(meta));
    return dir;
  }
  /** 双阶段预览和确认，返回确定版本。 */
  async function install(
    path?: string,
    from: SkillSource = { kind: "directory" },
  ) {
    const v = await call({ op: "capPreview", from }, path);
    assert(v);
    return call({ op: "capInstall", ticket: v.ticket });
  }
  /** 创建独立只读角色，不使用任何模型凭据。 */
  function role(mounts: Mount[]) {
    return call({
      op: "reviewRole",
      base: 0,
      profile: {
        choice: null,
        fields: ["version", "diff"],
        instruction: "静态核对",
        name: "示例",
        mounts,
      },
    });
  }
  /** 由受控样本推进至本人复核。 */
  async function run(
    mounts: Mount[],
    ban: string[] = [],
    stack = "Vue",
    allow: SkillRef[] = mounts.map(refOf),
  ) {
    const r = await role(mounts),
      id = randomUUID();
    await call({
      op: "reviewDraft",
      id,
      data: {
        role: r.id,
        version: 1,
        source: "direct",
        fields: r.fields,
        goal: "检查版本",
        input: "",
        mode: "受控执行",
        target: { sample: "正常" },
        offline: true,
        stack,
        ban,
        allow,
      },
    });
    await call({
      op: "reviewControl",
      id,
      revision: 1,
      action: "start",
      text: "",
    });
    return (await call({ op: "reviewRead", id })).session;
  }
  return { root, repo, db, call, pack, install, role, run };
}
test("阶段3 A07 A31 同名来源与 S1 单文件，S2 资源快照、S3 依赖、S4 仅清单，选择性升级", async (t) => {
  const { root, pack, repo, call, install, role, run } = fixture(t);
  const dir = pack("demo", undefined, "[引用](references/a.md)");
  mkdirSync(join(dir, "references"));
  const path = join(dir, "references/a.md");
  writeFileSync(path, "first");
  const single = await install(join(dir, "SKILL.md"), { kind: "single" });
  assert.equal(single.level, 1);
  assert.equal(single.files.length, 1);
  assert.deepEqual(single.ignored, ["unknown"]);
  const old = await install(dir),
    project = await install(undefined, { kind: "project", repo, path: "demo" });
  assert.equal(old.level, 2);
  assert.equal(project.source, "项目");
  const copy = await call({
    op: "capCopy",
    ref: refOf(project),
    name: "合成",
    instructions: "不同正文",
  });
  assert.equal(copy.source, "自建");
  assert.equal(
    (await call({ op: "capInspect", ref: refOf(project) })).instructions,
    "[引用](references/a.md)",
  );
  assert.equal(new Set([single, old, project, copy].map((c) => c.id)).size, 4);
  const roles = await Promise.all([
    role([{ ...refOf(old), policy: "必选" }]),
    role([{ ...refOf(old), policy: "必选" }]),
  ]);
  writeFileSync(path, "second");
  const v = await call({ op: "capPreview", from: { kind: "directory" } }, dir);
  writeFileSync(path, "third");
  await assert.rejects(call({ op: "capInstall", ticket: v!.ticket }), /变化/);
  const next = await install(dir);
  assert.equal(next.version, 2);
  assert.notEqual(old.hash, next.hash);
  const change = {
    op: "capUpgrade" as const,
    from: refOf(old),
    to: refOf(next),
    roles: [{ id: roles[0].id, version: 1 }],
  };
  await call(change);
  await assert.rejects(call(change), /变化/);
  const rows = (await call({ op: "reviewList" })).roles;
  assert.deepEqual(
    rows.filter((x) => x.id === roles[0].id).map((x) => x.mounts![0].version),
    [2, 1],
  );
  assert.deepEqual(
    rows.filter((x) => x.id === roles[1].id).map((x) => x.mounts![0].version),
    [1],
  );
  const base = await install(pack("base", { needs: [refOf(old)], unknown: 1 }));
  assert.equal(base.level, 3);
  assert(base.ignored.includes("unknown"));
  const script = pack("script", { needs: [refOf(base)] });
  mkdirSync(join(script, "scripts"));
  writeFileSync(join(script, "scripts/demo.sh"), "touch " + join(root, "ran"));
  const s = await install(script);
  assert.deepEqual([s.level, s.available], [4, 3]);
  const task = await run([{ ...refOf(s), policy: "必选" }]);
  assert.equal(task.status, "待复核");
  assert.equal(task.skillActions![0].skills.length, 3);
  assert.equal(task.selection!.loaded[0].hash, old.hash);
  assert.deepEqual(task.selection!.loaded[0].resources, ["references/a.md"]);
  assert(!existsSync(join(root, "ran")));
  await assert.rejects(
    install(pack("cycle", { needs: [refOf(old), refOf(next)] })),
    /不同版本/,
  );
  await assert.rejects(install(pack("demo", { needs: [refOf(old)] })), /循环/);
});
test("阶段3 A07 A09 拒绝伪造原生路径、越界、无效引用、链接、二进制和超限文件", async (t) => {
  const { db, root, repo, pack, install } = fixture(t);
  await assert.rejects(install(), /选择/);
  assert(
    !request.safeParse({
      op: "capPreview",
      from: { kind: "directory", path: root },
    }).success,
  );
  for (const path of [
    "../outside",
    "/etc/file",
    "src/../bad",
    "C:\\bad",
    "foo%2Fbar",
    ".git/config",
  ]) {
    assert(
      !request.safeParse({
        op: "capPreview",
        from: { kind: "project", repo, path },
      }).success,
    );
  }
  await assert.rejects(
    install(pack("missing", undefined, "[bad](references/no.md)")),
    /失效/,
  );
  await assert.rejects(
    install(pack("escape", undefined, "[bad](../demo.md)")),
    /越界/,
  );
  const dir = pack("links");
  symlinkSync(root, join(dir, "templates"));
  await assert.rejects(install(dir), /目录/);
  writeFileSync(join(root, "a.ts"), "a\nb\nc");
  writeFileSync(join(root, "b.ts"), Buffer.alloc(1));
  writeFileSync(join(root, "c.ts"), Buffer.alloc(262145));
  symlinkSync(join(root, "a.ts"), join(root, "link.ts"));
  symlinkSync(join(root, ".."), join(root, "outside"));
  /** 仅申请第二行。 */
  const read = (path: string) =>
    localLines(db, { kind: "local", repo, path, line: 2, count: 1 }, "sha");
  assert.equal((await read("a.ts")).items[0].text, "b");
  for (const path of [
    "link.ts",
    "outside/" + basename(root) + "/a.ts",
    "missing.ts",
    "b.ts",
    "c.ts",
    "secret.json",
    "../a.ts",
  ])
    await assert.rejects(read(path));
  linkSync(join(root, "a.ts"), join(root, "hard.ts"));
  await assert.rejects(read("hard.ts"), /链接/);
  db.dropRecord("repo", repo);
  await assert.rejects(read("a.ts"), /关联/);
});
test("阶段3 A08 A31 菱形去重、禁止优先、技术栈、环境、行为、验收和工具冲突", async (t) => {
  const { pack, install, run } = fixture(t);
  const base = await install(pack("a"));
  const left = await install(pack("b", { needs: [refOf(base)] })),
    right = await install(pack("c", { needs: [refOf(base)] }));
  const pair: Mount[] = [
    { ...refOf(left), policy: "必选" },
    { ...refOf(right), policy: "自动" },
  ];
  assert.deepEqual(
    (await run(pair)).selection!.loaded.map((x) => x.id),
    [base.id, left.id, right.id],
  );
  await assert.rejects(run(pair, [base.id]), /禁止/);
  await assert.rejects(run(pair, [], "Vue", []), /允许范围/);
  await assert.rejects(
    run([...pair, { ...refOf(base), policy: "禁止" }]),
    /禁止/,
  );
  for (const [i, meta] of [
    { stack: "React" },
    { environment: "unknown" },
    { behavior: "写入" },
    { acceptance: "自动通过" },
    { requires: ["file"] },
    { scriptRequired: true },
  ].entries()) {
    const c = await install(pack("gap" + i, meta));
    const task = await run([{ ...refOf(c), policy: "自动" }]);
    assert.equal(task.selection!.loaded.length, 0);
    assert.match(task.selection!.skipped[0], /项目为|本机|只读|复核|缺少|脚本/);
    await assert.rejects(
      run([{ ...refOf(c), policy: "必选" }]),
      /项目为|本机|只读|复核|缺少|脚本/,
    );
  }
});
test("阶段3 A09 固定提交 GET 前后校验，拒绝错版本、路径、缺行和截断", async () => {
  const sha = "a".repeat(40),
    target = {
      identity: "i",
      key: "17:42",
      branch: "main",
      sha,
      account: "test",
      binding: "binding",
      repo: "demo",
      host: "https://example.test",
    };
  for (const mode of ["ok", "sha", "path", "drift", "size", "line", "denied"]) {
    const calls: string[] = [];
    const reader = new Reader(
      { s: 0, host: target.host },
      "test",
      {
        run: "test",
        way: "手动",
        signal: AbortSignal.timeout(5000),
        deadline: () => false,
        progress: () => {},
      },
      async (url, opts) => {
        const u = new URL(url);
        assert.equal(opts.redirect, "manual");
        assert.equal(opts.method ?? "GET", "GET");
        calls.push(u.pathname);
        if (u.pathname.endsWith("/42"))
          return Response.json({
            project_id: 17,
            iid: 42,
            target_branch: "main",
            sha: mode === "drift" && calls.length > 1 ? "b" : sha,
          });
        assert.equal(u.searchParams.get("ref"), sha);
        assert(u.pathname.endsWith("/repository/files/src%2Fa.ts"));
        if (mode === "denied") return new Response(null, { status: 403 });
        const text = Buffer.from("A\nB\nC");
        return Response.json({
          file_path: mode === "path" ? "bad" : "src/a.ts",
          size: mode === "size" ? 500000 : text.length,
          encoding: "base64",
          content: text.toString("base64"),
          commit_id: mode === "sha" ? "wrong" : sha,
          last_commit_id: "different",
        });
      },
    );
    const result = reviewEvidence(reader, target, "file", {
      kind: "file",
      path: "src/a.ts",
      line: mode === "line" ? 10 : 2,
      count: 1,
    });
    if (mode === "ok") {
      assert.equal((await result).items[0].text, "B");
      assert.equal(calls.length, 3);
    } else await assert.rejects(result);
  }
});

test("阶段3 A08 A31 超预算时整组省略自动技能，不把未发送的资源计作已使用", async (t) => {
  const { pack, install, run } = fixture(t);
  const dir = pack("large", { resources: ["assets/a.txt"] });
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets/a.txt"), "🧭".repeat(10000));
  const c = await install(dir);
  const task = await run([
    { ...refOf(c), policy: "自动" },
    { id: "review", version: 1, policy: "必选" },
  ]);
  assert.equal(task.status, "待复核");
  assert(task.contexts.every((ctx) => ctx.omitted.includes("optionalSkills")));
  assert(
    task.skillActions!.every(
      (action) => action.skills.join(",") === "evidence@1,review@1",
    ),
  );
  await assert.rejects(run([{ ...refOf(c), policy: "必选" }]), /超出上下文/);
});
