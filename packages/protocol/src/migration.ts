import type { Category } from "./assets";
import type { ChatFile } from "./chat";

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
