import { z } from "zod";

const providerId = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/);
const selection = { providerId, revision: z.string().regex(/^[a-f0-9]{64}$/) };
export const providerVariable = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
export const bedrockSource = z.enum([
  "环境变量",
  "服务密钥",
  "访问密钥",
  "临时授权",
]);
export type BedrockSource = z.infer<typeof bedrockSource>;
export const nativeProviderRequest = z.strictObject({
  op: z.literal("nativeProvider"),
  host: z.union([z.literal("local"), z.uuid()]),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("read") }),
    z.strictObject({ kind: z.literal("variable"), name: providerVariable }),
    z.strictObject({ kind: z.literal("switch"), ...selection }),
    z.strictObject({
      kind: z.literal("directory"),
      ...selection,
      aws: bedrockSource.optional(),
    }),
    z.strictObject({
      kind: z.literal("bedrock"),
      ...selection,
      region: z
        .string()
        .max(60)
        .regex(/^[a-z]{2}(?:-[a-z]+)+-\d+$/),
      profile: z
        .string()
        .regex(/^[\w.-]{1,64}$/)
        .nullable(),
    }),
    z.strictObject({
      kind: z.literal("gcp"),
      ...selection,
      projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
      location: z
        .string()
        .max(50)
        .regex(/^(?:global|[a-z]+-[a-z]+\d+)$/),
      file: z.boolean(),
    }),
    z.strictObject({
      kind: z.literal("gateway"),
      ...selection,
      name: providerVariable,
    }),
  ]),
});
export type NativeProviderCommand = z.infer<typeof nativeProviderRequest>;
export type NativeProviderView = {
  revision: string;
  target: string;
  running: number;
  managed: boolean;
  current: string;
  changeable: boolean;
  entries: {
    id: string;
    type: string;
    name: string;
    writable: boolean;
    summary: string;
    origin?: string;
  }[];
  message?: string;
};
