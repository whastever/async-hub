import { randomUUID } from "node:crypto";
import {
  type DemandAction,
  type WorkMove,
  moveDay,
  type ScheduleRow,
  type SchedulePeriod,
} from "../../packages/protocol/src";
import type { Store } from "../../apps/engine/src/store";
import { deliveryEngine } from "./delivery-fixture";
import { seedDelivery } from "../engine/iteration-fixture";

/** 用真实的需求采纳入口建立有依赖的两项任务。监控、通知和远端服务均不启动。 */
export async function scheduleFixture(db: Store) {
  const { engine, call } = deliveryEngine(db);
  const { space, task, rows } = seedDelivery(db);
  db.setPrefs({ ...db.settings(), pause: true, alerts: false });
  const ticket = db.checklist().find((x) => x.code === "!21")!.identity;
  const secondary = randomUUID();
  db.putRecord("workspace", secondary, {
    ...space,
    id: secondary,
    number: "5636",
    name: "第二需求",
    members: [ticket],
    updated: 1,
  });
  await call({
    op: "follow",
    key: ticket,
    data: { status: "等待他人", note: "不会传入排期的备注" },
  });
  const canvas = randomUUID();
  let revision = 0;
  /** 每次经过正式预览与确认，防止把自造的验收状态当成来源。 */
  async function apply(action: DemandAction) {
    const m = { canvas, revision, requestId: randomUUID(), action };
    const p = await call({ op: "demandPreview", ...m });
    const result = await call({
      op: "demandDecide",
      ...m,
      ticket: p.ticket,
      accept: true,
    });
    revision = result.revision;
    return result;
  }
  await apply({
    kind: "新建",
    goal: "排期合并核对",
    scope: "原始讨论不进入排期",
  });
  await apply({
    kind: "拆解",
    parent: canvas,
    names: ["整理证据", "交叉复测"],
    chain: true,
  });
  const [, a, b] = (await call({ op: "demandRead", canvas })).nodes;
  for (const n of [a, b])
    await apply({
      kind: "编辑",
      node: n.id,
      parent: n.parent,
      details: {
        name: n.name,
        kind: "人工",
        goal: n.name,
        scope: "",
        check: "核对依据",
        delivery: "记录",
        required: true,
        deps: n.deps,
        inputs: [],
      },
    });
  /** 所有排期保存都使用界面刚读到的业务版本。 */
  async function save(
    r: ScheduleRow,
    period?: SchedulePeriod,
    before: string[] = r.before,
  ) {
    return call({
      op: "workScheduleSave",
      key: r.key,
      expected: r.expected,
      period: period ?? null,
      before,
    });
  }
  /** 通过原任务实际推进并采纳成果。 */
  async function accept() {
    /** 沿用真实推进命令为看板准备不同状态的节点。 */
    const act = (move: WorkMove) =>
      apply({ kind: "推进任务", node: a.id, move });
    await act({ op: "开始" });
    await act({
      op: "保存成果",
      name: "本机成果",
      body: "不可出现在排期中的内容",
      fields: [],
    });
    await act({ op: "采纳版本", version: 1 });
    const proof = await apply({
      kind: "记录",
      room: a.id,
      question: "核对完成",
      answer: "",
    });
    await act({
      op: "验收",
      version: 1,
      result: "通过",
      reason: "人工比对",
      proof: { turn: proof.turn!, part: "提问" },
    });
  }
  const view = await call({ op: "workSchedule" });
  const prior = view.rows.find((x) => x.canvas?.node === a.id)!;
  await save(prior, {
    start: moveDay(view.today, -3),
    end: moveDay(view.today, -1),
  });
  return {
    engine,
    db,
    canvas,
    a,
    b,
    read: () => call({ op: "workSchedule" }),
    call,
    save,
    accept,
    space,
    rows,
    task,
    ticket,
  };
}
