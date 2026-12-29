import { z } from "zod";
import { redact } from "../workspace/workspace";

// 本机模板只保存普通文字和已知选项，不接受可执行动作、目录、供应商或工具配置。
const plain = (max: number) =>
  z
    .string()
    .max(max)
    .refine(
      (s) =>
        !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/.test(s) &&
        redact(s) === s,
      "内容包含敏感字段或控制字符，请移除后再试",
    );
export const languages = ["跟随提问", "简体中文", "繁體中文", "English", "日本語"] as const;
export const styles = ["自动", "分点清单", "Markdown 表格", "先结论后依据", "步骤说明"] as const;
export const lengths = ["适中", "简明", "详细"] as const;
export const checkNames = [
  "正确性",
  "安全与权限",
  "数据兼容",
  "性能",
  "异常处理",
  "可维护性",
] as const;
export const evidenceFormats = ["文件及行号", "差异片段与影响", "复现步骤与验证方法"] as const;
export const severities = ["全部级别", "中等及以上", "仅高风险"] as const;
const personal = z.strictObject({
  kind: z.literal("personal"),
  // 兼容手动引用的已有模板，只有明确开启才进入每轮模型请求。
  automatic: z.boolean().optional(),
  // 称呼随整份偏好由用户决定是否发送，旧模板和未设置的账号不带默认称呼。
  salutation: plain(64).refine((v) => !/[\r\n]/.test(v)).optional(),
  language: z.enum(languages),
  format: z.enum(styles),
  detail: z.enum(lengths),
  extra: plain(3000),
});
const git = z.strictObject({
  kind: z.literal("git"),
  branch: plain(160).refine((v) => v.trim().length > 0 && !/[\r\n]/.test(v)),
  commit: plain(3000).refine((v) => v.trim().length > 0),
  description: plain(6000).refine((v) => v.trim().length > 0),
});
const review = z.strictObject({
  kind: z.literal("review"),
  checks: z
    .array(z.enum(checkNames))
    .min(1)
    .max(checkNames.length)
    .refine((a) => new Set(a).size === a.length),
  evidence: z.enum(evidenceFormats),
  severity: z.enum(severities),
  testing: z.boolean(),
  role: z.strictObject({ id: z.uuid(), version: z.int().positive() }).optional(),
  extra: plain(1600),
});
export type PersonalTemplate = z.infer<typeof personal>;
export type GitTemplate = z.infer<typeof git>;
export type ReviewTemplate = z.infer<typeof review>;
const value = z.discriminatedUnion("kind", [personal, git, review]);
export type Template = z.infer<typeof value>;
export const emptyTemplates: { [K in Template["kind"]]: Extract<Template, { kind: K }> } = {
  personal: { kind: "personal", language: "跟随提问", format: "自动", detail: "适中", extra: "" },
  git: {
    kind: "git",
    branch: "{type}/{id}-{slug}",
    commit: "{type}({scope}): {title}",
    description: "## 目标\n{title}\n\n关联事项 {id}\n\n## 改动范围\n{scope}\n\n## 验证\n{tests}",
  },
  review: {
    kind: "review",
    checks: ["正确性", "安全与权限", "异常处理"],
    evidence: "文件及行号",
    severity: "全部级别",
    testing: true,
    extra: "",
  },
};
const kind = z.enum(["personal", "git", "review"]);
const scope = z.union([
  z.literal("default"),
  z.uuid(),
  z.string().regex(/^repo:[a-f0-9-]{36}$/),
  z.string().regex(/^mr:[a-f0-9]{64}$/),
]);
export type LocalTemplate = { scope: string; revision: string; value: Template };
export const snippet = z.strictObject({
  name: plain(128).refine((s) => /^[^/\\]+\.(md|txt)$/i.test(s)),
  text: plain(16000).refine((s) => !!s.trim() && !s.trimStart().startsWith("#!")),
});
export type Snippet = z.infer<typeof snippet>;
export type LocalSnippet = Snippet & { id: string };
export const templateSave = z.strictObject({
  op: z.literal("templateSave"),
  scope,
  value,
  revision: z.uuid().optional(),
});
export const localTemplateRequests = [
  z.strictObject({ op: z.literal("templates"), kind }),
  templateSave,
  z.strictObject({ op: z.literal("templateReset"), scope, kind, revision: z.uuid() }),
  z.strictObject({ op: z.literal("snippets") }),
  z.strictObject({ op: z.literal("snippetImport"), items: z.array(snippet).min(1).max(16) }),
  z.strictObject({ op: z.literal("snippetRemove"), id: z.uuid() }),
] as const;
export type TemplateRequest = z.infer<(typeof localTemplateRequests)[number]>;
export type TemplateReplies = {
  templates: LocalTemplate[];
  templateSave: LocalTemplate;
  templateReset: void;
  snippets: LocalSnippet[];
  snippetImport: { name: string; status: "已导入" | "重名跳过" | "容量已满" }[];
  snippetRemove: void;
};

/** 重名按 Unicode 规范化及大小写折叠判断，预览和事务内复核使用同一规则。 */
export function normalizedName(name: string) {
  return name.trim().normalize("NFKC").toLowerCase();
}

/** 项目整套覆盖，未设置时只读取个人默认，不把历史覆盖拼进当前草稿。 */
export function activeTemplate(rows: LocalTemplate[], scope?: string) {
  return rows.find((x) => x.scope === scope) ?? rows.find((x) => x.scope === "default");
}

/** 编辑预览和对话引用共用最终文字；不携带来源路径、项目名和权限。 */
export function personalText(v: PersonalTemplate) {
  return [
    v.salutation?.trim() ? "每次面向我的回复（含进展、提问和结论）都以「" + v.salutation.trim() + "」开头。" : "",
    "回答语言 · " + v.language,
    "输出格式 · " + v.format,
    "说明详略 · " + v.detail,
    v.extra.trim(),
  ]
    .filter(Boolean)
    .join("\n");
}
/** 仅生成受控评审的补充材料，角色仍须通过原来的绑定和审批核验。 */
export function reviewText(v: ReviewTemplate) {
  return [
    "检查重点 · " + v.checks.join("、"),
    "报告范围 · " + v.severity,
    "证据格式 · " + v.evidence,
    v.testing ? "请列出测试缺口及建议补测的场景。" : "",
    v.extra.trim(),
  ]
    .filter(Boolean)
    .join("\n");
}
export const gitFields = ["type", "scope", "id", "slug", "title", "project", "tests"] as const;
export type GitValues = Record<(typeof gitFields)[number], string>;
/** 只替换已知占位符一次，不解释命令、表达式和占位符值中的嵌套标记。 */
export function renderGit(template: string, values: GitValues) {
  return template.replace(/\{([a-z]+)\}/g, (full, k: string) =>
    Object.hasOwn(values, k) ? values[k as keyof GitValues] : full,
  );
}
/** 拦截不适合复制为分支名的明显错误，最终由目标仓库校验自身规范。 */
export function branchIssue(branch: string) {
  return /^[-/]|[./]$|[~^:?*\[\\\s{}\x00-\x1f\x7f]|\.\.|\/\/|(^|\/)\.|\.lock(\/|$)|^@$/.test(
    branch,
  ) || !branch
    ? "请检查分支名中的空格、保留符号和路径分段"
    : "";
}
