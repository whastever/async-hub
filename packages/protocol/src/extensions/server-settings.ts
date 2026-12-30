import { z } from "zod";
/** 只检查本页候选地址，不请求站点。凭据和查询参数不出现在地址摘要中。 */
export function previewAddress(value: string, loopback = false) {
  try {
    if (!/^https?:\/\//i.test(value) || /[\s\\?#@]/.test(value)) return false;
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (loopback &&
          url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

/** 本地预览兼容 macOS、Linux 与 Windows 的绝对路径，拒绝控制字符与父级跳转。本页不执行路径内容。 */
export function previewPath(value: string) {
  return (
    /^(?:\/|[a-z]:[\\/])/i.test(value) &&
    !/(?:^|[\\/])\.\.(?:[\\/]|$)|[\x00-\x1f]/.test(value)
  );
}

export type Pair = { id: string; name: string; value: string };
export type Category =
  "参数" | "环境变量" | "传递变量" | "固定请求头" | "环境请求头";
export type Server = {
  // 关联只读清单的标识仅用于替换对应行，不含原配置或凭据。
  original?: string;
  name: string;
  mode: "STDIO" | "流式 HTTP";
  command: string;
  directory: string;
  url: string;
  auth: string;
  token: string;
  fields: Record<Category, Pair[]>;
};
export const blank: Server = {
  name: "",
  mode: "STDIO",
  command: "",
  directory: "",
  url: "",
  auth: "无",
  token: "",
  fields: {
    参数: [],
    环境变量: [],
    传递变量: [],
    固定请求头: [],
    环境请求头: [],
  },
};
const variable = /^[A-Za-z_][A-Za-z0-9_]*$/;
const header = /^[A-Za-z0-9!#$%&'*+.^_|~-]+$/;

/** 两种传输方式分别校验，禁止把上个表单的参数带入另一个传输方式。 */
export function serverIssue(s: Server, names: string[]) {
  const local = s.mode === "STDIO";
  if (!/^[\p{L}\d_-]{1,64}$/u.test(s.name))
    return "名称限 1 到 64 个字母、数字、短横线或下划线。";
  if (names.some((n) => n.toLowerCase() === s.name.toLowerCase()))
    return "服务器名称重复。";
  if (local) {
    if (!s.command.trim()) return "请输入启动命令。";
    if (s.directory && !previewPath(s.directory))
      return "工作目录需要绝对路径，不能包含父级跳转。";
    if (s.fields.参数.some((r) => !r.name.trim()))
      return "请补全参数或移除空行。";
  } else {
    if (!previewAddress(s.url, true))
      return "请输入 HTTPS 服务地址，本机可用 HTTP。地址不能包含凭据、查询或片段。";
    if (s.auth === "Bearer" && !variable.test(s.token))
      return "请提供 Bearer 令牌环境变量名，不要输入令牌值。";
  }
  const seen = new Set<string>();
  if (!local && s.auth === "Bearer") seen.add("authorization");
  const groups: Category[] = local
    ? ["环境变量", "传递变量"]
    : ["固定请求头", "环境请求头"];
  for (const group of groups) {
    for (const { name, value } of s.fields[group]) {
      if (!(local ? variable : header).test(name)) return group + "名称无效。";
      const key = local ? name : name.toLowerCase();
      if (seen.has(key))
        return local ? "环境变量重复。" : "请求头重复，名称不区分大小写。";
      seen.add(key);
      if (group === "环境请求头" && !variable.test(value))
        return "请指定读取请求头的环境变量名。";
      if (group === "固定请求头" && !value.trim())
        return "请指定固定请求头的示例值。";
    }
  }
  return "";
}

/** 保存草稿前丢弃非当前传输方式的字段，移除已取消的认证信息。 */
export function selectedTransport(s: Server): Server {
  const local = s.mode === "STDIO";
  const f = s.fields;
  return local
    ? {
        ...blank,
        original: s.original,
        name: s.name,
        command: s.command,
        directory: s.directory,
        fields: {
          ...blank.fields,
          参数: f.参数,
          环境变量: f.环境变量,
          传递变量: f.传递变量,
        },
      }
    : {
        ...blank,
        original: s.original,
        name: s.name,
        mode: s.mode,
        url: s.url,
        auth: s.auth,
        token: s.auth === "Bearer" ? s.token : "",
        fields: {
          ...blank.fields,
          固定请求头: f.固定请求头,
          环境请求头: f.环境请求头,
        },
      };
}

const input = z
  .string()
  .max(4096)
  .refine((s) => !/[\0\r\n]/.test(s));
const fields = z
  .array(z.strictObject({ id: z.uuid(), name: input.min(1), value: input }))
  .max(40);
export const serverConfig = z
  .strictObject({
    original: z.string().max(256).optional(),
    name: input,
    mode: z.enum(["STDIO", "流式 HTTP"]),
    command: input,
    directory: input,
    url: input,
    auth: z.enum(["无", "Bearer", "OAuth"]),
    token: input,
    fields: z.strictObject({
      参数: fields,
      环境变量: fields,
      传递变量: fields,
      固定请求头: fields,
      环境请求头: fields,
    }),
  })
  .transform(selectedTransport)
  .refine((s) => !serverIssue(s, []));
const target = { id: z.uuid(), version: z.uuid() };
/** 第三方登录只针对独立目录已有的 HTTPS 注册。页面不可直接提供登录地址。 */
export const nativeMcpCommand = z.strictObject({
  op: z.literal("nativeMcp"),
  host: z.uuid(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("read") }),
    z.strictObject({ kind: z.literal("cancel"), attempt: z.uuid() }),
    z.strictObject({
      kind: z.literal("login"),
      attempt: z.uuid(),
      server: z.string().regex(/^[a-f0-9]{64}$/),
      registration: z.enum(["auto", "cimd", "dcr"]),
    }),
  ]),
});
export type NativeMcpCommand = z.infer<typeof nativeMcpCommand>;
export type NativeMcpResult = {
  servers: { id: string; name: string; origin: string }[];
  connected?: string;
};
export const serverCommand = z.strictObject({
  op: z.literal("localMcp"),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("list") }),
    z.strictObject({
      kind: z.literal("save"),
      config: serverConfig,
      replace: z.strictObject(target).optional(),
    }),
    z.strictObject({ kind: z.literal("remove"), ...target }),
    z.strictObject({ kind: z.literal("connect"), ...target }),
    z.strictObject({ kind: z.literal("disconnect"), ...target }),
    z.strictObject({ kind: z.literal("reset") }),
    z.strictObject({
      kind: z.literal("run"),
      ...target,
      tool: input.min(1),
      args: z.string().max(2000),
      interactive: z.literal(true).optional(),
    }),
  ]),
});
export type ServerCommand = z.infer<typeof serverCommand>;
// 持久化比较仅需摘要和安全的参数名。第三方描述、元数据及原始结构不写进配置。
export type LocalTool = {
  name: string;
  digest: string;
  readOnly: boolean;
  inputs: string[];
  more: boolean;
};
export type LocalServer = {
  id: string;
  version: string;
  name: string;
  mode: Server["mode"];
  target: string;
  variables: string[];
  headers: string[];
  tools: string[];
  checked?: number;
  definitions?: LocalTool[];
  changes?: string[];
};
// 仅传递宿主允许的结构。外部属性、脚本、样式、地址不进入渲染进程。
export type McpSection =
  | string
  | {
      tag:
        | "p"
        | "b"
        | "em"
        | "ul"
        | "ol"
        | "li"
        | "details"
        | "summary"
        | "table"
        | "thead"
        | "tbody"
        | "tr"
        | "th"
        | "td"
        | "pre"
        | "code"
        | "strong"
        | "br";
      children: McpSection[];
    };
export type ServerResult = {
  servers: LocalServer[];
  detail?: string;
  // 仅主进程确认前与引擎交换，不交给渲染层。
  ticket?: string;
  output?: string;
  rows?: [string, string][];
  sections?: McpSection[];
};
