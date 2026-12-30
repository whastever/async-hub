import { z } from "zod";
import { fileRef, relativeFile } from "../development/file-ref";

const id = z.uuid(),
  version = z.int().positive(),
  key = z.string().regex(/^[a-f0-9]{64}$/),
  label = z.string().trim().min(1).max(120),
  sentence = z.string().trim().min(1).max(2048);
const scope = z.union([
  key,
  z.literal("user"),
  z.string().regex(/^role:[0-9a-f-]{36}$/),
]);
export type FileRef = z.infer<typeof fileRef>;
export type ProjectOption = {
  space?: string;
  key: string;
  kind: "需求" | "对话" | "仓库";
  name: string;
};
// 模型名只用于本机已安装的条目，同名不同摘要须本人重新确认。
const embedding = z.strictObject({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,159}$/),
  digest: key,
});
export type EmbeddingModel = z.infer<typeof embedding>;
export type KnowledgeVector = {
  token: string;
  model: EmbeddingModel;
  persistent: boolean;
  updated: number;
  count: number;
  bytes: number;
  dimensions: number;
};
export type KnowledgeSource = {
  id: string;
  project: string;
  name: string;
  revision: number;
  updated: number;
  active: boolean;
  vector?: KnowledgeVector;
  indexing?: { done: number; total: number };
};
export type Passage = {
  ref: FileRef;
  name: string;
  updated: number;
  text: string;
};
export type RetrievalReport = {
  mode: "全文" | "混合" | "语义";
  lexical: number;
  indexed: number;
  semantic: number;
  ms: number;
  note?: string;
};
const topic = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}\p{N}_ .-]+$/u);
const candidate = z.strictObject({
  scope,
  topic,
  text: sentence,
  origin: label,
  kind: z.enum(["事实", "偏好", "推断"]),
  expires: z.int().positive().nullable(),
  hard: z.boolean(),
  link: fileRef.optional(),
});
export type MemoryCandidate = z.infer<typeof candidate>;
export type MemoryItem = Omit<MemoryCandidate, "origin"> & {
  id: string;
  revision: number;
  origins: string[];
  state: "候选" | "已确认" | "已拒绝" | "已撤销" | "已过期";
  updated: number;
  confirmed?: number;
  owner?: "本人";
  replaces?: number;
};
export type MemoryView = MemoryItem & { reason: string; uses: string[] };
const edit = { id, revision: version };
export const knowledgeRequests = [
  z.strictObject({ op: z.literal("knowledgeIndex") }),
  z.strictObject({
    op: z.literal("knowledgeBind"),
    project: key,
    replace: z.strictObject(edit).optional(),
  }),
  z.strictObject({ op: z.literal("knowledgeRevoke"), ...edit }),
  z.strictObject({ op: z.literal("knowledgeModels") }),
  z.strictObject({
    op: z.literal("knowledgeBuild"),
    ...edit,
    project: key,
    model: embedding,
    persistent: z.boolean(),
    previous: id.nullable(),
  }),
  z.strictObject({ op: z.literal("knowledgeUnindex"), ...edit, token: id }),
  z.strictObject({ op: z.literal("knowledgeCancel"), ...edit }),
  z.strictObject({
    op: z.literal("knowledgeSearch"),
    project: key,
    query: z.string().trim().max(160),
    mode: z.enum(["全文", "混合", "语义"]).optional(),
    source: id.optional(),
    path: z.string().trim().max(160).optional(),
    offset: z.int().nonnegative().optional(),
  }),
  z.strictObject({ op: z.literal("memoryList"), scope }),
  z.strictObject({ op: z.literal("memoryImpact"), scope, ...edit }),
  z.strictObject({ op: z.literal("memoryPropose"), data: candidate }),
  z.strictObject({
    op: z.literal("memoryChange"),
    ...edit,
    action: z.enum(["确认", "撤销", "拒绝", "过期", "删除"]),
  }),
  z.strictObject({
    op: z.literal("memoryCorrect"),
    ...edit,
    text: sentence,
    origin: label,
    expires: z.int().positive().nullable(),
    link: fileRef.optional(),
  }),
  z.strictObject({ op: z.literal("knowledgeClean"), task: id }),
] as const;
export type KnowledgeRequest = z.infer<(typeof knowledgeRequests)[number]>;
export type KnowledgeReplies = {
  knowledgeIndex: {
    orphaned: string[];
    projects: ProjectOption[];
    sources: KnowledgeSource[];
    blocked: { id: string; revision: number }[];
  };
  knowledgeBind: KnowledgeSource | null;
  knowledgeRevoke: void;
  knowledgeModels: EmbeddingModel[];
  knowledgeBuild: KnowledgeVector;
  knowledgeUnindex: void;
  knowledgeCancel: void;
  knowledgeSearch: {
    matches: Passage[];
    total: number;
    issues: string[];
    report?: RetrievalReport;
  };
  memoryList: MemoryView[];
  memoryImpact: {
    chats: {
      thread: string;
      name: string;
      queue: boolean;
      count: number;
      current: boolean;
    }[];
    demands: number;
    invalidated: number;
  };
  memoryPropose: MemoryItem;
  memoryCorrect: MemoryItem;
  memoryChange: void;
  knowledgeClean: void;
};
export const libraryScope = z.strictObject({
  project: key.optional(),
  picks: z
    .array(z.strictObject({ ref: fileRef, required: z.boolean() }))
    .max(24),
  recall: z.boolean(),
  directions: z.array(z.strictObject({ topic, text: sentence })).max(12),
});
export type LibraryScope = z.infer<typeof libraryScope>;
export const taskFiles = z
  .array(
    z.strictObject({
      name: relativeFile.refine(
        (s) => !s.includes("/") && /\.(md|txt)$/i.test(s),
      ),
      text: z.string().min(1).max(32000),
      required: z.boolean(),
    }),
  )
  .max(4);
export type TaskFiles = z.infer<typeof taskFiles>;
export type ContextReference = {
  name: string;
  kind: "文档" | "记忆" | "附件";
  id: string;
  label: string;
  version: string;
  updated: number;
  required: boolean;
  scope: string;
  line?: number;
  end?: number;
};
export type ReadingPlan = {
  refs: ContextReference[];
  notes: string[];
  stamp: string;
};
export const omitContext = z.array(z.string().regex(/^kb\d+$/)).max(96);
