import { z } from "zod";

// 仅支持可预览的声明式插件包。未知字段（特别是脚本、入口和命令）拒绝安装。
const label = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const release = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/);
// 仅描述所需工具和同源依赖。没有连接信息、执行入口、自动安装和运行时权限。
const declaration = z.strictObject({
  name: label,
  access: z.enum(["read", "write"]),
  inputs: z
    .array(label)
    .max(20)
    .refine((v) => new Set(v).size === v.length),
  description: z.string().trim().min(1).max(300),
});
export const pluginManifest = z.strictObject({
  name: label,
  version: release,
  toolDeclarations: z
    .array(declaration)
    .max(32)
    .refine((rows) => new Set(rows.map((t) => t.name)).size === rows.length)
    .optional(),
  dependencies: z
    .array(z.strictObject({ name: label, version: release }))
    .max(32)
    .refine((rows) => new Set(rows.map((t) => t.name)).size === rows.length)
    .optional(),
  description: z.string().trim().min(1).max(500),
  instructions: z.string().trim().max(16000).optional(),
  permissions: z
    .array(label)
    .max(20)
    .refine((p) => new Set(p).size === p.length),
});
export type PluginManifest = z.infer<typeof pluginManifest>;
export const marketFile = z.strictObject({
  plugins: z
    .array(pluginManifest)
    .max(80)
    .refine((p) => new Set(p.map((x) => x.name)).size === p.length),
});
// 只解析公开仓库路径，不接受任意主机、查询、上级路径、Git 参数和本机文件。
const segment = "[A-Za-z0-9_-][A-Za-z0-9_.-]*";
export const marketSource = z.strictObject({
  name: label,
  repository: z
    .string()
    .trim()
    .max(180)
    .regex(new RegExp("^" + segment + "/" + segment + "$")),
  ref: z
    .string()
    .trim()
    .max(120)
    .regex(new RegExp("^" + segment + "$")),
  path: z
    .string()
    .trim()
    .max(180)
    .regex(new RegExp("^(?:" + segment + "(?:/" + segment + ")*)?$")),
});
export type MarketSource = z.infer<typeof marketSource>;
const revision = z.number().int().nonnegative();
const source = z.string().uuid();
export const orbitMarketRequest = z.strictObject({
  op: z.literal("orbitMarket"),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("read") }),
    z.strictObject({
      kind: z.literal("add"),
      revision,
      location: marketSource,
    }),
    z.strictObject({ kind: z.literal("refresh"), revision, source }),
    z.strictObject({
      kind: z.literal("remove"),
      revision,
      source,
      uninstall: z.boolean(),
    }),
    z.strictObject({
      kind: z.literal("install"),
      revision,
      source,
      name: label,
    }),
    z.strictObject({ kind: z.literal("uninstall"), revision, name: label }),
    z.strictObject({
      kind: z.literal("create"),
      revision,
      plugin: pluginManifest,
    }),
    z.strictObject({
      kind: z.literal("local"),
      revision,
      plugin: pluginManifest,
      directory: label,
    }),
  ]),
});
export type MarketCommand = z.infer<typeof orbitMarketRequest>["action"];
export type MarketView = {
  revision: number;
  catalogs: {
    id: string;
    location: MarketSource;
    updated: number;
    plugins: PluginManifest[];
    summary: string;
  }[];
  installed: { source: string; origin: string; plugin: PluginManifest }[];
};
/** 单独列出市场实际会读取的路径，授权弹窗和后端使用同一规则。 */
export function marketURL(input: MarketSource) {
  const { repository, ref, path } = marketSource.parse(input);
  return (
    "https://raw.githubusercontent.com/" +
    repository +
    "/" +
    ref +
    "/" +
    (path ? path + "/" : "") +
    "orbit-market.json"
  );
}
/** 比较严格的三段数字版本，杜绝同版本静默替换和降级。 */
export function newerPlugin(next: PluginManifest, prior: PluginManifest) {
  const old = prior.version.split(".").map(Number);
  const diff = next.version.split(".").map((v, i) => Number(v) - old[i]);
  return (diff.find((v) => v !== 0) ?? 0) > 0;
}
