import { test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import {
  request,
  exampleWorkflow,
  type DemandPreview,
  type DemandView,
  type Result,
  type Request,
} from "../../packages/protocol/src";
import { flowFixture } from "../flow/flow-fixture";

test("T6.7 同名不同产品只能关联所选工作区，重绑后的旧卡片不能沿用", async (t) => {
  const { engine } = flowFixture(t);
  const call = <T extends Request>(m: T) =>
    engine.handle(request.parse(m)) as Promise<Result<T>>;
  const first = {
    id: randomUUID(),
    name: "消息中心",
    number: "123",
    product: "1",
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
  const second = { ...first, id: randomUUID(), product: "2" };
  for (const data of [first, second]) await call({ op: "workSave", data });
  const projects = (await call({ op: "knowledgeIndex" })).projects;
  const a = projects.find((p) => p.space === first.id)!,
    b = projects.find((p) => p.space === second.id)!;
  assert.notEqual(a.key, b.key);
  const plan = { ...exampleWorkflow(), space: first.id };
  const requestId = randomUUID(),
    canvas = randomUUID();
  const action = {
    kind: "新建",
    goal: first.name,
    scope: "",
    project: a.key,
    plan,
  } as const;
  const incoming = {
    op: "demandPreview",
    canvas,
    requestId,
    action,
    revision: 0,
  } as const;
  await assert.rejects(
    call({ ...incoming, action: { ...action, project: b.key } }),
    /不一致/,
  );
  const preview: DemandPreview = await call(incoming);
  assert.ok(preview.summary.join("").includes(a.name));
  await call({ op: "workSave", data: { ...first, product: "3" } });
  await assert.rejects(
    call({
      ...incoming,
      op: "demandDecide",
      ticket: preview.ticket,
      accept: true,
    }),
    /失效/,
  );
  assert.deepEqual(await call({ op: "demandIndex" }), []);
  const local = {
    ...incoming,
    requestId: randomUUID(),
    action: { ...action, project: undefined },
  };
  const accepted = await call(local);
  await call({
    ...local,
    op: "demandDecide",
    ticket: accepted.ticket,
    accept: true,
  });
  const view: DemandView = await call({ op: "demandRead", canvas });
  assert.equal(view.project, undefined);
  assert.equal(view.plan?.id, plan.id);
  assert.equal(view.nodes.length, plan.nodes.length + 1);
  assert.equal(view.rooms[0].id, canvas);
});
