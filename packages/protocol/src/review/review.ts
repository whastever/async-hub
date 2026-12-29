import {
  libraryScope,
  taskFiles,
  omitContext,
  type ReadingPlan,
} from "../skills/knowledge";
import { z } from "zod";
import { chatChoice, type ChatChoice } from "../chat/chat";
import type {
  AgentEvent,
  AgentCheckpoint,
  AgentPlan,
  AgentContext,
} from "../agent/agent";

import {
  mounting,
  supplemental,
  extraRead,
  type SkillSelection,
} from "../skills/capabilities";
import { skillRef } from "../skills/skill-types";
const id = z.uuid(),
  short = z.string().trim().min(1).max(500);
export const reviewField = z.enum(["version", "diff", "discussion"]);
export type ReviewField =
  z.infer<typeof reviewField> | z.infer<typeof supplemental>;
const fields = z
  .array(reviewField)
  .max(3)
  .refine((xs) => new Set(xs).size === xs.length);
export const reviewProfile = z.strictObject({
  name: short,
  instruction: z.string().trim().min(1).max(3000),
  fields,
  choice: chatChoice.nullable(),
  knowledge: z.boolean().optional(),
  mounts: z.array(mounting).max(32).optional(),
  readers: z.array(supplemental).max(3).optional(),
});
export type ReviewProfile = z.infer<typeof reviewProfile>;
export type ReviewRole = ReviewProfile & { id: string; version: number };
export const reviewSamples = [
  "分页缺陷",
  "正常",
  "折叠",
  "跨文件",
  "版本漂移",
] as const;
const draft = z.strictObject({
  source: z.enum(["direct", "chat", "mr"]),
  role: id,
  version: z.int().positive(),
  goal: z.string().trim().min(1).max(4096),
  input: z.string().max(8192),
  mode: z.enum(["计划", "咨询", "受控执行"]),
  target: z.union([
    z.strictObject({ identity: z.string().min(1).max(2048) }),
    z.strictObject({ sample: z.enum(reviewSamples) }),
  ]),
  offline: z.boolean(),
  allow: z.array(skillRef).max(32).optional(),
  ban: z.array(skillRef.shape.id).max(64).optional(),
  stack: z.string().trim().max(100).optional(),
  extra: extraRead.optional(),
  library: libraryScope.optional(),
  fields,
});
export type ReviewDraft = z.infer<typeof draft>;
export type ReviewTarget = {
  projectKey?: string;
  identity: string;
  repo: string;
  key: string;
  sha: string;
  branch: string;
  host: string;
  account: string;
  binding: string;
};
const finding = z.strictObject({
  refs: z.array(short).min(1).max(10),
  reason: short,
  impact: short,
  fix: short,
  kind: z.enum(["事实", "推断"]),
});
export const reviewAnswer = z.strictObject({
  summary: short,
  issues: z.array(finding).max(30),
  gaps: z.array(short).max(30),
});
export type ReviewAnswer = z.infer<typeof reviewAnswer>;
export type ReviewProof = {
  field: ReviewField;
  sha: string;
  coverage: "complete" | "partial" | "unavailable";
  reason: string;
  items: { ref: string; path: string; text: string }[];
};
export type ReviewStatus =
  | "草稿"
  | "待确认计划"
  | "待授权"
  | "执行中"
  | "待输入"
  | "已暂停"
  | "已阻塞"
  | "结果待核实"
  | "待复核"
  | "已完成"
  | "已取消"
  | "已超期";
export type ReviewSession = {
  id: string;
  revision: number;
  draft: ReviewDraft;
  target: ReviewTarget;
  role: ReviewRole;
  status: ReviewStatus;
  reason: string;
  next: ReviewField | "model" | "verify";
  proofs: ReviewProof[];
  selection?: SkillSelection;
  reading?: ReadingPlan;
  withheld?: string[];
  readBinding?: string;
  skillActions?: { actionId: string; skills: string[] }[];
  extraReceipt?: {
    actionId: string;
    receiver: string;
    version: string;
    parameters: string;
  };
  answer?: ReviewAnswer;
  candidate?: ReviewAnswer;
  decision?: "采纳" | "退回";
  notes: string[];
  trace: string[];
  failed?: string;
  attempt?: {
    v: 1;
    taskId: string;
    attemptId: string;
    runId: string;
    generation: number;
  };
  active?: string;
  binding?: string;
  contexts: AgentContext[];
  excluded: ReviewField[];
};
const control = { id, revision: z.int().positive() };
export const reviewRequests = [
  z.strictObject({ op: z.literal("reviewList") }),
  z.strictObject({
    op: z.literal("reviewRole"),
    id: id.optional(),
    base: z.int().nonnegative(),
    profile: reviewProfile,
  }),
  z.strictObject({
    op: z.literal("reviewImport"),
    data: reviewProfile.omit({
      choice: true,
      mounts: true,
      readers: true,
      knowledge: true,
    }),
  }),
  z.strictObject({ op: z.literal("reviewRead"), id }),
  z.strictObject({
    op: z.literal("reviewDraft"),
    id,
    data: draft,
    files: taskFiles.optional(),
  }),
  z.strictObject({
    op: z.literal("reviewPreview"),
    ...control,
    omit: omitContext.optional(),
    exclude: z
      .array(z.union([reviewField, supplemental]))
      .max(6)
      .refine((xs) => new Set(xs).size === xs.length),
  }),
  z.strictObject({
    op: z.literal("reviewDecision"),
    ...control,
    preview: short,
    approve: z.boolean(),
  }),
  z.strictObject({
    op: z.literal("reviewControl"),
    ...control,
    action: z.enum([
      "plan",
      "start",
      "pause",
      "resume",
      "cancel",
      "takeover",
      "input",
      "accept",
      "return",
      "resolve",
    ]),
    text: z.string().trim().max(4096).default(""),
  }),
] as const;
export type ReviewRequest = z.infer<(typeof reviewRequests)[number]>;
export type ReviewPreview = {
  preview: string;
  expires: number;
  receiver: string;
  fields: { name: string; value: string }[];
  context?: AgentContext;
};
export type ReviewDetail = {
  unconfirmedSkills?: ReviewSession["skillActions"];
  session: ReviewSession;
  checkpoint?: AgentCheckpoint;
  events: AgentEvent[];
  plan?: AgentPlan;
  stream?: number;
};
export type ReviewReplies = {
  reviewList: {
    roles: ReviewRole[];
    choices: ChatChoice[];
    discussions: ChatChoice[];
    targets: ReviewTarget[];
    tasks: (Pick<
      ReviewSession,
      "id" | "status" | "next" | "reason" | "revision"
    > & { goal: string; source: string; repo: string })[];
  };
  reviewRole: ReviewRole;
  reviewImport: ReviewRole;
  reviewDraft: string;
  reviewRead: ReviewDetail;
  reviewPreview: ReviewPreview;
  reviewDecision: string;
  reviewControl: string;
};
