import { z } from "zod";
const id = z.uuid(),
  hash = z.string().regex(/^[0-9a-f]{64}$/);
const scope = z.strictObject({
  projectId: id,
  folderId: id,
  // 直接开发读取实际授权树；只读副本等其他模式只能从原有项目文件绑定显式打开。
  grant: z
    .strictObject({ id: id.optional(), version: id, worktree: id.optional() })
    .optional(),
});
export type SourceScope = z.infer<typeof scope>;
export const sourcePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) =>
    s
      .split("/")
      .every(
        (p) =>
          !!p &&
          p.length <= 255 &&
          !p.startsWith(".") &&
          !/[. ]$|[\\:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(p) &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      ),
  );
export const sourceRequests = [
  z.strictObject({
    op: z.literal("chatSourceList"),
    scope,
    dir: sourcePath.optional(),
    cursor: z
      .strictObject({ offset: z.int().positive(), stamp: hash })
      .optional(),
  }),
  z.strictObject({
    op: z.literal("chatSourceRead"),
    scope,
    file: sourcePath,
    expected: hash.optional(),
    lines: z
      .strictObject({ from: z.int().positive(), to: z.int().positive() })
      .optional(),
  }),
  z.strictObject({
    op: z.literal("chatSourceIDE"),
    scope,
    file: sourcePath,
    expected: hash,
    editor: z.enum(["VS Code", "Cursor", "WebStorm"]),
  }),
] as const;
export type SourceRequest = z.infer<(typeof sourceRequests)[number]>;
export type SourceDocument = { file: string; version: string; text: string };
export type SourceListing = {
  items: { name: string; dir: boolean }[];
  cursor?: { offset: number; stamp: string };
};
export type SourceReplies = {
  chatSourceList: SourceListing;
  chatSourceRead: SourceDocument;
  chatSourceIDE: void;
};
