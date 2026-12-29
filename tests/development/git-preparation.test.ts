import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { request, type GitPreparation } from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";
import { WorkspaceService } from "../../apps/engine/src/workspace/workspace";
import { identity } from "../../apps/engine/src/development/project-folders";
import { GitPreparationService } from "../../apps/engine/src/development/git-preparation";

test("25.04 至 06 · 本机请求绑定策略、跟踪租约、平台限制和单次确认", async (t) => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "orbit-prepare-")),
  );
  const path = join(root, "code"),
    profile = join(root, "profile");
  mkdirSync(path);
  mkdirSync(profile);
  mkdirSync(join(path, ".git"));
  const db = new Store(join(profile, "data.sqlite"));
  const host = {
    refresh() {},
    open: assert.fail,
    notify() {},
    async seal() {
      return "";
    },
    async unlock() {
      return "fixture";
    },
  };
  const engine = new Engine(db, host);
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const project = randomUUID(),
    folder = randomUUID();
  db.putChatProject({
    id: project,
    name: "受信目录",
    pinned: false,
    folders: [{ id: folder, path, identity: identity(path) }],
  });
  const c = {
    id: randomUUID(),
    authId: randomUUID(),
    name: "git",
    s: 0 as const,
    user: "local",
    uid: "1",
    tested: 1,
    host: "https://gitlab.com",
  };
  db.putAuth({ ...c, id: c.authId, cipher: "fixture" });
  db.putConn(c);
  const sha = "a".repeat(40),
    base = "b".repeat(40);
  let origin = "git@github.com:test/repo.git",
    upstream = base;
  const commands: string[] = [];
  const service = new GitPreparationService(
    db,
    new WorkspaceService(db, host),
    async (_, command, ...args) => {
      commands.push(command);
      switch (command) {
        case "config":
          assert(args.includes("--no-includes"));
          return origin;
        case "symbolic-ref":
          return "topic";
        case "for-each-ref":
          return (
            "refs/heads/main\t" +
            base +
            "\nrefs/heads/topic\t" +
            sha +
            (upstream ? "\nrefs/remotes/origin/topic\t" + upstream : "")
          );
        case "rev-list":
          return "1\t2";
        case "merge-base":
          return base;
        case "diff-tree":
          return "one.ts\0two.ts\0";
        case "log":
          return "请求标题";
        default:
          throw Error(command);
      }
    },
  );
  const endpoints: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    assert.equal(opts.method, "GET");
    assert.equal(opts.redirect, "manual");
    const u = new URL(url);
    endpoints.push(u.hostname);
    if (u.hostname === "api.github.com") {
      assert.equal(u.pathname, "/repos/test/repo");
      return Response.json({
        full_name: "test/repo",
        archived: false,
        allow_merge_commit: false,
        allow_squash_merge: true,
      });
    }
    assert.equal(u.hostname, "gitlab.com");
    if (u.pathname.endsWith("/user"))
      return Response.json({ id: 1, username: "local" });
    assert.equal(decodeURIComponent(u.pathname), "/api/v4/projects/test/repo");
    return Response.json({
      path_with_namespace: "test/repo",
      archived: false,
      merge_requests_enabled: true,
      squash_option: "never",
      merge_method: "merge",
    });
  });
  const inspect = {
    kind: "inspect" as const,
    project,
    folder,
    base: "refs/heads/main",
  };
  assert(
    !request.safeParse({
      op: "gitPreparation",
      action: { ...inspect, push: true },
    }).success,
  );
  /** 只在预览后提交同一动作。冒用授权及跨目的复用必须失败。 */
  async function run(action: GitPreparation["action"]) {
    const pre = await service.handle(action, "preview");
    assert("confirmation" in pre);
    const data = await service.handle(action, pre.confirmation.token);
    assert(!("confirmation" in data));
    return data;
  }
  await assert.rejects(service.handle(inspect), /重新确认/);
  assert.equal(commands.length, 0);
  const initial = await run(inspect);
  assert.equal(initial.provider, "GitHub");
  assert.equal(initial.changes, 2);
  assert.equal(initial.draft?.status, "待提交");
  assert.equal(initial.draft?.push, "常规推送");
  assert.equal(initial.draft?.merge, "普通合并");
  assert.equal(endpoints.length, 0);
  const check = {
    ...inspect,
    kind: "policy" as const,
    version: initial.draft!.version,
  };
  const github = await run(check);
  assert.equal(github.policy?.merge, false);
  assert.equal(github.policy?.squash, true);
  const save = {
    ...inspect,
    kind: "save" as const,
    version: initial.draft!.version,
    title: "新标题",
    body: "验收范围",
  };
  await assert.rejects(run(save), /未开放/);
  await engine.handle({
    op: "pref",
    data: {
      preferenceDrafts: { draftPr: true, merge: "压缩合并", lease: true },
    },
  });
  await assert.rejects(run(save), /变化/);
  const next = await run(inspect);
  assert.equal(next.draft?.status, "草稿");
  assert.equal(next.draft?.push, "带租约保护");
  assert.equal(next.draft?.lease, base);
  assert.equal(next.draft?.merge, "压缩合并");
  assert.equal(next.behind, 2);
  save.version = next.draft!.version;
  const saved = await run(save);
  assert.equal(saved.previous?.title, "新标题");
  assert.equal((await run(inspect)).previous?.body, "验收范围");
  upstream = "f".repeat(40);
  await assert.rejects(run(save), /变化/);
  upstream = "";
  assert.equal((await run(inspect)).draft?.push, "无租约，禁止改写");
  origin = "https://gitlab.com/test/repo.git";
  const gitlab = await run(inspect);
  assert.equal(gitlab.provider, "GitLab");
  const status = await run({
    ...check,
    account: c.authId,
    version: gitlab.draft!.version,
  });
  assert.equal(status.policy?.squash, false);
  assert.equal(status.policy?.draft, true);
  assert.deepEqual(endpoints, ["api.github.com", "gitlab.com", "gitlab.com"]);
  origin = "https://user:pass@github.com/test/repo.git";
  await assert.rejects(run(inspect), /无凭据/);
});
