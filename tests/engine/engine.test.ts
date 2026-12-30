import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  setImmediate as turn,
  setTimeout as sleep,
} from "node:timers/promises";
import {
  detectEnvironment,
  defaultPolicy,
  defaultChatAppearance,
  next,
  allowed,
  defaults,
  draft,
  endpoint,
  jenkins,
  request,
  backup,
  Problem,
  type Run,
  type Entry,
  type Connection,
  dwsState,
  type DwsAuth,
  type Authentication,
  type Draft,
} from "../../packages/protocol/src";
import { Engine, compare, type Host } from "../../apps/engine/src/engine";
import { Dws } from "../../apps/engine/src/connections/dws";
import { NewerDatabaseError, Store } from "../../apps/engine/src/store";
import {
  Reader,
  original,
  type Context,
  type Progress,
  type Transport,
} from "../../apps/engine/src/connections/reader";

const c: Connection = {
  s: 0,
  id: randomUUID(),
  name: "代码库",
  authId: randomUUID(),
  host: "https://example.test/git",
  uid: "8",
  user: "demo",
  active: true,
  tested: 1,
};
const d: Draft = { ...defaults, name: "审核", conn: c.id };
const row: Entry = {
  s: 0,
  key: "1:1",
  repo: "docs",
  code: "!1",
  title: "标题",
  url: c.host + "/docs/-/merge_requests/1",
  who: "作者",
  status: "开放",
  sha: "1",
  updated: "",
};
const run: Run = {
  id: randomUUID(),
  task: randomUUID(),
  name: "审核",
  time: 20,
  way: "手动",
  scope: "指定我审核",
  version: 1,
  range: 1,
  pages: 1,
  tries: 0,
  result: "成功",
  note: "",
  n: 0,
  s: 0,
};
const bug: Entry = {
  ...row,
  s: 1,
  status: "已解决",
  code: "#1",
  priority: "P1",
};
const mr = {
  project_id: 1,
  iid: 1,
  title: "标题",
  web_url: row.url,
  updated_at: "2026-01-01",
  source_branch: "feature",
  target_branch: "main",
  author: { name: "作者" },
  draft: false,
  sha: "abc",
  state: "opened",
};
/** 固定到周一开始的本地日历，避免依赖实际运行日期。 */
function at(hhmm: string, day = 5) {
  return new Date(2026, 0, day, +hhmm.slice(0, 2), +hhmm.slice(3)).getTime();
}
/** 构建可观察进度的只读会话。 */
function context(progress: Progress[] = [], retry = true): Context {
  return {
    signal: new AbortController().signal,
    deadline: () => retry,
    progress: (p) => progress.push(p),
    way: "手动",
    run: "test",
  };
}
/** 等待当前微任务和执行器清理完成。 */
async function ended(db: Store, id: string) {
  for (let i = 0; i < 20; i++) {
    await turn();
    const r = db.run(id);
    if (r.end) return r;
  }
  throw Error("未结束");
}
/** 用进程内数据库、假时钟、可见通知回执隔离每个测试。 */
function fixture(dws?: Dws) {
  const db = new Store(":memory:"),
    notices: string[] = [],
    links: string[] = [];
  const time = { now: at("08:50") };
  const host: Host = {
    refresh: () => {},
    notify: (id) => {
      notices.push(id);
    },
    open: (url) => {
      links.push(url);
    },
    seal: async () => randomUUID(),
    unlock: async (a) => (a.cipher === "secret-test" ? "fake" : "rotated"),
  };
  const engine = new Engine(db, host, () => time.now, dws);
  db.putAuth({ ...c, id: c.authId, cipher: "secret-test" });
  db.putConn(c);
  const id = engine.save(d);
  return { db, notices, links, engine, time, id };
}
test("默认工作时段、午休、周末与定点时间使用相同计算规则", () => {
  assert.equal(next(d, at("08:59")), at("09:00"));
  assert.equal(next(d, at("09:00")), at("09:10"));
  assert.equal(next(d, at("11:50")), at("13:30"));
  assert.equal(next(d, at("17:50", 9)), at("09:00", 12));
  assert.equal(next({ ...d, freq: 1 }, at("16:00")), at("16:00", 6));
  assert.equal(
    next({ ...d, freq: 2, days: [6] }, at("15:00")),
    at("16:00", 11),
  );
  assert.equal(next({ ...d, freq: 3 }), null);
  assert.equal(allowed(d, at("12:00")), false);
  assert.equal(
    next(
      {
        ...d,
        slots: [
          ["10:00", "12:00"],
          ["09:01", "09:40"],
        ],
      },
      at("09:02"),
    ),
    at("09:11"),
  );
  assert.equal(
    draft.safeParse({
      ...d,
      slots: [
        ["09:00", "12:00"],
        ["11:50", "13:30"],
      ],
    }).success,
    false,
  );
});
test("允许 HTTPS 及私有 IP 的 HTTP，原单须与连接同源且位于安装路径内", () => {
  const httpRoot = "http://192.168.10.20:10001/git";
  for (const url of [
    "https://gitlab.corp.example",
    "https://192.168.10.20:8443/zentao",
    httpRoot,
    "http://10.0.0.1",
    "http://172.16.0.1",
    "http://172.31.255.254",
    "http://127.0.0.1:8080",
    "http://[fd00::1]:8080",
    "http://[::1]",
  ])
    assert.equal(endpoint(url + "/"), url);
  for (const url of [
    "http://example.test",
    "http://192.168.10.20.example.test",
    "http://172.32.0.1",
    "http://203.0.113.20:10001",
    "http://[2001:db8::1]",
    "http://u:p@192.168.10.20:10001",
    httpRoot + "?token=a",
    httpRoot + "#fragment",
    "https://u:p@example.test",
    "https://example.test/?key=a",
    "file:///tmp",
    "https://example.test/#1",
  ])
    assert.throws(() => endpoint(url));
  assert.throws(() =>
    original(c.host, "https://example.test/git2/bug-view-1.html"),
  );
  assert.throws(() =>
    original(c.host, "https://other.test/git/bug-view-1.html"),
  );
  assert.equal(original(c.host, row.url + "?token=x#foo"), row.url);
  const httpLink = httpRoot + "/docs/-/merge_requests/1";
  assert.equal(original(httpRoot, httpLink + "?token=x#foo"), httpLink);
  assert.throws(() => original(httpRoot, httpLink.replace("http:", "https:")));
  assert.throws(() => original(httpRoot, httpLink.replace(":10001", ":10002")));
  assert.throws(() => original(httpRoot, httpLink.replace("/git/", "/git2/")));
  assert.equal(request.safeParse({ op: "shell" }).success, false);
  assert.equal(backup.safeParse({ version: 9 }).success, false);
});
test("首次静默，忽略标题变更与草稿，SHA 与转正合并，移出不猜测原因", () => {
  assert.deepEqual(compare(undefined, [row], run), []);
  assert.deepEqual(
    compare([row], [{ ...row, title: "新标题", updated: "今天" }], run),
    [],
  );
  assert.deepEqual(compare([], [{ ...row, draft: true }], run), []);
  assert.deepEqual(compare([row], [{ ...row, sha: undefined }], run), []);
  assert.equal(
    compare([{ ...row, draft: true }], [{ ...row, sha: "2" }], run)[0].type,
    "转为正式 · 新提交",
  );
  assert.equal(compare([], [row], run)[0].type, "新增审核");
  assert.equal(compare([row], [], run)[0].read, true);
});
test("工作台汇总最近成功清单，去重并排除已处理或归档的事项", () => {
  const { db, engine, id } = fixture();
  const overlap = engine.save({ ...d, name: "另一项 GitLab 检查" });
  const archived = engine.save({ ...d, name: "已归档检查" });
  const zen = { ...c, id: randomUUID(), s: 1 as const, authId: randomUUID() };
  db.putAuth({ ...zen, id: zen.authId, cipher: "secret-test" });
  db.putConn(zen);
  const bugs = engine.save({
    ...defaults,
    s: 1,
    conn: zen.id,
    name: "禅道缺陷",
    status: "全部状态",
  });
  db.putTask({ ...db.task(id), last: 1 });
  db.replace(id, [row]);
  db.putTask({
    ...db.task(overlap),
    last: 2,
    on: false,
    error: "上次检查失败",
  });
  db.replace(overlap, [
    { ...row, title: "最新标题", draft: true, status: "草稿" },
  ]);
  db.putTask({ ...db.task(archived), last: 3, on: false, arch: true });
  db.replace(archived, [{ ...row, key: "1:2" }]);
  db.putTask({ ...db.task(bugs), last: 4 });
  db.replace(bugs, [bug, { ...bug, key: "2", code: "#2", status: "激活" }]);
  const state = db.snapshot();
  assert.deepEqual(
    state.pendingItems.map(({ task, code, status }) => [task, code, status]),
    [
      [bugs, "#2", "激活"],
      [overlap, "!1", "草稿"],
    ],
  );
  assert.equal(state.pendingItems[1].title, "最新标题");
  assert.equal(state.items.length, 0);
  db.replace(id, []);
  db.replace(overlap, []);
  assert.deepEqual(
    db.snapshot().pendingItems.map((x) => x.code),
    ["#2"],
  );
  engine.close();
});
test("禅道状态的重新激活必须有证据，不把新出现的 Bug 推断为新指派", () => {
  const active = { ...bug, status: "激活" };
  assert.equal(compare([], [active], run)[0].type, "新进入列表");
  assert.equal(compare([bug], [active], run)[0].type, "重新激活");
  assert.equal(compare([active], [bug], run)[0].type, "待验证");
  assert.equal(
    compare([active], [{ ...active, priority: "P2", who: "其他人" }], run)[0]
      .type,
    "优先级变化 · 指派变化",
  );
});
test("GitLab 个人范围明确、跨页和跨项目互不覆盖，重叠群组去重", async () => {
  const urls: URL[] = [];
  const transport: Transport = async (raw, opt) => {
    const u = new URL(raw);
    urls.push(u);
    assert.equal(opt.method, "GET");
    assert.equal(opt.redirect, "manual");
    assert.equal(new Headers(opt.headers).get("private-token"), "test");
    if (u.pathname.endsWith("/user"))
      return Response.json({ id: 8, username: "demo" });
    const first = u.searchParams.get("page") === "1";
    return Response.json([{ ...mr, project_id: first ? 1 : 2 }], {
      headers: { "x-next-page": first ? "2" : "", "x-total": "2" },
    });
  };
  for (const [k, v] of [
    [0, "reviewer_id"],
    [1, "assignee_id"],
  ] as const) {
    const entries = await new Reader(c, "test", context(), transport).collect(
      { ...d, scope: k },
      c,
    );
    assert.deepEqual(
      entries.map((r) => r.key),
      ["1:1", "2:1"],
    );
    const u = urls.at(-1)!;
    assert.equal(u.searchParams.get(v), "8");
    assert.equal(u.searchParams.get("scope"), "all");
    assert.equal(u.searchParams.get("state"), "opened");
  }
  for (const scope of [2, 3]) {
    const entries = await new Reader(c, "test", context(), transport).collect(
      { ...d, scope, target: "team, team/docs" },
      c,
    );
    assert.equal(entries.length, 2);
    assert.ok(
      urls
        .at(-1)
        ?.pathname.includes(
          (scope === 2 ? "/projects/" : "/groups/") + "team%2Fdocs/",
        ),
    );
  }
});
test("GitLab 多选分别验证目标，兼容单选任务和配置往返，只有范围变化重建基准", () => {
  const { engine, db, id } = fixture();
  const review = { kind: 0, target: "" };
  const project = { kind: 2, target: "team/web, 42" };
  const group = { kind: 3, target: "team" };
  const multi = { ...d, scope: [review, project, group] };
  for (const data of [
    { ...d, scope: [] },
    { ...d, scope: [review, review] },
    { ...d, scope: [review, { kind: 2, target: "" }] },
    { ...d, scope: [project, { kind: 3, target: "team/../admin" }] },
    { ...multi, target: "unused" },
    { ...multi, s: 1 },
  ]) {
    for (const op of ["preview", "save"])
      assert.equal(request.safeParse({ op, data }).success, false);
    assert.equal(
      backup.safeParse({ ...engine.export(), tasks: [data] }).success,
      false,
    );
  }
  db.replace(id, [row]);
  engine.save({ ...d, notify: false }, id);
  assert.deepEqual(db.list(id), [row]);
  engine.save(multi, id);
  assert.equal(db.task(id).range, 2);
  assert.equal(db.list(id), undefined);
  db.replace(id, [row]);
  engine.save(
    {
      ...d,
      scope: [group, review, { kind: 2, target: "42，team/web,42" }],
    },
    id,
  );
  assert.deepEqual(db.list(id), [row]);
  const file = engine.export();
  const copy = { ...file.tasks[0], name: "导入多选" };
  engine.import({ ...file, tasks: [copy] }, true);
  const imported = db.tasks().find((t) => t.name === copy.name)!;
  assert.deepEqual(imported.scope, db.task(id).scope);
  assert.equal(imported.on, false);
  engine.save(
    { ...multi, scope: [review, project, { kind: 3, target: "other" }] },
    id,
  );
  assert.equal(db.task(id).range, 3);
  assert.equal(db.list(id), undefined);
  engine.close();
});
test("GitLab 多选独立分页取并集，跨范围只提醒一次，末项失败保留完整快照", async () => {
  const { db, engine, id, time, notices } = fixture();
  const paths: string[] = [];
  let first = true,
    fail = false;
  const transport: Transport = async (raw) => {
    const u = new URL(raw);
    const path = u.pathname.slice("/git/api/v4".length);
    const reviewer = u.searchParams.get("reviewer_id");
    const assignee = u.searchParams.get("assignee_id");
    assert.ok(!reviewer || !assignee);
    paths.push(
      reviewer ? "审核" + reviewer : assignee ? "指派" + assignee : path,
    );
    if (path === "/user") return Response.json({ id: 8, username: "demo" });
    if (first) return Response.json([]);
    const group = path.startsWith("/groups/");
    const second = u.searchParams.get("page") === "2";
    if (fail && group && second) return new Response(null, { status: 403 });
    // 审核和指派重叠，群组第一页也命中同一 MR，第二页另有一个项目。
    const project_id = second ? 4 : reviewer || group ? 1 : assignee ? 2 : 3;
    const rows = assignee
      ? [mr, { ...mr, project_id }]
      : [{ ...mr, project_id }];
    return Response.json(rows, {
      headers: { "x-next-page": group && !second ? "2" : "" },
    });
  };
  engine.register("gitlab", async (t, conn, key, ctx) =>
    new Reader(conn, key, ctx, transport).collect(t, conn),
  );
  engine.save(
    {
      ...d,
      scope: [
        { kind: 3, target: "team" },
        { kind: 0, target: "" },
        { kind: 2, target: "team/web，team/web" },
        { kind: 1, target: "" },
      ],
    },
    id,
  );
  await ended(db, engine.trigger(id));
  assert.deepEqual(db.list(id), []);
  first = false;
  paths.length = 0;
  time.now = at("09:00");
  engine.tick();
  const result = await ended(
    db,
    db.snapshot().logs.find((r) => r.way === "定时")!.id,
  );
  assert.equal(
    result.scope,
    "指定我审核、指派给我、项目 · team/web，team/web、群组 · team",
  );
  assert.deepEqual(paths, [
    "/user",
    "审核8",
    "指派8",
    "/projects/team%2Fweb/merge_requests",
    "/groups/team/merge_requests",
    "/groups/team/merge_requests",
  ]);
  assert.equal(result.pages, 5);
  assert.equal(result.n, 4);
  assert.deepEqual(notices, [result.id]);
  const before = db.list(id)!;
  assert.deepEqual(
    before.map((x) => x.key),
    ["1:1", "2:1", "3:1", "4:1"],
  );
  const changes = db.snapshot().items;
  assert.equal(changes.find((x) => x.key === "1:1")?.type, "新增审核");
  assert.equal(changes.filter((x) => x.type === "新增关注").length, 3);
  fail = true;
  const failed = await ended(db, engine.trigger(id));
  assert.equal(failed.result, "失败");
  assert.match(failed.note, /群组 · team · 查询权限不足/);
  assert.deepEqual(db.list(id), before);
  assert.deepEqual(db.snapshot().items, changes);
  engine.close();
});
test("GitLab 原单使用已验证的入口，保留安装路径和合并请求编号校验", async () => {
  const git = { ...c, host: "http://192.168.10.20:10001/git" };
  const path = "/git/team/docs/-/merge_requests/1";
  const read = (web_url: string) =>
    new Reader(git, "test", context(), async (raw) => {
      const u = new URL(raw);
      assert.equal(u.origin, "http://192.168.10.20:10001");
      return u.pathname.endsWith("/user")
        ? Response.json({ id: 8, username: "demo" })
        : Response.json([{ ...mr, web_url }]);
    }).collect(d, git);
  const [entry] = await read(
    `https://gitlab.corp.example${path}?view=all#note`,
  );
  assert.equal(entry.url, "http://192.168.10.20:10001" + path);
  assert.equal(entry.repo, "team/docs");
  await assert.rejects(
    read("https://gitlab.corp.example" + path.replace("/git/", "/other/")),
    /原单地址不受信任/,
  );
  await assert.rejects(
    read("https://gitlab.corp.example" + path.replace(/1$/, "2")),
    /原单编号不匹配/,
  );
  await assert.rejects(
    read("https://u:p@gitlab.corp.example" + path),
    /原单地址不受信任/,
  );
});
test("禅道逐页校验总数、指派、需求和优先级，忽略关闭和已删除项", async () => {
  const zen = { ...c, s: 1 as const };
  const records = [
    { id: 1, status: "active", assignedTo: { account: "demo" }, pri: 1 },
    { id: 2, status: { code: "resolved" }, assignedTo: "demo", pri: 2 },
    { id: 3, status: "active", assignedTo: "other", pri: 2 },
    { id: 4, status: "closed", assignedTo: "demo", pri: 2 },
    { id: 5, status: "active", assignedTo: "demo", pri: 2, deleted: "1" },
  ];
  let partial = false;
  const transport: Transport = async (raw, opt) => {
    assert.equal(new Headers(opt.headers).get("Token"), "test");
    const u = new URL(raw),
      page = Number(u.searchParams.get("page"));
    if (u.pathname.endsWith("/user"))
      return Response.json({ profile: { id: "8", account: "demo" } });
    if (u.pathname.endsWith("/products"))
      return Response.json({
        products: [{ id: 1, name: "示例" }],
        total: 1,
        page,
        limit: 1,
      });
    return Response.json({
      page,
      total: records.length,
      limit: 1,
      bugs:
        partial && page === 2
          ? []
          : [{ ...records[page - 1], title: "示例缺陷", story: { id: 42 } }],
    });
  };
  const read = (input: Partial<Draft>) =>
    new Reader(zen, "test", context(), transport).collect(
      { ...d, s: 1, ...input },
      zen,
    );
  assert.deepEqual(
    (await read({})).map((b) => b.status),
    ["激活", "已解决"],
  );
  assert.deepEqual(
    (await read({ scope: 1, target: "42", priority: "P2" })).map((b) => b.key),
    ["2", "3"],
  );
  partial = true;
  await assert.rejects(read({}), /不完整/);
});
test("错误不泄漏响应，不重试身份、权限、跳转、证书、字段不兼容和不完整分页", async () => {
  for (const [response, reason] of [
    [401, /认证/],
    [403, /权限/],
    [302, /重定向/],
    [404, /不存在/],
    [200, /有效 JSON/],
  ] as const) {
    let attempts = 0;
    await assert.rejects(
      new Reader(c, "test", context(), async () => {
        attempts++;
        return new Response("server-secret", { status: response });
      }).account(true),
      reason,
    );
    assert.equal(attempts, 1);
  }
  await assert.rejects(
    new Reader(c, "test", context(), async () => {
      throw Error("secret", { cause: { code: "CERT_HAS_EXPIRED" } });
    }).account(true),
    /证书/,
  );
  await assert.rejects(
    new Reader(c, "test", context(), async () => Response.json([])).account(
      true,
    ),
    /不兼容/,
  );
  await assert.rejects(
    new Reader(c, "test", context(), async (url) =>
      url.includes("/user?")
        ? Response.json({ id: 8, username: "demo" })
        : Response.json([mr], { headers: { "x-total": "2" } }),
    ).collect(d, c),
    /数量变化/,
  );
});
test("限流、超时和服务端故障遵循 5s、15s 退避和截止条件", async () => {
  for (const status of [503, 429, 0]) {
    const delays: number[] = [],
      p: Progress[] = [];
    const transport: Transport = async (_, opt) => {
      if (!status) {
        await sleep(40, undefined, { signal: opt.signal! });
        throw Error();
      }
      return new Response(null, {
        status,
        headers: { "Retry-After": status === 429 ? "9" : "0" },
      });
    };
    const wait = (async (ms: number) => {
      delays.push(ms);
    }) as unknown as typeof sleep;
    await assert.rejects(
      new Reader(c, "test", context(p), transport, wait, 4).account(true),
      status === 0 ? /超时/ : status === 429 ? /限流/ : /503/,
    );
    assert.equal(p.at(-1)?.tries, 2);
    assert.deepEqual(delays, [status === 429 ? 9000 : 5000, 15000]);
    await assert.rejects(
      new Reader(c, "test", context([], false), transport, wait, 4).account(
        true,
      ),
    );
    assert.equal(delays.length, 2);
  }
});
test("补查合并、暂停不累计、午休延后、手动不移动计划，定时与手动共享一次执行", async () => {
  const { db, engine, time, id } = fixture();
  engine.register("gitlab", async () => [row]);
  time.now = at("10:25");
  engine.tick();
  engine.tick();
  const first = engine.trigger(id);
  assert.equal((await ended(db, first)).way, "补查");
  assert.equal(db.snapshot().logs.length, 1);
  assert.equal(db.task(id).due, at("10:30"));
  await ended(db, engine.trigger(id));
  assert.equal(db.task(id).due, at("10:30"));
  time.now = at("12:25");
  engine.tick();
  assert.equal(db.snapshot().logs.length, 2);
  assert.equal(db.task(id).due, at("13:30"));
  await engine.handle({ op: "pref", data: { pause: true } });
  time.now = at("14:31");
  engine.tick();
  await engine.handle({ op: "pref", data: { pause: false } });
  assert.equal(db.task(id).due, at("14:40"));
  assert.equal(db.snapshot().logs.length, 2);
  time.now = at("14:40");
  engine.tick();
  assert.equal((await ended(db, engine.trigger(id))).way, "定时");
  engine.close();
});
test("最多三路并行，队列复核，Cron、事件和 AI 替身复用调度与错误处理", async () => {
  const { db, engine, id } = fixture();
  const ids = [
    id,
    ...[2, 3, 4, 5].map((n) => engine.save({ ...d, name: "任务" + n })),
  ];
  let release!: () => void,
    concurrent = 0,
    peak = 0;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  engine.register("future", async (_t, _c, _key, ctx) => {
    concurrent++;
    peak = Math.max(concurrent, peak);
    ctx.progress({ pages: 3, tries: 0, scope: "测试阶段" });
    await gate;
    concurrent--;
    if (ctx.way === "AI") throw new Problem("演示失败");
    return [row];
  });
  const jobs = ids.map((i, j) =>
    engine.trigger(
      i,
      (["事件", "Cron", "AI"] as const)[j % 3],
      undefined,
      "future",
    ),
  );
  assert.equal(engine.trigger(ids[3]), jobs[3]);
  await turn();
  assert.equal(db.run(jobs[0]).pages, 3);
  assert.equal(db.run(jobs[3]).result, "排队中");
  const sample=engine.work();
  assert.deepEqual(sample.map(r=>r.id),jobs);
  assert.deepEqual(sample.map(r=>r.target),ids);
  assert.deepEqual(sample.map(r=>r.stage),["执行中","执行中","执行中","排队中","排队中"]);
  assert.ok(!JSON.stringify(sample).includes("测试阶段"));
  await engine.handle({ op: "archive", id: ids[4], value: true });
  release();
  const done = await Promise.all(jobs.map((i) => ended(db, i)));
  assert.deepEqual(
    done.map((r) => r.result),
    ["成功", "成功", "失败", "成功", "已跳过"],
  );
  assert.equal(done[2].note, "测试阶段 · 演示失败");
  assert.equal(peak, 3);
  assert.equal(db.snapshot().logs.length, 5);
  engine.close();
});
test("按任务隔离基准，失败保留数据，去重通知、回执、标记已读和关联重试互相独立", async () => {
  const { db, engine, notices, links, id } = fixture();
  const other = engine.save({
    ...d,
    name: "组检查",
    scope: 3,
    target: "team",
    notify: false,
  });
  let rows = [row],
    fail = false;
  engine.register("gitlab", async () => {
    if (fail) throw new Problem("认证失败");
    return rows;
  });
  const start = (key = id) => ended(db, engine.trigger(key));
  await start();
  await start(other);
  await start();
  assert.equal(notices.length, 0);
  engine.save({ ...d, gap: 5 }, id);
  assert.equal(db.task(id).range, 1);
  rows = [{ ...row, sha: "2" }];
  const change = await start();
  assert.equal(notices.length, 1);
  engine.receipt(change.id, false);
  await engine.handle({ op: "retryNotice", id: change.id });
  assert.deepEqual(notices, [change.id, change.id]);
  assert.equal(db.snapshot().logs.length, 4);
  engine.receipt(change.id, true);
  const x = db.snapshot().items[0];
  await engine.handle({ op: "open", id: x.id, change: true, key: x.key });
  assert.deepEqual(links, [row.url]);
  await engine.handle({ op: "read", id: x.id, value: true });
  assert.equal(db.change(x.id).read, true);
  await engine.handle({ op: "read", value: false });
  assert.equal(db.change(x.id).read, false);
  assert.equal(db.list(other)?.[0].sha, "1");
  assert.equal((await start(other)).delivery, "静音");
  fail = true;
  const error = await start();
  await start();
  assert.equal(notices.length, 3);
  assert.equal(db.task(id).count, 1);
  assert.equal(db.list(id)?.[0].sha, "2");
  fail = false;
  rows = [];
  const retry = await ended(db, engine.trigger(id, "重试", error.id));
  assert.equal(retry.retry, error.id);
  assert.equal(db.task(id).error, undefined);
  assert.equal(db.task(id).count, 0);
  engine.save({ ...d, scope: 1 }, id);
  assert.equal(db.list(id), undefined);
  assert.equal(db.task(id).range, 2);
  assert.equal(db.task(other).range, 1);
  engine.close();
});
test("执行中更改查询条件不能污染新快照，删除连接停用全部关联任务", async () => {
  const { db, engine, id } = fixture();
  engine.register("gitlab", async () => [row]);
  const original = engine.trigger(id);
  engine.save({ ...d, scope: 1 }, id);
  assert.equal((await ended(db, original)).result, "已中断");
  assert.equal(db.list(id), undefined);
  await engine.handle({ op: "remove", id: c.id });
  assert.equal(db.task(id).on, false);
  assert.equal(db.task(id).conn, "");
  assert.throws(() => engine.trigger(id), /绑定/);
  engine.close();
});
test("备份不含密钥、账号与业务记录，导入冲突不覆盖，未绑定时不调度", async () => {
  const { db, engine, id } = fixture();
  engine.register("gitlab", async () => [row]);
  await ended(db, engine.trigger(id));
  const file = engine.export();
  assert.ok(
    !/cipher|secret-test|demo|标题|due|sha"/.test(JSON.stringify(file)),
  );
  assert.equal(engine.import(file, true).skip, 1);
  assert.equal(db.tasks().length, 1);
  assert.equal(db.task(id).on, true);
  const copy = engine.import(
    { ...file, tasks: [{ ...d, name: "新任务" }] },
    true,
  );
  assert.equal(copy.names.length, 1);
  const t = db.tasks().find((t) => t.name === "新任务")!;
  assert.equal(t.on, false);
  assert.equal(t.due, null);
  assert.throws(() => engine.trigger(t.id), /绑定/);
  engine.close();
});
test("对话外观校验本机字体与排版范围，保存和恢复不影响其他偏好", async (t) => {
  const { db, engine } = fixture();
  t.after(() => engine.close());
  await engine.handle({ op: "pref", data: { mode: 2, alerts: false } });
  const before = db.settings();
  assert.equal(before.chatAppearance, undefined);
  const custom = {
    ...defaultChatAppearance,
    font: { local: "思源黑体 CN" },
    size: 21,
    lineHeight: 1.95,
    inputSize: 18,
    inputLineHeight: 1.45,
    codeSize: 16,
  };
  for (const invalid of [
    { font: "unknown" }, { font: { local: " " } },
    { font: { local: "url(https://example.invalid)" } },
    { font: { local: 'A";color:red' } }, { font: { local: "a".repeat(81) } },
    { size: 25 }, { inputSize: 11 }, { codeSize: 13.5 }, { lineHeight: 1.01 },
    { inputLineHeight: 1.333 }, { spacing: "huge" }, { extra: true },
  ]) {
    assert.equal(request.safeParse({
      op: "pref", data: { chatAppearance: { ...custom, ...invalid } },
    }).success, false);
  }
  for (const value of [custom, defaultChatAppearance]) {
    const command = request.parse({ op: "pref", data: { chatAppearance: value } });
    await engine.handle(command);
    assert.deepEqual(db.settings(), { ...before, chatAppearance: value });
    assert.ok(!JSON.stringify(engine.export()).includes("chatAppearance"));
  }
});
test("跨重启保留认证、DWS 引用、连接、任务和偏好，重复打开不重建基准", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-profile-"));
  const path = join(dir, "hub.sqlite");
  try {
    const db = new Store(path);
    db.putAuth({ ...c, id: c.authId, cipher: "fake" });
    db.putDwsAuth({
      id: randomUUID(),
      name: "本机钉钉",
      profile: "org:account",
      org: "组织",
      user: "账号",
      authenticated: true,
      refreshable: true,
      expires: 100,
      refreshUntil: 200,
      tested: 1,
    });
    db.putConn(c);
    db.putTask({
      ...d,
      id: run.task,
      range: 1,
      arch: false,
      version: 1,
      due: at("09:00"),
    });
    db.setPrefs({ ...db.settings(), mode: 2, alerts: false });
    db.putRun(run);
    db.replace(run.task, [row]);
    const before = db.snapshot();
    db.close();
    const reopened = new Store(path);
    try {
      assert.deepEqual(reopened.snapshot(), before);
      assert.equal(reopened.conn(c.id).active, true);
      assert.deepEqual(reopened.list(run.task), [row]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("高版本配置库拒绝降级，保留原数据和日志模式", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-newer-"));
  const path = join(dir, "hub.sqlite");
  try {
    const newer = new DatabaseSync(path);
    newer.exec(`PRAGMA journal_mode=DELETE; PRAGMA user_version=999;
      CREATE TABLE tasks(id TEXT PRIMARY KEY);
      INSERT INTO tasks VALUES('saved');`);
    newer.close();
    assert.throws(() => new Store(path), NewerDatabaseError);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        check.prepare("PRAGMA user_version").get()?.user_version,
        999,
      );
      assert.equal(
        check.prepare("PRAGMA journal_mode").get()?.journal_mode,
        "delete",
      );
      assert.equal(check.prepare("SELECT id FROM tasks").get()?.id, "saved");
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("跨重启恢复中断，事务异常不覆盖旧快照，数据库正常关闭", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-store-")),
    path = join(dir, "t.sqlite");
  try {
    const db = new Store(path);
    db.putTask({
      ...d,
      id: run.task,
      range: 1,
      arch: false,
      version: 1,
      due: null,
    });
    db.putRun({ ...run, result: "执行中" });
    db.replace(run.task, [row]);
    assert.throws(() =>
      db.tx(() => {
        db.replace(run.task, []);
        throw Error();
      }),
    );
    db.close();
    const restore = new Store(path);
    assert.equal(restore.run(run.id).result, "已中断");
    assert.deepEqual(restore.interrupted,[{kind:"监控",id:run.id,target:run.task,stage:"已中断",since:run.time}]);
    assert.deepEqual(restore.list(run.task), [row]);
    restore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 对迁移文件做一次真实的预览与提交，避免重复导入测试掩盖首次迁移的遗漏。
test("仅有连接的配置也能迁移，不携带验证身份和密文", async () => {
  const { db, engine } = fixture();
  const unused = {
    ...c,
    id: randomUUID(),
    s: 1 as const,
    name: "独立的禅道连接",
    host: "https://issues.example.test",
  };
  const file = backup.parse({
    version: 1,
    connections: [unused],
    tasks: [],
    alerts: false,
  });
  const before = db.snapshot();
  const preview = await engine.handle({
    op: "import",
    data: file,
    commit: false,
  });
  assert.deepEqual(db.snapshot(), before);
  const result = await engine.handle({
    op: "import",
    data: file,
    commit: true,
  });
  assert.deepEqual(preview, result);
  const saved = db.connections().find((v) => v.name === unused.name);
  assert.ok(saved);
  assert.notEqual(saved.id, unused.id);
  assert.equal(saved.authId, "");
  assert.ok(!("cipher" in saved));
  assert.deepEqual(db.auths(), before.auths);
  assert.equal(saved.active, false);
  assert.equal(saved.user, "");
  assert.equal(db.settings().alerts, before.prefs.alerts);
  await engine.handle({ op: "import", data: file, commit: true });
  assert.equal(db.connections().length, 2);
  engine.close();
});
test("共享连接只迁移一份，同名冲突不能沿用本机原有身份", () => {
  const { db, engine } = fixture();
  const shared = { ...c, id: randomUUID(), name: "新连接" };
  const file = backup.parse({
    version: 1,
    alerts: true,
    connections: [shared, c],
    tasks: [
      { ...d, name: "关注 A", conn: shared.id },
      { ...d, name: "关注 B", conn: shared.id },
      { ...d, name: "待重绑的任务" },
    ],
  });
  engine.import(file, true);
  const tasks = db.tasks();
  const a = tasks.find((t) => t.name === "关注 A")!,
    b = tasks.find((t) => t.name === "关注 B")!,
    other = tasks.find((t) => t.name === "待重绑的任务")!;
  assert.equal(a.conn, b.conn);
  assert.notEqual(a.conn, shared.id);
  assert.equal(db.conn(a.conn).active, false);
  assert.equal(db.connections().length, 2);
  assert.equal(other.conn, "");
  for (const t of [a, b, other]) {
    assert.equal(t.on, false);
    assert.equal(t.due, null);
    assert.throws(() => engine.trigger(t.id), /绑定/);
  }
  engine.close();
});
test("连接编号重复、引用缺失或服务错配的备份必须整份拒绝", async () => {
  const { db, engine } = fixture();
  const before = db.snapshot();
  const base = engine.export();
  for (const connections of [
    [...base.connections, ...base.connections],
    [],
    [{ ...base.connections[0], s: 1 as const }],
  ]) {
    const data = { ...base, connections, tasks: [{ ...d, name: "测试关联" }] };
    await assert.rejects(engine.handle({ op: "import", data, commit: true }));
    assert.deepEqual(db.snapshot(), before);
  }
  engine.close();
});
test("退避期间跨过计划或暂停时不能再重试，也不虚增实际重试次数", async () => {
  let open = true,
    calls = 0;
  const changes: Progress[] = [];
  const ctx = { ...context(changes), deadline: () => open };
  const transport: Transport = async () => {
    calls++;
    return new Response(null, { status: 503 });
  };
  const wait = (async () => {
    open = false;
  }) as unknown as typeof sleep;
  await assert.rejects(
    new Reader(c, "test", ctx, transport, wait).account(false),
    /503/,
  );
  assert.equal(calls, 1);
  assert.equal(changes.at(-1)?.tries ?? 0, 0);
});
test("错过下一计划后即使调度器已更新下次执行时间，旧运行也不能继续重试", async () => {
  const { engine, db, time, id } = fixture();
  let deadline: Context["deadline"] | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  engine.register("gitlab", async (_task, _conn, _key, ctx) => {
    deadline = ctx.deadline;
    await gate;
    return [row];
  });
  time.now = at("09:00");
  engine.tick();
  await turn();
  const current = db.snapshot().logs[0];
  assert.equal(deadline?.(at("09:05")), true);
  time.now = at("09:12");
  engine.tick();
  assert.equal(db.task(id).due, at("09:20"));
  const allowedAgain = deadline?.(time.now);
  release();
  await ended(db, current.id);
  assert.equal(allowedAgain, false);
  assert.equal(db.snapshot().logs.length, 1);
  engine.close();
});

test("迁移 v1 前备份，逐条保留加密认证、原连接与任务基准，重启不重复迁移", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-auth-"));
  const path = join(dir, "legacy.sqlite");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE connections(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE snapshots(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      PRAGMA user_version=1;`);
    const insert = legacy.prepare("INSERT INTO connections VALUES(?,?)");
    const { authId: _, ...original } = c;
    const shared = randomUUID(),
      unbound = randomUUID();
    insert.run(c.id, JSON.stringify({ ...original, cipher: "secret-test" }));
    insert.run(
      shared,
      JSON.stringify({
        ...original,
        id: shared,
        name: "同账号的另一令牌",
        cipher: "other-test",
      }),
    );
    insert.run(
      unbound,
      JSON.stringify({
        ...original,
        id: unbound,
        name: "待绑定",
        active: false,
        user: "",
        uid: "",
        tested: 0,
        cipher: "",
      }),
    );
    const task = {
      ...d,
      id: run.task,
      range: 3,
      version: 5,
      arch: false,
      due: null,
    };
    legacy
      .prepare("INSERT INTO tasks VALUES(?,?)")
      .run(task.id, JSON.stringify(task));
    legacy
      .prepare("INSERT INTO snapshots VALUES(?,?)")
      .run(task.id, JSON.stringify([row]));
    legacy.close();

    const db = new Store(path);
    const a = db.conn(c.id),
      b = db.conn(shared);
    assert.notEqual(a.authId, b.authId);
    assert.equal(db.auths().length, 2);
    assert.ok(db.auth(a.authId).cipher === "secret-test");
    assert.ok(db.auth(b.authId).cipher === "other-test");
    assert.deepEqual(a, { ...original, authId: a.authId });
    assert.equal(db.conn(unbound).authId, "");
    assert.equal(db.conn(unbound).active, false);
    assert.deepEqual(db.task(task.id), task);
    assert.deepEqual(db.list(task.id), [row]);
    assert.equal(db.snapshot().pendingItems.length, 1);
    assert.ok(
      !/cipher|secret-test|other-test/.test(JSON.stringify(db.snapshot())),
    );
    db.close();
    const raw = new DatabaseSync(path, { readOnly: true });
    assert.equal(raw.prepare("PRAGMA user_version").get()?.user_version, 3);
    assert.equal(
      raw
        .prepare(
          "SELECT count(*) AS n FROM connections WHERE json_type(data,'$.cipher') IS NOT NULL OR json_type(data,'$.user') IS NOT NULL",
        )
        .get()?.n,
      0,
    );
    raw.close();
    const reopened = new Store(path);
    assert.deepEqual(reopened.conn(c.id), a);
    assert.equal(reopened.auths().length, 2);
    reopened.close();
    const backups = readdirSync(dir).filter((name) =>
      name.includes(".backup-"),
    );
    assert.equal(backups.length, 1);
    const prior = new DatabaseSync(join(dir, backups[0]), { readOnly: true });
    assert.equal(prior.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.equal(
      prior
        .prepare(
          "SELECT count(*) AS n FROM connections WHERE json_type(data,'$.cipher') IS NOT NULL",
        )
        .get()?.n,
      3,
    );
    prior.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("共享认证只可被同类连接显式引用，切换身份隔离基准，最后一个引用解除后才可删除", async () => {
  const { db, engine, id } = fixture();
  const data = { name: "共享连接", authId: c.authId, s: c.s };
  assert.ok(
    !request.safeParse({ op: "connect", data: { ...data, token: "invalid" } })
      .success,
  );
  assert.ok(
    !request.safeParse({
      op: "connect",
      data: { ...data, host: "https://other.test" },
    }).success,
  );
  await assert.rejects(
    engine.handle({ op: "connect", data: { ...data, s: 1 } }),
    /同类/,
  );
  await assert.rejects(
    engine.handle({ op: "connect", data: { ...data, authId: randomUUID() } }),
    /不存在/,
  );
  const linked = (await engine.handle({ op: "connect", data })) as Connection;
  const other = engine.save({ ...d, name: "另一连接的任务", conn: linked.id });
  db.replace(id, [row]);
  db.replace(other, [row]);
  const otherAuth = randomUUID();
  db.putAuth({
    ...c,
    id: otherAuth,
    name: "其他账号",
    uid: "9",
    user: "other",
    cipher: "other-test",
  });
  await engine.handle({
    op: "connect",
    data: { ...data, id: linked.id, authId: otherAuth },
  });
  assert.equal(db.conn(linked.id).user, "other");
  assert.equal(db.task(other).range, 2);
  assert.equal(db.list(other), undefined);
  assert.deepEqual(db.list(id), [row]);
  await assert.rejects(
    engine.handle({ op: "removeAuth", id: c.authId }),
    /仍被引用/,
  );
  await engine.handle({ op: "remove", id: c.id });
  assert.equal(db.auths().length, 2);
  await engine.handle({ op: "removeAuth", id: c.authId });
  assert.equal(db.auths().length, 1);
  assert.equal(db.conn(linked.id).active, true);
  assert.ok(
    !/authId|auths|cipher|other-test/.test(JSON.stringify(engine.export())),
  );
  engine.close();
});

test("共享认证更新覆盖所有引用，同账号保留基准，换账号中断在途结果，验证失败保留原认证", async (t) => {
  const { db, engine, id } = fixture();
  const linked = (await engine.handle({
    op: "connect",
    data: { name: "共享连接", s: c.s, authId: c.authId },
  })) as Connection;
  const other = engine.save({ ...d, name: "另一连接的任务", conn: linked.id });
  db.replace(id, [row]);
  db.replace(other, [row]);
  // 替换本测试的只读远程服务，按阶段切换真实返回的账号和授权结果。
  let account = 8,
    fail = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (fail) return new Response(null, { status: 401 });
    return Response.json(
      url.includes("/user?")
        ? { id: account, username: account === 8 ? "demo" : "other" }
        : [],
    );
  });
  const data = {
    name: "共享认证",
    id: c.authId,
    s: c.s,
    host: c.host,
    token: "test-value",
  };
  const before = db.snapshot();
  const proof = (await engine.handle({
    op: "authenticate",
    data,
    save: false,
  })) as Authentication;
  assert.equal(proof.user, "demo");
  assert.ok(!("token" in proof || "cipher" in proof));
  assert.deepEqual(db.snapshot(), before);
  await engine.handle({ op: "authenticate", data, save: true });
  assert.equal(await engine.handle({ op: "testAuth", id: c.authId }), "demo");
  for (const task of [id, other]) {
    assert.deepEqual(db.list(task), [row]);
    assert.equal(db.task(task).range, 1);
  }
  assert.ok(!/test-value|cipher/.test(JSON.stringify(db.snapshot())));
  const seen: string[] = [];
  engine.register("gitlab", async (_task, _connection, key) => {
    seen.push(key);
    return [row];
  });
  await ended(db, engine.trigger(id));
  await ended(db, engine.trigger(other));
  assert.deepEqual(seen, ["rotated", "rotated"]);
  const verified = db.snapshot();
  fail = true;
  await assert.rejects(
    engine.handle({ op: "authenticate", data, save: true }),
    /认证失败/,
  );
  assert.deepEqual(db.snapshot(), verified);
  fail = false;
  account = 9;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  engine.register("gitlab", async () => {
    await gate;
    return [row];
  });
  const pending = engine.trigger(other);
  await turn();
  await engine.handle({ op: "authenticate", data, save: true });
  release();
  assert.equal((await ended(db, pending)).result, "已中断");
  for (const task of [id, other]) {
    assert.equal(db.list(task), undefined);
    assert.equal(db.task(task).range, 2);
    assert.equal(db.conn(db.task(task).conn).user, "other");
  }
  engine.close();
});

test("DWS 绑定只读，检查时为指定账号续期并核验身份，引用不随配置导出", async () => {
  const calls: string[][] = [];
  const profile = "org1:worker1";
  const account = {
    corpId: "org1",
    userId: "worker1",
    corpName: "组织",
    userName: "测试",
  };
  const current = {
    success: true,
    authenticated: true,
    refresh_token_valid: true,
    corp_id: "org1",
    user_id: "worker1",
    corp_name: "组织",
    user_name: "测试",
    expires_at: new Date(at("08:00")).toISOString(),
    refresh_expires_at: new Date(at("11:00")).toISOString(),
    extra: "must-not-leak",
  };
  const { engine, db, time } = fixture(
    new Dws(async (args) => {
      calls.push(args);
      return args[0] === "profile"
        ? {
            success: true,
            profiles: [{ ...account, clientId: "must-not-leak" }],
          }
        : current;
    }),
  );
  const backupBefore = engine.export();
  assert.deepEqual(await engine.handle({ op: "dwsAccounts" }), [
    { profile, org: "组织", user: "测试" },
  ]);
  const bind = { op: "bindDws", profile, name: "本机钉钉" } as const;
  const a = (await engine.handle(bind)) as DwsAuth;
  assert.equal(dwsState(a, time.now), "待续期");
  assert.equal(dwsState(a, at("11:01")), "需重新登录");
  assert.deepEqual(db.snapshot().dwsAuths, [a]);
  assert.ok(!JSON.stringify(db.snapshot()).includes("must-not-leak"));
  assert.deepEqual(engine.export(), backupBefore);
  await assert.rejects(engine.handle(bind), /已添加/);
  await assert.rejects(
    engine.handle({
      op: "connect",
      data: { s: 0, authId: a.id, name: "误绑定" },
    }),
    /不存在/,
  );
  current.expires_at = new Date(at("10:30")).toISOString();
  const checked = (await engine.handle({ op: "testDws", id: a.id })) as DwsAuth;
  assert.equal(dwsState(checked, time.now), "已认证");
  assert.equal(dwsState(db.dwsAuth(a.id), at("10:31")), "待续期");
  current.corp_id = "org2";
  await assert.rejects(engine.handle({ op: "testDws", id: a.id }), /不符/);
  assert.deepEqual(db.dwsAuth(a.id), checked);
  await engine.handle({ op: "removeAuth", id: a.id });
  assert.equal(db.dwsAuths().length, 0);
  assert.equal(db.conn(c.id).active, true);
  assert.deepEqual(calls[0], ["profile", "list"]);
  const bindArgs = ["auth", "status", "--readonly", "--profile", profile];
  const checkArgs = ["auth", "status", "--profile", profile];
  assert.deepEqual(calls.slice(1), [bindArgs, bindArgs, checkArgs, checkArgs]);
  engine.close();
});

test("DWS 续期后仍过期或未登录时提示重新登录，成功重试清除失败状态", async () => {
  const valid = {
    success: true,
    authenticated: true,
    refresh_token_valid: true,
    corp_id: "org",
    user_id: "user",
    corp_name: "示例组织",
    user_name: "测试",
    expires_at: new Date(at("10:30")).toISOString(),
    refresh_expires_at: new Date(at("11:00")).toISOString(),
  };
  let status: unknown = valid;
  const { engine, db, time } = fixture(new Dws(async () => status));
  const auth = (await engine.handle({
    op: "bindDws",
    profile: "org:user",
    name: "测试账号",
  })) as DwsAuth;
  const check = { op: "testDws", id: auth.id } as const;
  status = { ...valid, expires_at: new Date(time.now).toISOString() };
  await engine.handle(check);
  assert.equal(dwsState(db.dwsAuth(auth.id), time.now), "需重新登录");
  status = { success: true, authenticated: false };
  await engine.handle(check);
  const loggedOut = db.dwsAuth(auth.id);
  assert.equal(loggedOut.profile, auth.profile);
  assert.equal(loggedOut.expires, 0);
  assert.equal(dwsState(loggedOut, time.now), "需重新登录");
  status = valid;
  await engine.handle(check);
  const restored = db.dwsAuth(auth.id);
  assert.equal(dwsState(restored, time.now), "已认证");
  status = { success: false, authenticated: false };
  await assert.rejects(engine.handle(check), /无法确认/);
  assert.deepEqual(db.dwsAuth(auth.id), restored);
  engine.close();
});

test("DWS 拒绝多账号、附带命令、未登录和异常响应，失败不创建引用", async () => {
  const bind = {
    op: "bindDws",
    name: "本机钉钉",
    profile: "org:user",
  } as const;
  for (const profile of [
    "org",
    "org:",
    "org:user,foo:bar",
    "org:user --debug",
    "org:user:other",
  ])
    assert.equal(request.safeParse({ ...bind, profile }).success, false);
  assert.equal(request.safeParse({ ...bind, args: ["logout"] }).success, false);
  const { db, engine } = fixture(
    new Dws(async () => ({
      success: true,
      authenticated: false,
      message: "private-value",
    })),
  );
  await assert.rejects(engine.handle({ op: "dwsAccounts" }), /列表不可用/);
  await assert.rejects(engine.handle(bind), /无法确认本机 DWS 身份/);
  assert.equal(db.dwsAuths().length, 0);
  engine.close();
});

test("DWS 升级 v2 库仅新增本机引用表，保留原认证和连接", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-dws-"));
  const path = join(dir, "v2.sqlite");
  try {
    const v2 = new DatabaseSync(path);
    v2.exec(`CREATE TABLE auths(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE connections(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      PRAGMA user_version=2;`);
    const { authId, active: _, ...info } = c;
    v2.prepare("INSERT INTO auths VALUES(?,?)").run(
      authId,
      JSON.stringify({ ...info, id: authId, cipher: "fake" }),
    );
    v2.prepare("INSERT INTO connections VALUES(?,?)").run(
      c.id,
      JSON.stringify({ id: c.id, name: c.name, host: c.host, s: c.s, authId }),
    );
    v2.close();
    const db = new Store(path);
    assert.deepEqual(db.conn(c.id), c);
    assert.equal(db.dwsAuths().length, 0);
    assert.equal(
      readdirSync(dir).filter((f) => f.includes(".backup-")).length,
      1,
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Jenkins 仅以 Basic 读取安装路径下的身份，拒绝匿名、错号、跳转和异常响应", async () => {
  const account = {
    s: jenkins,
    host: "https://ci.example.test/jenkins/",
    user: "dev",
  } as const;
  const token = randomUUID();
  const valid = { name: account.user, authenticated: true, anonymous: false };
  let response = Response.json(valid);
  let count = 0;
  const reader = new Reader(
    account,
    token,
    context([], false),
    async (url, options) => {
      count++;
      const u = new URL(url);
      assert.equal(u.origin + u.pathname, account.host + "whoAmI/api/json");
      assert.equal(u.searchParams.get("tree"), "name,authenticated,anonymous");
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "manual");
      const headers = new Headers(options.headers);
      assert.ok(
        headers.get("authorization") ===
          "Basic " + Buffer.from("dev:" + token).toString("base64"),
      );
      assert.ok(!headers.has("token") && !headers.has("private-token"));
      return response;
    },
  );
  assert.deepEqual(await reader.account(true), { user: "dev", uid: "dev" });
  const failures: [Response, RegExp][] = [
    [Response.json({ ...valid, anonymous: true }), /未识别/],
    [Response.json({ ...valid, authenticated: false }), /未识别/],
    [Response.json({ ...valid, name: "another" }), /不一致/],
    [Response.json({ name: "dev" }), /格式/],
    [new Response("<html>login</html>"), /JSON/],
    [
      new Response(null, {
        status: 302,
        headers: { location: "https://other.test" },
      }),
      /重定向/,
    ],
    [new Response(token, { status: 401 }), /认证失败/],
    [new Response(token, { status: 403 }), /认证失败/],
  ];
  for (const [next, reason] of failures) {
    response = next;
    await assert.rejects(
      reader.account(true),
      (e: Error) => reason.test(e.message) && !e.message.includes(token),
    );
  }
  assert.equal(count, failures.length + 1);
});

test("Jenkins 测试不落库，独立保存和更新认证，不创建任务连接或导出认证", async (t) => {
  const { db, engine, time } = fixture();
  t.after(() => engine.close());
  const data = {
    name: "研发流水线",
    s: jenkins,
    host: "https://ci.example.test/jenkins/",
    user: "dev",
    token: randomUUID(),
  } as const;
  const command = { op: "authenticate", data, save: true } as const;
  for (const user of ["", "a:b", "a\nb", undefined]) {
    assert.ok(
      !request.safeParse({ ...command, data: { ...data, user } }).success,
    );
  }
  assert.ok(!request.safeParse({ op: "addService", data }).success);
  let name = "dev";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({
      name,
      authenticated: true,
      anonymous: false,
      details: "private-response",
    });
  });
  const before = db.snapshot();
  const backupBefore = engine.export();
  const proof = await engine.handle({ ...command, save: false });
  assert.ok(!JSON.stringify(proof).includes(data.token));
  assert.deepEqual(db.snapshot(), before);
  const saved = (await engine.handle(command)) as Authentication;
  assert.equal(requests, 2);
  assert.equal(saved.host, "https://ci.example.test/jenkins");
  assert.deepEqual(db.auths(), [...before.auths, saved]);
  assert.deepEqual(db.connections(), before.conns);
  assert.deepEqual(engine.export(), backupBefore);
  assert.ok(!JSON.stringify(db.snapshot()).includes(data.token));
  assert.doesNotMatch(JSON.stringify(db.snapshot()), /cipher|private-response/);
  const id = saved.id;
  await assert.rejects(
    engine.handle({
      op: "connect",
      data: { name: "误绑定", authId: id, s: 0 },
    }),
    /同类/,
  );
  await assert.rejects(
    engine.handle({
      ...command,
      data: { ...data, id, host: "https://other.test" },
    }),
    /另建/,
  );
  assert.equal(requests, 2);
  await assert.rejects(engine.handle(command), /重复/);
  const update = {
    ...command,
    data: { ...data, id, user: "next", token: randomUUID() },
  };
  const previous = db.auth(id);
  await assert.rejects(engine.handle(update), /不一致/);
  assert.ok(db.auth(id).cipher === previous.cipher);
  name = "next";
  await engine.handle(update);
  assert.ok(db.auth(id).cipher !== previous.cipher);
  time.now++;
  assert.equal(await engine.handle({ op: "testAuth", id }), name);
  assert.equal(db.auth(id).tested, time.now);
  await engine.handle({ op: "removeAuth", id });
  assert.deepEqual(db.snapshot(), before);
});

test("认证管理一次保存认证和连接，重名或核验失败不产生孤立记录", async (t) => {
  const { db, engine } = fixture();
  let deny = false;
  t.mock.method(globalThis, "fetch", async (url: string) =>
    deny
      ? new Response(null, { status: 401 })
      : Response.json(
          url.includes("/user?") ? { id: 8, username: "demo" } : [],
        ),
  );
  const data = { s: c.s, name: "服务一", host: c.host, token: "sample-secret" };
  const command = { op: "addService", data } as const;
  assert.equal(
    request.safeParse({ ...command, data: { ...data, id: c.authId } }).success,
    false,
  );
  const created = (await engine.handle(command)) as Connection;
  assert.equal(created.active, true);
  assert.equal(db.auth(created.authId).name, data.name);
  assert.equal(db.conn(created.id).name, data.name);
  assert.ok(!JSON.stringify(db.snapshot()).includes(data.token));
  const before = db.snapshot();
  await assert.rejects(
    engine.handle({ ...command, data: { ...data, name: c.name } }),
    /重复|已存在/,
  );
  deny = true;
  await assert.rejects(
    engine.handle({ ...command, data: { ...data, name: "核验失败" } }),
    /认证失败/,
  );
  assert.deepEqual(db.snapshot(), before);
  engine.close();
});

test("0.2 混合范围新增审核与指派，旧快照补基准，取消后重新指定", async () => {
  const { db, engine, id, notices } = fixture();
  let review = false,
    assigned = false;
  const transport: Transport = async (raw) => {
    const u = new URL(raw);
    if (u.pathname.endsWith("/user"))
      return Response.json({ id: 8, username: "demo" });
    return Response.json(
      (u.searchParams.has("reviewer_id") && !review) ||
        (u.searchParams.has("assignee_id") && !assigned)
        ? []
        : [mr],
    );
  };
  engine.register("gitlab", async (t, conn, token, ctx) =>
    new Reader(conn, token, ctx, transport).collect(t, conn),
  );
  engine.save(
    {
      ...d,
      scope: [
        { kind: 0, target: "" },
        { kind: 1, target: "" },
        { kind: 2, target: "docs" },
      ],
    },
    id,
  );
  const check = () => ended(db, engine.trigger(id));
  assert.equal((await check()).n, 0);
  review = true;
  assigned = true;
  assert.equal((await check()).n, 1);
  assert.equal(db.snapshot().items[0].type, "新增审核 · 新增指派");
  assert.equal(db.list(id)?.[0].matches?.length, 3);
  assert.equal((await check()).n, 0);
  review = false;
  await check();
  review = true;
  assert.equal((await check()).n, 1);
  assert.equal(notices.length, 2);
  db.replace(id, [{ ...row, sha: "abc" }]);
  assert.equal((await check()).n, 0);
  engine.close();
});
test("0.2 历史分页固定快照，筛选跨页已读不波及其他来源和新到动态", async () => {
  const { db, engine, id } = fixture();
  for (let i = 0; i < 125; i++) {
    const key = randomUUID();
    db.putRun({ ...run, id: key, task: id, time: 1, end: 5 });
    db.add({
      ...row,
      s: i % 2 ? 0 : 1,
      id: key,
      run: key,
      type: "新进入列表",
      task: id,
      time: 1,
      read: false,
    });
  }
  const s = db.snapshot(true);
  assert.equal(s.logs.length, 100);
  assert.deepEqual(s.summary?.unread, [125, 62, 63]);
  const q = {
    op: "history" as const,
    kind: "changes" as const,
    offset: 0,
    limit: 10,
    before: s.summary?.changeMax,
    source: 1,
  };
  const first = db.history(q);
  const top = db.history({ ...q, topOnly: true, limit: 3 });
  assert.equal(top.total, 3);
  assert.deepEqual(top.items, first.items.slice(0, 3));
  const recent = randomUUID();
  db.add({
    ...row,
    id: recent,
    run: recent,
    type: "新增审核",
    task: id,
    time: 2,
    read: false,
  });
  const second = db.history({ ...q, offset: 10 });
  assert.equal(second.total, 62);
  assert.equal(
    new Set([...first.items, ...second.items].map((x) => x.id)).size,
    20,
  );
  await engine.handle({ op: "readScope", through: q.before!, source: 1 });
  assert.deepEqual(db.unread(), [64, 1, 63]);
  assert.equal(db.change(recent).read, false);
  assert.equal(db.history({ ...q, needle: "!1", unread: true }).total, 0);
  assert.equal(
    db.history({
      ...q,
      kind: "logs",
      before: s.summary?.logMax,
      needle: "审核",
      offset: 120,
    }).logs.length,
    5,
  );
  engine.close();
});
test("0.2 跨任务合并同一提交，汇总、静音与暂缓提醒独立", async () => {
  const { db, engine, id, time, notices } = fixture();
  const other = engine.save({ ...d, name: "另一个项目" });
  let sha = "a";
  engine.register("gitlab", async () => [{ ...row, sha }]);
  const sync = async () => {
    for (const key of [id, other]) await ended(db, engine.trigger(key));
  };
  await sync();
  sha = "b";
  await sync();
  assert.equal(notices.length, 1);
  assert.equal(db.snapshot().items.length, 2);
  assert.equal(db.snapshot().pendingItems[0].sources.length, 2);
  await engine.handle({
    op: "noticePolicy",
    data: { ...defaultPolicy, modes: { 新提交: "定时汇总" }, digest: "09:10" },
  });
  sha = "c";
  await sync();
  assert.equal(notices.length, 1);
  time.now = at("09:10");
  engine.tick();
  engine.tick();
  assert.equal(notices.length, 2);
  engine.receipt(notices[1], true);
  await engine.handle({
    op: "follow",
    key: db.snapshot().pendingItems[0].identity,
    data: { until: at("09:12"), note: "跟进" },
  });
  time.now = at("09:13");
  engine.tick();
  engine.tick();
  assert.equal(notices.length, 3);
  await engine.handle({
    op: "noticePolicy",
    data: { ...defaultPolicy, modes: { 新提交: "静音" } },
  });
  sha = "d";
  await sync();
  assert.equal(notices.length, 3);
  assert.equal(db.snapshot().pendingItems[0].follow?.until, undefined);
  engine.close();
});
test("0.2 构建环境映射、冲突和明确生产标记", () => {
  const mapping = {
    authId: c.id,
    user: c.user,
    job: ["product-web-test"],
    defaultEnv: "TEST" as const,
    params: [{ name: "region", value: "main", env: "PROD" as const }],
  };
  assert.equal(detectEnvironment(mapping.job, {}, mapping).name, "TEST");
  for (const job of ["PROD", "production", "order-live", "正式环境"])
    assert.ok(detectEnvironment([job], {}).prod);
  for (const env of ["PRD", "LIVE"])
    assert.ok(detectEnvironment(mapping.job, { env }, mapping).prod);
  const result = detectEnvironment(mapping.job, { region: "main" }, mapping);
  assert.equal(result.prod, true);
  assert.match(result.reason, /冲突/);
});

test("0.2 v3 增表前备份一次，重启后原任务、基准和本机跟进仍可回查", () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-db-"));
  const path = join(dir, "v3.sqlite");
  try {
    // 临时旧库只放入 v3 已有表，模拟 0.1.8 首次升级，保留原库检查迁移顺序。
    const before = new DatabaseSync(path);
    before.exec(
      "CREATE TABLE tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE snapshots(id TEXT PRIMARY KEY,data TEXT NOT NULL); PRAGMA user_version=3;",
    );
    const task = {
      ...d,
      id: run.task,
      range: 1,
      version: 1,
      arch: false,
      due: null,
    };
    before
      .prepare("INSERT INTO tasks VALUES(?,?)")
      .run(task.id, JSON.stringify(task));
    before
      .prepare("INSERT INTO snapshots VALUES(?,?)")
      .run(task.id, JSON.stringify([row]));
    before.close();
    const upgraded = new Store(path);
    upgraded.putRecord("follow", "test", { note: "版本检查" });
    upgraded.close();
    const next = new Store(path);
    assert.deepEqual(next.task(task.id), task);
    assert.deepEqual(next.list(task.id), [row]);
    assert.deepEqual(next.record("follow", "test"), { note: "版本检查" });
    next.close();
    const copies = readdirSync(dir).filter((f) => f.includes(".backup-"));
    assert.equal(copies.length, 1);
    const old = new DatabaseSync(join(dir, copies[0]), { readOnly: true });
    assert.equal(
      old
        .prepare("SELECT name FROM sqlite_master WHERE name='orbit_records'")
        .get(),
      undefined,
    );
    assert.equal(old.prepare("SELECT count(*) AS n FROM tasks").get()?.n, 1);
    old.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("0.8 A4 系统回执超时后晚到，保留未知且不能按明确失败重发", async () => {
  const { db, engine, notices, id } = fixture();
  let rows = [row];
  engine.register("gitlab", async () => rows);
  await ended(db, engine.trigger(id));
  rows = [{ ...row, sha: "new" }];
  const change = await ended(db, engine.trigger(id));
  engine.receipt(change.id, undefined);
  engine.receipt(change.id, true);
  assert.equal(db.run(change.id).delivery, "结果未知");
  assert.equal(db.traces("run", change.id)[0].phase, "结果未知");
  await assert.rejects(engine.handle({ op: "retryNotice", id: change.id }));
  assert.deepEqual(notices, [change.id]);
  engine.close();
});

test("1.0 持续运行 · 交替断网和认证失效后只补查一次，同账号续期不重放", async (t) => {
  const { engine, time, id, db, notices } = fixture();
  t.after(() => engine.close());
  let offline = false,
    attempts = 0,
    revision = 1,
    reason = "";
  // 每轮以同一个测试账号重新认证。网络故障单独由注册的执行器模拟。
  t.mock.method(globalThis, "fetch", async (url: string) =>
    Response.json(url.includes("/user?") ? { id: 8, username: "demo" } : []),
  );
  engine.register("gitlab", async () => {
    attempts++;
    if (offline) throw new Problem(reason);
    return [{ ...row, sha: String(revision) }];
  });
  /** 对一段离线期间连发两次恢复信号，手动请求复用已排队的任务。 */
  async function resume() {
    const before = attempts;
    engine.resume();
    engine.resume();
    const r = await ended(db, engine.trigger(id));
    assert.equal(r.way, "补查");
    assert.equal(attempts, before + 1);
    return r;
  }
  await ended(db, engine.trigger(id));
  assert.equal(notices.length, 0);
  for (let week = 0; week < 52; week++) {
    const day = 5 + week * 7;
    offline = true;
    reason = week % 2 ? "认证失败" : "网络不可用";
    time.now = at("10:25", day);
    const missed = await resume();
    assert.equal(missed.result, "失败");
    assert.equal(notices.at(-1), missed.id);
    engine.receipt(missed.id, true);
    time.now = at("10:55", day);
    assert.equal((await resume()).result, "失败");
    assert.equal(notices.length, week * 2 + 1);
    await engine.handle({
      op: "authenticate",
      data: {
        name: "测试账号",
        id: c.authId,
        s: c.s,
        host: c.host,
        token: "temporary",
      },
      save: true,
    });
    assert.equal(db.task(id).range, 1);
    assert.equal(db.list(id)?.[0].sha, String(revision));
    revision++;
    offline = false;
    time.now = at("11:25", day);
    const fixed = await resume();
    assert.equal(fixed.result, "成功");
    assert.equal(fixed.n, 1);
    assert.equal(db.list(id)?.[0].sha, String(revision));
    assert.equal(db.task(id).error, undefined);
    assert.equal(notices.at(-1), fixed.id);
    engine.receipt(fixed.id, true);
    assert.equal((await ended(db, engine.trigger(id))).n, 0);
    assert.equal(notices.length, week * 2 + 2);
  }
  const state = db.snapshot(true);
  assert.equal(new Set(notices).size, 104);
  assert.equal(attempts, 209);
  assert.equal(state.summary?.logs, 209);
  assert.equal(state.logs.length, 100);
  assert.equal(db.pending().length, 0);
});
