import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  Problem,
  type DemandAction,
  type DemandBoard,
  type DemandTurn,
} from "../../../packages/protocol/src";
import { openQuestions } from "../../../packages/protocol/src/demand-manuscript";
import { reviseRequirement } from "./demand-coverage";
import { emptyWork } from "./demand-work";

type Plan = Extract<DemandAction, { kind: "改计划" }>;

/** 保留模型步骤顺序，只允许从本轮已验证的计划删选，防止复用旧提案或夹带新参数。 */
export function validateSelection(turn: DemandTurn, a: Plan) {
  if (turn.canvas?.kind !== "待确认" || !a.review)
    throw new Problem("请重新选择本轮建议");
  let i = 0;
  const steps = turn.canvas.changes;
  for (const s of a.changes) {
    while (i < steps.length && !isDeepStrictEqual(steps[i], s)) i++;
    if (i++ >= steps.length) throw new Problem("所选步骤与本轮建议不一致");
  }
}

/** 在计划副本上把用户点选的事项写入同一修订，不自动代签决定或把本机回应带进模型。 */
export function reviewSelection(
  b: DemandBoard,
  turn: DemandTurn,
  a: Plan,
  time: number,
  summary: string[],
  decisionTurn: string,
) {
  const review = a.review,
    proposal = turn.canvas;
  if (!review || proposal?.kind !== "待确认")
    throw new Problem("请重新选择本轮建议");
  const nodes = new Map(b.nodes.map((n) => [n.id, n]));
  const revision = b.revision;
  const unresolved = openQuestions(b.annotations);
  const notes = (b.annotations ??= []);
  const changed = new Set(
    a.changes.flatMap((s) =>
      s.op === "新增" ? [s.id] : s.op === "调整" ? [s.node] : [],
    ),
  );
  for (const id of changed) {
    const n = nodes.get(id)!;
    if (
      b.nodes.some(
        (x) => x.id !== id && x.name === n.name && x.parent === n.parent,
      )
    )
      throw new Problem("同一上级下存在重名节点，请重新选择");
  }
  const selected = new Set<number>();
  for (const { index, node } of review.questions) {
    if (selected.has(index)) throw new Problem("同一问题只能选择一个归属");
    selected.add(index);
    const q = proposal.questions?.[index],
      n = nodes.get(node);
    if (!q || !n) throw new Problem("请同时选中问题所属的节点");
    if (unresolved.some((x) => x.node === n.id && x.text === q.text))
      throw new Problem("此问题已经在待澄清列表");
    const linked =
      n.id === turn.room ||
      a.changes.some((x) => x.op === "新增" && x.id === n.id);
    const note = {
      id: randomUUID(),
      revision,
      at: revision,
      node: n.id,
      time,
      kind: "待澄清" as const,
      text: q.text,
      source: linked
        ? { room: turn.room, turn: turn.id, part: "回复" as const }
        : undefined,
    };
    notes.push(note);
    unresolved.push(note);
    summary.push(
      n.name + " · 新增待澄清" + (q.node === node ? "" : "（已调整归属）"),
      q.text,
    );
  }
  for (const reply of review.replies) {
    const q = unresolved.find((x) => x.id === reply.question);
    if (
      !q ||
      q.revision >= revision ||
      !nodes.has(q.node) ||
      notes.some((x) => x.replyTo === q.id)
    )
      throw new Problem("请重新核对未回应的问题");
    notes.push({
      id: randomUUID(),
      revision,
      at: revision,
      node: q.node,
      time,
      kind: "回应",
      text: reply.text,
      replyTo: q.id,
      source:
        q.node === turn.room
          ? { room: turn.room, turn: turn.id, part: "提问" }
          : undefined,
    });
    summary.push(
      nodes.get(q.node)!.name + " · 回应「" + q.text + "」",
      reply.text,
    );
  }
  if (review.decision) {
    const n = nodes.get(turn.room);
    if (turn.audit || !n || n.binding || b.work?.confirmed === false)
      throw new Problem("请在可编辑的主线核对决定");
    const id = randomUUID();
    if (review.decision.previous) {
      (b.work ??= emptyWork()).replaced.push({
        previous: review.decision.previous,
        next: id,
        revision,
      });
    }
    b.marks.push({
      id,
      room: n.id,
      turn: decisionTurn,
      part: "提问",
      revision,
      time,
      by: "本人",
      reason: review.decision.reason,
      recipients: [],
    });
    summary.push(
      "记录决定 · " + n.name,
      turn.question,
      "依据 · " + review.decision.reason,
      "用于本节点后续讨论和执行",
    );
  }
  for (const row of review.requirements) {
    const n = nodes.get(row.node);
    if (
      !n ||
      !n.parent ||
      n.requirements?.length ||
      b.requirements?.some((x) => x.title === row.title)
    )
      throw new Problem("要求已关联、重名或节点未选中，请重新核对");
    reviseRequirement(
      b,
      {
        kind: "调整要求",
        title: row.title,
        required: n.required,
        nodes: [n.id],
        reason: "核对 r" + turn.revision + " 讨论与节点条款",
      },
      randomUUID(),
    );
    summary.push("关联要求 · " + row.title + " → " + n.name);
  }
}
