import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import {
  redact,
  type Workspace,
  type BuildRun,
} from "../packages/protocol/src";
import { Reader, type Transport } from "../apps/engine/src/reader";
import {
  readCi,
  readReview,
  readStory,
  errorsFor,
} from "../apps/engine/src/details";
import { inspectRepository } from "../apps/engine/src/repositories";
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
test("0.3 只读检查当前仓库识别分支、变更文件和提交", async () => {
  const row = await inspectRepository(await realpath(process.cwd()));
  assert.ok(!row.error);
  assert.match(row.sha, /^[a-f0-9]{40,64}$/);
  assert.notEqual(row.branch, "未知");
  assert.ok(Array.isArray(row.files));
});
