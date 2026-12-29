import { z } from "zod";
const target = {
  project: z.uuid(),
  folder: z.uuid(),
  base: z.string().min(1).max(255).optional(),
};
const version = z.string().regex(/^[0-9a-f]{64}$/);
export const gitPreparation = z.strictObject({
  op: z.literal("gitPreparation"),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("inspect"), ...target }),
    z.strictObject({
      kind: z.literal("policy"),
      ...target,
      version,
      account: z.uuid().optional(),
    }),
    z.strictObject({
      kind: z.literal("save"),
      ...target,
      version,
      title: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .regex(/^[^\p{Cc}\p{Cf}]+$/u),
      body: z.string().max(12000),
    }),
  ]),
});
export type GitPreparation = z.infer<typeof gitPreparation>;
export type RequestPolicy = {
  merge: boolean;
  squash: boolean;
  draft?: boolean;
  source: string;
};
export type RequestDraft = {
  status: "草稿" | "待提交";
  title: string;
  body: string;
  merge: "普通合并" | "压缩合并";
  push: "常规推送" | "带租约保护" | "无租约，禁止改写";
  lease?: string;
  version: string;
  saved?: number;
};
export type GitPreparationView = {
  provider: "GitHub" | "GitLab";
  repository: string;
  origin: string;
  head: string;
  base?: string;
  revision?: string;
  branches: string[];
  branch: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  changes?: number;
  draft?: RequestDraft;
  policy?: RequestPolicy;
  previous?: RequestDraft;
  accounts: { id: string; name: string }[];
  instruction?: string;
};
