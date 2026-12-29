import { NativeDialogs } from "../../apps/desktop/src/main/system/native-dialog";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NativeApprovals,
  type ApprovalHost,
} from "../../apps/engine/src/codex/native-approvals";
import { copyRuntimeTree } from "../../apps/engine/src/development/project-toolchain";
import type { NativeDecision } from "../../packages/protocol/src";

const method = "item/permissions/requestApproval";
const ids = {
  threadId: "thread",
  turnId: "turn",
  itemId: "item",
  startedAtMs: 0,
};
const empty = { permissions: {}, scope: "turn" };

/** 使用真实临时目录和复制清单，替身只负责传输、用户确认和账号配置回读。 */
async function fixture(t: TestContext, direct?: "user" | "auto_review") {
  const cwd = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "native-test-")),
  );
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const src = join(cwd, "src"),
    root = join(cwd, "deps"),
    files = new Map<string, string>();
  fs.mkdirSync(src);
  for (const name of ["package.json", "index.d.ts", "run.js"])
    fs.writeFileSync(join(src, name), "demo");
  const controller = new AbortController();
  await copyRuntimeTree(src, root, controller.signal, true, files);
  const a = join(root, "package.json"),
    b = join(root, "index.d.ts");
  const execution = {
    trust: [],
    tools: "",
    scratch: "",
    verification: false,
    protectedNames: [],
    dependency: { root, files },
  };
  const log: NativeDecision[] = [],
    sent: unknown[] = [],
    checks: string[] = [],
    dismissed: string[] = [];
  const state = { identity: true, valid: true, config: true };
  const host: ApprovalHost = {
    deadline: Date.now() + 300000,
    turnId: "local",
    connect: () => {},
    stop: () => controller.abort(),
    update: (d) => {
      if (d) log.push(d);
    },
    dismiss: (n) => dismissed.push(n),
    recheck: () => {
      if (!state.valid) throw Error("撤权");
    },
  };
  const session = new NativeApprovals(
    "thread",
    "turn",
    direct ? { cwd, direct:{approval:direct,trust:[cwd]} } : { cwd, execution },
    host,
    {
      request: (m) => checks.push(m),
      send: (id, result) => sent.push({ id, result }),
      identity: () => state.identity,
      config: async () => {
        if (!state.config) throw Error("配置");
      },
    },
    controller.signal,
  );
  /** 构造同一 item 的多次回调，覆盖两种实际路径表示。 */
  const ask = (
    id: string | number,
    permissions: unknown = {
      fileSystem: {
        read: [a, b],
        write: null,
        entries: [a, b].map((path) => ({
          path: { type: "path", path },
          access: "read",
        })),
      },
      network: null,
    },
    extra = {},
  ) =>
    session.receive({
      method,
      id,
      params: { ...ids, cwd, permissions, ...extra },
    });
  /** 模拟主进程取得一次性票据并发回用户选择。 */
  const choose = (nonce = session.views()[0].nonce, file = 0) => {
    const { ticket } = session.decide(nonce, file, "preview")!;
    session.decide(nonce, file, "accept:" + ticket);
    return ticket;
  };
  const reply = (id: number) => session.receive({ id, result: {} });
  const resolve = (requestId: number | string) =>
    session.receive({
      method: "serverRequest/resolved",
      params: { threadId: "thread", requestId },
    });
  return {
    session,
    host,
    controller,
    a,
    b,
    cwd,
    root,
    state,
    execution,
    log,
    sent,
    checks,
    dismissed,
    ask,
    choose,
    reply,
    resolve,
  };
}

test("原生审批 · 同一工具并发请求按连接和有类型的 RPC 编号隔离，答复仅一次", async (t) => {
  const f = await fixture(t),
    other = await fixture(t);
  await f.ask(1);
  await f.ask("1");
  await other.ask(1);
  const [one, two] = f.session.views();
  assert.deepEqual(one.files, ["package.json", "index.d.ts"]);
  assert.throws(() => other.session.decide(one.nonce, 0, "preview"));
  const { ticket } = f.session.decide(one.nonce, 1, "preview")!;
  assert.throws(() => f.session.decide(one.nonce, 0, "accept:" + ticket));
  assert.throws(() => f.session.decide(one.nonce, 1, "accept:forged"));
  f.session.decide(one.nonce, 1, "accept:" + ticket);
  assert.throws(() => f.session.decide(one.nonce, 1, "accept:" + ticket));
  f.session.decide(two.nonce, undefined, "deny");
  assert.deepEqual(f.sent, [{ id: "1", result: empty }]);
  await f.resolve("1");
  assert.equal(f.session.views().length, 1);
  await f.reply(1);
  await f.reply(2);
  assert.deepEqual(f.checks, ["config/read", "account/read"]);
  assert.deepEqual(f.sent[1], {
    id: 1,
    result: { scope: "turn", permissions: { fileSystem: { read: [f.b] } } },
  });
  assert.equal(f.log[1].resolved, false);
  await f.resolve(1);
  assert.equal(f.log[1].resolved, true);
  assert.equal(other.session.views().length, 1);
  assert(!JSON.stringify(f.log).includes(f.root));
  await assert.rejects(f.ask(1));
  f.session.complete();
});

test("原生审批 · 混合范围、未知权限、越界、目录和非清单文件均整笔拒绝", async (t) => {
  const f = await fixture(t);
  const read = [f.a];
  const denied = [
    { fileSystem: { read }, network: { enabled: true } },
    { fileSystem: { read, write: [f.b] } },
    { fileSystem: { read, unknown: true } },
    {
      fileSystem: {
        read,
        entries: [{ access: "read", path: { type: "path", path: f.b } }],
      },
    },
    ...[
      f.root,
      join(f.root, "run.js"),
      join(f.cwd, "src", "package.json"),
      f.root + "/*",
      f.a,
    ].map((path) => ({ fileSystem: { read: [f.a, path] } })),
  ];
  for (const p of denied) await f.ask(f.sent.length, p);
  await f.ask("wrong", undefined, { cwd: f.root });
  f.execution.verification = true;
  await f.ask("verify");
  assert.equal(f.sent.length, denied.length + 2);
  for (const item of f.sent)
    assert.deepEqual((item as { result: unknown }).result, empty);
  assert.equal(f.session.views().length, 0);
  for (const param of [{ threadId: "wrong" }, { turnId: "wrong" }])
    await assert.rejects(f.ask("bad", undefined, param));
});

test("原生审批 · 最后一次核验拦截更换账号、配置漂移、撤权、超时、硬链接和替换", async (t) => {
  for (const change of [
    "identity",
    "config",
    "invalid",
    "timeout",
    "hardlink",
    "replace",
    "symlink",
  ]) {
    const f = await fixture(t);
    await f.ask(10);
    f.choose();
    if (change === "config") {
      f.state.config = false;
      await assert.rejects(f.reply(1));
    } else {
      await f.reply(1);
      if (change === "identity") f.state.identity = false;
      if (change === "invalid") f.state.valid = false;
      if (change === "timeout") f.host.deadline = 0;
      if (change === "hardlink") fs.linkSync(f.a, join(f.cwd, "alias"));
      if (change === "replace") fs.writeFileSync(f.a, "other");
      if (change === "symlink") {
        fs.unlinkSync(f.a);
        fs.symlinkSync(f.b, f.a);
      }
      await assert.rejects(f.reply(2));
    }
    f.session.close();
    assert.deepEqual(f.sent, []);
    assert.equal(f.log[0].decision, "已失效");
  }
});

test("原生审批 · 停止、请求结束、工具终态和连接断开均阻止迟到回执", async (t) => {
  for (const reason of ["abort", "resolved", "item", "close", "stop"]) {
    const f = await fixture(t);
    await f.ask(5);
    const { nonce } = f.session.views()[0];
    if (reason === "stop") {
      const { ticket } = f.session.decide(nonce, 0, "preview")!;
      f.session.decide(nonce, 0, "stop:" + ticket);
    } else f.choose();
    if (reason === "abort") f.controller.abort();
    if (reason === "resolved") await f.resolve(5);
    if (reason === "item")
      await f.session.receive({
        method: "item/completed",
        params: { ...ids, item: { id: "item" } },
      });
    if (reason === "close") {
      assert.throws(() => f.session.complete());
      f.session.close();
    }
    await f.reply(1);
    assert.throws(() => f.session.decide(nonce, undefined, "deny"));
    assert.deepEqual(f.dismissed, [nonce]);
    assert.deepEqual(f.sent, []);
    assert.equal(f.log[0].resolved, reason === "resolved");
  }
});

test("原生审批 · 整条提权、联网和扩大写入范围不交给页面，缺少 decline 时取消", async (t) => {
  const f = await fixture(t);
  const command = "item/commandExecution/requestApproval";
  await f.session.receive({
    id: 1,
    method: command,
    params: {
      ...ids,
      networkApprovalContext: {},
      availableDecisions: ["accept", "decline"],
    },
  });
  await f.session.receive({
    id: 2,
    method: "item/fileChange/requestApproval",
    params: { ...ids, grantRoot: f.cwd },
  });
  await assert.rejects(
    f.session.receive({
      id: 3,
      method: command,
      params: { ...ids, availableDecisions: ["accept"] },
    }),
  );
  await f.session.receive({
    id: 4,
    method: command,
    params: { ...ids, availableDecisions: ["accept", "cancel"] },
  });
  assert.deepEqual(f.sent, [
    { id: 1, result: { decision: "decline" } },
    { id: 2, result: { decision: "decline" } },
    { id: 4, result: { decision: "cancel" } },
  ]);
  assert.deepEqual(
    f.log.map((d) => d.kind),
    ["网络访问", "文件写入", "命令提权"],
  );
  assert.throws(() => f.session.complete(), /取消/);
});

test("原生审批 · 主进程默认拒绝，弹窗失败、关窗、单笔撤权和重复点击不会放行", async () => {
  const dialogs = new NativeDialogs(),
    actions: string[] = [];
  const base = {
    current: () => true,
    preview: async () => ({ ticket: "private", detail: "sample/package.json" }),
    submit: async (action: string) => {
      actions.push(action);
    },
  };
  for (const response of [0, 1, 2, 3, -1]) {
    await dialogs.confirm("one", {
      ...base,
      show: async (options) => {
        assert.equal(options.detail, "sample/package.json");
        assert.equal(options.cancelId, 0);
        assert.equal(options.defaultId, 0);
        if (response === -1) throw Error("对话框不可用");
        return { response };
      },
    });
  }
  assert.deepEqual(actions, [
    "reject:private",
    "accept:private",
    "stop:private",
    "reject:private",
    "reject:private",
  ]);
  for (const reason of ["dismiss", "close", "window"]) {
    let current = true;
    await assert.rejects(
      dialogs.confirm("two", {
        ...base,
        current: () => current,
        show: async (opts) => {
          await assert.rejects(
            dialogs.confirm("two", {
              ...base,
              show: async () => ({ response: 1 }),
            }),
            /已打开/,
          );
          if (reason === "close") dialogs.close();
          else if (reason === "dismiss") dialogs.dismiss("two");
          else current = false;
          assert.equal(opts.signal?.aborted, reason !== "window");
          return { response: 1 };
        },
      }),
      /失效/,
    );
  }
  assert.equal(actions.length, 5);
});

test("项目开发回写 · 系统弹窗默认取消，关窗后不提交迟到确认", async () => {
  const dialogs = new NativeDialogs(),
    answers: string[] = [];
  const fixture = {
    current: () => true,
    preview: async () => ({ ticket: "single-use", detail: "原目录与文件清单" }),
    submit: async (action: string) => {
      answers.push(action);
      return { message: "处理完成" };
    },
  };
  for (const response of [0, 1, 2]) {
    await dialogs.publish("写回原项目", {
      ...fixture,
      show: async (options) => {
        assert.equal(options.defaultId, 0);
        assert.equal(options.cancelId, 0);
        assert.deepEqual(options.buttons, ["取消", "写回原项目"]);
        assert.equal(options.detail, "原目录与文件清单");
        return { response };
      },
    });
  }
  await dialogs.publish("继续回写", {
    ...fixture,
    show: async () => {
      throw Error();
    },
  });
  await assert.rejects(
    dialogs.publish("恢复回写前状态", {
      ...fixture,
      show: async (options) => {
        await assert.rejects(
          dialogs.publish("继续回写", {
            ...fixture,
            show: async () => ({ response: 1 }),
          }),
        );
        dialogs.close();
        assert(options.signal?.aborted);
        return { response: 1 };
      },
    }),
  );
  assert.deepEqual(answers, [
    "cancel:single-use",
    "accept:single-use",
    "cancel:single-use",
    "cancel:single-use",
  ]);
});

test("项目开发回写 · 长清单逐页完整展示，任何一页取消都不能批准整批", async () => {
  const dialogs = new NativeDialogs();
  const lines = Array.from(
    { length: 24 },
    (_, i) => "还原修改  " + i + "x".repeat(200),
  );
  for (const cancel of [0, 1, 2, -1]) {
    const pages: string[] = [],
      answers: string[] = [];
    await dialogs.publish("本机恢复", {
      current: () => true,
      preview: async () => ({ ticket: "one", detail: lines.join("\n") }),
      show: async (o) => {
        assert.equal(o.defaultId, 0);
        assert.equal(o.cancelId, 0);
        assert(o.detail && o.detail.length <= 1800);
        assert.equal(
          o.buttons?.[1],
          pages.length === 2 ? "本机恢复" : "下一页",
        );
        pages.push(o.detail);
        return { response: pages.length - 1 === cancel ? 0 : 1 };
      },
      submit: async (a) => {
        answers.push(a);
        return { message: "完成" };
      },
    });
    assert.deepEqual(answers, [cancel < 0 ? "accept:one" : "cancel:one"]);
    if (cancel < 0) assert.deepEqual(pages.join("\n").split("\n"), lines);
    else assert.equal(pages.length, cancel + 1);
  }
});

test("当前工作区 · 单次网络、文件和本轮额外路径均要求系统确认，不能扩大到会话", async (t) => {
  const f = await fixture(t, "user");
  const { session, cwd } = f;
  const network = {
    method: "item/commandExecution/requestApproval",
    id: 1,
    params: {
      ...ids,
      cwd,
      networkApprovalContext: { protocol: "https", host: "example.invalid" },
      availableDecisions: ["accept", "cancel"],
    },
  };
  await session.receive(network);
  const pending = session.views()[0];
  const prompt = session.decide(pending.nonce, 0, "preview")!;
  assert.match(prompt.detail, /example.invalid/);
  session.decide(pending.nonce, 0, "reject:" + prompt.ticket);
  assert.deepEqual(f.sent, [{ id: 1, result: { decision: "cancel" } }]);
  await session.receive({
    method: "item/started",
    params: {
      ...ids,
      item: {
        id: "patch",
        type: "fileChange",
        changes: [{ path: f.a, kind: { type: "update" } }],
      },
    },
  });
  await session.receive({
    id: 2,
    method: "item/fileChange/requestApproval",
    params: { ...ids, itemId: "patch" },
  });
  f.choose();
  await f.reply(1);
  await f.reply(2);
  assert.deepEqual(f.sent[1], { id: 2, result: { decision: "accept" } });
  const permissions = { fileSystem: { read: [f.a], write: [f.b] } };
  await f.ask(3, permissions);
  f.choose();
  await f.reply(3);
  await f.reply(4);
  assert.deepEqual(f.sent[2], {
    id: 3,
    result: { permissions, scope: "turn" },
  });
  await f.ask(4, { fileSystem: { hidden: true } });
  assert.deepEqual(f.sent[3], { id: 4, result: empty });
  assert.equal(session.views().length, 0);
});
test("当前工作区 · 自动评审区分拒绝与失败，过滤重复、错轮次和敏感数据", async (t) => {
  const f = await fixture(t, "auto_review");
  for (const [reviewId, status, riskLevel, turnId] of [
    ["0", "approved", "low", "old"],
    ["1", "approved", "low", "turn"],
    ["1", "approved", "low", "turn"],
    ["2", "denied", "high", "turn"],
    ["3", "denied", null, "turn"],
    ["4", "timedOut", null, "turn"],
  ]) {
    await f.session.receive({
      method: "item/autoApprovalReview/completed",
      params: {
        ...ids,
        turnId,
        reviewId,
        action: { type: "command", command: "private" },
        review: { status, riskLevel, rationale: "private" },
      },
    });
  }
  assert.deepEqual(
    f.log.map((x) => x.decision),
    ["自动批准", "自动拒绝", "评审未完成", "评审未完成"],
  );
  assert(!JSON.stringify(f.log).includes("private"));
  await f.ask(7, { fileSystem: { read: [f.a] } });
  assert.deepEqual(f.sent, [{ id: 7, result: empty }]);
});
test("当前工作区 · 不能批准未完整展示的命令或迟到的身份复查", async (t) => {
  const f = await fixture(t, "user");
  for (const command of ["echo secret=private", "x".repeat(1500)]) {
    await f.session.receive({
      id: command.length,
      method: "item/commandExecution/requestApproval",
      params: { ...ids, cwd: f.cwd, command },
    });
    assert.equal(f.session.views().length, 0);
  }
  await f.ask(3, { network: { enabled: true } });
  f.choose();
  await f.reply(1);
  f.state.identity = false;
  await assert.rejects(f.reply(2));
  assert.equal(f.sent.length, 2);
  assert(f.sent.every((x) => JSON.stringify(x).includes("decline")));
});
