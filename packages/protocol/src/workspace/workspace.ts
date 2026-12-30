import {remoteFileRequest,type RemoteFileList} from "./remote-file";
export * from "./remote-file";
import { supportsServiceOrigin } from "../connections/address";
import { z } from "zod";
import { editionRequests, type EditionReplies } from "./delivery-edition";
import { scheduleRequests, type ScheduleReplies } from "./schedule";
export * from "./schedule";
export * from "./delivery-edition";
import type { Follow } from "./desk";
import type { BuildTarget } from "../builds/build";
const id = z.string().uuid();
const num = z.string().regex(/^[1-9]\d{0,15}$/);
const title = z.string().trim().min(1).max(180);
const ids = z.array(id).max(500);
export const linkKinds = [
  "原单",
  "接口",
  "方案",
  "设计稿",
  "文档",
  "讨论",
  "其他",
] as const;
export const reference = z.strictObject({
  id,
  title,
  kind: z.enum(linkKinds),
  url: z
    .string()
    .trim()
    .max(4096)
    .refine((input) => {
      const url = URL.parse(input);
      return (
        !!url &&
        supportsServiceOrigin(url) &&
        !url.username &&
        !url.password &&
        ![
          ...url.searchParams.keys(),
          ...new URLSearchParams(url.hash.slice(1).split("?").pop()).keys(),
        ].some((key) =>
          /^(?:(?:access|private|refresh|id)[-_]?)?token$|^(?:api[-_]?key|password|passwd|secret|authorization|x-amz-signature|x-oss-(?:signature|credential|security-token)|ossaccesskeyid|security-token|signature)$/i.test(
            key,
          ),
        )
      );
    }),
  pinned: z.boolean(),
});
export type Reference = z.infer<typeof reference>;
export const workspace = z.strictObject({
  id,
  name: title,
  number: num,
  product: title,
  authId: id.optional(),
  owner: z.string().max(120),
  status: title,
  due: z.string().regex(/^(?:\d{4}-\d{2}-\d{2})?$/),
  taskIds: z.array(num).max(100),
  members: z.array(z.string().min(1).max(2048)).max(2000),
  presets: ids,
  runs: ids,
  threads: ids,
  roots: ids,
  links: z.array(reference).max(500),
});
export type Workspace = z.infer<typeof workspace>;
export type StoryInfo = {
  time: number;
  name: string;
  stage: string;
  status: string;
  owner: string;
  tasks: TaskInfo[];
  errors: string[];
  product: string;
};
export type TaskInfo = {
  id: string;
  name: string;
  owner: string;
  account?: string;
  status: string;
  due?: string;
  hours?: number;
  url: string;
};
export type Repository = {
  // 首次登记时只存目录身份摘要。同路径替换后须由选择器重新确认，旧记录预览时复检。
  directory?: string;
  id: string;
  name: string;
  path: string;
  time: number;
  branch: string;
  upstream: string;
  sha: string;
  ahead?: number;
  behind?: number;
  files: string[];
  submodules: string[];
  fetched?: number;
  error?: string;
};
export type ReviewInfo = {
  time: number;
  sha: string;
  prior?: string;
  reviewers: string[];
  approved?: boolean;
  approvedBy: string[];
  pipelines: string[];
  commits: string[];
  notes: string[];
  diffs: { name: string; text: string }[];
  warnings: string[];
};
export type BuildInfo = {
  sha?: string;
  stages: string[];
  lines: string[];
  warnings: string[];
  previous?: number;
  previousValues?: Record<string, string>;
  previousSha?: string;
  version?: string;
  branch?: string;
};
export type SpaceRecord = Workspace & { updated: number };
export type LocalTodo = {
  s: 1 | 3;
  space?: string;
  key: string;
  identity: string;
  account: string;
  who: string;
  code: string;
  repo: string;
  title: string;
  status: string;
  time: number;
  due?: string;
  follow?: Follow;
};
export type WorkIndex = {
  actions: import("./actions").DailyAction[];
  todos: LocalTodo[];
  spaces: SpaceRecord[];
  repos: Repository[];
  stories: Record<string, StoryInfo>;
  jobs: BuildTarget[];
};
/** 只保存交付范围中可展示的业务编号与版本。不保存文件正文、构建参数或服务凭据。 */
export type DeliveryItem = {
  id: string;
  kind: "仓库" | "MR" | "Bug" | "构建" | "预设" | "关联项" | "交付版本";
  // 清单整体换版要求重新签收。复用只按绑定的节点、提交和原始证据核对。
  edition?: {
    version: number;
    key?: string;
    mr?: string;
    build?: string;
    children: string[];
  };
  title: string;
  detail: string;
  version: string;
  unknown?: boolean;
  pending?: boolean;
};
export type DeliveryView = {
  edition?: number;
  items: DeliveryItem[];
  reports: {
    id: string;
    name: string;
    time: number;
    version: number;
    grade?: string;
    accepted?: number;
    signed?: number;
    phase: string;
  }[];
  compared?: string;
  changes: string[];
  targets: {
    id: string;
    name: string;
    review: string;
    build: string;
    expected: string;
    actual: string;
    reviewId?: string;
    buildId?: string;
  }[];
  next?: string;
  current: boolean;
};
export const workspaceRequests = [
  remoteFileRequest,
  ...editionRequests,
  ...scheduleRequests,
  z.strictObject({ op: z.literal("workDelivery"), id, run: id.optional() }),
  z.strictObject({ op: z.literal("workIndex") }),
  z.strictObject({ op: z.literal("workMatch"), url: reference.shape.url }),
  z.strictObject({ op: z.literal("workSave"), data: workspace }),
  z.strictObject({ op: z.literal("workRemove"), id }),
  z.strictObject({ op: z.literal("workSync"), id }),
  z.strictObject({
    op: z.literal("workOpen"),
    id,
    link: id.optional(),
    task: num.optional(),
  }),
  z.strictObject({
    op: z.literal("mrInspect"),
    identity: z.string().max(2048),
  }),
  z.strictObject({ op: z.literal("ciInspect"), id, logs: z.boolean() }),
  z.strictObject({ op: z.literal("repoSelect") }),
  z.strictObject({
    op: z.literal("repoGrant"),
    path: z.string().min(1).max(4096),
  }),
  z.strictObject({ op: z.literal("repoRefresh"), ids }),
  z.strictObject({ op: z.literal("repoRemove"), id }),
  z.strictObject({
    op: z.literal("repoOpen"),
    id,
    app: z.enum(["目录", "WebStorm", "终端"]),
  }),
] as const;
export type WorkspaceRequest = z.infer<(typeof workspaceRequests)[number]>;
export type WorkspaceReplies = EditionReplies & ScheduleReplies & {
  remoteFile: RemoteFileList;
  workDelivery: DeliveryView;
  workIndex: WorkIndex;
  workMatch: string[];
  workSave: Workspace;
  workSync: StoryInfo;
  mrInspect: ReviewInfo;
  ciInspect: BuildInfo;
  repoSelect: Repository[];
  repoGrant: Repository[];
  repoRefresh: Repository[];
  repoOpen: string;
};
/** 按数字边界识别需求，避免 5635 命中 15635。 */
export function matchesStory(value: string | undefined, number: string) {
  return !!value && !!number && value.split(/\D+/).includes(number);
}
/** 工作区中已关联的预设，其后续本机执行继续归入原需求。 */
export function belongs(
  space: Pick<Workspace, "runs" | "presets">,
  run: { id: string; presetId?: string },
) {
  return (
    space.runs.includes(run.id) ||
    (!!run.presetId && space.presets.includes(run.presetId))
  );
}
/** 在业务摘要和外发预览入口二次过滤典型敏感片段。 */
export function redact(value: string) {
  return value
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
      "[已隐藏密钥]",
    )
    .replace(
      /(?:authorization|proxy-authorization|set-cookie|cookie|private-token|api[-_]?key|(?:access[-_]?)?token|secret|password|passwd|密码|密钥)["']?[^\S\r\n]*[:：=][^\S\r\n]*[^\n\r]*/gi,
      "[已隐藏]",
    )
    .replace(
      /\b(?:bearer|basic)\s+[\w.+/=~-]+|\b(?:glpat-|sk-)[a-z\d_-]{8,}/gi,
      "[已隐藏]",
    )
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[已隐藏]@");
}
