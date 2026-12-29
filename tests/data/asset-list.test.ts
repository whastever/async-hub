import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { builtinAgents, refOf } from "../../packages/protocol/src";
import { flowFixture, examplePlan } from "../flow/flow-fixture";
import { Store } from "../../apps/engine/src/store";
import { seedDelivery } from "../engine/iteration-fixture";
test("0.8 R9 计划保留旧技能和依赖，清单区分缺失、停用与仅快照，普通导出不夹带私有说明", async (t) => {
  const f = flowFixture(t);
  seedDelivery(f.db);
  const skill = await f.call({
    op: "flowSkillSave",
    data: {
      id: randomUUID(),
      version: 0,
      name: "验收单据",
      description: "从证据核对状态",
      instructions: "仅留在技能库的正文",
      tools: ["人工举证"],
      needs: [{ id: "evidence", version: 1 }],
    },
  });
  const agent = {
    ...builtinAgents.find((a) => a.id === "person")!,
    id: randomUUID(),
    skills: [refOf(skill)],
  };
  await f.call({ op: "flowAgent", agent });
  const plan = examplePlan(["web"]);
  plan.nodes[1].agent = agent.id;
  plan.nodes[1].skills = [refOf(skill)];
  await f.preview(plan);
  await f.call({
    op: "flowSkillSave",
    data: { ...skill, name: "验收单据升级" },
  });
  const assets = f.db.assets.read(f.db);
  const read = () =>
    f.db.assets
      .read(f.db)
      .refs.find((r) => r.from.startsWith("计划") && r.to.includes(skill.id));
  assert.equal(read()?.status, "旧版");
  assert.ok(
    assets.refs.some(
      (r) => r.from.startsWith("计划") && r.to.startsWith("evidence@1"),
    ),
  );
  assert.equal(assets.rows.find((x) => x.category === "skills")?.count, 2);
  assert.equal(assets.rows.find((x) => x.category === "plans")?.count, 1);
  assert.equal(assets.rows.filter((x) => x.light).length, 2);
  assert.equal(assets.portable, undefined);
  assert.doesNotMatch(
    JSON.stringify([assets, f.engine.export()]),
    /仅留在技能库的正文|cipher|private-token/,
  );
  await f.call({ op: "flowSkillToggle", id: skill.id, disabled: true });
  assert.equal(read()?.status, "已停用");
  f.db.dropRecord("skill", skill.id + "@1");
  assert.equal(read()?.status, "仅快照");
  assert.ok(
    f.db.assets
      .read(f.db)
      .refs.some((r) => r.from.startsWith("智能体") && r.status === "缺失"),
  );
});
test("0.8 R9 只计算本库迁移保护文件，不把目录、软链接、同机保护当作换机记录", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-asset-")),
    file = join(dir, "hub.sqlite"),
    db = new Store(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(file + ".backup-1800000000000", "1234");
  symlinkSync(file, file + ".backup-1900000000000");
  writeFileSync(file + ".backup-not-a-copy", "secret");
  const list = db.assets.read(db);
  assert.deepEqual(list.migration, { time: 1800000000000, count: 1, bytes: 4 });
  assert.equal(list.portable, undefined);
  assert.equal(JSON.stringify(list).includes(dir), false);
});
