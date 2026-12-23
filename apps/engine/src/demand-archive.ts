import type {
  DemandBoard,
  DemandTurn,
  DemandEvent,
  ReviewSession,
} from "../../../packages/protocol/src";
import type { ArchiveItem, Portable } from "./portable-data";
import type { Store } from "./store";

/** 画布恢复为不可执行的只读资料。按原定位编号关联，离线历史不能反查已脱离的资料正文。 */
export function captureDemand(
  db: Store,
  data: Portable["data"],
  add: (
    rows: ArchiveItem[],
    key: string,
    title: string,
    time: number,
    body: string,
  ) => void,
) {
  if (!data.history && !data.chat && !data.evidence) return;
  for (const b of db.records<DemandBoard>("demand")) {
    // 只读包不包含讨论草稿及其派生范围。已核为独立资料的记录使用单独的键前缀。
    if(db.discussions.controlled(b.id)||db.discussions.blocked(b.id)){
      if(data.history)add(data.history,"canvas-safe/"+b.id,"画布 "+b.id.slice(0,8),0,"讨论资料仅限原设备，来源断开");
      continue
    }
    db.demandSources.mask(b);
    const key = "canvas-safe/" + b.id,
      tag = b.id.slice(0, 8),
      w = b.work;
    const last = db.record<DemandEvent>("demandEvent", b.id + ":" + b.revision);
    const time = last?.time ?? 0;
    /** 没有勾选消息正文时，历史与证据仍可用轮次号解释断开的引用。 */
    function locator(id: string) {
      const turn = db.record<DemandTurn>("demandTurn", id);
      return (
        "轮次 " +
        id +
        (!turn ||
        turn.source ||
        turn.gap ||
        turn.archived ||
        turn.model ||
        db.demandSources.denied(id)
          ? " · 来源断开或限制迁移"
          : !data.chat
            ? " · 未选择对话"
            : " · r" + turn.revision)
      );
    }
    if (data.history) {
      add(
        data.history,
        key,
        "画布 " + tag + " · " + b.nodes[0].name,
        time,
        [
          b.original,
          "原修订 r" + b.revision + " · " + (w?.phase ?? "草稿"),
          ...b.nodes.map(
            (n) =>
              n.id +
              " · " +
              n.name +
              " · " +
              n.kind +
              " · 上级 " +
              (n.parent ?? "无") +
              " · 验收 " +
              n.check +
              " · 前置 " +
              n.deps.join("、"),
          ),
          ...(b.requirements ?? []).map(
            (r) => "要求 " + r.id + " · " + r.title,
          ),
          ...(w?.releases ?? []).map(
            (x) => "交付 v" + x.version + " · r" + x.revision,
          ),
          ...(w?.attempts ?? []).map(
            (x) =>
              "任务 " +
              x.node +
              " · 第 " +
              x.generation +
              " 代 · 原状态 " +
              x.state +
              " · 不恢复运行",
          ),
        ].join("\n"),
      );
      for (const m of b.marks)
        add(
          data.history,
          key + "/mark/" + m.id,
          "画布 " +
            tag +
            " · " +
            (m.name ? "成果" : "决定") +
            " · r" +
            m.revision,
          m.time,
          [
            m.id,
            m.room,
            locator(m.turn),
            m.part,
            m.question ? locator(m.question) : "",
            ...m.recipients,
          ].join("\n"),
        );
      for (const room of b.rooms)
        if (room.fork || room.path)
          add(
            data.history,
            key + "/room/" + room.id,
            "画布 " + tag + " · 旁支与主线 " + room.id.slice(0, 8),
            time,
            [
              room.id,
              room.fork
                ? "分叉 r" +
                  room.fork.base +
                  " · " +
                  (room.fork.before ? "轮前" : "轮后") +
                  " · " +
                  locator(room.fork.turn)
                : "",
              room.path ? "恢复自 " + locator(room.path.anchor) : "",
            ].join("\n"),
          );
    }
    if (data.chat)
      for (const id of new Set(b.rooms.flatMap((x) => x.turns))) {
        const m = db.record<DemandTurn>("demandTurn", id),
          label = locator(id);
        const text =
          m &&
          !m.source &&
          !m.model &&
          !m.gap &&
          !m.archived &&
          !db.demandSources.denied(id)
            ? [m.question, m.answer].join("\n")
            : "";
        add(
          data.chat,
          key + "/turn/" + id,
          "画布 " + tag + " · " + label,
          m?.time ?? time,
          [m?.room, label, text].join("\n"),
        );
      }
    if (data.evidence && w) {
      for (const x of w.outputs) {
        const a = w.attempts.find((a) => a.id === x.attempt);
        const local =
          a?.mode === "人工" &&
          a.inputs?.length===0 &&
          !x.origin &&
          !x.handoff &&
          !w.teams?.some((t) => t.attempt === x.attempt);
        add(
          data.evidence,
          key + "/output/" + x.node + "/" + x.version,
          "画布 " + tag + " · 成果 v" + x.version + " · " + x.node.slice(0, 8),
          time,
          [
            x.node,
            x.origin ? "原决定 " + x.origin : "",
            local ? x.body : "外部、派生或受控正文未迁移",
            ...w.checks
              .filter((q) => q.node === x.node && q.version === x.version)
              .map(
                (q) =>
                  "原验收 " +
                  q.result +
                  " · r" +
                  q.revision +
                  (q.proof
                    ? " · " + locator(q.proof.turn) + " · " + q.proof.part
                    : ""),
              ),
          ].join("\n"),
        );
      }
      for (const t of w.teams ?? [])
        add(
          data.evidence,
          key + "/team/" + t.attempt,
          "画布 " + tag + " · 协作核对 " + t.node.slice(0, 8),
          time,
          [
            t.node,
            ...(t.checks ?? []).map(
              (x) =>
                x.child +
                " · v" +
                x.version +
                " · " +
                x.result +
                (x.proof ? " · " + locator(x.proof) : ""),
            ),
          ].join("\n"),
        );
    }
  }
  if (data.history)
    for (const s of db.records<ReviewSession>("reviewTask"))
      add(
        data.history,
        "review/" + s.id,
        "评审 · " + s.id.slice(0, 8),
        0,
        [
          s.status,
          s.decision ?? "未评价",
          "角色修订 " + s.role.version,
          "原始证据留在来源设备",
        ].join("\n"),
      );
}
