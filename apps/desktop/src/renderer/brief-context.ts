import { createContext } from "react";
import type {
  BriefKind,
  BriefDraft,
  Material,
  TaskSeed,
} from "../../../../packages/protocol/src";
export type StartBrief = {
  kind: BriefKind;
  identity?: string;
  change?: string;
  build?: string;
  space?: string;
  materials?: Material[];
  draft?: BriefDraft;
};
export type Editor = StartBrief | { seed: TaskSeed };
// 入口只传递用户选定的对象与片段，草稿编辑与外发确认各自独立。
export const BriefContext = createContext<(x: Editor) => void>(() => {});
