import { chatChoice } from "../chat/chat";
import { z } from "zod";

const id = z.uuid(),
  rev = z.int().nonnegative();
export const draftKinds = [
  "目标",
  "功能",
  "决定",
  "约束",
  "待讨论",
  "暂缓",
  "下一步",
  "验收建议",
] as const;
export const draftSource = z.strictObject({
  thread: id,
  turn: id,
  side: z.enum(["提问", "回复", "问答"]),
  start: rev.optional(),
  end: rev.optional(),
  files: z.array(rev),
  version: z.string().min(1),
  ordinal: z.int().positive(),
});
export const draftItem = z.strictObject({
  id,
  parent: id.optional(),
  kind: z.enum(draftKinds),
  text: z.string().trim().min(1).max(180),
  author: z.enum(["本人编辑", "本人原话", "AI 归纳", "AI 补充"]),
  refs: z.array(rev),
  included: z.boolean(),
});
const frame = z.strictObject({
  items: z.array(draftItem).max(256),
  reason: z.string(),
  message: z.string().optional(),
  revision: rev,
});
export const discussionDraft = z.strictObject({
  version: z.literal(1),
  id,
  revision: z.int().positive(),
  updated: rev,
  thread: id,
  project: z.string().optional(),
  canvas: id.optional(),
  base: rev.optional(),
  status: z.enum(["编辑中", "已转正式", "已放弃"]),
  sources: z.array(draftSource).max(256),
  items: frame.shape.items,
  history: z.array(frame),
  // 争议记录独立于条目快照，撤销或再生成时仍能解释为何保留原范围。
  proposals: z.array(z.strictObject({
    id, target: id, before: draftItem.shape.text, text: draftItem.shape.text,
    revision: rev, state: z.enum(["待核对","已拒绝","已采纳"]),
  })).optional(),
  reason: z.string(),
  message: z.string().optional(),
  originProject: z.string().optional(),
});
export type DiscussionDraft = z.infer<typeof discussionDraft>;
export type DraftItem = z.infer<typeof draftItem>;
export type DiscussionSummary = Pick<
  DiscussionDraft,
  "id" | "thread" | "revision" | "updated"
> & {
  status: DiscussionDraft["status"] | "版本不兼容" | "来源失效";
  title: string;
};
export const draftSelection = z.strictObject({
  thread: id,
  parts: z
    .array(draftSource.omit({ thread: true, version: true, ordinal: true }))
    .min(1)
    .max(256),
});
export type DraftSelection = z.infer<typeof draftSelection>;
export type DiscussionMaterial = {
  question: string;
  answer: string;
  gap?: string;
  source: z.infer<typeof draftSource>;
};
/** 仅识别本人直接输入的整理请求，引用和转述仍按普通聊天处理。 */
export function requestsCanvas(text: string) {
  return (
    /^(?:请|帮我|请帮我)?(?:把|将)?(?:刚才|这些|以上|这段|这部分|这几轮|刚才这部分|刚才这段)?(?:的)?(?:内容|讨论|对话)?(?:生成|整理为|整理成|建成|创建)(?:一[份张个])?需求(?:画布|草稿)?[。！!]?$/.test(
      text.trim(),
    ) ||
    /^把刚才这部分建成需求，先解决[^？?。]{1,48}[。]?$/.test(text.trim()) ||
    /^按这些内容生成需求画布[。！!]?$/.test(text.trim())
  );
}
const generation = draftSelection.extend({
  parts: z.array(draftSelection.shape.parts.element).max(256),
  follow: z
    .strictObject({
      id,
      revision: rev,
      message: z.string().trim().min(1).max(2000),
      chatOnly: z.boolean().optional(),
    })
    .optional(),
  requestId: id,
  choice: chatChoice,
  project: z.string().optional(),
  canvas: id.optional(),
  base: rev.optional(),
});
export type DraftGeneration = z.infer<typeof generation>;
const editFields = {
  id,
  text: draftItem.shape.text.optional(),
  parent: id.nullable().optional(),
  included: z.boolean().optional(),
  kind: z.enum(draftKinds).optional(),
};
export const discussionEdit = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("修改"), ...editFields }),
  z.strictObject({ op: z.literal("处理建议"), id, accept: z.boolean() }),
  z.strictObject({
    op: z.literal("新增"),
    text: draftItem.shape.text,
    parent: id.optional(),
    kind: z.enum(draftKinds),
  }),
  z.strictObject({ op: z.literal("删除"), id }),
  z.strictObject({ op: z.literal("合并"), id, other: id }),
  z.strictObject({
    op: z.literal("拆分"),
    id,
    parts: z.array(draftItem.shape.text).min(2).max(20),
  }),
  z.strictObject({ op: z.literal("撤销"), to: rev }),
  z.strictObject({ op: z.literal("放弃") }),
  z.strictObject({
    op: z.literal("对话"),
    text: z.string().trim().min(1).max(2000),
  }),
]);
export type DiscussionEdit = z.infer<typeof discussionEdit>;
export const discussionRequests = [
  z.strictObject({
    op: z.literal("draftChange"),
    thread: id,
    id,
    revision: rev,
    requestId: id,
    edit: discussionEdit,
  }),
  generation.extend({ op: z.literal("draftPreview") }),
  generation.extend({ op: z.literal("draftGenerate"), ticket: id }),
  z.strictObject({
    op: z.literal("draftManual"),
    thread: id,
    // 快速建图仅引用本人指定的完整轮次，不接受客户端拼装的材料或附件。
    localTurns: z.array(id).min(1).max(256).optional(),
    goal: draftItem.shape.text,
    requestId: id,
    project: z.string().optional(),
    canvas: id.optional(),
    base: rev.optional(),
  }),
  draftSelection.extend({ op: z.literal("draftMaterials") }),
  z.strictObject({
    op: z.literal("draftIndex"),
    thread: id,
    offset: rev.optional(),
  }),
  z.strictObject({ op: z.literal("draftRead"), thread: id, id }),
] as const;
export type DiscussionRequest = z.infer<(typeof discussionRequests)[number]>;
export type DiscussionReplies = {
  draftChange: DiscussionDraft;
  draftPreview: {
    ticket: string;
    recipient: string;
    input: string;
    used: number;
    instructions: string;
  };
  draftGenerate: DiscussionDraft & { chatReply?: string };
  draftManual: DiscussionDraft;
  draftMaterials: DiscussionMaterial[];
  draftIndex: DiscussionSummary[];
  draftRead: DiscussionDraft;
};
/** 页面预览与引擎确认共用正文映射。后者从本地重读修订再校验。 */
export function discussionAction(d: DiscussionDraft) {
  const discussion = { thread: d.thread, id: d.id, revision: d.revision };
  const source = {
    thread: d.thread,
    turns: d.sources.map((s) => s.turn),
    excerpts: d.sources.map(({ turn, side, start, end, files }) => ({
      turn,
      side,
      start,
      end,
      files,
    })),
  };
  if (d.canvas) return { kind: "关联" as const, discussion, source };
  return {
    kind: "新建" as const,
    discussion,
    goal: d.items[0].text,
    scope: d.items
      .filter((i) => i.included && (i.kind === "约束" || i.kind === "决定"))
      .map((i) => i.text)
      .join("\n"),
    project: d.project,
    source: d.sources.length ? source : undefined,
  };
}
