import { z } from "zod";
import { categories, type Category } from "./assets";
import type { ChatFile } from "../chat/chat";

export type RestoreLine = {
  category: Category;
  label: string;
  action: "新增" | "待绑定" | "只读" | "跳过";
  detail: string;
  count: number;
};
export type RestorePreview = {
  ticket: string;
  expires: number;
  time: number;
  app: string;
  database: number;
  selected: Category[];
  lines: RestoreLine[];
  imported: number;
  skipped: number;
};
export type ArchiveGroup = "history" | "evidence" | "chat" | "files" | "drafts";
export type ArchiveEntry = {
  id: string;
  category: ArchiveGroup;
  title: string;
  time: number;
};
export type ArchiveDetail = ArchiveEntry & { body: string; file?: ChatFile };
export type PendingBuild = {
  id: string;
  source: string;
  job: string[];
  favorite: boolean;
  presets: { id: string; name: string; group: string }[];
};

export const archiveGroups = [
  "history",
  "evidence",
  "chat",
  "files",
  "drafts",
] as const;
// 口令保留首尾字符，不做会改变恢复结果的自动修剪。
const password = z
    .string()
    .min(10)
    .max(256)
    .refine((x) => !!x.trim()),
  ticket = z.string().uuid(),
  key = z.string().regex(/^[0-9a-f]{64}$/);
const selection = z
  .array(z.enum(categories))
  .min(1)
  .max(categories.length)
  .refine((xs) => new Set(xs).size === xs.length);
export const migrationRequests = [
  z.strictObject({ op: z.literal("portableStatus") }),
  z.strictObject({
    op: z.literal("portableWrite"),
    password,
    selected: selection,
    period: z.enum(["单次", "每天", "每周"]),
  }),
  z.strictObject({ op: z.literal("portableStop") }),
  z.strictObject({ op: z.literal("portableInspect"), password }),
  z.strictObject({ op: z.literal("portableApply"), ticket }),
  z.strictObject({ op: z.literal("portableCancel"), ticket }),
  z.strictObject({ op: z.literal("portableJobs") }),
  z.strictObject({ op: z.literal("portableBind"), id: key, authId: ticket }),
  z.strictObject({ op: z.literal("portableDiscard"), id: key }),
  z.strictObject({
    op: z.literal("portableHistory"),
    category: z.enum(archiveGroups).optional(),
    query: z.string().max(160),
    offset: z.number().int().nonnegative(),
  }),
  z.strictObject({ op: z.literal("portableRead"), id: key }),
] as const;
export type MigrationRequest = z.infer<(typeof migrationRequests)[number]>;
export type BackupReceipt = {
  name: string;
  bytes: number;
  time: number;
  app: string;
  categories: Category[];
};
export type BackupStatus = {
  schedule?: {
    period: "每天" | "每周";
    next: number;
    selected: Category[];
    directory: string;
    error?: string;
    lastAttempt?: number;
  };
  running: boolean;
  receipts: BackupReceipt[];
  pending: number;
  archived: number;
};
export type MigrationReplies = {
  portableStatus: BackupStatus;
  portableWrite: BackupReceipt | null;
  portableInspect: RestorePreview | null;
  portableApply: { protectedAt?: number };
  portableJobs: PendingBuild[];
  portableHistory: { count: number; rows: ArchiveEntry[] };
  portableRead: ArchiveDetail;
};
