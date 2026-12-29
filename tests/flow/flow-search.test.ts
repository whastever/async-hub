import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  builtinAgents,
  builtinSkills,
  editable,
  type RecentAction,
} from "../../packages/protocol/src";
import { describeAction } from "../../apps/desktop/src/main/app/recent";
import { flowFixture, examplePlan, supply } from "./flow-fixture";
test("0.8 A2 名称、版本和需求号能找回实际运行，不查证据、输入或角色说明", async (t) => {
  const f = flowFixture(t),
    plan = examplePlan(["web"]);
  plan.name = "退款流程";
  plan.inputs = "私有附件内容";
  const p = await f.preview(plan);
  const run = await supply(await f.start(p), f.post);
  const v2 = await f.preview(editable(run.plan));
  const hits = async (query: string) =>
    (await f.call({ op: "flowSearch", query })).hits;
  assert.equal((await hits("退款")).length, 3);
  const pair = await hits("5635 v1");
  assert.deepEqual(
    pair.map((x) => x.kind),
    ["编排计划", "编排运行"],
  );
  assert.equal(pair[1].id, run.id);
  const top = await f.call({ op: "flowSearch", query: "5635 v1", limit: 1 });
  assert.deepEqual(top.hits, pair.slice(0, 1));
  assert.equal((await hits("退款 v2"))[0].version, v2.plan.version);
  for (const term of [
    "私有附件内容",
    "测试证据",
    "已核对",
    "%",
    "' OR 1",
    "v10",
  ])
    assert.equal((await hits(term)).length, 0);
  assert((await hits(builtinSkills[0].name)).some((x) => x.kind === "技能"));
  assert((await hits("单端检查")).some((x) => x.kind === "子流程"));
  const data = await f.call({ op: "flowRead", id: run.id });
  assert.deepEqual(data, run);
});
test("0.8 A2 角色历史精确查找，删除提示，最近操作只含目标且不重放", async (t) => {
  const f = flowFixture(t);
  const a = {
    ...builtinAgents[1],
    id: randomUUID(),
    name: "退款复核",
    duty: "私有职责不检索",
  };
  await f.call({ op: "flowAgent", agent: a });
  await f.call({ op: "flowAgent", agent: { ...a, name: "第二轮复核" } });
  const original = await f.call({ op: "flowAgentRead", id: a.id, revision: 1 });
  assert.equal(original.name, "退款复核");
  const search = await f.call({
    op: "flowSearch",
    query: "复核 v2",
    kind: "智能体",
  });
  assert.deepEqual(
    search.hits.map((x) => x.id),
    [a.id],
  );
  assert.equal(
    (await f.call({ op: "flowSearch", query: "私有职责" })).hits.length,
    0,
  );
  await f.call({ op: "flowAgentRemove", id: a.id });
  await assert.rejects(
    f.call({ op: "flowAgentRead", id: a.id, revision: 1 }),
    /已移除/,
  );
  const row: RecentAction = describeAction(
    {
      op: "flowProof",
      id: a.id,
      node: "B.web",
      epoch: randomUUID(),
      proof: { facts: "秘密说明", citation: "私有原单" },
    },
    { error: "不展示" },
    false,
  )!;
  assert.equal(row.target, "flow");
  assert.equal(row.id, a.id + "/B.web");
  assert.doesNotMatch(JSON.stringify(row), /秘密|原单|不展示/);
  assert.equal(
    describeAction({ op: "flowSearch", query: "不应记录" }, null, false),
    undefined,
  );
});
