import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  writeFileSync,
  symlinkSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  defaults,
  request,
  codeLanguages,
  type ReviewReplies,
  type ReviewEffectReplies,
  type NavigationAction,
  type NavigationResponse,
  type CodeLanguage,
} from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";
import { identity } from "../../apps/engine/src/development/project-folders";
import { gitSummary } from "../../apps/engine/src/development/project-worktree";

/** 仅使用隔离数据库和合成连接。打开原单由替身记录，不触发桌面或网络操作。 */
function fixture(t: TestContext) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "orbit-review-effects-")),
  );
  const path = join(root, "code"),
    profile = join(root, "profile");
  mkdirSync(path);
  mkdirSync(profile);
  const db = new Store(join(profile, "data.sqlite")),
    opened: string[] = [];
  const engine = new Engine(db, {
    refresh() {},
    open(url) {
      opened.push(url);
    },
    notify() {},
    async seal() {
      return "";
    },
    async unlock() {
      return "fixture";
    },
  });
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const project = randomUUID(),
    folder = randomUUID(),
    bound = { id: folder, path, identity: identity(path) };
  db.putChatProject({
    id: project,
    name: "受信目录",
    pinned: false,
    folders: [bound],
  });
  /** 经完整 IPC 数据校验后调用引擎，确认标记只能经第二参数传入。 */
  function navigate(action: NavigationAction, token?: string) {
    return engine.handle(
      request.parse({ op: "codeNavigation", action }),
      token,
    ) as Promise<NavigationResponse>;
  }
  return { db, root, path, bound, engine, project, folder, navigate, opened };
}

test("24.01、04、06 · 审查实例、原单、链接偏好及修订文件按连接和版本复核", async (t) => {
  const { db, engine, opened } = fixture(t);
  const sha = "a".repeat(40),
    host = "https://example.test";
  const c = {
    id: randomUUID(),
    authId: randomUUID(),
    name: "git",
    s: 0 as const,
    user: "local",
    uid: "1",
    tested: 1,
    host,
  };
  db.putAuth({ ...c, id: c.authId, cipher: "fixture" });
  db.putConn(c);
  const task = engine.save({ ...defaults, name: "同步", conn: c.id });
  const url = host + "/group/web/-/merge_requests/42";
  const row = {
    s: 0 as const,
    key: "17:42",
    repo: "web",
    code: "!42",
    title: "demo",
    url: url + "?ref=sample#anchor",
    status: "开放",
    who: "demo",
    updated: "",
    sha,
    to: "main",
  };
  db.replace(task, [row]);
  const index = (await engine.handle({
    op: "reviewList",
  })) as ReviewReplies["reviewList"];
  const { identity, binding } = index.targets[0];
  const link = { op: "reviewLink" as const, identity, sha, copy: false };
  await engine.handle({
    op: "reviewScope",
    scope: { provider: "GitHub", instance: "" },
  });
  assert.deepEqual(await engine.handle({ op: "reviewScope" }), {
    provider: "GitHub",
    instance: "",
  });
  await assert.rejects(
    engine.handle({
      op: "reviewScope",
      scope: { provider: "GitLab", instance: "wrong" },
    }),
    /不可用/,
  );
  await engine.handle({
    op: "reviewScope",
    scope: { provider: "GitLab", instance: host },
  });
  assert.deepEqual(await engine.handle({ op: "reviewScope" }), {
    provider: "GitLab",
    instance: host,
  });
  assert.equal(
    ((await engine.handle(link)) as ReviewEffectReplies["reviewLink"])
      .destination,
    "内置审查",
  );
  await engine.handle({
    op: "pref",
    data: { preferenceDrafts: { reviewOpen: "跟随浏览器偏好" } },
  });
  assert.deepEqual(await engine.handle(link), {
    destination: "跟随浏览器偏好",
    url,
  });
  await engine.handle({
    op: "pref",
    data: { preferenceDrafts: { reviewOpen: "托管平台" } },
  });
  await engine.handle(link);
  assert.deepEqual(opened, [url]);
  assert.deepEqual(await engine.handle({ ...link, copy: true }), {
    destination: "复制原始链接",
    url,
  });
  await engine.handle({
    op: "pref",
    data: { preferenceDrafts: { reviewCopy: "可分享的审查链接" } },
  });
  await assert.rejects(engine.handle({ ...link, copy: true }), /剪贴板未改动/);

  const doc = {
    op: "reviewFile" as const,
    identity,
    binding,
    file: "AGENTS.md" as const,
  };
  assert(!request.safeParse({ ...doc, file: "../other" }).success);
  await assert.rejects(engine.handle(doc), /桌面窗口/);
  let behavior = "ok";
  const raw = Buffer.from("仅供查看，不执行");
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    const u = new URL(url);
    assert.equal(u.origin, host);
    assert.equal(opts.method, "GET");
    assert.equal(opts.redirect, "manual");
    if (u.pathname.endsWith("/user"))
      return Response.json({ id: 1, username: "local" });
    if (u.pathname.endsWith("/merge_requests/42"))
      return Response.json({
        project_id: 17,
        iid: 42,
        sha,
        target_branch: "main",
      });
    assert.equal(u.searchParams.get("ref"), sha);
    if (u.pathname.endsWith("/repository/tree"))
      return Response.json([], { headers: { "x-total": "0" } });
    assert(u.pathname.includes("/repository/files/"));
    if (behavior === "denied") return new Response("", { status: 403 });
    if (behavior === "missing") return new Response("", { status: 404 });
    return Response.json({
      file_path: u.pathname.split("/").at(-1),
      encoding: "base64",
      commit_id: behavior === "changed" ? "b".repeat(40) : sha,
      content: raw.toString("base64"),
      size: raw.length,
    });
  });
  for (const file of ["AGENTS.md", "SECURITY.md"] as const) {
    const data = await engine.handle({ ...doc, file }, "confirm-review-file");
    assert.deepEqual(data, { text: raw.toString(), partial: false });
  }
  behavior = "changed";
  await assert.rejects(engine.handle(doc, "confirm-review-file"), /不符/);
  behavior = "denied";
  await assert.rejects(engine.handle(doc, "confirm-review-file"), /权限不足/);
  behavior = "missing";
  await assert.rejects(engine.handle(doc, "confirm-review-file"), /未找到/);
  db.replace(task, [
    { ...row, url: "https://wrong.test/group/web/-/merge_requests/42" },
  ]);
  await assert.rejects(engine.handle(link), /不受信任/);
  assert.deepEqual(opened, [url]);
});

test("24.09–11 · 八种本机词法服务、项目绑定、声明引用、越界与安装移除", async (t) => {
  const { engine, navigate, root, path, project, folder } = fixture(t);
  const snippets: Record<CodeLanguage, [string, string, string]> = {
    JavaScript: ["js", "function Preview() {}", "Preview()"],
    TypeScript: ["ts", "class Preview {}", "new Preview()"],
    Java: ["java", "public class Preview {}", "new Preview();"],
    Kotlin: ["kt", "fun Preview() {}", "Preview()"],
    Swift: ["swift", "struct Preview {}", "Preview()"],
    LaTeX: ["tex", "\\newcommand{\\Preview}{hello}", "\\Preview"],
    Python: ["py", "def Preview(): pass", "Preview()"],
    Rust: ["rs", "fn Preview() {}", "Preview();"],
  };
  const query = {
    kind: "query" as const,
    project,
    folder,
    symbol: "Preview",
    definition: true,
  };
  assert(
    !request.safeParse({
      op: "codeNavigation",
      action: { ...query, symbol: "../bad" },
    }).success,
  );
  await assert.rejects(navigate({ kind: "list" }), /未启用/);
  await engine.handle({
    op: "pref",
    data: { preferenceDrafts: { navigation: true } },
  });
  await assert.rejects(navigate(query, "preview"), /未连接/);
  for (const language of codeLanguages) {
    const [ext, def, ref] = snippets[language];
    writeFileSync(join(path, "src." + ext), [def, ref].join("\n"));
    const { services } = await navigate({ kind: "install", language });
    const service = services.find((s) => s.language === language)!;
    assert.equal(service.status, "已安装");
    assert(existsSync(service.location));
    await navigate({ kind: "enable", project, language, enabled: true });
  }
  const outside = join(root, "outside.ts");
  writeFileSync(outside, "function Preview() {}");
  symlinkSync(outside, join(path, "link.ts"));
  writeFileSync(join(path, "secret.ts"), "function Preview() {}");
  writeFileSync(
    join(path, "comment.ts"),
    "// function Preview() {}\n'Preview()'\n/* class Preview {} */",
  );
  await assert.rejects(navigate(query), /窗口重新确认/);
  for (const definition of [true, false]) {
    const action = { ...query, definition };
    const { confirmation } = await navigate(action, "preview");
    assert(confirmation && confirmation.detail.includes(path));
    const { hits } = await navigate(action, confirmation.token);
    assert.equal(hits?.length, 8);
    assert.deepEqual(
      new Set(hits?.map((h) => h.language)),
      new Set(codeLanguages),
    );
    assert(
      hits?.every(
        (h) => h.path.startsWith("src.") && h.line === (definition ? 1 : 2),
      ),
    );
    await assert.rejects(navigate(action, confirmation.token), /窗口重新确认/);
  }
  const remove = { kind: "remove" as const, language: "TypeScript" as const };
  await assert.rejects(navigate(remove), /重新确认/);
  const { confirmation } = await navigate(remove, "preview");
  assert(confirmation && confirmation.detail.includes("受信目录"));
  const list = await navigate(remove, confirmation.token);
  assert.equal(
    list.services.find((s) => s.language === remove.language)?.status,
    "未安装",
  );
  const stale = await navigate(query, "preview");
  await engine.handle({
    op: "pref",
    data: { preferenceDrafts: { navigation: false } },
  });
  await assert.rejects(navigate(query, stale.confirmation?.token), /未启用/);
});

test(
  "25.07 · 临时真实 Git 同时覆盖 HEAD、已跟踪及未跟踪文件和敏感文件拒绝",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { path, root, bound } = fixture(t);
    /** 命令仅在该用例临时仓库执行，不继承个人 Git 配置。 */
    function git(...args: string[]) {
      execFileSync(
        "/usr/bin/git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        {
          cwd: path,
          env: { HOME: root, PATH: "/bin:/usr/bin", GIT_CONFIG_NOSYSTEM: "1" },
        },
      );
    }
    git("init", "-qb", "main");
    writeFileSync(join(path, "before.ts"), "const x=0;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    writeFileSync(join(path, "before.ts"), "const x=10;\n");
    git("add", "before.ts");
    writeFileSync(join(path, "before.ts"), "const x=1;\n");
    writeFileSync(join(path, "new.ts"), "const y=2;");
    writeFileSync(join(path, ".env"), "KEY=test");
    const before = await gitSummary(bound, { file: "before.ts" });
    assert.equal(before?.comparison?.before.text, "const x=0;\n");
    assert.equal(before?.comparison?.after.text, "const x=1;\n");
    assert.equal(before?.comparison?.index.text, "const x=10;\n");
    const entry = before?.files.find((f) => f.path === "before.ts");
    assert.equal(entry?.staged, "M");
    assert.equal(entry?.unstaged, "M");
    assert.equal(before?.files.find((f) => f.path === "new.ts")?.unstaged, "?");
    writeFileSync(join(path, "before.ts"), "const x=0;\n");
    const same = (await gitSummary(bound, { file: "before.ts" }))?.comparison;
    assert.equal(same?.before.text, same?.after.text);
    assert.notEqual(same?.index.text, same?.after.text);
    assert.equal(
      (await gitSummary(bound, { file: "new.ts" }))?.comparison?.before.text,
      "",
    );
    await assert.rejects(gitSummary(bound, { file: ".env" }), /链接|不可访问/);
    await assert.rejects(gitSummary(bound, { file: "../outside" }), /变化范围/);
  },
);
