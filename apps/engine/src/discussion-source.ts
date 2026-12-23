import {
  Problem,
  type ChatTurn,
  type DemandExcerpt,
  type DraftSelection,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
import { fingerprint } from "./agent-access";
/** 只引用所选的原文区间。工具回复和携带未授权附件的回答不能随提问进入需求。 */
export function selectText(raw: ChatTurn, part?: DemandExcerpt) {
  const files = part?.files ?? [],
    side = part?.side ?? "问答";
  if (
    files.some((i) => {
      const file=raw.input.files[i];
      return file?.type !== "text" || !!file.mention || !!file.slot;
    }) ||
    new Set(files).size !== files.length
  )
    throw new Problem("附件不存在或并非文本");
  const hidden = !!(
    raw.input.tool ||
    raw.input.skills?.length ||
    raw.input.files.length !== files.length
  );
  if (side === "回复" && hidden)
    throw new Problem("回复含未选附件、技能或工具材料");
  const only = side === "回复" ? raw.reply : raw.input.text;
  if (part?.start !== undefined || part?.end !== undefined) {
    if (
      side === "问答" ||
      /[\uD800-\uDFFF]/u.test(only.slice(part.start, part.end)) ||
      (part.start ?? 0) >= (part.end ?? only.length) ||
      (part.end ?? only.length) > only.length
    )
      throw new Problem("请重新选择原文范围");
  }
  const excerpt = only.slice(part?.start, part?.end);
  if (!excerpt.trim()) throw new Problem("引用内容为空");
  return {
    question:
      (side === "回复" ? "（仅引用回复）" : excerpt) +
      files
        .map(
          (i) =>
            "\n附件 " +
            raw.input.files[i].name +
            "\n" +
            raw.input.files[i].data,
        )
        .join(""),
    answer:
      side === "提问" || hidden ? "" : side === "回复" ? excerpt : raw.reply,
    gap: hidden ? "仅保留提问和勾选的文本，工具与技能结果不继承" : undefined,
  };
}

/** 按原会话顺序重建选择，界面无法直接指定材料或归属。 */
export function discussionSource(db: Store, m: DraftSelection) {
  const thread = db.chatThread(m.thread);
  if (thread.archived || db.record("settings", "demandOff"))
    throw new Problem("已归档或画布已停用");
  const byId = new Map(m.parts.map((p) => [p.turn, p]));
  const rows = db.chatTurns(m.thread).flatMap((turn, i) => {
    const p = byId.get(turn.id);
    if (!p) return [];
    if (turn.status !== "已完成") throw new Problem("只能选择已完成的问答");
    const excerpt = selectText(turn, p);
    return [
      {
        ...excerpt,
        source: {
          ...p,
          thread: m.thread,
          ordinal: i + 1,
          version: fingerprint([thread.projectId ?? null, turn]),
        },
      },
    ];
  });
  if (rows.length !== m.parts.length) throw new Problem("所选消息重复或已失效");
  return { rows, project: thread.projectId ?? undefined };
}
