import { z } from "zod";
import {
  Problem,
  agentConfig,
  skillSpec,
  recipe,
  flowPlan,
  editable,
  categories,
  connection,
  draft,
  workspace,
  reference,
  jobName,
  ruleInput,
  asInput,
  taskSeed,
  briefDraft,
  promptInput,
  mappingKey,
  redact,
  type Category,
  type AgentConfig,
  type FlowSkill,
  type Recipe,
  type SavedPlan,
  type Rule,
  type TaskSeed,
  type BriefDraft,
  type Workspace,
  type Repository,
} from "@orbit/protocol";
import type { Store } from "../store";

const id = z.string().uuid(),
  label = z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  time = z.number().int().nonnegative().max(8640000000000000);
const role = agentConfig.omit({ choice: true });
const skill = skillSpec.extend({ version: z.number().int().positive() });
const preset = z.strictObject({ id, name: label, group: label });
export const detachedJob = z.strictObject({
  source: z.string().max(256),
  job: z.array(jobName).min(1).max(32),
  favorite: z.boolean(),
  presets: z.array(preset),
});
export type DetachedJob = z.infer<typeof detachedJob>;
const rule = ruleInput.refine((x) => !x.relay && !x.logs && !x.job&&!x.draft?.canvas&&!x.draft?.until);
// 只读归档沿用附件副本协议，不携带命令、授权、原文件路径或可执行链接。
export const archiveItem = z.strictObject({
  key: z.string().min(1).max(600),
  title: z.string().max(4000),
  time,
  body: z.string().max(16000000),
  file: promptInput.shape.files.element.refine(file => !file.folderId).optional(),
});
export type ArchiveItem = z.infer<typeof archiveItem>;
const archive = z.array(archiveItem.refine((x) => !x.file));
const payload = z.strictObject({
  monitor: z
    .strictObject({
      connections: z.array(connection.extend({ id }).strict()),
      tasks: z.array(z.strictObject({ id, data: draft.refine((x) => !x.on) })),
      alerts: z.boolean(),
    })
    .optional(),
  work: z
    .array(
      z.strictObject({
        data: workspace.omit({
          authId: true,
          members: true,
          roots: true,
          presets: true,
          runs: true,
          threads: true,
        }),
        roots: z.array(z.string().max(512)),
        counts: z.array(z.number().int().nonnegative()).length(4),
      }),
    )
    .optional(),
  build: z.array(detachedJob).optional(),
  automation: z
    .array(
      z.strictObject({
        data: rule,
        job: z.array(jobName).min(1).max(32).optional(),
      }),
    )
    .optional(),
  people: z
    .array(z.strictObject({ data: role, current: z.boolean() }))
    .optional(),
  skills: z
    .strictObject({
      versions: z.array(skill),
      disabled: z.array(skill.shape.id),
    })
    .optional(),
  recipes: z
    .array(recipe.extend({ version: z.number().int().positive() }))
    .optional(),
  plans: z
    .array(
      z.strictObject({
        data: flowPlan.refine(
          (p) =>
            p.version > 0 &&
            !p.spaceAuth &&
            !p.mrs &&
            !p.seedTrace?.thread &&
            !p.seedTrace?.turn &&
            p.nodes.every((n) => !n.auth && !n.build && !n.mr && !n.logs),
        ),
        agents: z.array(role),
        book: z.array(skill),
        updated: time,
      }),
    )
    .optional(),
  drafts: z
    .strictObject({
      seeds: z.array(
        taskSeed.omit({ original: true, thread: true, turn: true }),
      ),
      briefs: z.array(
        briefDraft.refine(
          (b) =>
            !b.thread &&
            !b.origin &&
            !b.sources.length &&
            !b.query.identity &&
            !b.query.build &&
            !b.query.space &&
            !b.query.change &&
            !b.query.runs?.length,
        ),
      ),
      follows: archive,
    })
    .optional(),
  history: archive.optional(),
  evidence: archive.optional(),
  chat: archive.optional(),
  files: z.array(archiveItem.refine((x) => !!x.file)).optional(),
});
// 对应当前资料格式和库版本，不让未识别的未来版本静默丢字段。
const portable = z
  .strictObject({
    format: z.literal(1),
    database: z.literal(3),
    app: z.string().regex(/^1\.0\.\d+$/),
    time,
    selected: z.array(z.enum(categories)).min(1).max(categories.length),
    data: payload,
  })
  .refine(
    (x) =>
      new Set(x.selected).size === x.selected.length &&
      categories.every(
        (c) => x.selected.includes(c) === (x.data[c] !== undefined),
      ),
  );
export type Portable = z.infer<typeof portable>;
export type ArchiveCategory =
  "history" | "evidence" | "chat" | "files" | "drafts";

/** 换机预览和导出共享同一份版本及结构校验，向 UI 报错时不带清单或失败原值。 */
export function validatePortable(value: unknown) {
  const parsed = portable.safeParse(value);
  if (!parsed.success)
    throw new Problem("备份版本、类别或内容不兼容，请使用对应版本或重新备份");
  return parsed.data;
}

/** 已保存的角色配置不携带模型接收方和默认账号。 */
function stripRole({ choice: _, ...data }: AgentConfig) {
  return data;
}

/** 恢复的计划保留画布、验收条件和依赖，不自动复用执行对象、等价判断和日志范围。 */
function detachedPlan(saved: SavedPlan, includeInputs: boolean) {
  const p = editable(saved);
  const { spaceAuth: _, mrs: __, ...data } = p;
  if (data.parity) data.parity = { ...data.parity, exceptions: [] };
  data.inputs = includeInputs ? p.inputs : "";
  if (data.seedTrace) {
    const { thread: _, turn: __, ...trace } = data.seedTrace;
    data.seedTrace = { ...trace, inputs: includeInputs ? trace.inputs : "" };
  }
  data.nodes = p.nodes.map(
    ({ mr: _, auth: __, build: ___, logs: ____, ...n }) => ({
      ...n,
      input: includeInputs ? n.input : "",
    }),
  );
  data.alternatives = p.alternatives?.map((x) => ({
    ...x,
    reason: "",
    pending: true as const,
  }));
  data.subjects = p.subjects.map(({ sharedBuild: _, ...s }) => ({
    ...s,
    mergeProof: "",
    mergeSha: "",
  }));
  return {
    data,
    agents: saved.agents.map(stripRole),
    book: (saved.skillBook ?? []).map(({ disabled: _, ...s }) => s),
    updated: saved.updated,
  };
}

/** 以当前实例的 Job 分组，包中仅出现可辨认的服务别名、相对目录、收藏和预设名。 */
function jobs(db: Store) {
  const rows = new Map<string, DetachedJob>();
  const labels = new Map(db.auths().map((a) => [a.id, a.name]));
  /** 别名不用于新机绑定，避免跨环境误连同名账号。 */
  function target(item: Parameters<typeof mappingKey>[0]) {
    const key = mappingKey(item);
    const row = rows.get(key) ?? {
      job: item.job,
      source: labels.get(item.authId) ?? "已移除的服务",
      presets: [],
      favorite: false,
    };
    rows.set(key, row);
    return row;
  }
  for (const f of db.buildFavorites()) target(f).favorite = true;
  for (const p of db.buildPresets())
    target(p).presets.push({ id: p.id, name: p.name, group: p.group });
  return [
    ...rows.values(),
    ...db
      .records<DetachedJob>("pendingBuild")
      .map(({ job, source, presets, favorite }) => ({
        job,
        source,
        presets,
        favorite,
      })),
  ];
}

/** 只保存构建规则原 Job 的目录片段。无法定位的限定条件必须保持待绑定。 */
function detachedRule(r: Rule) {
  const { relay: _, logs: __, job, ...data } = asInput(r);
  let path: string[] | undefined;
  if (job) {
    try {
      path = z.array(jobName).min(1).max(32).parse(JSON.parse(job)[2]);
    } catch {
      path = ["待重新选择 Job"];
    }
  }
  if(data.draft)data.draft={pattern:data.draft.pattern,version:data.draft.version,limit:data.draft.limit};
  return { data: { ...data, logs: false }, job: path };
}

/** 按业务类别逐项提取。凭据表、机器人、队列、基准、执行授权和对话来源均无复制通道。 */
export function configuration(db: Store, selected: Category[]) {
  const data: Portable["data"] = {};
  if (selected.includes("monitor"))
    data.monitor = {
      connections: db
        .connections()
        .map(({ id, name, s, host }) => ({ id, name, s, host })),
      tasks: db
        .tasks()
        .filter((x) => !x.arch)
        .map((t) => ({ id: t.id, data: { ...draft.parse(t), on: false } })),
      alerts: db.settings().alerts,
    };
  if (selected.includes("work")) {
    const repos = new Map(
      db.records<Repository>("repo").map((r) => [r.id, r.name]),
    );
    data.work = db.records<Workspace>("workspace").map((w) => {
      const { id, name, number, product, owner, status, due, taskIds, links } =
        w;
      // 旧版资料地址可能包含临时签名。禁止将旧权限迁入新环境，同时保留用户原记录供本人处理。
      if(links.some(item=>!reference.safeParse(item).success))throw new Problem("请先在需求工作区核对含授权参数或已失效的资料链接，再备份工作区");
      return {
        data: { id, name, number, product, owner, status, due, taskIds, links },
        roots: w.roots.map((x) => repos.get(x) ?? "已移除"),
        counts: [
          w.members.length,
          w.presets.length,
          w.runs.length,
          w.threads.length,
        ],
      };
    });
  }
  if (selected.includes("build")) data.build = jobs(db);
  if (selected.includes("automation"))
    data.automation = db.records<Rule>("rule").map(detachedRule);
  if (selected.includes("people"))
    data.people = ["agent", "agentHistory"].flatMap((kind) =>
      db
        .records<AgentConfig>(kind)
        .map((x) => ({ data: stripRole(x), current: kind === "agent" })),
    );
  if (selected.includes("skills"))
    data.skills = {
      versions: db
        .records<FlowSkill>("skill")
        .map(({ disabled: _, ...x }) => x),
      disabled: db.records<{ id: string }>("disabledSkill").map((s) => s.id),
    };
  if (selected.includes("recipes")) data.recipes = db.records<Recipe>("recipe");
  if (selected.includes("plans"))
    data.plans = db
      .records<SavedPlan>("plan")
      .map((p) => detachedPlan(p, selected.includes("drafts")));
  if (selected.includes("drafts"))
    data.drafts = {
      seeds: db
        .records<TaskSeed>("seed")
        .map(({ original: _, thread: __, turn: ___, ...s }) => s),
      briefs: db
        .records<BriefDraft>("brief")
        .map(({ id, title, text, sections, updated, query }) => ({
          id,
          title,
          text,
          sections,
          updated,
          query: { kind: query.kind, from: query.from, to: query.to },
          sources: [],
        })),
      follows: db
        .records<{
          note?: string;
          status?: string;
          until?: number;
          pinned?: boolean;
        }>("follow")
        .map((x, i) => ({
          key: "follow/" + i,
          title: "跟进备注 · " + (x.status ?? "未分类"),
          time: x.until ?? 0,
          body: (x.pinned ? "曾置顶\n" : "") + redact(x.note ?? ""),
        })),
    };
  return data;
}
