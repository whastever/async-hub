import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  renameSync,
  symlinkSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { Store } from "../../apps/engine/src/store";
import { flowFixture, supply } from "../flow/flow-fixture";
import {
  deliveryItems,
  scopeChanges,
} from "../../apps/engine/src/workspace/delivery";
import { scopedChanges } from "../../apps/engine/src/flow/reuse";
import { buildVersion } from "../../apps/engine/src/builds/build-version";
import {
  request,
  chooseMR,
  syncMRs,
  candidates,
} from "../../packages/protocol/src";
import {
  sampleCheckouts,
  deliverySetup,
  deliveryEngine,
  deliveryChat,
  deliveryProofs,
} from "./delivery-fixture";

/** 退出时回收整套临时库，重启时沿用磁盘上的原始证据。 */
async function prepare(t: TestContext) {
  const sample = sampleCheckouts();
  const file = join(sample.dir, "hub.sqlite");
  let db = new Store(file);
  let e = deliveryEngine(db);
  t.after(() => {
    e.engine.close();
    sample.close();
  });
  const data = await deliverySetup(db, sample);
  const { id, choices } = data;
  const preview = { op: "deliveryPreview" as const, id, choices };
  /** 重新打开同一数据库；不沿用进程内视图。 */
  function restart() {
    e.engine.close();
    db = new Store(file);
    e = deliveryEngine(db);
    return e.call;
  }
  return { ...data, ...e, sample, db, preview, restart };
}

test("08a 两个主仓和两个子模块分别固定检出、父仓 gitlink、MR 和工作区版本，换分支重启仍可读", async (t) => {
  const { sample, call, preview, db, id, restart, repos } = await prepare(t);
  assert.equal(repos.length, 4);
  for (const r of repos) assert(!r.error, r.error);
  const index = join(sample.web.path, ".git/index");
  const before = readFileSync(index),
    time = statSync(index).mtimeMs;
  const view = await call(preview);
  assert.equal(db.records("deliveryEdition").length, 0);
  assert.equal(view.version, 1);
  const parent = view.trees.find((r) => r.name === "web")!;
  const childA = view.trees.find((r) => r.name === "A")!;
  const childB = view.trees.find((r) => r.name === "B")!;
  assert.equal(parent.head, sample.web.head);
  assert.equal(parent.base, sample.web.base);
  assert.equal(parent.mr?.code, "!21");
  assert.equal(parent.mr?.sha, parent.head);
  assert.equal(
    parent.links.find((x) => x.child === childA.id)!.head,
    sample.a.base,
  );
  assert.equal(
    parent.links.find((x) => x.child === childA.id)!.index,
    sample.a.base,
  );
  assert.equal(childA.head, sample.a.head);
  assert.notEqual(sample.a.base, sample.a.head);
  assert.equal(
    parent.links.find((x) => x.child === childB.id)!.head,
    sample.b.head,
  );
  assert.equal(childB.dirty[0].path, "readme.txt");
  assert.equal(childB.dirty[0].working, "M");
  assert.equal(childB.count, 1);
  assert.equal(childA.count, 0);
  const save = { ...preview, op: "deliveryFreeze" as const, key: view.key };
  const frozen = await call(save);
  assert.equal((await call({ op: "workDelivery", id })).edition, 1);
  await assert.rejects(call(save), /变化/);
  assert.deepEqual(readFileSync(index), before);
  assert.equal(statSync(index).mtimeMs, time);
  assert(!JSON.stringify(frozen).includes(sample.dir));
  assert(!JSON.stringify(frozen).includes("子模块的本机未提交内容"));
  const old = await call(preview);
  sample.web.branch("main");
  await assert.rejects(call({ ...save, key: old.key }), /变化/);
  const fresh = await call(preview);
  assert.equal(
    fresh.trees.find((x) => x.id === parent.id)?.head,
    sample.web.base,
  );
  await call({ ...save, key: fresh.key });
  const again = restart();
  assert.deepEqual(
    await again({ op: "deliveryRead", id, version: 1 }),
    JSON.parse(JSON.stringify(frozen)),
  );
  assert.equal((await again({ op: "deliveryRead", id }))?.version, 2);
  await assert.rejects(again({ op: "deliveryRead", id, version: 3 }), /不可用/);
  await again({ op: "workRemove", id });
  await assert.rejects(again({ op: "deliveryRead", id }), /移除/);
});
test("08a 不接受临时路径、任意 Git 表达式、越界仓库和确认后替换的目录", async (t) => {
  const { call, id, choices, sample } = await prepare(t);
  const repo = choices[0].repo;
  const preview = {
    op: "deliveryPreview" as const,
    id,
    choices: [{ repo, target: "main" }],
  };
  assert(
    !request.safeParse({
      ...preview,
      choices: [{ repo, target: "main", path: sample.dir }],
    }).success,
  );
  assert(
    !request.safeParse({
      ...preview,
      choices: [{ repo, target: "main", base: "HEAD~1" }],
    }).success,
  );
  await assert.rejects(
    call({ ...preview, choices: [{ repo, target: "main~2" }] }),
    /目标分支/,
  );
  await assert.rejects(
    call({
      ...preview,
      choices: [{ repo, target: "main", base: "0".repeat(40) }],
    }),
    /基线/,
  );
  await assert.rejects(
    call({ ...preview, choices: [...choices, ...choices] }),
    /一次/,
  );
  await assert.rejects(
    call({ ...preview, choices: [{ repo: randomUUID(), target: "main" }] }),
    /已关联/,
  );
  const first = await call({ ...preview, choices });
  const old = sample.h5.path + "-old";
  renameSync(sample.h5.path, old);
  symlinkSync(old, sample.h5.path);
  await assert.rejects(
    call({ op: "deliveryFreeze", id, choices, key: first.key }),
    /不可用/,
  );
  assert.equal(await call({ op: "deliveryRead", id }), null);
});
test("08a 关联真实轮次与选中需求节点，拒绝不同检出和已变化的需求修订，未提交路径脱敏", async (t) => {
  const { call, db, id, choices, sample, space, repos } = await prepare(t);
  const chat = await deliveryChat(db, sample.h5.path);
  await call({ op: "workSave", data: { ...space, threads: [chat.id] } });
  const seed = {
    canvas: randomUUID(),
    requestId: randomUUID(),
    revision: 0,
    action: { kind: "新建" as const, goal: "独立交付", scope: "不复制正文" },
  };
  const review = await call({ ...seed, op: "demandPreview" });
  await call({
    ...seed,
    op: "demandDecide",
    accept: true,
    ticket: review.ticket,
  });
  const canvas = seed.canvas,
    revision = 1;
  const [node] = await call({ op: "deliveryNodes", canvas, revision });
  const selected = choices.find(
    (x) => x.repo === repos.find((r) => r.name === "h5")!.id,
  )!;
  const choice = {
    ...selected,
    thread: chat.id,
    demand: { canvas, node: node.id, revision },
  };
  writeFileSync(join(sample.h5.path, ".env"), "EXAMPLE_LOCAL=yes");
  const preview = { op: "deliveryPreview" as const, choices: [choice], id };
  const view = await call(preview);
  assert.equal(view.trees[0].baseSource, "本轮起点");
  assert.equal(view.trees[0].chat?.turn, chat.turn);
  assert.equal(view.trees[0].demand?.node, node.id);
  assert.doesNotMatch(
    JSON.stringify(view),
    /不应进入清单|不复制正文|EXAMPLE_LOCAL|\.env/,
  );
  await assert.rejects(
    call({
      ...preview,
      choices: [{ ...choice, repo: repos.find((r) => r.name === "web")!.id }],
    }),
    /工作树/,
  );
  const next = {
    canvas,
    requestId: randomUUID(),
    revision,
    action: {
      kind: "拆解" as const,
      parent: canvas,
      names: ["补验"],
      chain: false,
    },
  };
  const card = await call({ ...next, op: "demandPreview" });
  await call({
    ...next,
    op: "demandDecide",
    ticket: card.ticket,
    accept: true,
  });
  await assert.rejects(
    call({ ...preview, op: "deliveryFreeze", key: view.key }),
    /变化/,
  );
});

test("08b 过期引用不代远端，父仓落后、子仓未提交、分支名和同分支错版本并列，预检仅读", async (t) => {
  const { db, call, sample, id, space, repos, choices, preview, task, rows } =
    await prepare(t);
  const { h5, web } = deliveryProofs(db, sample);
  await call({ op: "workSave", data: { ...space, runs: [web.id, h5.id] } });
  for (const [name, b] of [
    ["web", web],
    ["h5", h5],
  ] as const)
    choices.find(
      (x) => x.repo === repos.find((r) => r.name === name)!.id,
    )!.build = b.id;
  const draft = await call(preview);
  await call({ ...preview, op: "deliveryFreeze", key: draft.key });
  const before = [
    db.records("repo"),
    db.records("deliveryEdition"),
    db.builds(),
  ];
  const command = { op: "deliveryCheck" as const, id, version: 1 };
  const report = await call(command);
  const parent = report.rows.find((r) => r.name === "web")!;
  assert.match(
    parent.tracking!,
    new RegExp(sample.web.base + ".*远端现状未知"),
  );
  assert.equal(
    parent.checks.find((x) => x.name === "子模块 A")?.state,
    "已变化",
  );
  assert.equal(parent.checks.find((x) => x.name === "构建")?.state, "缺少证据");
  assert.match(
    parent.checks.find((x) => x.name === "构建")!.detail,
    /实际版本未知/,
  );
  assert(
    report.rows
      .find((r) => r.name === "B")
      ?.checks.some((x) => x.name === "未提交" && x.detail.includes("1 项")),
  );
  assert.equal(report.rows.find((r) => r.name === "h5")?.state, "一致");
  assert.deepEqual(
    [db.records("repo"), db.records("deliveryEdition"), db.builds()],
    before,
  );
  db.putBuild({
    ...h5,
    revision: buildVersion(h5, h5.queue, [{ SHA1: sample.h5.base }]),
  });
  db.replace(
    task.id,
    rows.map((x) => (x.code === "!21" ? { ...x, sha: sample.web.base } : x)),
  );
  const changed = await call(command);
  assert.equal(
    changed.rows
      .find((r) => r.name === "h5")
      ?.checks.find((x) => x.name === "构建")?.state,
    "已变化",
  );
  assert.equal(
    changed.rows
      .find((r) => r.name === "web")
      ?.checks.find((x) => x.name === "MR")?.state,
    "已变化",
  );
  db.putBuild({ ...h5, queue: 90 });
  // 同一 MR 的旧快照即使来自成功任务，也不能为失败任务保留的最新行背书。
  const older = { ...task, id: randomUUID(), name: "重叠但较旧的任务" };
  db.putTask(older);
  db.replace(older.id, rows);
  db.putTask({ ...task, last: 2, error: "来源失败" });
  assert.equal(db.checklist()[0].sources.length, 2);
  assert(
    deliveryItems(db, space)
      .filter((x) => x.kind === "MR")
      .every((x) => x.unknown),
  );
  const clash = await call(command);
  assert.equal(
    clash.rows
      .find((r) => r.name === "h5")
      ?.checks.find((x) => x.name === "构建")?.state,
    "冲突",
  );
  assert.equal(
    clash.rows.find((r) => r.name === "h5")?.checks.find((x) => x.name === "MR")
      ?.state,
    "缺少证据",
  );
  assert(!JSON.stringify(clash).includes("https://"));
});
test("08b 变更一份交付提交只要求关联节点和上游父仓重新核对，不让旧签收覆盖新清单", async (t) => {
  const { db, call, sample, id, space, plan, preview } = await prepare(t);
  let p = syncMRs(plan, candidates(space, db.checklist()), true);
  for (const m of p.mrs!) p = chooseMR(p, m.identity, "本次目标");
  const saved = await call({ op: "flowSave", plan: p });
  const one = await call(preview);
  await call({ ...preview, op: "deliveryFreeze", key: one.key });
  const before = deliveryItems(db, space);
  sample.a.branch("main");
  const two = await call(preview);
  await call({ ...preview, op: "deliveryFreeze", key: two.key });
  const after = deliveryItems(db, space);
  assert.equal((await call({ op: "workDelivery", id })).edition, 2);
  assert(scopeChanges(before, after).length);
  for (const m of saved.mrs!) {
    const node = saved.nodes.find(
      (x) => x.subject === m.subject && x.kind === "审核",
    )!;
    const diff = scopedChanges(before, after, saved, node);
    if (m.repo === "demo/h5") assert.deepEqual(diff, []);
    else assert(diff.some((x) => x.includes("交付版本 A")));
  }
  const lost = await call({ op: "deliveryCheck", id, version: 1 });
  assert.equal(lost.rows.find((r) => r.name === "A")?.state, "已变化");
  assert.equal(
    lost.rows
      .find((r) => r.name === "h5")
      ?.checks.find((x) => x.name === "工作树")?.state,
    "一致",
  );
});

test("08c 正式签收复核当前检出和指定构建，旧报告不可覆盖新版本，保留缺陷与签收历史", async (t) => {
  const sample = sampleCheckouts();
  t.after(() => sample.close());
  const f = flowFixture(t),
    { db, engine } = f;
  const { id, space, plan, choices, repos, auth, task } = await deliverySetup(
    db,
    sample,
  );
  const { h5 } = deliveryProofs(db, sample);
  const repo = repos.find((r) => r.name === "h5")!.id;
  const selected = choices.find((c) => c.repo === repo)!;
  const zen = {
    ...auth,
    id: randomUUID(),
    s: 1 as const,
    host: "https://bug.example.invalid",
    name: "本地缺陷",
  };
  db.putAuth(zen);
  const conn = { ...zen, id: randomUUID(), authId: zen.id };
  db.putConn(conn);
  const bug = {
    ...task,
    id: randomUUID(),
    s: 1 as const,
    conn: conn.id,
    name: "关联缺陷",
  };
  db.putTask(bug);
  db.replace(bug.id, [
    {
      s: 1,
      key: "43",
      code: "#43",
      title: "验证",
      repo: "demo",
      who: "demo",
      updated: "now",
      status: "已解决",
      story: "5635",
      productId: "1",
      url: zen.host + "/bug-view-43.html",
    },
  ]);
  const chosen = {
    ...space,
    members: [selected.mr!, db.checklist().find((x) => x.s === 1)!.identity],
    runs: [h5.id],
    roots: [repo],
  };
  await engine.handle({ op: "workSave", data: chosen });
  const preview = {
    op: "deliveryPreview" as const,
    id,
    choices: [{ ...selected, build: h5.id }],
  };
  /** 每次固定形成独立签收范围，即使代码提交未变化。 */
  async function save() {
    const draft = (await engine.handle(
      preview,
    )) as import("../../packages/protocol/src").DeliveryEdition;
    await engine.handle({ ...preview, op: "deliveryFreeze", key: draft.key });
  }
  await save();
  const p = syncMRs(plan, candidates(chosen, db.checklist()), true);
  assert.equal(p.subjects.length, 1);
  p.subjects[0].job = h5.job.join("/");
  p.subjects[0].environment = "TEST";
  const ready = await f.preview(p);
  assert.deepEqual(ready.issues, []);
  const run = await supply(await f.start(ready), async (r, n, proof) =>
    f.post(r, n, proof.job ? { ...proof, number: String(h5.number) } : proof),
  );
  assert.equal(run.report?.grade, "通过");
  const sign = {
    op: "flowSign" as const,
    id: run.id,
    at: run.report!.time,
    by: "本人",
    reason: "核对独立构建",
    exceptions: [],
  };
  sample.h5.branch("main");
  await assert.rejects(f.call(sign), /重新预检/);
  assert.equal((await f.read(run.id)).signed, undefined);
  sample.h5.branch("feature");
  const signed = await f.call(sign);
  assert.equal(signed.signed?.by, "本人");
  /** 查看当版交付状态，不把新清单的预检结果写回来。 */
  async function read(version: number) {
    return (
      (await engine.handle({
        op: "deliveryCheck",
        id,
        version,
      })) as import("../../packages/protocol/src").DeliveryCheck
    ).summary!;
  }
  const report = await read(1);
  assert.equal(report.run?.signed, signed.signed?.time);
  assert.deepEqual(report.gaps, []);
  assert.equal(report.bugs?.[0].title, "demo #43");
  assert(
    (
      (await engine.handle({
        op: "workDelivery",
        id,
      })) as import("../../packages/protocol/src").DeliveryView
    ).current,
  );
  await save();
  assert.equal((await read(2)).run, undefined);
  assert.equal((await read(1)).run?.signed, signed.signed?.time);
  assert(
    !(
      (await engine.handle({
        op: "workDelivery",
        id,
      })) as import("../../packages/protocol/src").DeliveryView
    ).current,
  );
  db.replace(bug.id, []);
  assert.equal((await read(1)).bugs?.[0].title, "demo #43");
  await save();
  assert.match((await read(3)).gaps.join(" "), /Bug 43.*未知/);
});
