import { z } from "zod";
import { hostChoice } from "./host-effects";
export const generationSettings = z.strictObject({
  verbosity: z.enum(["模型默认", "低", "中", "高"]),
  summary: z.enum(["模型默认", "简洁", "详细", "自动", "关闭"]),
  webSearch: z.enum(["禁用", "缓存", "实时"]),
});
export type GenerationSettings = z.infer<typeof generationSettings>;
export type RuleView = { domain: string; access: string; origin: string };
export type HandlerView = {
  id: string;
  label: string;
  source: string;
  file?: string;
  event: string;
  type: string;
  managed: boolean;
  enabled: boolean;
  suppressed?: boolean;
  toggle?: boolean;
  trust?: string;
  approved: boolean;
  eligible: boolean;
};
export type HostOverview = {
  path: string;
  regular: boolean;
  writable: boolean;
  version?: string;
  error?: string;
  defaults?: GenerationSettings;
  layers: string[];
  policy: string[];
  network: string;
  local: string;
  domains: RuleView[];
  allowed?: string[];
  handlers: HandlerView[];
  warnings: number;
  tools: string[];
};
export const workspaceRuntime = z.strictObject({
  op: z.literal("workspaceRuntime"),
  host: hostChoice,
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("inspect") }),
    z.strictObject({
      kind: z.literal("install"),
      runtime: z.enum(["Node.js", "Python"]),
    }),
    z.strictObject({
      kind: z.literal("disable"),
      runtime: z.enum(["Node.js", "Python"]),
    }),
    z.strictObject({
      kind: z.literal("run"),
      runtime: z.enum(["Node.js", "Python"]),
      stamp: z.string().max(256),
      code: z
        .string()
        .trim()
        .min(1)
        .max(1000)
        .regex(/^[^\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/u),
    }),
  ]),
});
export type RuntimeCommand = z.infer<typeof workspaceRuntime>;
export type InstalledRuntime = {
  runtime: "Node.js" | "Python";
  path: string;
  version: string;
  stamp: string;
  valid: boolean;
};
export type RuntimeResult = { items: InstalledRuntime[]; output?: string };
const id = z.string().regex(/^[a-f0-9]{64}$/);
export const hostSettingsRequest = z.strictObject({
  op: z.literal("hostSettings"),
  host: hostChoice,
  folder: z.uuid().optional(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("inspect") }),
    z.strictObject({ kind: z.literal("open") }),
    z.strictObject({
      kind: z.literal("generation"),
      settings: generationSettings.nullable(),
    }),
    z.strictObject({ kind: z.literal("handlers") }),
    z.strictObject({ kind: z.literal("suppress"), id, suppress: z.boolean() }),
    z.strictObject({ kind: z.literal("openHandler"), id }),
    z.strictObject({
      kind: z.literal("trust"),
      ids: z.array(id).min(1).max(500),
      trust: z.boolean(),
    }),
  ]),
});
export type SettingsCommand = z.infer<typeof hostSettingsRequest>;
/** 选择只覆盖原生普通对话的配置，未确认的项保持原运行方式。 */
export function generationOptions(input?: GenerationSettings) {
  const verbosity = input
    ? ({ 模型默认: undefined, 低: "low", 中: "medium", 高: "high" } as const)[
        input.verbosity
      ]
    : undefined;
  const summary = input
    ? (
        {
          模型默认: undefined,
          自动: "auto",
          简洁: "concise",
          详细: "detailed",
          关闭: "none",
        } as const
      )[input.summary]
    : undefined;
  const web = input
    ? ({ 禁用: "disabled", 缓存: "cached", 实时: "live" } as const)[
        input.webSearch
      ]
    : undefined;
  return {
    summary,
    web,
    config: input
      ? {
          web_search: web,
          ...(verbosity ? { model_verbosity: verbosity } : {}),
        }
      : undefined,
  };
}
