import {validField} from "./demand-values";
import { randomUUID } from "node:crypto";
import {
  Problem,
  type DemandRequest,
  type DemandBoard,
  type TrialView,
  type DemandNode,
} from "../../../packages/protocol/src";
import { demandStates, type NodeFacts } from "./demand-state";
import type { Store } from "./store";

type DebugRequest = Extract<DemandRequest, { op: "demandTrial" }>;

/** 与正式运行完全分离。临时输入只在引擎内存保留，统计记录不带正文。 */
export class DemandTrials {
  private readonly sessions = new Map<string, TrialView>();

  /** 创建或更新调试副本，不调用任何执行、咨询和签收入口。 */
  run(m: DebugRequest, b: DemandBoard, db: Store, now: number): TrialView {
    const move = m.move;
    const prior = m.trial && this.sessions.get(m.trial);
    if (move.op === "建立" && (m.trial || m.serial))
      throw new Problem("请单独建立试跑");
    if (
      move.op !== "建立" &&
      (!prior ||
        prior.canvas !== b.id ||
        prior.revision !== m.revision ||
        prior.serial !== m.serial)
    )
      throw new Problem("试跑已关闭或步骤过期");
    const trial: TrialView = prior
      ? structuredClone(prior)
      : {
          id: randomUUID(),
          canvas: b.id,
          revision: b.revision,
          serial: 0,
          status: "",
          breaks: [],
          trace: [],
          samples: [],
        };
    trial.serial++;
    if (move.op === "关闭") {
      this.sessions.delete(trial.id);
      return {
        ...trial,
        status: "已关闭",
        samples: [],
        trace: [],
        next: undefined,
      };
    }
    if (b.revision !== m.revision)
      throw new Problem("原画布已变化，请重新建立试跑");
    if ("node" in move && !b.nodes.some((x) => x.id === move.node))
      throw new Problem("试跑节点不存在");
    if (move.op === "断点")
      trial.breaks = [
        ...trial.breaks.filter((id) => id !== move.node),
        ...(move.enabled ? [move.node] : []),
      ];
    if (move.op === "模拟") {
      if (new Set(move.fields.map((x) => x.key)).size !== move.fields.length)
        throw new Problem("模拟字段重复");
      trial.samples = [
        ...trial.samples.filter((x) => x.node !== move.node),
        move,
      ];
    }
    if (move.op === "重置" || move.op === "模拟") trial.trace = [];
    const nodes = b.nodes.map((n) => ({
      ...n,
      required:
        trial.samples.find((x) => x.node === n.id)?.required ?? n.required,
    }));
    const graph = { ...b, nodes };
    const completed = new Map(trial.trace.map((x) => [x.node, x]));
    const facts = new Map<string, NodeFacts>();
    /** 独立验证仅等待本次模拟的产出，绝不借用真实通过记录。 */
    function record(n: DemandNode) {
      const row = completed.get(n.id);
      const version =
        nodes.find((x) => x.verify?.node === n.id)?.verify?.version ?? 1;
      facts.set(
        n.id,
        row
          ? {
              accepted: true,
              revision: n.revision,
              attempt: "结束",
              output: version,
              verified: version,
              signed: version,
              result: row.result as NodeFacts["result"],
            }
          : { accepted: true, revision: n.revision },
      );
    }
    nodes.forEach(record);
    let single = move.op === "单步";
    let play = single || move.op === "继续";
    while (true) {
      const states = demandStates(graph, facts);
      const node = nodes.find((n) => states.get(n.id)?.ready);
      trial.next = node?.id;
      if (!node) {
        const pending = nodes.filter(
          (x) => x.required && !states.get(x.id)?.passed,
        );
        trial.status = pending.length
          ? "模拟未通过 · " +
            pending
              .map(
                (x) =>
                  x.name +
                  " " +
                  (states.get(x.id)!.blocked.join("、") ||
                    states.get(x.id)!.review),
              )
              .join(" / ")
          : "模拟完成";
        break;
      }
      if (trial.breaks.includes(node.id) && !single) {
        trial.status = "断点 · " + node.name;
        break;
      }
      if (!play) {
        trial.status = "待单步 · " + node.name;
        break;
      }
      const handoff: string[] = [];
      for (const from of node.deps) {
        const upstream = completed.get(from)!;
        const fields = node.inputs.filter((x) => x.from === from);
        if (!fields.length)
          handoff.push(upstream.name + " · 全文 · " + upstream.body);
        for (const field of fields) {
          const value = trial.samples
            .find((x) => x.node === from)
            ?.fields.find((x) => x.key === field.field)?.value;
          if (!value || !validField(field.field,value))
            throw new Problem(
              upstream.name +
                " → " +
                node.name +
                " · 请补模拟字段 " +
                field.field +
                "（" +
                field.type +
                "）",
            );
          handoff.push(upstream.name + " · " + field.field + " · " + value);
        }
      }
      if (node.verify)
        handoff.push("模拟待验 · " + completed.get(node.verify.node)!.body);
      const sample = trial.samples.find((x) => x.node === node.id);
      const row = {
        node: node.id,
        name: node.name,
        handoff,
        body: sample?.body ?? "模拟 · " + node.name,
        result: sample?.result ?? "通过",
      };
      trial.trace.push(row);
      completed.set(node.id, row);
      record(node);
      if (single) {
        play = false;
        single = false;
      }
    }
    db.putRecord("demandTrialStats", trial.id, {
      id: trial.id,
      canvas: b.id,
      revision: b.revision,
      time: now,
      steps: trial.trace.length,
      failed: trial.trace.some((x) => x.result !== "通过"),
    });
    this.sessions.set(trial.id, trial);
    return structuredClone(trial);
  }
}
