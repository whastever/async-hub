import { z } from "zod";
import { relativeFile } from "../skills/capabilities";
import { skillRef } from "../skills/skill-types";

const id = z.uuid(),
  ticket = { ticket: id };
export const patchPath = relativeFile.refine(
  (x) =>
    !/(^|\/)(node_modules|vendor|dist|build|out|target|cache|credentials?|secrets?|id_rsa)(\/|\.|$)|\.(pem|key|pfx|p12|sqlite|db|node|exe|dll|dylib|so)$|[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/i.test(
      x,
    ),
  "只接受项目内非敏感的普通文本文件",
);
/** 成果来自引擎维护的当前尝试。工作位置、窗口与折叠状态不参与版本比较。 */
export const developmentLink = z.strictObject({
  parts:z.array(z.strictObject({child:id,revision:z.int().positive(),target:z.string(),paths:z.array(patchPath)})).optional(),
  attempt: id,
  artifact: id,
  revision: z.int().positive(),
  node: z
    .strictObject({ canvas: id, id, revision: z.int().positive(), branch: id })
    .optional(),
});
export type DevelopmentLink = z.infer<typeof developmentLink>;
export const launchOrigin = z.enum([
  "对话",
  "工具",
  "节点",
  "S4",
  "委派",
  "自动化",
  "模型",
]);
const entry = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("test"), id: z.literal("node-test") }),
  z.strictObject({ kind: z.literal("skill"), ref: skillRef }),
]);
const branch=z.strictObject({canvas:id,child:id,revision:z.int().positive()});
export type PatchBranch=z.infer<typeof branch>&{label:string};
export const developmentRequests = [
 z.strictObject({op:z.literal("patchBranches")}),
 z.strictObject({op:z.literal("patchCombine"),tickets:z.array(id).min(1).max(3)}),
 z.strictObject({op:z.literal("patchVerify"),...ticket,note:z.string().trim().min(4).max(400)}),
  z.strictObject({
    op: z.literal("patchFreeze"),
    repo: id,
    paths: z.array(patchPath).min(1).max(24),
  }),
  z.strictObject({
    op: z.literal("patchPreview"),
    branch:branch.optional(),
    base: id,
    changes: z
      .array(z.strictObject({ path: patchPath, text: z.string().max(131072) }))
      .min(1)
      .max(24),
    requireTest: z.boolean(),
  }),
  z.strictObject({ op: z.literal("patchExport"), ...ticket }),
  z.strictObject({ op: z.literal("patchInspect"), ...ticket }),
  z.strictObject({
    op: z.literal("patchDecide"),
    ...ticket,
    approve: z.boolean(),
  }),
  z.strictObject({ op: z.literal("patchHistory") }),
  z.strictObject({ op: z.literal("patchCheck"), id }),
  z.strictObject({
    op: z.literal("patchEvidence"),
    id,
    note: z.string().trim().min(4).max(400),
  }),
  z.strictObject({ op: z.literal("labCheck") }),
  z.strictObject({ op: z.literal("labRequest"), entry, origin: launchOrigin }),
  z.strictObject({ op: z.literal("labRevoke") }),
] as const;
export type DevelopmentRequest = z.infer<(typeof developmentRequests)[number]>;
export type PatchFile = {
  path: string;
  text: string;
  tracked: boolean;
  staged: boolean;
  dirty: boolean;
  digest: string;
};
export type PatchBase = {
  base: string;
  repo: string;
  head: string;
  files: PatchFile[];
  expires: number;
};
export type PatchPreview = {
  link: DevelopmentLink;
  ticket: string;
  project: string;
  head: string;
  paths: string[];
  diff: string;
  requireTest: boolean;
  target: string;
  expires: number;
  canWrite: boolean;
  checked?:string;
  branch?:boolean;
};
export type PatchLog = {
  link: DevelopmentLink;
  id: string;
  repo: string;
  head: string;
  stamp: number;
  target: string;
  requireTest: boolean;
  git: string;
  inputs: { path: string; digest: string; parent: string }[];
  files: {
    path: string;
    before: string;
    after: string;
    state: "未变" | "写入中" | "已写入" | "冲突" | "待核实";
    residue?: string;
  }[];
  reason?: string;
  decision: "已拒绝" | "应用中" | "已应用" | "已中断";
  manual?: { note: string; time: number; target: string };
};
export type PatchCheck = { log: PatchLog; current: boolean; verdict: string };
export type LabStatus = {
  host: string;
  backend: string;
  enabled: boolean;
  reasons: string[];
  trials: string[];
};
export type DevelopmentReplies = {
  patchBranches:PatchBranch[];
  patchCombine:PatchPreview;
  patchVerify:PatchPreview;
  patchFreeze: PatchBase;
  patchPreview: PatchPreview;
  patchInspect: PatchPreview;
  patchExport: boolean;
  patchDecide: PatchLog;
  patchHistory: PatchLog[];
  patchCheck: PatchCheck;
  patchEvidence: PatchCheck;
  labCheck: LabStatus;
  labRequest: LabStatus;
  labRevoke: LabStatus;
};
