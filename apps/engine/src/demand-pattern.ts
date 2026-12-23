import { randomUUID } from "node:crypto";
import {
  formalPattern,
  Problem,
  type FormalPattern,
  type DemandAction,
  type DemandBoard,
  type WorkView,
} from "../../../packages/protocol/src";
import { addNode } from "./demand-graph";
import { emptyWork } from "./demand-work";

/** 只从通过的正式快照生成新槽位。项目文字、原执行身份和消息不在白名单中。 */
export function extractPath(
  b: DemandBoard,
  view: WorkView,
  selected: string[],
  id: string,
  summary: string[],
) {
  const set = new Set(selected);
  const rows = b.nodes.filter((n) => set.has(n.id));
  if (rows.length !== selected.length || !b.work?.confirmed)
    throw new Problem("请选择已确认范围内的不重复任务");
  const slots = new Map(rows.map((n, i) => [n.id, i + 1]));
  /** 不能静默删除前置、验证对象和条件。 */
  function resolve(key: string) {
    const slot = slots.get(key);
    if (!slot)
      throw new Problem(
        "请选择关联步骤 · " +
          (b.nodes.find((x) => x.id === key)?.name ?? "已缺失"),
      );
    return slot;
  }
  const steps = rows.map((n) => {
    if (!view.states.find((x) => x.id === n.id)?.passed)
      throw new Problem(n.name + " · 仅可提取正式通过的任务");
    for (const child of b.nodes)
      if (child.parent === n.id && child.required) resolve(child.id);
    const setting = b.work?.settings.find((x) => x.node === n.id);
    const step = {
      slot: resolve(n.id),
      parent: n.parent ? slots.get(n.parent) : undefined,
      kind: n.kind,
      required: n.required,
      tool: n.tool,
      operation: n.operation,
      deps: n.deps.map(resolve),
      when: n.when && { from: resolve(n.when.from), grade: n.when.grade },
      inputs: n.inputs.map((i) => ({ ...i, from: resolve(i.from) })),
      verify: n.verify && resolve(n.verify.node),
      sign: !!n.sign,
      automatic: !!setting?.automatic,
      skills: n.skills ?? [],
    };
    summary.push(
      "步骤 " +
        step.slot +
        " · " +
        n.name +
        " → " +
        n.kind +
        " · " +
        (n.required ? "必需" : "参考") +
        " · 前置 " +
        (step.deps.join("、") || "无"),
      "交接 " +
        (step.inputs.map((x) => x.from + "." + x.field).join("、") || "全文") +
        " · " +
        (step.verify ? "独立验证 " + step.verify : "本项验证") +
        (step.sign ? " · 本人签收" : "") +
        (step.automatic ? " · 必需自动报告" : ""),
      ...step.skills.map((x) => "技能 " + x.id + " v" + x.version),
    );
    return step;
  });
  summary.push(
    "重新填写每步名称、目标、交付、验收条件，再绑定本次资料与执行目标。",
    "不保留原任务名、项目正文、问答、决定、路径、账号、授权、成果、签收或运行状态。",
  );
  return formalPattern.parse({ id, version: 1, steps });
}

/** 全部引用在同一实例内重新编号，交回原画布校验器检查组合依赖。 */
export function installPath(
  b: DemandBoard,
  item: FormalPattern,
  action: Extract<DemandAction, { kind: "套用路径" }>,
  summary: string[],
) {
  const bindings = new Map(action.bindings.map((x) => [x.slot, x]));
  const ids = new Map(item.steps.map((x) => [x.slot, randomUUID()]));
  if (
    ids.size !== item.steps.length ||
    bindings.size !== ids.size ||
    action.bindings.length !== ids.size
  )
    throw new Problem("请逐项重新绑定名称、目标、交付和验收");
  /** 禁止从旧模板或其他实例补齐缺失的交接对象。 */
  function resolve(slot: number) {
    const id = ids.get(slot);
    if (!id) throw new Problem("模板关联步骤缺失 " + slot);
    return id;
  }
  const w = (b.work ??= emptyWork());
  for (const step of item.steps) {
    const value = bindings.get(step.slot);
    if (!value) throw new Problem("请绑定步骤 " + step.slot);
    const n = addNode(
      b,
      value.name,
      step.parent ? resolve(step.parent) : action.parent,
      resolve(step.slot),
    );
    Object.assign(n, {
      goal: value.goal,
      check: value.check,
      delivery: value.delivery,
      kind: step.kind,
      tool: step.tool,
      required: step.required,
      operation: step.operation,
      origin: "画布模板 " + item.id + " v" + item.version + " / " + step.slot,
      sign: step.sign,
      skills: step.skills,
      verify: step.verify
        ? { node: resolve(step.verify), version: 1 }
        : undefined,
      deps: step.deps.map(resolve),
      when: step.when && { ...step.when, from: resolve(step.when.from) },
      inputs: step.inputs.map((i) => ({ ...i, from: resolve(i.from) })),
    });
    w.settings.push({
      node: n.id,
      sign: step.sign,
      automatic: step.automatic,
      verifier: n.verify?.node,
    });
    summary.push(
      "步骤 " + step.slot + " · " + n.name + " · " + n.kind + " · " + n.goal,
      n.delivery + " · 验收 " + n.check,
      ...step.skills.map((x) => "重新核对技能 " + x.id + " v" + x.version),
    );
  }
  summary.push(
    "请核对原始要求归属。执行目标和授权在开始时另选，不会自动启动。",
  );
}
