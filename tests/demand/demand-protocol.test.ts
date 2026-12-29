import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  request,
  exampleWorkflow,
  demandKinds,
  demandEvent,
  type DemandBoard,
  type DemandPreview,
} from "../../packages/protocol/src";
import {
  inspectDemand,
  addNode,
  importPlan,
} from "../../apps/engine/src/demand/demand-graph";
import { flowFixture } from "../flow/flow-fixture";

/** 仅给出目标，构造不需要外部项目或执行身份的草稿。 */
export function draftBoard(): DemandBoard {
  const b: DemandBoard = {
    id: randomUUID(),
    original: "未读提醒",
    revision: 1,
    main: 1,
    nodes: [],
    rooms: [],
    marks: [],
  };
  const root = addNode(b, b.original, undefined, b.id);
  root.goal = b.original;
  return b;
}
test("T6.1 单一目标经共享协议建立无授权的独立需求，事件可定位", async (t) => {
  const { engine, db } = flowFixture(t);
  const canvas = randomUUID(),
    attrs = {
      canvas,
      revision: 0,
      requestId: randomUUID(),
      action: { kind: "新建", goal: "消息提醒", scope: "" },
    };
  const msg = { op: "demandPreview", ...attrs };
  const preview = (await engine.handle(request.parse(msg))) as DemandPreview;
  assert.ok(preview.issues.some((x) => x.includes("缺验收")));
  assert.equal(db.records("demand").length, 0);
  await engine.handle(
    request.parse({
      ...msg,
      op: "demandDecide",
      ticket: preview.ticket,
      accept: true,
    }),
  );
  const b = db.record<DemandBoard>("demand", canvas)!;
  assert.equal(b.original, "消息提醒");
  assert.equal(b.nodes[0].id, b.rooms[0].node);
  assert.equal(b.nodes[0].binding, undefined);
  assert.deepEqual(db.record("demandVersion", canvas + ":1"), b);
  const event = demandEvent.parse(db.record("demandEvent", canvas + ":1"));
  assert.equal(event.room, canvas);
  assert.equal(event.requestId, attrs.requestId);
  assert.equal(
    demandEvent.safeParse({ ...event, kind: "强制执行" }).success,
    false,
  );
  for (const extra of [
    { accepted: true },
    { binding: {} },
    { simulate: true },
    { tool: "GitLab" },
  ])
    assert.equal(
      request.safeParse({ ...msg, action: { ...attrs.action, ...extra } })
        .success,
      false,
    );
});
test("T6.1 混合节点不能借编辑自授身份或越权派发工具", () => {
  const b = draftBoard();
  for (const kind of demandKinds) addNode(b, kind, b.id).kind = kind;
  const issues = inspectDemand(b);
  assert.equal(issues.filter((i) => i.includes("未授权")).length, 2);
  b.nodes[1].tool = "GitLab";
  assert.throws(() => inspectDemand(b), /工具超出/);
  delete b.nodes[1].tool;
  b.nodes[1].binding = { attempt: randomUUID(), branch: b.id, revision: 1 };
  assert.throws(() => inspectDemand(b), /执行绑定/);
  const msg = {
    op: "demandPreview",
    canvas: b.id,
    requestId: randomUUID(),
    revision: 1,
    action: {
      kind: "编辑",
      node: b.nodes[1].id,
      parent: b.id,
      details: b.nodes[1],
    },
  };
  assert.equal(request.safeParse(msg).success, false);
});
test("T6.1 拒绝错误归属、依赖、未来修订及跨会话标记", () => {
  const b = draftBoard(),
    x = addNode(b, "甲", b.id),
    y = addNode(b, "乙", x.id);
  x.parent = y.id;
  assert.throws(() => inspectDemand(b), /归属环/);
  x.parent = b.id;
  y.deps = [x.id];
  x.deps = [y.id];
  assert.throws(() => inspectDemand(b), /依赖环/);
  x.deps = [randomUUID()];
  assert.throws(() => inspectDemand(b), /对象不存在/);
  x.deps = [];
  x.revision = 2;
  assert.throws(() => inspectDemand(b), /修订/);
  x.revision = 1;
  assert.throws(() => inspectDemand(b), /依赖环/);
  y.deps = [];
  const turn = randomUUID();
  b.rooms[1].turns.push(turn);
  b.marks.push({
    id: randomUUID(),
    room: y.id,
    turn,
    part: "提问",
    by: "本人",
    time: 1,
    revision: 1,
    recipients: [],
  });
  assert.throws(() => inspectDemand(b), /引用无效/);
  b.marks[0].room = x.id;
  inspectDemand(b);
});
test("T6.1 导入旧计划保留必需要求和字段范围，草稿允许有缺口但拒绝悬空交接", () => {
  const b = draftBoard(),
    p = exampleWorkflow(),
    before = structuredClone(p);
  importPlan(b, p);
  inspectDemand(b);
  assert.deepEqual(p, before);
  const start = b.nodes.find((x) => x.operation === "范围")!;
  const dependent = b.nodes.find((x) => x.deps.includes(start.id))!;
  assert.equal(dependent.parent, b.id);
  assert.ok(dependent.deps.includes(start.id));
  assert.deepEqual(b.requirements, p.criteria);
  assert.ok(!b.nodes.some((n) => n.binding));
  const n = b.nodes.find((n) => n.inputs.length)!;
  const original = n.inputs[0];
  n.inputs[0] = { from: original.from, field: "approved", type: "是非" };
  assert.throws(() => inspectDemand(b), /悬空输入/);
  n.inputs[0] = { ...original, type: "列表" };
  assert.throws(() => inspectDemand(b), /悬空输入/);
  n.inputs[0] = original;
  n.requirements = ["missing"];
  assert.throws(() => inspectDemand(b), /验收要求/);
  n.requirements = [];
  b.requirements!.push({ id: "extra", required: true, title: "断线补偿" });
  assert.ok(inspectDemand(b).some((i) => i.includes("断线补偿")));
});

test("T6.3 代次唯一、未知执行互斥，旧绑定不能指向另一节点", () => {
  const b = draftBoard();
  const other = addNode(b, "独立", b.id);
  const a = {
    id: randomUUID(),
    node: b.id,
    revision: 1,
    snapshot: 1,
    generation: 1,
    mode: "人工" as const,
    ancestors: [],
    state: "待核实" as const,
    sent: true,
    settled: false,
  };
  b.nodes[0].binding = { attempt: a.id, branch: b.id, revision: 1 };
  b.work = {
    phase: "推进中",
    confirmed: true,
    version: 1,
    settings: [],
    attempts: [a],
    outputs: [],
    checks: [],
    deferred: [],
    replaced: [],
    releases: [],
  };
  inspectDemand(b);
  b.work.attempts.push({ ...a, id: randomUUID(), state: "结束" });
  assert.throws(() => inspectDemand(b), /代次重复/);
  const second = b.work.attempts[1];
  second.generation = 2;
  second.state = "排队";
  assert.throws(() => inspectDemand(b), /多个未终结/);
  second.node = other.id;
  inspectDemand(b);
  b.nodes[0].binding.attempt = second.id;
  assert.throws(() => inspectDemand(b), /尝试与节点/);
});
