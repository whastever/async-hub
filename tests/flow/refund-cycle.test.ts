import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applySeed,
  builtinAgents,
  builtinSkills,
  builtins,
  bindRecipe,
  refOf,
  nodeGuides,
  appendReport,
  briefDraft,
  candidates,
  categories,
  differences,
  editable,
  mrGaps,
  parseSeed,
  planFromSource,
  releasePlan,
  requirementGaps,
  stepOf,
  syncMRs,
  traceEvidence,
  type FlowRun,
  type TaskSeed,
  type DeliveryView,
  type SavedPlan,
  type Repository,
  type Workspace,
} from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";
import { facts, dailyDraft } from "../../apps/engine/src/brief/brief";
import { capturePortable } from "../../apps/engine/src/data/portable-history";
import { readPortable, writePortable } from "../../apps/engine/src/data/portable-file";
import { RestoreDesk } from "../../apps/engine/src/data/restore";
import { flowFixture, supply } from "./flow-fixture";
import { seedDelivery, mergedRefund } from "../engine/iteration-fixture";
type Fixture = ReturnType<typeof flowFixture>;
/** 不对不通过的结论签例外。每次只核对当次报告。 */
function accept(f: Fixture, r: FlowRun) {
  return f.call({
    op: "flowSign",
    id: r.id,
    at: r.report!.time,
    by: "本机验收人",
    reason: "已核实两个目标版本和原始要求",
    exceptions: [],
  });
}
/** Web、H5 各自提交均成功。第一轮只有必填不同，整体要求须按实际差异重新举证。 */
async function compare(f: Fixture, r: FlowRun, corrected: boolean) {
  /** 技能只提供方法，实测提交后必须再由本人按原结论核对。 */
  async function review(run: FlowRun, node: string) {
    const step = stepOf(run, node);
    if (step.state !== "待复核") return run;
    return f.call({
      op: "flowReview",
      id: run.id,
      node,
      epoch: step.epoch,
      decision: node === "proof.R1" && !corrected ? "不通过" : "通过",
      reviewer: "本机复核人",
      reason: "逐项对照字段、场景和实际版本",
      adoption: "采纳",
    });
  }
  for (const s of r.plan.subjects) {
    const id = "S." + s.id;
    if (stepOf(r, id).state === "待举证")
      r = await f.post(r.id, id, {
        citation: s.name + " 界面实测 " + s.sha,
        component: s.name,
        version: s.sha,
        condition: r.plan.parity!.condition,
        environment: s.environment,
        submission: "保存成功",
        facts: "退回并重提",
        complete: true,
        manual: "通过",
        fields: [
          {
            name: "举证",
            visible: true,
            required: corrected || s.id === "web",
            initial: "",
          },
          { name: "备注", visible: true, required: false, initial: "" },
        ],
      });
    r = await review(r, id);
  }
  return supply(r, async (id, node, p) =>
    review(
      await f.post(id, node, {
        ...p,
        citation: "本机字段清单 · " + node,
        manual: node === "proof.R1" && !corrected ? "不通过" : "通过",
        facts:
          node === "proof.R1"
            ? corrected
              ? "两端均必填"
              : "Web 必填，H5 选填"
            : "Web 备注无默认文字",
      }),
      node,
    ),
  );
}
test("1.0 联合验收 · 退款差异、最小补验、合并构建、日报与新机恢复", async (t) => {
  const f = flowFixture(t),
    { db } = f;
  const { space, task, rows, plan } = seedDelivery(db);
  const view = async () =>
    (await f.engine.handle({
      op: "workDelivery",
      id: space.id,
    })) as DeliveryView;
  assert.equal((await view()).items.filter((x) => x.pending).length, 1);
  const raw = {
    id: randomUUID(),
    time: Date.now(),
    ...parseSeed(
      "退款",
      "目标：双端退款\n范围：Web 与 H5\n约束：仅使用本机材料\n验收：两端举证均为必填\n验收：Web 备注默认为空",
    ),
  };
  await f.engine.handle({ op: "taskSeed", data: raw });
  const seed = db.record<TaskSeed>("seed", raw.id)!;
  const scope = {
    ...releasePlan([]),
    space: space.id,
    spaceAuth: space.authId,
    product: space.product,
    story: space.number,
  };
  const pending = syncMRs(scope, candidates(space, db.checklist()), true);
  assert(mrGaps(pending).length);
  const blocked = await f.preview(pending);
  await assert.rejects(f.start(blocked));
  assert.equal(db.records("flow").length, 0);
  // 明确选中根技能及复用模板，和仅将技能挂在角色目录的情况区分开。
  const skill = await f.call({
    op: "flowSkillSave",
    data: {
      ...builtinSkills.find((s) => s.id === "parity")!,
      id: randomUUID(),
      version: 0,
      name: "退款举证复核",
      needs: [{ id: "parity", version: 1 }],
    },
  });
  const role = {
    ...builtinAgents.find((a) => a.id === "person")!,
    id: randomUUID(),
    name: "退款复核人",
    skills: [refOf(skill)],
  };
  await f.call({ op: "flowAgent", agent: role });
  const base = builtins.find((x) => x.id === "component")!;
  const recipe = await f.call({
    op: "recipeSave",
    data: {
      ...base,
      id: randomUUID(),
      title: "退款单端核对",
      version: 0,
      steps: base.steps.map((x) => ({
        ...x,
        skills: [{ id: "parity", version: 1 }],
      })),
    },
  });
  const recipes = await f.call({ op: "recipeIndex" });
  const dual = ["web", "h5"].reduce(
    (draft, id) => bindRecipe(draft, id, recipe, recipes),
    planFromSource("双端一致性", plan, seed),
  );
  Object.assign(
    dual.nodes.find((n) => n.id === "proof.R1")!,
    { agent: role.id, skills: [refOf(skill)], deps: ["S.web", "S.h5"] },
  );

  dual.name = "双端退款 · 一致性";
  dual.parity!.condition = "P03 自采退回重提";
  dual.parity!.fields = ["举证", "备注"];
  dual.subjects.forEach(
    (s) => (s.sha = s.id === "web" ? "merged-web" : "sha-23"),
  );
  dual.criteria.find((c) => c.id === "R1")!.fields = ["举证"];
  dual.criteria.find((c) => c.id === "R2")!.fields = ["备注"];
  Object.assign(
    dual.nodes.find((n) => n.id === "proof.R2")!,
    { subject: "web", deps: ["S.web"] },
  );
  const first = await compare(f, await f.start(await f.preview(dual)), false);
  assert.deepEqual(requirementGaps(first.plan), []);
  for (const id of ["S.web", "S.h5"])
    assert.equal(stepOf(first, id).current?.grade, "通过");
  assert.equal(first.report?.grade, "不通过");
  assert.deepEqual(differences(first.plan, first.steps)[0].requirements, [
    "R1",
  ]);
  assert.match(first.report!.body, /必填不同，Web 是，H5 否 · 关联要求 R1/);
  assert.equal(db.flowHome().rows[0].action?.title, "核对例外或补验");
  await assert.rejects(accept(f, first), /例外/);
  f.advance(60000);
  // 在同一条工作区记录更新 H5 提交与仓库，保持两次构建只指向本轮交付目标。
  const newSha = "sha-23-v2";
  db.replace(
    task.id,
    rows.map((r) => (r.code === "!23" ? { ...r, sha: newSha } : r)),
  );
  const h5 = db.records<Repository>("repo").find((r) => r.name === "h5")!;
  db.putRecord("repo", h5.id, { ...h5, sha: newSha });
  const current = editable(first.plan);
  current.subjects.find((x) => x.id === "h5")!.sha = newSha;
  const preview = await f.preview(current, first.id);
  assert.deepEqual(preview.reuse.sort(), ["S.web", "proof.R2"]);
  const fixed = await compare(f, await f.start(preview), true);
  assert.equal(fixed.report?.grade, "通过");
  assert.equal(stepOf(fixed, "S.web").reused, first.id);
  assert.equal(stepOf(fixed, "S.h5").reused, undefined);
  assert.equal(stepOf(fixed, "proof.R1").reused, undefined);
  assert.deepEqual(
    traceEvidence(fixed, "S.h5", first)!
      .fields.filter((x) => x.changed)
      .map((x) => x.key)
      .sort(),
    ["实际版本", "字段 1 · 举证", "证据出处"].sort(),
  );
  const signed = await accept(f, fixed);
  const parent = await f.read(first.id);
  assert.equal(parent.archived?.replacement, signed.id);
  assert.equal(parent.report?.grade, "不通过");
  assert.equal(db.flowHome().waiting, 0);
  assert.equal((await view()).current, false);
  // 交付检查引用已签的双端证据，不能用双端检查代替三条独立审核和两个构建。
  const latest = syncMRs(
    { ...scope, id: randomUUID() },
    candidates(space, db.checklist()),
    true,
  );
  const release = applySeed(mergedRefund(latest), seed);
  release.name = "双端退款 · 提测";
  assert.deepEqual(mrGaps(release), []);
  const start = await f.preview(release);
  assert.deepEqual(start.issues, []);
  const result = await supply(await f.start(start), async (id, node, p) =>
    f.post(
      id,
      node,
      node === "D"
        ? { ...p, pending: ["#43"] }
        : node.startsWith("proof.")
          ? {
              ...p,
              citation: signed.id + " / " + node,
              facts: stepOf(signed, node).current!.proof!.facts,
            }
          : p,
    ),
  );
  assert.equal(result.report?.grade, "通过");
  assert.match(result.report!.body, /仍需验证 #43/);
  assert.equal((await view()).current, false);
  const final = await accept(f, result);
  assert.equal(db.flowHome().waiting, 0);
  const check = await view();
  assert.equal(check.compared, final.id);
  assert.equal(check.current, true);
  assert.equal(new Set(check.targets.map((x) => x.reviewId)).size, 3);
  assert.equal(new Set(check.targets.map((x) => x.buildId)).size, 2);
  assert.equal(check.items.filter((x) => x.kind === "构建").length, 2);
  assert.match(check.next!, /待验证/);
  const query = {
    space: space.id,
    kind: "日报" as const,
    from: first.started,
    to: final.signed!.time + 1,
  };
  const report = await facts(db, query);
  const chosen = report.items.filter(
    (x) => x.owner === "本人" && x.label.includes("签收"),
  );
  assert.equal(chosen.length, 2);
  assert(report.items.some((x) => x.owner === "系统"));
  const draft = await dailyDraft(db, first.started, randomUUID(), space.id);
  const added = briefDraft.parse({
    ...draft,
    ...appendReport(draft, query, chosen, [], "本人确认"),
  });
  assert.doesNotMatch(added.text, /系统 ·/);
  assert.equal(appendReport(added, query, chosen, [], ""), undefined);
  await f.engine.handle({ op: "briefSave", data: added });
  const directory = mkdtempSync(join(tmpdir(), "refund-restore-")),
    file = join(directory, "hub.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pack = capturePortable(db, [...categories], "1.0.0", Date.now());
  const pass = randomUUID(),
    out = await writePortable(directory, pass, pack);
  const clean = new Store(file);
  try {
    const desk = new RestoreDesk(clean);
    const trial = desk.inspect(
      await readPortable(join(directory, out.name), pass),
    );
    assert.deepEqual(
      trial.lines.filter((x) => x.action === "跳过"),
      [],
    );
    assert.equal(clean.tasks().length, 0);
    desk.apply(trial.ticket);
  } finally {
    clean.close();
  }
  const dest = new Store(file),
    actions: string[] = [];
  const engine = new Engine(dest, {
    ...f.host,
    notify: () => actions.push("通知"),
    open: () => actions.push("外链"),
    unlock: async () => {
      actions.push("解密");
      throw Error("无授权");
    },
  });
  try {
    engine.tick();
    assert.deepEqual(actions, []);
    assert.equal(dest.auths().length, 0);
    assert.equal(dest.tasks().length, 2);
    assert(dest.tasks().every((x) => !x.on && !dest.conn(x.conn).active));
    assert.equal(dest.records<Workspace>("workspace")[0].roots.length, 0);
    for (const kind of ["ruleQueue", "flow", "flowSummary", "ruleScope"])
      assert.deepEqual(dest.records(kind), []);
    assert.equal(dest.builds().length, 0);
    assert.equal(dest.records("brief").length, 1);
    assert.equal(dest.records("plan").length, pack.data.plans!.length);
    const prior = dest
      .records<SavedPlan>("plan")
      .find((p) => p.name === dual.name && p.version === 2)!;
    assert.equal(prior.parity?.fields.length, 2);
    assert.deepEqual(prior.criteria.find((x) => x.id === "R1")?.fields, [
      "举证",
    ]);
    assert.deepEqual(
      prior.seedTrace?.items.map((r) => r.origin),
      [4, 5],
    );
    assert.deepEqual(
      prior.subjects.map((s) => s.recipe?.id),
      [recipe.id, recipe.id],
    );
    assert.equal(dest.records("recipe").length, 1);
    assert.equal(dest.records("agent").length, 1);
    assert.equal(dest.records("skill").length, 1);
    const target = prior.nodes.find((n) => n.id === "proof.R1")!;
    assert.equal(target.agent, role.id);
    assert.deepEqual(
      nodeGuides(prior, target).map((s) => s.id),
      ["evidence", "parity", skill.id],
    );
    await assert.rejects(
      engine.handle({
        op: "flowPreview",
        id: prior.id,
        version: prior.version,
      }),
      /换机计划/,
    );
    const archive = dest.records<{ item: { title: string; body: string } }>(
      "archive",
    );
    assert(
      archive.some(
        (x) =>
          x.item.title.includes("报告") &&
          x.item.body.includes("举证 · 必填不同"),
      ),
    );
    assert(archive.some((x) => x.item.body.includes("原签收人 本机验收人")));
    assert.deepEqual(actions, []);
  } finally {
    engine.close();
  }
});
