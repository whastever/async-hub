import { z } from "zod";
import { Cron } from "croner";

export const providers = ["GitLab", "禅道"] as const;
export const scopes = [
  ["指定我审核", "指派给我", "项目", "群组"],
  ["指派给我", "指定需求"],
];
export const frequencies = ["固定间隔", "每日定时", "每周定时", "仅手动"];
export const week = ["一", "二", "三", "四", "五", "六", "日"];
const source = z.union([z.literal(0), z.literal(1)]);
const name = z.string().trim().min(1).max(64);
const stamp = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const id = z.string().uuid();

const privateIpv4 =
  /^(?:10\.\d+|127\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+$/;
const privateIpv6 = /^\[(?:::1|f[cd][\da-f]{2}:[\da-f:]*)\]$/;

/** HTTPS 可用域名或 IP，HTTP 仅允许私有和回环 IP。 */
export function supportsServiceOrigin({ protocol, hostname }: URL) {
  return (
    protocol === "https:" ||
    (protocol === "http:" &&
      (privateIpv4.test(hostname) || privateIpv6.test(hostname)))
  );
}

/** 安装根地址不接受 URL 内的认证信息、参数或锚点。 */
export function endpoint(raw: string) {
  const u = new URL(raw);
  if (
    !supportsServiceOrigin(u) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !/^\/[\w./~-]*$/.test(u.pathname)
  )
    throw Error("服务根地址无效");
  return u.origin + u.pathname.replace(/\/+$/, "");
}
export const address = z
  .string()
  .trim()
  .max(512)
  .transform((v, ctx) => {
    try {
      return endpoint(v);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "请使用无账号密码和参数的 HTTPS 或内网 IP HTTP 根地址",
      });
      return z.NEVER;
    }
  });
export const connection = z.object({ name, s: source, host: address });
export const credential = connection.extend({
  id: id.optional(),
  token: z
    .string()
    .trim()
    .regex(/^[!-~]{1,4096}$/),
});
export type Credentials = z.infer<typeof credential>;
export type Connection = z.infer<typeof connection> & {
  id: string;
  user: string;
  uid: string;
  tested: number;
  active: boolean;
  issue?: string;
};
export const draft = z
  .object({
    name,
    s: source,
    conn: z.union([id, z.literal("")]),
    scope: z.number().int().min(0).max(3),
    target: z.string().trim().max(1200),
    days: z.array(z.number().int().min(0).max(6)).max(7),
    slots: z
      .array(z.tuple([stamp, stamp]))
      .min(1)
      .max(24),
    freq: z.number().int().min(0).max(3),
    gap: z.number().int().min(1).max(1440),
    at: stamp,
    notify: z.boolean(),
    priority: z.enum(["全部优先级", "P1", "P2", "P3", "P4"]),
    status: z.enum(["未关闭", "激活", "已解决", "已关闭", "全部状态"]),
    on: z.boolean(),
    star: z.boolean(),
  })
  .superRefine((d, c) => {
    /** 给导入与创建流程提供相同的校验提示。 */
    function fail(message: string) {
      c.addIssue({ code: "custom", message });
    }
    if (!scopes[d.s][d.scope]) fail("请选择查询范围");
    if (
      !d.s &&
      d.scope >= 2 &&
      d.target.split(/[,，]/).some(
        (path) =>
          !path
            .trim()
            .split("/")
            .every((v) => /^[\p{L}\d_-][\p{L}\d_.-]*$/u.test(v)),
      )
    )
      fail("请填写项目或群组路径，多个范围用逗号分隔");
    if (d.s && d.scope === 1 && !/^[1-9]\d*$/.test(d.target))
      fail("请填写有效需求编号");
    if ((d.freq === 0 || d.freq === 2) && !d.days.length)
      fail("请至少选择一天");
    if (
      d.freq === 0 &&
      d.slots.some(
        ([a, b], i) =>
          a >= b || d.slots.some(([x, y], j) => i !== j && a < y && x < b),
      )
    )
      fail("请检查时间顺序，多个时段不能重叠");
  });
export type Draft = z.infer<typeof draft>;
export const defaults: Draft = {
  name: "",
  s: 0,
  conn: "",
  scope: 0,
  target: "",
  days: [0, 1, 2, 3, 4],
  slots: [
    ["09:00", "12:00"],
    ["13:30", "18:00"],
  ],
  freq: 0,
  gap: 10,
  at: "16:00",
  notify: true,
  priority: "全部优先级",
  status: "未关闭",
  on: true,
  star: false,
};
export type Task = Draft & {
  id: string;
  arch: boolean;
  zone?: string;
  version: number;
  range: number;
  due: number | null;
  last?: number;
  count?: number;
  error?: string;
  errorRun?: string;
};
export type Entry = {
  key: string;
  s: 0 | 1;
  code: string;
  title: string;
  repo: string;
  who: string;
  url: string;
  updated: string;
  status: string;
  sha?: string;
  draft?: boolean;
  from?: string;
  to?: string;
  priority?: string;
  story?: string;
  activations?: number;
};
export type Change = Entry & {
  id: string;
  task: string;
  run: string;
  time: number;
  type: string;
  read: boolean;
};
export type PendingItem = Pick<
  Entry,
  "key" | "s" | "code" | "title" | "repo" | "status"
> & { task: string };
export type Origin = "手动" | "定时" | "补查" | "重试" | "事件" | "Cron" | "AI";
export type Run = {
  id: string;
  task: string;
  name: string;
  s: 0 | 1;
  version: number;
  range: number;
  scope: string;
  way: Origin;
  time: number;
  plan?: number;
  started?: number;
  end?: number;
  retry?: string;
  result: "排队中" | "执行中" | "成功" | "失败" | "已跳过" | "已中断";
  note: string;
  pages: number;
  tries: number;
  n: number;
  count?: number;
  delivery?: "待投递" | "已提交" | "投递失败" | "静音";
  summary?: string;
};
export const preferences = z.object({
  mode: z.number().int().min(0).max(2),
  pause: z.boolean(),
  alerts: z.boolean(),
  auto: z.boolean(),
  hint: z.boolean(),
});
export type Prefs = z.infer<typeof preferences>;
export const prefs: Prefs = {
  mode: 0,
  pause: false,
  alerts: true,
  auto: false,
  hint: false,
};
export type Snapshot = {
  tasks: Task[];
  conns: Connection[];
  items: Change[];
  pendingItems: PendingItem[];
  logs: Run[];
  prefs: Prefs;
};
export const backup = z
  .object({
    version: z.literal(1),
    connections: z.array(connection.extend({ id })).max(200),
    tasks: z.array(draft).max(2000),
    alerts: z.boolean(),
  })
  .superRefine(({ connections, tasks }, ctx) => {
    // 文件中的编号只在本次备份内有效，禁止借用目标机器上的同名连接或凭据。
    const providersById = new Map<string, Connection["s"]>();
    for (const c of connections) {
      if (providersById.has(c.id)) {
        ctx.addIssue({ code: "custom", message: "备份中的连接编号重复" });
        return;
      }
      providersById.set(c.id, c.s);
    }
    for (const task of tasks) {
      if (task.conn && providersById.get(task.conn) !== task.s) {
        ctx.addIssue({
          code: "custom",
          message: "任务引用的连接不存在或服务类型不匹配",
        });
        return;
      }
    }
  });
export type Backup = z.infer<typeof backup>;
/** 预览和提交返回同样的清单，便于提示各类冲突而不返回本机连接标识。 */
export type ImportPlan = {
  names: string[];
  skip: number;
  connections: string[];
  skippedTasks: string[];
  skippedConnections: string[];
  unbound: string[];
};
export const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("state") }),
  z.object({ op: z.literal("save"), id: id.optional(), data: draft }),
  z.object({ op: z.literal("archive"), id, value: z.boolean() }),
  z.object({ op: z.literal("run"), id, retry: id.optional() }),
  z.object({ op: z.literal("all") }),
  z.object({ op: z.literal("read"), id: id.optional(), value: z.boolean() }),
  z.object({ op: z.literal("list"), id }),
  z.object({ op: z.literal("test"), id }),
  z.object({ op: z.literal("remove"), id }),
  z.object({ op: z.literal("pref"), data: preferences.partial() }),
  z.object({ op: z.literal("connect"), data: credential, save: z.boolean() }),
  z.object({ op: z.literal("preview"), data: draft }),
  z.object({ op: z.literal("export") }),
  z.object({ op: z.literal("import"), data: backup, commit: z.boolean() }),
  z.object({ op: z.literal("retryNotice"), id }),
  z.object({
    op: z.literal("open"),
    id,
    key: z.string().max(200),
    change: z.boolean(),
  }),
  z.object({ op: z.literal("tray") }),
  z.object({ op: z.literal("permission") }),
]);
export type Request = z.infer<typeof request>;
export type Replies = {
  state: Snapshot;
  save: string;
  run: string;
  all: number;
  list: Entry[];
  test: string;
  connect: Connection;
  preview: Entry[];
  export: Backup;
  import: ImportPlan;
  permission: {
    system: boolean;
    permission: string;
    encrypted: boolean;
    boot: boolean;
  };
};
export type Result<T extends Request> = T["op"] extends keyof Replies
  ? Replies[T["op"]]
  : void;
export interface Bridge {
  call<T extends Request>(cmd: T): Promise<Result<T>>;
  listen(
    cb: (event: {
      kind: "refresh" | "navigate" | "offline" | "online";
      id?: string;
    }) => void,
  ): () => void;
}
declare global {
  interface Window {
    hub: Bridge;
  }
}
/** 生成本地时间短标签。 */
export function clock(ts: number) {
  return new Date(ts).toTimeString().slice(0, 5);
}
/** 同一格式用于下次预览、运行列表及错误恢复时间。 */
export function label(ts?: number | null, now = Date.now()) {
  if (!ts) return "—";
  const d = new Date(ts);
  return (
    (d.toDateString() === new Date(now).toDateString()
      ? ""
      : d.getMonth() + 1 + "/" + d.getDate() + " ") + clock(ts)
  );
}
/** 时间选择器的值映射到当天分钟数。 */
function minutes(t: string) {
  return +t.slice(0, 2) * 60 + +t.slice(-2);
}
/** 本机时区，工作时段左闭右开。定点任务允许在同一天补跑。 */
export function allowed(d: Draft, ts: number) {
  const t = new Date(ts);
  if (d.freq === 3 || !d.on) return false;
  if (d.freq === 1) return true;
  if (!d.days.includes((t.getDay() + 6) % 7)) return false;
  return (
    d.freq === 2 || d.slots.some(([a, b]) => a <= clock(ts) && clock(ts) < b)
  );
}
/** 定点计划用 Croner 计算；间隔计划每天以各时段起点重新对齐。 */
export function next(d: Draft, after = Date.now()): number | null {
  if (!d.on || d.freq === 3) return null;
  if (d.freq === 1 || d.freq === 2) {
    if (
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(d.at) ||
      (d.freq === 2 && !d.days.length)
    )
      return null;
    const days = d.freq === 1 ? "*" : d.days.map((i) => (i + 1) % 7).join(",");
    return (
      new Cron(d.at.slice(3) + " " + d.at.slice(0, 2) + " * * " + days, {
        paused: true,
      })
        .nextRun(new Date(after))
        ?.getTime() ?? null
    );
  }
  if (!Number.isInteger(d.gap) || d.gap < 1) return null;
  for (let i = 0; i <= 7; i++) {
    const date = new Date(after);
    date.setDate(date.getDate() + i);
    if (!d.days.includes((date.getDay() + 6) % 7)) continue;
    const start = i ? 0 : date.getHours() * 60 + date.getMinutes() + 1;
    let earliest = Infinity;
    for (const [a, b] of d.slots) {
      const m =
        minutes(a) +
        Math.max(0, Math.ceil((start - minutes(a)) / d.gap)) * d.gap;
      if (m >= minutes(b)) continue;
      const when = new Date(date);
      when.setHours(0, m, 0, 0);
      if (when.getTime() > after && allowed(d, when.getTime()))
        earliest = Math.min(earliest, when.getTime());
    }
    if (Number.isFinite(earliest)) return earliest;
  }
  return null;
}
/** 只有身份或过滤范围变化时需要重建比较基准。 */
export function rangeKey(d: Draft) {
  return JSON.stringify([
    d.s,
    d.conn,
    d.scope,
    d.target,
    d.s ? d.status : "",
    d.s ? d.priority : "",
  ]);
}
/** 计划单独比较，改通知偏好不影响错过的执行。 */
export function planKey(d: Draft) {
  return JSON.stringify([d.on, d.freq, d.days, d.at, d.slots, d.gap]);
}
/** 跨层只传递已知业务错误，原始异常中可能包含密钥和请求 URL。 */
export class Problem extends Error {}
/** 删去未知错误细节，避免写入日志。 */
export function message(e: unknown) {
  return e instanceof Problem
    ? e.message
    : e instanceof z.ZodError
      ? "参数无效，请核对名称、服务地址和执行计划"
      : "操作失败，请检查本地存储及引擎状态";
}
