import { z } from "zod";

// 本机聊天操作只接收上次清单的编号及指纹，不能用外部会话标识或路径执行。
const target = { projectId: z.uuid(), folderId: z.uuid() };
export const treeRule = z.enum([
  "需要时询问",
  "始终允许",
  "仅有本地改动时允许",
  "从不创建",
]);
export const treeScripts = z
  .strictObject({
    defaults: z.partialRecord(z.enum(["初始化", "清理"]), z.string().max(400)),
    platforms: z.partialRecord(
      z.enum(["macOS", "Windows", "Linux"]),
      z.partialRecord(z.enum(["初始化", "清理"]), z.string().max(400)),
    ),
    actions: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(60),
          command: z.string().max(400),
          platform: z.enum(["全部平台", "macOS", "Windows", "Linux"]),
        }),
      )
      .max(32),
  })
  .refine(
    (s) => new Set(s.actions.map((a) => a.name)).size === s.actions.length,
  );
export type TreeScripts = z.infer<typeof treeScripts>;
export type TreeRule = z.infer<typeof treeRule>;
export type TreePolicy = {
  ask: boolean;
  home?: string;
  keep: number;
  rules: Record<string, TreeRule>;
  scripts: Record<string, TreeScripts>;
  recover: {
    key: string;
    id: string;
    head: string;
    time: number;
    ref?: string;
  }[];
};
/** 每个阶段分别处理显式空覆盖与缺省继承。 */
export function treeCommand(
  s: TreeScripts | undefined,
  stage: "初始化" | "清理",
  platform: "macOS" | "Windows" | "Linux",
) {
  return s?.platforms[platform]?.[stage] ?? s?.defaults[stage] ?? "";
}
export const importKinds = [
  "聊天",
  "指令",
  "设置",
  "技能",
  "插件",
  "MCP 服务器",
  "智能体",
  "钩子",
  "命令",
  "记忆",
] as const;
export type ImportKind = (typeof importKinds)[number];
export type ImportedDefinition = {
  id: string;
  source: string;
  category: ImportKind;
  name: string;
  detail: string;
  note: string;
  time: number;
  // 本机核对标记仅用于插件和钩子，不能用作安装、运行或授信凭据。
  review?: "待核对" | "已核对";
};
export type ImportProfile = {
  id: string;
  application: string;
  label: string;
  files: {
    id: string;
    category: ImportKind;
    name: string;
    size: number;
    issue?: string;
  }[];
};
export type ImportState = {
  records: ImportedDefinition[];
  reports: string[];
  // 单次目录授权仅返回清单和短期编号，页面不能自行提交任意系统路径。
  profiles?: ImportProfile[];
  preview?: string;
  sync?: {
    source: string;
    categories: ImportKind[];
    scope?: "all" | "chat" | "custom";
    pending?: ImportKind[];
    nested?: boolean;
    reports?: string[];
    last: number;
    issue?: string;
  };
};
const filename = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .regex(/^[^/\\\p{Cc}\p{Cf}]+$/u);
export const dataRequests = [
  z.strictObject({
    op: z.literal("dataImport"),
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("read") }),
      z.strictObject({ kind: z.literal("scan") }),
      z.strictObject({ kind: z.literal("clear") }),
      z.strictObject({
        kind: z.literal("pull"),
        profile: z.uuid(),
        files: z
          .array(z.uuid())
          .min(1)
          .max(5000)
          .refine((v) => new Set(v).size === v.length),
      }),
      z.strictObject({ kind: z.literal("stop") }),
      z.strictObject({ kind: z.literal("check") }),
      z.strictObject({ kind: z.literal("remove"), id: z.uuid() }),
      z.strictObject({ kind: z.literal("accept"), id: z.uuid() }),
      z.strictObject({
        kind: z.literal("queue"),
        category: z.enum(["插件", "钩子"]),
      }),
      z.strictObject({
        kind: z.literal("review"),
        id: z.uuid(),
        category: z.enum(["插件", "钩子"]),
        status: z.enum(["待核对", "已核对", "撤回"]),
      }),
      z.strictObject({
        kind: z.literal("sync"),
        profile: z.uuid().optional(),
        scope: z.enum(["all", "chat", "custom"]).optional(),
        categories: z
          .array(z.enum(importKinds))
          .min(1)
          .max(importKinds.length)
          .refine((v) => new Set(v).size === v.length),
      }),
      z.strictObject({
        kind: z.literal("file"),
        category: z.enum(importKinds),
        name: filename,
        source: z
          .string()
          .min(1)
          .max(250)
          .regex(/^[^\p{Cc}\p{Cf}]+$/u),
        text: z
          .string()
          .min(1)
          .max(4 * 1024 * 1024),
        project: z.uuid().optional(),
      }),
    ]),
  }),
  z.strictObject({
    op: z.literal("treePolicy"),
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("read") }),
      z.strictObject({ kind: z.literal("home"), home: z.string().max(1024) }),
      z.strictObject({
        kind: z.literal("keep"),
        count: z.int().min(1).max(10000),
      }),
      z.strictObject({
        kind: z.literal("rule"),
        ...target,
        rule: treeRule.nullable(),
      }),
      z.strictObject({
        kind: z.literal("scripts"),
        ...target,
        scripts: treeScripts,
      }),
    ]),
  }),
  z.strictObject({ op: z.literal("treeChat"), ...target, worktree: z.uuid() }),
  z.strictObject({ op: z.literal("treeExcess"), created: z.uuid() }),
  z.strictObject({ op: z.literal("chatInventory") }),
  z.strictObject({
    op: z.literal("chatBatch"),
    archive: z.boolean(),
    selected: z
      .array(
        z.strictObject({
          id: z.uuid(),
          stamp: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .min(1)
      .max(10000)
      .refine((a) => new Set(a.map((t) => t.id)).size === a.length),
  }),
] as const;
export type InventoryEntry = {
  id: string;
  stamp: string;
  title: string;
  updated: number;
  archived: boolean;
  bytes: number;
  mirror?: number;
  previousMirror?: number;
  publication: "已发布" | "待首次发布" | "待更新" | "清单异常";
  standalone: boolean;
  attachments: number;
  attachmentBytes: number;
  attachmentMirror: number;
  turns: number;
  images: number;
  generated: number;
  previews: number;
  sourceImageBytes: number;
  diagrams: number;
  diagramBytes: number;
  visualBytes: number;
  agent: boolean;
  workflow: boolean;
  children: string[];
  parent?: string;
  parentMissing: boolean;
};
export type DataReplies = {
  dataImport: ImportState;
  treePolicy: TreePolicy;
  treeChat: string;
  treeExcess: { projectId: string; folderId: string; worktree: string }[];
  chatInventory: {
    items: InventoryEntry[];
    unknown: number;
    unknownBytes: number;
    missingSteps: number;
    oldRoots: number;
    tasks: {
      id: string;
      parent: string;
      missingParent: boolean;
      attempts: number;
      bytes: number;
    }[];
    pending: number;
  };
  chatBatch: {
    done: number;
    skipped: { id: string; reason: string }[];
    cancelled?: boolean;
  };
};
