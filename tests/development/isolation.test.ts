import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Store } from "../../apps/engine/src/store";
import { PlatformGate, type PlatformProof } from "../../apps/engine/src/isolation/isolation";
import {
  contentHash,
  manifest,
  ReportShare,
  resources,
  type Lease,
  type Manifest,
  type RunInput,
} from "../../apps/engine/src/isolation/isolation-contract";
import {
  IsolationRunner,
  type Supervisor,
  type IsolationRecord,
} from "../../apps/engine/src/isolation/isolation-runner";
import { fingerprint } from "../../apps/engine/src/agent/agent-access";
import { publisher } from "../../apps/engine/src/patches/patch-files";
import { Patches } from "../../apps/engine/src/patches/patches";
import { patchFixture } from "./patch-fixture";

/** 纯内存合成平台，不加载项目脚本、不创建进程、套接字或虚拟机。 */
function fixture(
  t: TestContext,
  os: "darwin" | "win32" = "darwin",
  skill = false,
) {
  const db = new Store(":memory:"),
    gate = new PlatformGate(),
    clock = { now: 100 };
  const mac = os === "darwin",
    arch = mac ? "arm64" : "x64";
  const proof: PlatformProof = {
    trial: "fixture",
    expires: 90000,
    target: {
      os,
      arch,
      guest: arch,
      build: "fixture",
      installer: "dev",
      image: fingerprint("test"),
      policy: "1",
      helper: "1",
      backend: mac ? "Virtualization" : "Hyper-V",
      entry: skill ? "skill" : "test",
    },
    checks: Object.fromEntries(
      [34, 42, 43, 44, mac ? 45 : 46, 47, 48, 49, 50, 51, 52, 53, 54].map(
        (n) => ["A" + n, "fixture-" + n],
      ),
    ),
    features: [
      "安装包",
      "冷启动",
      "升级",
      "销毁",
      "独立监督",
      ...(mac
        ? ["VZ", "虚拟化权限", "辅助程序签名", "虚拟套接字", "同架构镜像"]
        : [
            "系统版本",
            "Hyper-V",
            "服务权限",
            "受管组件",
            "Hyper-V 套接字",
            "来宾内核",
          ]),
    ],
  };
  const limit = {
    cpu: 2,
    memory: 4096,
    disk: 10000,
    processes: 30,
    files: 12,
    wall: 3000,
    output: 4096,
    instances: 1,
  };
  const script = skill ? "scripts/check.js" : "check.js";
  const input: RunInput = {
    root: randomUUID(),
    task: randomUUID(),
    attempt: randomUUID(),
    action: randomUUID(),
    generation: 1,
    project: fingerprint("fixture"),
    baseline: fingerprint("0"),
    target: fingerprint("1"),
    origin: skill ? "S4" : "工具",
    foreground: true,
    delegated: false,
    entry: {
      skill: skill
        ? { id: "fixture", version: 1, package: fingerprint("skill") }
        : undefined,
      kind: skill ? "skill" : "test",
      name: skill ? "s4" : "node-test",
      version: 1,
      script,
      scriptHash: contentHash("mock"),
      args: [],
      cwd: ".",
    },
    platform: structuredClone(proof.target),
    toolchain: fingerprint("tools"),
    lock: "lock.txt",
    config: "config.json",
    offline: {
      bundle: fingerprint("bundle"),
      arch,
      lock: contentHash("dep-1"),
      toolchain: fingerprint("tools"),
      complete: true,
      install: false,
    },
    inputs: [
      { path: script, text: "mock" },
      { path: "lock.txt", text: "dep-1" },
      { path: "config.json", text: "{}" },
      { path: "a.txt", text: "sample" },
    ],
    selection: ["a.txt"],
    taskLimit: limit,
    parentLimit: { ...limit, cpu: 1 },
    hostLimit: { ...limit, memory: 2048 },
    report: "report.json",
    deadline: 60000,
  };
  const counts = { prepare: 0, orders: 0, stop: 0, destroy: 0 };
  let active: Lease | undefined;
  const hooks = {
    owner: true,
    disk: true,
    registered: true,
    exit: 0,
    passed: 1,
    failed: 0,
    ready: {},
    receipt: {},
  };
  /** 模拟受控代理根据输入重新确认，而非把宿主路径当作文件。 */
  function ready(l: Lease, p: Manifest) {
    const m = p.spec;
    assert.deepEqual(
      p.inputs.map((f) => contentHash(f.text)),
      m.files.map((f) => f.hash),
    );
    return {
      type: "ready",
      seq: 1,
      instance: l.instance,
      action: l.action,
      digest: l.digest,
      offline: true,
      privateDisk: true,
      isolatedControl: true,
      network: false,
      shares: false,
      limits: m.effective,
      image: m.platform.image,
      toolchain: m.toolchain,
      inputs: fingerprint(m.files),
      bundle: m.offline.bundle,
      ...hooks.ready,
    };
  }
  /** 报告按规范生成，日志故意声称成功，不能改变判定。 */
  function receipt(l: Lease) {
    const data = JSON.stringify({
      passed: hooks.passed,
      failed: hooks.failed,
      complete: true,
    });
    return {
      seq: 2,
      type: "receipt",
      instance: l.instance,
      action: l.action,
      digest: l.digest,
      exit: hooks.exit,
      elapsed: 10,
      usage: {
        cpu: 1,
        memory: 100,
        disk: 120,
        processes: 1,
        files: 6,
        wall: 10,
        output: 100,
        instances: 1,
      },
      log: "success",
      originalBytes: 7,
      artifact: {
        path: "report.json",
        media: "application/json",
        data,
        hash: fingerprint(data),
      },
      ...hooks.receipt,
    };
  }
  const backend: Supervisor = {
    authorized: (s) =>
      hooks.registered &&
      s.entry.version === 1 &&
      s.entry.script === script &&
      s.entry.scriptHash === contentHash("mock"),
    prepare: async (l, p) => {
      counts.prepare++;
      active = l;
      return ready(l, p);
    },
    run: async (l) => {
      counts.orders++;
      return receipt(l);
    },
    owns: async (l) =>
      hooks.owner &&
      l.instance === active?.instance &&
      l.owner === active.owner,
    stop: async () => {
      counts.stop++;
    },
    destroy: async () => {
      counts.destroy++;
      return {
        machine: true,
        processes: true,
        channel: true,
        disk: hooks.disk,
        lock: true,
      };
    },
  };
  const runner = new IsolationRunner(db, gate, backend, 100, () => clock.now);
  t.after(() => {
    runner.close();
    db.close();
  });
  /** 测试凭证仅登记在独立测试对象。 */
  function enable() {
    gate.register(proof, clock.now);
    gate.enable(proof.target, clock.now);
  }
  /** 每次测试只替换当前试验的单次工作请求。 */
  function launch() {
    return runner.decide(runner.preview(() => input).ticket, true);
  }
  return {
    db,
    gate,
    input,
    proof,
    counts,
    runner,
    hooks,
    backend,
    clock,
    ready,
    receipt,
    enable,
    launch,
  };
}
test("阶段5 A34 A42 A45 A46 A54 双平台契约缺组件、错架构、未启用、恢复与撤销", async (t) => {
  for (const os of ["darwin", "win32"] as const) {
    const { db, backend, gate, input, proof, counts, runner, clock, launch } =
      fixture(t, os);
    assert.throws(() => runner.preview(() => input));
    for (const feature of proof.features)
      assert.throws(() =>
        gate.register(
          { ...proof, features: proof.features.filter((x) => x !== feature) },
          clock.now,
        ),
      );
    assert.throws(() =>
      gate.register(
        {
          ...proof,
          checks: { ...proof.checks, [os === "darwin" ? "A45" : "A46"]: "" },
        },
        clock.now,
      ),
    );
    gate.register(proof, clock.now);
    assert.throws(() => runner.preview(() => input));
    gate.enable(proof.target, clock.now);
    assert.throws(() =>
      gate.stamp(
        { ...proof.target, arch: os === "darwin" ? "x64" : "arm64" },
        clock.now,
      ),
    );
    for (const key of ["build", "helper", "policy", "image", "installer"])
      assert.throws(() =>
        gate.stamp({ ...proof.target, [key]: fingerprint("other") }, clock.now),
      );
    const { ticket } = runner.preview(() => input);
    gate.revoke();
    await assert.rejects(runner.decide(ticket, true));
    assert.equal(counts.prepare, 0);
    gate.register(proof, clock.now);
    gate.enable(proof.target, clock.now);
    assert.equal((await launch())?.result?.outcome, "通过");
    const restored = new IsolationRunner(
      db,
      new PlatformGate(),
      backend,
      100,
      () => clock.now,
    );
    assert(!restored.valid(input.action, () => input));
    restored.close();
    clock.now = proof.expires;
    assert.throws(() => gate.stamp(proof.target, clock.now));
  }
});
test("阶段5 A43 A44 A47 两种注册入口单次许可，审批后绑定变化与非法输入零发令", async (t) => {
  for (const skill of [false, true]) {
    const { enable, input, runner, counts } = fixture(t, "darwin", skill);
    enable();
    const preview = runner.preview(() => input);
    assert.equal(preview.spec.effective.cpu, 1);
    assert.equal(preview.spec.effective.memory, 2048);
    assert(!JSON.stringify(preview.spec).includes('"text":'));
    await runner.decide(preview.ticket, false);
    const original = structuredClone(input);
    for (const mutate of [
      () => {
        input.entry.args = ["config.json"];
      },
      () => {
        input.entry.cwd = "src";
      },
      () => {
        input.taskLimit.cpu = 3;
      },
      () => {
        input.task = randomUUID();
      },
      () => {
        input.generation++;
      },
      () => {
        input.target = fingerprint("other");
      },
      () => {
        input.inputs[3].text += "changed";
      },
      () => {
        input.inputs[1].text += "changed";
      },
      () => {
        input.platform.helper = "new";
      },
      () => {
        input.entry.version++;
      },
      () => {
        input.offline.arch = "x64";
      },
      () => {
        input.inputs.pop();
      },
      () => {
        input.inputs[0].path = ".env";
      },
      () => {
        input.inputs[0].text = "token=synthetic";
      },
      () => {
        input.inputs[0].path = "A.txt";
      },
      () => {
        input.inputs[0].path = "../other";
      },
      () => {
        input.origin = "自动化";
      },
      () => {
        input.origin = "委派";
      },
      () => {
        input.offline.bundle = fingerprint("other");
      },
    ]) {
      const v = runner.preview(() => input);
      mutate();
      await assert.rejects(runner.decide(v.ticket, true));
      Object.assign(input, structuredClone(original));
    }
    assert.throws(() =>
      manifest(
        {
          ...input,
          offline: { ...input.offline, complete: false },
        } as unknown as RunInput,
        "test",
      ),
    );
    assert.equal(counts.orders, 0);
    assert.equal(counts.prepare, 0);
    const a = runner.preview(() => input),
      b = runner.preview(() => input);
    const started = runner.decide(a.ticket, true);
    await assert.rejects(runner.decide(a.ticket, true));
    await assert.rejects(runner.decide(b.ticket, true));
    assert.equal((await started)?.result?.outcome, "通过");
    assert.equal(counts.orders, 1);
  }
});
test("阶段5 A43 A48 A49 准备握手跨实例、额外消息、错误摘要、共享与缺失限额全部拒绝", async (t) => {
  for (const ready of [
    { instance: randomUUID() },
    { seq: 2 },
    { extra: "command" },
    { network: true },
    { shares: true },
    { inputs: fingerprint("stale") },
    { isolatedControl: false },
    { limits: {} },
  ]) {
    const { hooks, enable, counts, launch } = fixture(t);
    hooks.ready = ready;
    enable();
    const row = await launch();
    assert.equal(row?.status, "未执行");
    assert.equal(counts.orders, 0);
    assert.equal(counts.destroy, 1);
  }
});
test("阶段5 A49 每项生效配额对照，超额报告不得复用", async (t) => {
  for (const key of resources) {
    const { hooks, input, enable, launch, runner, counts } = fixture(t);
    hooks.receipt = {
      usage: {
        ...input.parentLimit,
        memory: 2048,
        [key]: input.taskLimit[key] + 1,
      },
    };
    enable();
    const row = await launch();
    assert.equal(row?.result?.detail, key);
    assert.equal(row?.clean, "已释放");
    assert.equal(counts.destroy, 1);
    assert(!runner.valid(input.action, () => input));
  }
});
test("阶段5 A10 A35 A53 从真实补丁选择冻结，失败修正后重新授权，环境和选择变化失效", async (t) => {
  const { db, input, hooks, enable, runner, counts } = fixture(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "s5-frozen-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const repo = patchFixture(db, root),
    patches = new Patches(
      db,
      Date.now,
      publisher(resolve("resources/patch.node")),
    );
  writeFileSync(join(root, "check.js"), "mock");
  writeFileSync(join(root, "config.json"), "{}");
  const base = (await patches.handle({
    op: "patchFreeze",
    repo,
    paths: ["main.txt", "src/new.txt", "check.js", "config.json", "lock.txt"],
  })) as { base: string };
  /** 每次选择均从真实冻结输入产生独立目标。 */
  async function version(text: string, more: boolean) {
    const changes = [{ path: "main.txt", text }];
    if (more) changes.push({ path: "src/new.txt", text: "extra" });
    const p = (await patches.handle({
      op: "patchPreview",
      base: base.base,
      changes,
      requireTest: true,
    })) as { ticket: string };
    return Object.assign(() => ({ ...input, ...patches.testing(p.ticket) }), {
      ticket: p.ticket,
    });
  }
  enable();
  const bad = await version("first", false);
  hooks.failed = 1;
  assert.equal(
    (await runner.decide(runner.preview(bad).ticket, true))?.result?.outcome,
    "测试失败",
  );
  hooks.failed = 0;
  input.action = randomUUID();
  const fixed = await version("fixed", false);
  const row = await runner.decide(runner.preview(fixed).ticket, true);
  assert.equal(row?.result?.outcome, "通过");
  const action = input.action;
  assert(runner.valid(action, fixed));
  assert(!runner.valid(action, fixed, true));
  if (process.platform === "darwin") {
    const actual = fixed();
    await patches.handle(
      { op: "patchDecide", approve: true, ticket: fixed.ticket },
      actual.target,
    );
    const disk = await patches.applied(fixed.ticket);
    assert(runner.valid(action, () => ({ ...input, ...disk })));
    writeFileSync(join(root, "lock.txt"), "dep-2");
    await assert.rejects(patches.applied(fixed.ticket));
  }
  const other = await version("fixed", true);
  assert(!runner.valid(action, other));
  assert(!runner.valid(action, fixed));
  assert.equal(counts.orders, 2);
});

test("阶段5 A10 A49 A50 A54 超时、取消、退出、休眠和运行中撤权均停止并清理", async (t) => {
  for (const mode of ["取消", "退出", "休眠", "撤权", "超时"]) {
    const { input, backend, enable, runner, gate, counts, launch, clock } =
      fixture(t);
    if (mode === "超时") input.taskLimit.wall = 30;
    let began!: () => void;
    const ready = new Promise<void>((r) => {
      began = r;
    });
    backend.run = async () => {
      counts.orders++;
      began();
      return new Promise(() => {});
    };
    enable();
    const result = launch();
    await ready;
    if (mode === "取消") runner.cancel(input.action);
    if (mode === "退出") runner.close();
    if (mode === "休眠") {
      clock.now += 6000;
      runner.resume();
    }
    if (mode === "撤权") gate.revoke();
    const row = await result;
    assert.equal(row?.status, "结果待核实");
    assert.equal(row?.clean, "已释放");
    assert.equal(counts.stop, 1);
    assert.equal(counts.destroy, 1);
    assert.throws(() => runner.preview(() => input));
    assert.equal(counts.orders, 1);
  }
});
test("阶段5 A49 A50 暂停拦截后续，根任务与主机配额保持到清理释放", async (t) => {
  const { runner, input, backend, enable, launch, counts, receipt } =
    fixture(t);
  let began!: () => void, finish!: () => void;
  const ready = new Promise<void>((r) => {
    began = r;
  });
  backend.run = async (l) => {
    counts.orders++;
    began();
    await new Promise<void>((r) => {
      finish = r;
    });
    return receipt(l);
  };
  enable();
  const result = launch();
  await ready;
  const second = () => ({ ...input, action: secondId });
  const secondId = randomUUID();
  const waiting = runner.decide(runner.preview(second).ticket, true);
  assert.equal(counts.prepare, 1);
  runner.pause(true);
  await assert.rejects(waiting, /排队许可/);
  assert.throws(() => runner.preview(second));
  finish();
  assert.equal((await result)?.result?.outcome, "通过");
  runner.pause(false);
  assert(runner.preview(second).ticket);
  assert.equal(counts.orders, 1);
});
test("阶段5 A51 创建、发令、回执及清理中断后仅核实所属实例，不重发", async (t) => {
  for (const state of ["准备", "可能已发", "已回执", "停止中"] as const) {
    const {
      input,
      backend,
      db,
      counts,
      enable,
      launch,
      runner,
      gate,
      hooks,
      clock,
    } = fixture(t);
    enable();
    const row = (await launch())!;
    runner.close();
    if (state === "停止中") row.clean = state;
    else {
      row.clean = "待清理";
      row.status = state;
    }
    if (state === "准备" || state === "可能已发") delete row.result;
    db.putRecord("labLease", input.action, row);
    const restarted = new IsolationRunner(
      db,
      gate,
      backend,
      100,
      () => clock.now,
    );
    hooks.owner = false;
    await restarted.recover();
    assert.equal(counts.destroy, 1);
    assert.equal(
      db.record<IsolationRecord>("labLease", input.action)?.clean,
      "受阻",
    );
    hooks.owner = true;
    await restarted.recover();
    await restarted.recover();
    const recovered = db.record<IsolationRecord>("labLease", input.action)!;
    assert.equal(recovered.clean, "已释放");
    assert.equal(
      recovered.status,
      state === "准备"
        ? "未执行"
        : state === "可能已发"
          ? "结果待核实"
          : "已回执",
    );
    assert.equal(counts.orders, 1);
    assert.equal(counts.destroy, 2);
    restarted.close();
  }
});
test("阶段5 A51 清理失败冻结后端，保留已知结果，重试清理后仍须重新准入", async (t) => {
  const { input, enable, runner, hooks, launch, counts } = fixture(t);
  hooks.disk = false;
  enable();
  const row = await launch();
  assert.equal(row?.result?.outcome, "通过");
  assert.deepEqual(row?.remaining, ["disk"]);
  assert(!runner.valid(input.action, () => input));
  input.action = randomUUID();
  assert.throws(() => runner.preview(() => input), /待清理/);
  hooks.disk = true;
  await runner.recover();
  assert.throws(() => runner.preview(() => input), /准入/);
  enable();
  assert.equal((await launch())?.clean, "已释放");
  assert.equal(counts.orders, 2);
});
test("阶段5 A52 A53 成功文字、零用例、伪造回执、越界路径、截断或缺报告不放行", async (t) => {
  for (const bad of [
    { action: randomUUID() },
    { seq: 9 },
    { extra: "anything" },
    { artifact: undefined },
    {
      artifact: {
        path: "../report.json",
        media: "application/json",
        data: "{}",
        hash: fingerprint("{}"),
      },
    },
    {
      artifact: {
        path: "report.json",
        media: "application/json",
        data: "<script>",
        hash: fingerprint("<script>"),
      },
    },
    { originalBytes: 999 },
    { exit: 1 },
    { zero: true },
  ]) {
    const { hooks, enable, launch, input, runner, db } = fixture(t);
    if ("zero" in bad) hooks.passed = 0;
    else hooks.receipt = bad;
    enable();
    const result = await launch();
    assert.notEqual(result?.result?.outcome, "通过");
    assert(!runner.valid(input.action, () => input));
    assert(
      !/success|<script>|mock/.test(JSON.stringify(db.records("labLease"))),
    );
  }
});
test("阶段5 A52 外发仅限本次确认的统计，拒绝零发送，变更接收方及重放拒绝", async (t) => {
  const { enable, launch } = fixture(t);
  enable();
  const row = (await launch())!;
  const share = new ReportShare(),
    sent: string[] = [];
  /** 测试发送端只统计已经批准的本地值。 */
  function send(v: string) {
    sent.push(v);
  }
  share.preview("1", "test", row.version, row.result!);
  share.decide("1", "test", row.version, false, send);
  assert.equal(sent.length, 0);
  share.preview("2", "test", row.version, row.result!);
  assert.throws(() => share.decide("2", "other", row.version, true, send));
  const v = share.preview("3", "test", row.version, row.result!);
  share.decide("3", "test", row.version, true, send);
  assert.throws(() => share.decide("3", "test", row.version, true, send));
  assert.deepEqual(sent, [v.value]);
  assert(!sent[0].includes("success"));
});

test("阶段5 A47 A49 排队释放后重查版本，未变任务运行，变更任务不发令", async (t) => {
  const { runner, input, enable, launch, counts } = fixture(t);
  enable();
  const a = launch();
  const stale = { ...input, action: randomUUID() };
  const wait = runner.decide(runner.preview(() => stale).ticket, true);
  const next = { ...input, action: randomUUID() };
  const b = runner.decide(runner.preview(() => next).ticket, true);
  assert.equal(counts.prepare, 1);
  stale.target = fingerprint("new");
  await assert.rejects(wait, /排队期间/);
  assert.equal((await a)?.clean, "已释放");
  assert.equal((await b)?.clean, "已释放");
  assert.equal(counts.orders, 2);
});

test("阶段5 A47 A63 对话与画布替身绑定成果、节点、尝试和分支，迟到结果不能进入新版本", async (t) => {
  for (const origin of ["对话", "节点"] as const) {
    const { runner, enable, counts, input, backend, receipt, launch } =
      fixture(t);
    enable();
    input.origin = origin;
    assert.throws(() => runner.preview(() => input));
    const link = {
      attempt: input.attempt,
      artifact: randomUUID(),
      revision: 1,
      node: {
        canvas: randomUUID(),
        id: randomUUID(),
        revision: 1,
        branch: randomUUID(),
      },
    };
    input.link = link;
    for (const change of [
      () => link.node.revision++,
      () => (link.node.branch = randomUUID()),
      () => link.revision++,
      () => (link.artifact = randomUUID()),
    ]) {
      const { ticket } = runner.preview(() => input);
      change();
      await assert.rejects(runner.decide(ticket, true), /许可失效/);
    }
    assert.equal(counts.orders, 0);
    backend.run = async (lease) => {
      counts.orders++;
      link.revision++;
      return receipt(lease);
    };
    const row = await launch();
    assert.equal(row?.status, "结果待核实");
    assert.equal(row?.link?.revision, link.revision - 1);
    assert(!runner.valid(input.action, () => input));
    assert.equal(counts.orders, 1);
  }
});
