import type {
  DemandAnnotation,
  DemandDocument,
  DemandEvent,
  DemandView,
} from "./demand";

/** 待澄清项独立于验收。按原问题身份核对回应，不能把同名问题一起关闭。 */
export function openQuestions(notes: DemandAnnotation[] = []) {
  const answers = new Set(notes.map((n) => n.replyTo));
  return notes.filter((n) => n.kind === "待澄清" && !answers.has(n.id));
}

/** 一次整理可能影响多个节点，不能只凭发起讨论的房间筛选历史。 */
export function nodeHistory(
  view: DemandView,
  node: string,
  earlier: DemandEvent[] = [],
) {
  const rooms = new Set(
    view.rooms.filter((r) => r.node === node).map((r) => r.id),
  );
  const records = new Map<number, string>();
  for (const event of [...earlier, ...view.events])
    if (rooms.has(event.room) || event.nodes?.includes(node))
      records.set(event.revision, event.operation ?? event.kind);
  for (const change of view.changes ?? []) {
    if (change.to.includes(node) || change.from.includes(node))
      records.set(change.revision, change.op + " · " + change.why);
  }
  for (const mark of view.marks) {
    if (rooms.has(mark.room))
      records.set(mark.revision, mark.name ? "记录成果" : "记录决定");
  }
  for (const note of view.annotations ?? []) {
    if (note.node === node && note.revision !== note.at)
      records.set(note.revision, "批注 · " + note.kind);
  }
  const last = view.nodes.find((n) => n.id === node)?.revision;
  if (last && !records.has(last)) records.set(last, "节点修订");
  return Array.from(records, ([revision, label]) => ({ revision, label })).sort(
    (a, b) => b.revision - a.revision,
  );
}

/** 图里的顺序来自各自的父级。文稿按深度优先排列，重新归属后重新编号。 */
export function documentSections(doc: DemandDocument) {
  type Node = DemandDocument["nodes"][number];
  const children = new Map<string, Node[]>(),
    byId = new Map(doc.nodes.map((n) => [n.id, n]));
  for (const node of doc.nodes) {
    if (!node.parent) continue;
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent)!.push(node);
  }
  const states = new Map(doc.states.map((s) => [s.id, s]));
  const pending = new Set(openQuestions(doc.annotations).map((n) => n.id));
  const replies = new Map(
    doc.annotations.filter((n) => n.replyTo).map((n) => [n.replyTo, n]),
  );
  /** 只列主线决定，按记录展示当前是否还可作为依据。 */
  function section(node: Node, path: string) {
    const state = states.get(node.id)!;
    const missing = [
      !node.goal.trim() && "目标",
      !node.delivery.trim() && "交付",
      !node.check.trim() && "验收",
    ].filter(Boolean);
    const notes = doc.annotations
      .filter((n) => n.node === node.id && !n.replyTo)
      .map((note) => ({
        note,
        reply: replies.get(note.id),
        pending: pending.has(note.id),
      }));
    const status = state.passed
      ? "已通过"
      : state.review === "待签收"
        ? "待签收"
        : state.ready
          ? "可开始"
          : state.stage;
    return {
      node,
      path,
      state,
      status,
      missing,
      notes,
      deps: node.deps.map((id) => byId.get(id)!.name),
      decisions: doc.decisions.filter((d) => d.node === node.id),
      sources: doc.sources.filter((s) => s.node === node.id),
    };
  }
  const rows: ReturnType<typeof section>[] = [];
  /** 顺序仅用于阅读，所有编辑和定位仍使用稳定的节点编号。 */
  function walk(node: Node, path: string) {
    rows.push(section(node, path));
    children
      .get(node.id)
      ?.forEach((child, i) =>
        walk(child, path ? path + "." + (i + 1) : String(i + 1)),
      );
  }
  walk(doc.nodes[0], "");
  return rows;
}

/** 复制完整文稿时排除本机批注正文、被替代决定、模型请求和聊天历史。 */
export function manuscriptMarkdown(doc: DemandDocument) {
  const rows = documentSections(doc);
  const lines = [
    "# " + rows[0].node.name,
    "",
    "修订 r" + doc.revision + " · " + doc.phase,
    "",
    "最初想法 · " + doc.original,
  ];
  for (const {
    node,
    path,
    status,
    decisions,
    notes,
    deps,
    state,
    sources,
  } of rows) {
    lines.push(
      "",
      "## " + (path ? path + " " + node.name : "整体需求"),
      "",
      "- 状态 · " + (node.required ? "必需" : "选做") + " · " + status,
      "- 目标 · " + (node.goal || "待明确"),
      "- 范围 · " + (node.scope || "未指定"),
      "- 交付 · " + (node.delivery || "待明确"),
      "- 验收 · " + (node.check || "待明确"),
    );
    if (deps.length) lines.push("- 前置 · " + deps.join("、"));
    if (!state.ready && !state.passed && state.blocked.length)
      lines.push("- 推进前需核对 · " + state.blocked.join("、"));
    for (const item of decisions.filter((d) => d.state === "有效"))
      lines.push(
        "- 决定 r" +
          item.revision +
          " · " +
          item.text +
          (item.reason ? "\n  - 理由 · " + item.reason : ""),
      );
    const open = notes.filter((n) => n.pending).length;
    if (open) lines.push("- 待澄清 " + open + " 项，详见本机批注");
    if (sources.length)
      lines.push(
        "- 来源 · " +
          sources
            .map((s) => "r" + s.revision + " " + s.label + " " + s.part)
            .join("、"),
      );
    if (state.output)
      lines.push("- 成果 v" + state.output + " · " + state.review);
  }
  lines.push("", "## 要求覆盖", "");
  for (const row of doc.coverage.rows)
    lines.push(
      "- " +
        row.title +
        " · " +
        row.state +
        " · " +
        (row.tasks.map((t) => t.name).join("、") || "未分配"),
    );
  if (doc.coverage.gaps.length)
    lines.push("", "待核对 · " + doc.coverage.gaps.join("、"));
  return lines.join("\n");
}
