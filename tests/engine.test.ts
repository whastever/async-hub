import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  setImmediate as turn,
  setTimeout as sleep,
} from "node:timers/promises";
import {
  next,
  allowed,
  defaults,
  draft,
  endpoint,
  request,
  backup,
  Problem,
  type Run,
  type Entry,
  type Connection,
  type Draft,
} from "../packages/protocol/src";
import { Engine, compare, type Host } from "../apps/engine/src/engine";
import { Store } from "../apps/engine/src/store";
import {
  Reader,
  original,
  type Context,
  type Progress,
  type Transport,
} from "../apps/engine/src/reader";

const c: Connection = {
  s: 0,
  id: randomUUID(),
  name: "代码库",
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
function fixture() {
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
    seal: async () => "",
    unlock: async () => "fake",
  };
  const engine = new Engine(db, host, () => time.now);
  db.putConn({ ...c, cipher: "secret-test" });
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
  const zen = { ...c, id: randomUUID(), s: 1 as const, cipher: "secret-test" };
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
  assert.equal(saved.cipher, "");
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
