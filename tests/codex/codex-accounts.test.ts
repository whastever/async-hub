import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import childProcess, { type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Engine } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import { authorizationPage } from "../../apps/engine/src/codex/codex-account-client";
import { describeAction } from "../../apps/desktop/src/main/app/recent";
import {
  request,
  type CodexAccount,
  type CodexAccountRequest,
} from "../../packages/protocol/src";

const auth =
  "https://auth.openai.com/oauth/authorize?redirect_uri=" +
  encodeURIComponent("http://localhost:1455/auth/callback");
type Action = Extract<CodexAccountRequest, { op: "codexAccounts" }>["action"];
/** 严格替换子进程，测试绝不启动系统 Codex、浏览器或用户的真实凭据服务。 */
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), "orbit-accounts-"));
  const local = join(dir, "local");
  fs.mkdirSync(local);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = local;
  const file = join(dir, "hub.sqlite");
  const db = new Store(file);
  const engine = new Engine(db, {
    open: () => assert.fail(),
    notify: () => assert.fail(),
    refresh: () => assert.fail(),
    seal: async () => assert.fail(),
    unlock: async () => assert.fail(),
  });
  t.after(() => {
    engine.close();
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const state = {
    person: "first",
    workspace: "org",
    hold: false,
    fail: false,
    malformed: false,
    missing: false,
  };
  const profiles = new Map<string, string>([[local, "local"]]);
  const methods: string[] = [];
  const exists = fs.existsSync;
  t.mock.method(
    fs,
    "existsSync",
    (p: fs.PathLike) => /[/\\]codex(\.exe)?$/i.test(String(p)) || exists(p),
  );
  t.mock.method(
    childProcess,
    "spawn",
    (_file: string, args: string[], opts: SpawnOptions) => {
      const root = opts.env!.CODEX_HOME!;
      assert(
        root === local ||
          root.startsWith(db.codexRoot() + "/") ||
          root.startsWith(db.codexRoot() + "\\"),
      );
      if (root !== local)
        assert(args.includes('cli_auth_credentials_store="file"'));
      const stdin = new PassThrough(),
        stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        kill: () => stdout.end(),
      });
      queueMicrotask(() => child.emit("spawn"));
      stdin.on("finish", () => {
        stdout.end();
        child.emit("close", 0);
      });
      /** 消息逐行写回，模拟早到的授权回调和不相关通知。 */
      function send(data: object) {
        stdout.write(JSON.stringify(data) + "\n");
      }
      stdin.on("data", (buf) => {
        const { id, method, params } = JSON.parse(buf.toString());
        methods.push(method);
        if (method === "initialized") return;
        if (root === local)
          assert(["initialize", "account/read"].includes(method));
        let result: object = {};
        if (method === "account/login/start") {
          const device = params.type === "chatgptDeviceCode";
          result = {
            type: params.type,
            loginId: "this",
            ...(device
              ? {
                  userCode: "DEMO-CODE",
                  verificationUrl: "https://auth.openai.com/codex/device",
                }
              : { authUrl: auth }),
          };
          send({
            method: "account/login/completed",
            params: { loginId: "other", success: true },
          });
          if (!state.hold) {
            profiles.set(root, state.person);
            fs.writeFileSync(join(root, "auth.json"), "fixture-only");
            send({
              method: "account/login/completed",
              params: {
                loginId: "this",
                success: !state.fail,
                error: "private-response",
              },
            });
          }
        } else if (method === "account/read") {
          assert.equal(params.refreshToken, false);
          const person = profiles.get(root);
          result = state.malformed
            ? { account: { type: "apiKey" } }
            : person
              ? {
                  account: {
                    type: "chatgpt",
                    email: person + "@example.invalid",
                    planType: "pro",
                  },
                  userId: person,
                  workspaceRouting: state.missing
                    ? undefined
                    : { chatgptAccountId: state.workspace },
                  secret: "private-response",
                }
              : { account: null };
        } else if (method === "account/logout") {
          profiles.delete(root);
          fs.rmSync(join(root, "auth.json"), { force: true });
        }
        send({ id, result });
      });
      return child;
    },
  );
  /** 通过实际引擎和运行时协议发起管理操作。 */
  const run = (action: Action) =>
    engine.handle({ op: "codexAccounts", action }) as Promise<CodexAccount[]>;
  /** 启动受管登录，不把授权地址交给系统浏览器。 */
  async function start(
    target: { id: string } | { name: string },
    device = false,
  ) {
    const ticket = randomUUID();
    const result = (await engine.handle({
      op: "codexLogin",
      target,
      ticket,
      method: device ? "device" : "browser",
    })) as { url: string; code?: string };
    if (device) assert.equal(result.code, "DEMO-CODE");
    else assert.equal(result.url, auth);
    return ticket;
  }
  /** 等待本次回调并取回最新列表。 */
  async function login(
    target: { id: string } | { name: string },
    device = false,
  ) {
    return run({ kind: "wait", ticket: await start(target, device) });
  }
  return {
    run,
    start,
    login,
    db,
    file,
    local,
    profiles,
    methods,
    state,
    engine,
  };
}

test("Codex 账号 · 仅查列表不启动进程，本机只读，身份变化不覆盖原关联", async (t) => {
  const { run, db, local, profiles, methods } = fixture(t);
  assert.deepEqual(await run({ kind: "list" }), []);
  assert.deepEqual(methods, []);
  const [account] = await run({ kind: "link", name: "本机" });
  assert.equal(account.displayEmail, "l***@example.invalid");
  assert.equal(account.status, "已登录");
  const id = account.id,
    original = db.codexAccounts()[0].identityKey;
  await assert.rejects(run({ kind: "link", name: "重复" }), /已关联/);
  await assert.rejects(run({ kind: "logout", id }), /本机/);
  profiles.set(local, "another");
  assert.equal((await run({ kind: "refresh", id }))[0].status, "身份变化");
  assert.equal(db.codexAccounts()[0].identityKey, original);
  assert.deepEqual(await run({ kind: "remove", id }), []);
  assert.equal(profiles.get(local), "another");
});
test("Codex 账号 · 本机关联原位转独立登录，取消或身份不符保留原认证", async (t) => {
  const { run, login, start, db, local, profiles, state } = fixture(t);
  const [before] = await run({ kind: "link", name: "已有认证" });
  const target = { id: before.id };
  const original = db.codexAccounts();
  await run({ kind: "cancel", ticket: await start(target) });
  await assert.rejects(login(target), /工作区/);
  assert.deepEqual(db.codexAccounts(), original);
  state.person = "local";
  const [after] = await login(target, true);
  assert.equal(after.source, "managed");
  assert.equal(after.id, before.id);
  assert.equal(after.name, before.name);
  assert.equal(db.codexAccounts()[0].changedHome, true);
  assert.equal(profiles.get(local), "local");
  assert.ok(
    fs.existsSync(
      join(db.codexRoot(), db.codexAccounts()[0].homeKey!, "auth.json"),
    ),
  );
});

test("Codex 账号 · 双登录、设备码、备注、退出、重新登录和移除相互隔离", async (t) => {
  const { login, db, state, run, file } = fixture(t);
  const [a] = await login({ name: "个人" });
  state.person = "second";
  const [, b] = await login({ name: "工作" }, true);
  assert.notEqual(a.id, b.id);
  const [first, second] = db.codexAccounts();
  assert.notEqual(first.homeKey, second.homeKey);
  const bFile = join(db.codexRoot(), second.homeKey!, "auth.json");
  const list = await run({ kind: "rename", id: a.id, name: "首选" });
  assert.equal(list[0].name, "首选");
  assert.doesNotMatch(
    JSON.stringify(list),
    /identityKey|homeKey|private-response|first@|second@|DEMO-CODE/,
  );
  assert.doesNotMatch(
    JSON.stringify(db.codexAccounts()),
    /private-response|first@|second@|DEMO-CODE|fixture-only/,
  );
  await assert.rejects(
    run({ kind: "rename", id: a.id, name: "工作" }),
    /已存在/,
  );
  assert.equal((await run({ kind: "logout", id: a.id }))[0].status, "未登录");
  assert(fs.existsSync(bFile));
  state.person = "first";
  const [again] = await login({ id: a.id });
  assert.equal(again.id, a.id);
  assert.equal(again.status, "已登录");
  assert.notEqual(db.codexAccounts()[0].homeKey, first.homeKey);
  const reopened = new Store(file);
  try {
    assert.deepEqual(reopened.codexAccounts(), db.codexAccounts());
  } finally {
    reopened.close();
  }
  assert.deepEqual(await run({ kind: "remove", id: a.id }), [b]);
  assert(fs.existsSync(bFile));
  await run({ kind: "remove", id: b.id });
  assert(!fs.existsSync(bFile));
});
test("Codex 账号 · 重复身份、重新登录选错工作区和授权失败均保留原目录", async (t) => {
  const { login, db, state } = fixture(t);
  const [a] = await login({ name: "A" });
  const before = db.codexAccounts();
  await assert.rejects(login({ name: "重复" }), /已经添加/);
  state.workspace = "other";
  await assert.rejects(login({ id: a.id }), /工作区/);
  state.fail = true;
  await assert.rejects(login({ id: a.id }), /授权未完成/);
  assert.deepEqual(db.codexAccounts(), before);
  assert.deepEqual(fs.readdirSync(db.codexRoot()), [before[0].homeKey]);
  assert(fs.existsSync(join(db.codexRoot(), before[0].homeKey!, "auth.json")));
});
test("Codex 账号 · 回调只匹配当前票据，重复提交、取消和迟到回执不落库", async (t) => {
  const { start, db, run, state, methods } = fixture(t);
  state.hold = true;
  const ticket = await start({ name: "A" });
  await assert.rejects(start({ name: "B" }), /先完成/);
  await run({ kind: "cancel", ticket: randomUUID() });
  const done = assert.rejects(run({ kind: "wait", ticket }), /取消|过期/);
  await assert.rejects(run({ kind: "wait", ticket }), /过期/);
  await run({ kind: "cancel", ticket });
  await done;
  assert(methods.includes("account/login/cancel"));
  assert.deepEqual(db.codexAccounts(), []);
  assert.deepEqual(fs.readdirSync(db.codexRoot()), []);
});
test("Codex 账号 · 身份字段不全和检查异常不误认登录，拒绝跨目录链接", async (t) => {
  const { login, db, run, state, local } = fixture(t);
  state.missing = true;
  const [a] = await login({ name: "待核实" });
  assert.equal(a.status, "身份待核实");
  await assert.rejects(login({ id: a.id }), /身份不完整/);
  state.malformed = true;
  await assert.rejects(run({ kind: "refresh", id: a.id }), /ChatGPT/);
  assert.equal(db.codexAccounts()[0].status, "检查失败");
  const base = join(db.codexRoot(), db.codexAccounts()[0].homeKey!);
  fs.renameSync(base, base + "-old");
  fs.symlinkSync(local, base, "junction");
  await assert.rejects(run({ kind: "remove", id: a.id }), /目录异常/);
});
test("Codex 账号 · 登录和管理指令拒绝路径注入，授权限官方回环，最近操作不留参数", () => {
  const cmd = {
    op: "codexLogin",
    target: { name: "账号" },
    method: "browser",
    ticket: randomUUID(),
  } as const;
  assert.equal(describeAction(cmd, { url: auth }, false), undefined);
  assert(!request.safeParse({ ...cmd, homeKey: "/tmp" }).success);
  assert(!request.safeParse({ ...cmd, target: { id: "../bad" } }).success);
  assert(
    !request.safeParse({
      op: "codexAccounts",
      action: { kind: "link", name: " " },
    }).success,
  );
  for (const url of [
    auth.replace("auth.openai.com", "example.invalid"),
    auth.replace("localhost", "example.invalid"),
    auth + "&redirect_uri=x",
    auth.replace("https:", "http:"),
  ])
    assert.throws(() => authorizationPage(url, false));
  assert.throws(() => authorizationPage(auth, true));
});
test("Codex 账号 · v3 增表前创建保护副本，重启不重复迁移", (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "orbit-codex-upgrade-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "hub.sqlite");
  new Store(file).close();
  const old = new DatabaseSync(file);
  old.exec("DROP TABLE codex_accounts");
  old.close();
  new Store(file).close();
  new Store(file).close();
  const copies = fs.readdirSync(dir).filter((f) => f.includes(".backup-"));
  assert.equal(copies.length, 1);
  const backup = new DatabaseSync(join(dir, copies[0]), { readOnly: true });
  try {
    assert.equal(
      backup
        .prepare("SELECT name FROM sqlite_master WHERE name='codex_accounts'")
        .get(),
      undefined,
    );
  } finally {
    backup.close();
  }
});

test("Codex 账号 · 登录握手未完成就取消，关闭后无残留", async (t) => {
  const { run, engine, db } = fixture(t);
  const ticket = randomUUID();
  const started = assert.rejects(
    engine.handle({
      op: "codexLogin",
      ticket,
      target: { name: "A" },
      method: "browser",
    }),
  );
  await run({ kind: "cancel", ticket });
  await started;
  assert.deepEqual(db.codexAccounts(), []);
  assert.deepEqual(fs.readdirSync(db.codexRoot()), []);
});

test("Codex 账号 · 引擎关停等待授权取消并清理临时目录", async (t) => {
  const { start, run, engine, db, state } = fixture(t);
  state.hold = true;
  const ticket = await start({ name: "A" });
  const waiting = assert.rejects(run({ kind: "wait", ticket }), /取消|过期/);
  await engine.shutdown(3000);
  await waiting;
  assert.deepEqual(fs.readdirSync(db.codexRoot()), []);
});

test("Codex 账号 · 受管目录成为本机当前目录后阻止退出和移除", async (t) => {
  const { login, run, db, methods } = fixture(t);
  const [a] = await login({ name: "A" });
  const path = join(db.codexRoot(), db.codexAccounts()[0].homeKey!);
  process.env.CODEX_HOME = path;
  await assert.rejects(run({ kind: "logout", id: a.id }), /本机 Codex/);
  await assert.rejects(run({ kind: "remove", id: a.id }), /本机 Codex/);
  assert(!methods.includes("account/logout"));
  assert(fs.existsSync(join(path, "auth.json")));
});
