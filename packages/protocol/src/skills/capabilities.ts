import { z } from "zod";
import { relativeFile } from "../development/file-ref";
import { skillRef, type SkillRef, type FlowSkill } from "./skill-types";
import { resolveSkills, skillKey } from "./skills";
import { codexToolRef, type CodexTool } from "../chat/chat";
const id = z.uuid(),
  digest = z.string().regex(/^[a-f0-9]{64}$/);
const word = z.string().trim().min(1).max(100);
export const extraKinds = ["file", "local", "external"] as const;
export const supplemental = z.enum(extraKinds);
export { relativeFile };
const lines = {
  path: relativeFile,
  line: z.int().positive().max(1000000),
  count: z.int().positive().max(100),
};
export const extraRead = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), ...lines }),
  z.strictObject({ kind: z.literal("local"), repo: id, ...lines }),
  z.strictObject({
    kind: z.literal("external"),
    key: digest,
    args: z.record(
      z.string().regex(/^[a-zA-Z][\w-]{0,63}$/),
      z.union([z.string().max(1000), z.boolean(), z.int()]),
    ),
  }),
]);
export type ExtraRead = z.infer<typeof extraRead>;
export const mounting = skillRef.extend({
  policy: z.enum(["必选", "自动", "禁止"]),
});
export type Mount = z.infer<typeof mounting>;
export const constraints = z.strictObject({
  needs: z.array(skillRef).max(24).optional(),
  requires: z
    .array(z.enum(["version", "discussion", "diff", ...extraKinds]))
    .max(6)
    .optional(),
  stack: word.optional(),
  environment: word.optional(),
  behavior: z.enum(["只读", "写入"]).optional(),
  acceptance: z.enum(["本人复核", "自动通过"]).optional(),
  resources: z.array(relativeFile).max(64).optional(),
  scriptRequired: z.boolean().optional(),
});
export type Constraints = z.infer<typeof constraints>;
export type SkillCard = SkillRef & {
  name: string;
  description: string;
  source: "内置" | "自建" | "项目" | "Codex" | "外部导入";
  origin: string;
  hash: string;
  disabled: boolean;
  needs: SkillRef[];
  rules: Constraints;
  level: 1 | 2 | 3 | 4;
  available: 1 | 2 | 3;
  ignored: string[];
  gaps: string[];
  files: { name: string; hash: string; size: number; selected?: boolean }[];
  parent?: string;
  codex?: string;
  project?: string;
};
/** 评审技能沿用工作流的版本依赖解析，前端核对与提交时按同一批前置约束计算。 */
export function reviewSkillScope(book: SkillCard[], roots: SkillRef[]) {
  const resolved = resolveSkills(
    book.map((c): FlowSkill => ({ ...c, instructions: "", tools: ["模型"] })),
    roots,
  );
  const items = resolved.items.map((s) =>
    book.find((c) => skillKey(s) === skillKey(c))!,
  );
  const errors = [
    ...resolved.errors,
    ...items.flatMap((c) => c.gaps.map((g) => c.name + " · " + g)),
  ];
  if (items.length > 128) errors.push("前置技能过多");
  return {
    items,
    errors,
    requires: [...new Set(items.flatMap((c) => c.rules.requires ?? []))],
  };
}
export type LoadedSkill = SkillRef & {
  name: string;
  source: string;
  hash: string;
  required: boolean;
  resources: string[];
};
export type SkillSelection = { loaded: LoadedSkill[]; skipped: string[] };
export type TrustedTool = { ref: CodexTool; proof: string; stamp: number };
const from = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("directory") }),
  z.strictObject({ kind: z.literal("single") }),
  z.strictObject({ kind: z.literal("project"), repo: id, path: relativeFile }),
  z.strictObject({ kind: z.literal("codex"), key: digest }),
]);
export type SkillSource = z.infer<typeof from>;
export const capabilityRequests = [
  z.strictObject({ op: z.literal("capIndex") }),
  z.strictObject({ op: z.literal("capPreview"), from }),
  z.strictObject({
    op: z.literal("capInstall"),
    ticket: id,
    skipExisting: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal("capInspect"), ref: skillRef }),
  z.strictObject({
    op: z.literal("capCopy"),
    ref: skillRef,
    name: word,
    instructions: z.string().trim().min(1).max(16000),
  }),
  z.strictObject({
    op: z.literal("capToggle"),
    ref: skillRef,
    disabled: z.boolean(),
  }),
  z.strictObject({
    op: z.literal("capUpgrade"),
    from: skillRef,
    to: skillRef,
    roles: z
      .array(z.strictObject({ id, version: z.int().positive() }))
      .min(1)
      .max(100),
  }),
  z.strictObject({ op: z.literal("capProbe"), source: digest }),
  z.strictObject({
    op: z.literal("capTrust"),
    tool: codexToolRef,
    proof: z.string().trim().min(6).max(300),
  }),
  z.strictObject({ op: z.literal("capRevoke"), key: digest }),
] as const;
export type CapabilityRequest = z.infer<(typeof capabilityRequests)[number]>;
export type CapabilityReplies = {
  capIndex: {
    skills: SkillCard[];
    repos: { id: string; name: string }[];
    trusted: TrustedTool[];
    usage: { id: string; version: number; name: string; mounts: Mount[] }[];
  };
  capPreview: ({ ticket: string } & CapabilityReplies["capInspect"]) | null;
  capInstall: SkillCard;
  capInspect: {
    card: SkillCard;
    instructions: string;
    resources: { name: string; text: string }[];
  };
  capCopy: SkillCard;
  capToggle: void;
  capUpgrade: string[];
  capProbe: (CodexTool & { reason: string })[];
  capTrust: void;
  capRevoke: void;
};
