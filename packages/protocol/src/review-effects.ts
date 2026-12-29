import { z } from "zod";

export const codeLanguages = [
  "JavaScript",
  "TypeScript",
  "Java",
  "Kotlin",
  "Python",
  "Rust",
  "Swift",
  "LaTeX",
] as const;
export type CodeLanguage = (typeof codeLanguages)[number];
const language = z.enum(codeLanguages);
const target = { language, project: z.uuid(), folder: z.uuid() };
const symbol = z
  .string()
  .trim()
  .max(160)
  .regex(/^[\p{L}_$][\p{L}\p{N}_$]*$/u);
const identity = z.string().min(1).max(2048);
const scope = z.strictObject({
  provider: z.enum(["GitLab", "GitHub"]),
  instance: z.string().max(1024),
});
export type ReviewScope = z.infer<typeof scope>;
export const reviewEffects = [
  z.strictObject({ op: z.literal("reviewScope"), scope: scope.optional() }),
  z.strictObject({
    op: z.literal("reviewLink"),
    identity,
    sha: z.string().min(1).max(128),
    copy: z.boolean(),
  }),
  z.strictObject({
    op: z.literal("reviewFile"),
    identity,
    binding: z.string().min(1).max(128),
    file: z.enum(["AGENTS.md", "SECURITY.md"]),
  }),
  z.strictObject({
    op: z.literal("codeNavigation"),
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("list") }),
      z.strictObject({
        kind: z.literal("enable"),
        language,
        project: z.uuid(),
        enabled: z.boolean(),
      }),
      z.strictObject({ kind: z.literal("install"), language }),
      z.strictObject({ kind: z.literal("remove"), language }),
      // 可执行文件由主进程原生选择，页面不能提交程序路径、环境变量或任意参数。
      z.strictObject({
        kind: z.literal("bindServer"),
        ...target,
        stdio: z.boolean(),
      }),
      z.strictObject({ kind: z.literal("probeServer"), ...target }),
      z.strictObject({ kind: z.literal("unbindServer"), ...target }),
      z.strictObject({
        kind: z.literal("resolveSymbol"),
        ...target,
        symbol,
        path: z
          .string()
          .min(1)
          .max(4096)
          .refine(
            (p) =>
              !p.split(/[\\/]/).some((n) => !n || n === "." || n === "..") &&
              !/[\p{Cc}\p{Cf}]/u.test(p),
          ),
        line: z.int().positive(),
        column: z.int().positive(),
        definition: z.boolean(),
      }),
      z.strictObject({
        kind: z.literal("query"),
        project: z.uuid(),
        folder: z.uuid(),
        definition: z.boolean(),
        symbol,
      }),
    ]),
  }),
] as const;
export type ReviewEffect = z.infer<(typeof reviewEffects)[number]>;
export type NavigationAction = Extract<
  ReviewEffect,
  { op: "codeNavigation" }
>["action"];
export type NavigationHit = {
  path: string;
  language: CodeLanguage;
  line: number;
  column: number;
  snippet: string;
};
export type NavigationServer = {
  project: string;
  folder: string;
  executable: string;
  stdio: boolean;
  name: string;
  version: string;
  definitions: boolean;
  references: boolean;
  checked: number;
  state: "可用" | "运行中" | "需重新绑定" | "检测失败";
};
export type LanguageService = {
  servers?: NavigationServer[];
  externalSupported?: boolean;
  language: CodeLanguage;
  runtime: string;
  status: "未安装" | "已安装" | "运行中" | "加载失败";
  location: string;
  projects: { id: string; name: string }[];
};
export type NavigationResponse = {
  services: LanguageService[];
  hits?: NavigationHit[];
  report?: string;
  confirmation?: { detail: string; token: string };
};
export type ReviewEffectReplies = {
  reviewScope: ReviewScope;
  reviewLink: {
    destination: "内置审查" | "托管平台" | "跟随浏览器偏好" | "复制原始链接";
    url?: string;
  };
  reviewFile: { text: string; partial: boolean };
  codeNavigation: NavigationResponse;
};
