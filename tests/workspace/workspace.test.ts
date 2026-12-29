import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import {
  matchesStory,
  request,
  redact,
  type Workspace,
  type BuildRun,
  type Entry,
  defaults,
} from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { Engine, type Host } from "../../apps/engine/src/engine";
import { Reader, type Transport } from "../../apps/engine/src/connections/reader";
import {
  readCi,
  readReview,
  readStory,
  errorsFor,
} from "../../apps/engine/src/connections/details";
import { inspectRepository } from "../../apps/engine/src/workspace/repositories";
const space: Workspace = {
  id: randomUUID(),
  name: "示例需求",
  number: "5635",
  product: "2",
  status: "开发中",
  owner: "",
  due: "",
  members: [],
  links: [],
  roots: [],
  threads: [],
  presets: [],
  runs: [],
  taskIds: [],
};
const host: Host = {
  unlock: async () => "fake",
  seal: async () => "fake",
  open: () => {},
  refresh: () => {},
  notify: () => {},
};
const base = "https://example.test/site";
/** 所有详情通过替身响应，无真实凭据或外部请求。 */
function reader(s: 0 | 1 | 3, transport: Transport) {
  return new Reader(
    { s, host: base, user: "alice" },
    "fake",
    {
      run: "1",
      way: "手动",
      signal: new AbortController().signal,
      deadline: () => false,
      progress: () => {},
    },
    async (url, opts) => {
      assert.equal(opts.method, "GET");
      assert.equal(opts.redirect, "manual");
      assert.ok(url.startsWith(base + "/"));
      return transport(url, opts);
    },
  );
}
test("0.3 同号需求按认证与产品分区，文档拒绝携带认证或非网页地址", async (t) => {
  const db = new Store(":memory:"),
    engine = new Engine(db, host);
  t.after(() => engine.close());
  const id = randomUUID(),
    id2 = randomUUID();
  for (const k of [id, id2])
    db.putAuth({
      s: 1,
      id: k,
      name: k,
      user: "alice",
      uid: "1",
      cipher: "fake",
      tested: 1,
      host: base + "/" + k,
    });
  await engine.handle({ op: "workSave", data: { ...space, authId: id } });
  await engine.handle({
    op: "workSave",
    data: { ...space, id: randomUUID(), authId: id2 },
  });
  await assert.rejects(
    engine.handle({
      op: "workSave",
      data: { ...space, id: randomUUID(), authId: id },
    }),
    /已有/,
  );
  await assert.rejects(engine.handle({ op: "removeAuth", id }), /解除/);
  assert.equal(db.records("workspace").length, 2);
  assert.equal(matchesStory("feature/15635", "5635"), false);
  assert.equal(matchesStory("REQ-5635/test", "5635"), true);
  for (const url of [
    "file:///tmp/demo",
    "javascript:void(0)",
    "https://x:y@example.test",
    "https://example.test/?token=1",
    "https://example.test/?%74oken=a",
    "https://example.test/#access_token=test",
    "https://example.test/?private_token=fake",
  ]) {
    assert.equal(
      request.safeParse({
        op: "workSave",
        data: {
          ...space,
          links: [
            {
              kind: "文档",
              id: randomUUID(),
              title: "示例",
              url,
              pinned: false,
            },
          ],
        },
      }).success,
      false,
    );
  }
});
test("0.3 MR 分页与失败字段分离，版本漂移拒绝复用", async () => {
  let changes = false,
    hits = 0;
  const source = reader(0, async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/approvals")) return new Response(null, { status: 403 });
    if (path.endsWith("/diffs"))
      return Response.json([
        { new_path: "a.ts", diff: "+ token=hidden", too_large: true },
      ]);
    if (path.endsWith("/commits"))
      return Response.json([{ id: "abc", title: "更改" }], {
        headers: { "X-Next-Page": url.includes("page=2") ? "" : "2" },
      });
    if (path.endsWith("/discussions"))
      return Response.json([
        {
          notes: [
            {
              author: { name: "A" },
              body: "待验证",
              resolvable: true,
              resolved: false,
            },
          ],
        },
      ]);
    if (path.endsWith("/pipelines")) return Response.json([]);
    return Response.json({
      project_id: 2,
      iid: 42,
      sha: changes && ++hits > 1 ? "new" : "abc",
      reviewers: [{ name: "A" }],
    });
  });
  const result = await readReview(source, "2:42", "old");
  assert.equal(result.prior, "old");
  assert.equal(result.commits.length, 2);
  assert.equal(result.approved, undefined);
  assert.match(result.warnings.join(","), /权限不足/);
  assert.doesNotMatch(JSON.stringify(result), /hidden/);
  assert.match(result.notes[0], /待解决/);
  changes = true;
  await assert.rejects(readReview(source, "2:42"), /版本/);
});
test("0.3 禅道任务所属需求核验，工时缺失与零值分开", async () => {
  const source = reader(1, async (url) =>
    url.includes("/stories/")
      ? Response.json({
          id: 5635,
          title: "示例",
          product: 2,
          status: "active",
          tasks: [{ id: 1 }, 2, 3],
        })
      : Response.json({
          id: url.includes("tasks/1") ? 1 : url.includes("tasks/2") ? 2 : 3,
          name: "测试",
          status: "doing",
          story: url.includes("tasks/3") ? 9001 : 5635,
          assignedTo: { account: "alice" },
          consumed: url.includes("tasks/1") ? 0 : undefined,
        }),
  );
  const result = await readStory(source, space, base);
  assert.deepEqual(
    result.tasks.map((x) => x.hours),
    [0, undefined],
  );
  assert.match(result.errors[0], /不属于/);
  await assert.rejects(
    readStory(source, { ...space, product: "1" }, base),
    /产品/,
  );
});
test("0.3 Jenkins 仅按需提取关键错误及历史普通参数，日志不含凭据", async () => {
  let logs = 0;
  const origin = {
    number: 8,
    timestamp: 10,
    result: "SUCCESS",
    building: false,
    duration: 12,
    queueId: 27,
  };
  const source = reader(3, async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("consoleText")) {
      logs++;
      return new Response(
        "Authorization: Bearer fakevalue\nERROR install\npasswd=secretword\n",
        { headers: { "Content-Type": "text/plain" } },
      );
    }
    if (url.includes("wfapi"))
      return Response.json({
        id: "9",
        stages: [{ name: "install", status: "FAILED" }],
      });
    if (u.searchParams.get("tree")?.includes("lastBuiltRevision"))
      return Response.json({
        number: url.includes("/9/") ? 9 : 8,
        actions: [
          { lastBuiltRevision: { SHA1: url.includes("/9/") ? "new" : "old" } },
        ],
      });
    if (url.includes("/8/"))
      return Response.json({
        ...origin,
        actions: [
          {
            parameters: [
              {
                _class: "hudson.model.StringParameterValue",
                name: "VERSION",
                value: "v1",
              },
              {
                _class: "hudson.model.PasswordParameterValue",
                name: "PASSWORD",
                value: "secretword",
              },
            ],
          },
        ],
      });
    return Response.json({ builds: [origin] });
  });
  const run: BuildRun = {
    id: randomUUID(),
    authId: randomUUID(),
    job: ["app"],
    user: "alice",
    time: 12,
    number: 9,
    status: "失败",
  };
  const result = await readCi(source, run);
  assert.equal(logs, 0);
  assert.equal(result.sha, "new");
  assert.equal(result.previousSha, "old");
  assert.deepEqual(result.previousValues, { VERSION: "v1" });
  assert.match(result.stages[0], /FAILED/);
  await errorsFor(source, run, result);
  assert.equal(logs, 1);
  assert.match(result.lines.join(" "), /ERROR install/);
  assert.doesNotMatch(JSON.stringify(result), /fakevalue|secretword/);
  assert.doesNotMatch(
    redact("-----BEGIN PRIVATE KEY-----\nsensitive"),
    /sensitive/,
  );
});
test("0.3 已读与跟进独立，新提交恢复待处理，失败构建可跟进", async (t) => {
  const db = new Store(":memory:"),
    engine = new Engine(db, host);
  t.after(() => engine.close());
  const id = randomUUID(),
    task = randomUUID(),
    authId = randomUUID();
  db.putAuth({
    s: 0,
    id: authId,
    name: "test",
    user: "alice",
    uid: "1",
    cipher: "fake",
    tested: 1,
    host: base,
  });
  db.putConn({ s: 0, id, name: "test", authId, host: base });
  db.putTask({
    ...defaults,
    id: task,
    conn: id,
    name: "test",
    arch: false,
    due: null,
    range: 1,
    version: 1,
  });
  const row: Entry = {
    s: 0,
    key: "1:2",
    title: "示例",
    code: "!2",
    repo: "p",
    url: base + "/p/-/merge_requests/2",
    updated: "",
    who: "A",
    status: "开放",
    reviewRequested: true,
    sha: "abc",
  };
  db.replace(task, [row]);
  assert.deepEqual(
    await engine.handle({
      op: "workMatch",
      url: row.url + "?tab=changes#note",
    }),
    [db.checklist()[0].identity],
  );
  assert.deepEqual(
    await engine.handle({
      op: "workMatch",
      url: row.url.replace("/p/", "/P/"),
    }),
    [],
  );
  assert.deepEqual(
    await engine.handle({
      op: "workMatch",
      url: "https://other.test/p/-/merge_requests/2",
    }),
    [],
  );
  assert.ok(!("url" in db.checklist()[0]));
  await engine.handle({
    op: "follow",
    key: db.checklist()[0].identity,
    data: { note: "核对", status: "等待他人" },
  });
  assert.equal(db.checklist()[0].follow?.status, "等待他人");
  db.replace(task, [{ ...row, sha: "new" }]);
  assert.equal(db.checklist()[0].follow?.status, undefined);
  assert.equal(db.checklist()[0].follow?.note, "核对");
  db.putBuild({
    id,
    authId,
    user: "alice",
    time: 1,
    job: ["app"],
    status: "失败",
  });
  await engine.handle({
    op: "follow",
    key: "ci:" + id,
    data: { status: "已跟进" },
  });
  assert.equal(
    db.record<{ status: string }>("follow", "ci:" + id)?.status,
    "已跟进",
  );
});
test("0.3 只读检查当前仓库识别分支、变更文件和提交", async () => {
  const row = await inspectRepository(await realpath(process.cwd()));
  assert.ok(!row.error);
  assert.match(row.sha, /^[a-f0-9]{40,64}$/);
  assert.notEqual(row.branch, "未知");
  assert.ok(Array.isArray(row.files));
});
