import { commitLines } from "./extra-read";
import type { ExtraRead } from "../../../packages/protocol/src";
import { z } from "zod";
import {
  Problem,
  redact,
  type ReviewInfo,
  type ReviewProof,
  type ReviewTarget,
  type ReviewField,
  type StoryInfo,
  type Workspace,
  type BuildInfo,
  type BuildRun,
} from "../../../packages/protocol/src";
import type { Reader } from "./reader";
import { jobPath, readBuild, history } from "./jenkins";
const scalar = z.union([z.number(), z.string()]).transform(String);
const who = z.object({
  name: z.string().optional(),
  username: z.string().optional(),
  realname: z.string().optional(),
  account: z.string().optional(),
});
const assignee = z.union([who, scalar]).nullish();
/** 兼容禅道返回账号字段和人员对象的两种形式。 */
function person(value: z.infer<typeof assignee>) {
  return (
    (typeof value === "string"
      ? value
      : value?.realname || value?.name || value?.account || value?.username) ||
    "未指派"
  );
}
/** 部分接口未开放时保留其他结果，错误只给出可公开的说明。 */
async function optional<T>(
  warnings: string[],
  label: string,
  read: () => Promise<T>,
) {
  try {
    return await read();
  } catch (e) {
    warnings.push(
      label +
        " · " +
        (e instanceof Problem ? e.message : "接口不支持或响应异常"),
    );
  }
}
/** 按页读取 MR 子资源，显式声明数量截断和缺失。 */
async function pages<T>(
  reader: Reader,
  base: string,
  kind: string,
  schema: z.ZodType<T>,
  warnings: string[],
  strict = false,
) {
  const rows: T[] = [];
  for (let page = 1; page <= 5; page++) {
    const { data, h } = await reader.detail(base + "/" + kind, {
      page: String(page),
      per_page: "100",
    });
    const list = z.array(schema).parse(data);
    rows.push(...list);
    const next = h.get("x-next-page");
    if (strict) {
      const total = h.get("x-total"),
        current = h.get("x-page"),
        last = h.get("x-total-pages");
      if (
        list.length > 100 ||
        (current !== null && Number(current) !== page) ||
        (!next &&
          ((total !== null && Number(total) !== rows.length) ||
            (last !== null && Number(last) > page))) ||
        (next && !list.length)
      )
        throw new Problem("分页异常");
    }
    if (next === "" || (next === null && list.length < 100)) return rows;
    if (next !== null && Number(next) !== page + 1)
      throw new Problem("分页异常");
  }
  warnings.push(kind + " 仅展示前 500 条");
  return rows;
}
/** 保留 SHA 与每个子查询的覆盖范围，绝不把缺失的审批当作批准。 */
export async function readReview(
  reader: Reader,
  key: string,
  prior?: string,
): Promise<ReviewInfo> {
  if (!/^\d+:\d+$/.test(key)) throw new Problem("合并请求编号错误");
  const [project, iid] = key.split(":"),
    base = "/projects/" + project + "/merge_requests/" + iid;
  const mr = z
    .object({
      project_id: scalar,
      iid: scalar,
      sha: z.string().min(1),
      reviewers: z.array(who).optional(),
      changes_count: scalar.nullish(),
    })
    .parse((await reader.detail(base)).data);
  if (mr.project_id !== project || mr.iid !== iid)
    throw new Problem("合并请求编号不符");
  const warnings: string[] = [],
    info: ReviewInfo = {
      time: Date.now(),
      prior,
      sha: mr.sha,
      reviewers: mr.reviewers?.map(person) ?? [],
      approvedBy: [],
      commits: [],
      pipelines: [],
      diffs: [],
      notes: [],
      warnings,
    };
  if (!mr.reviewers) warnings.push("未返回审核人");
  const approvals = await optional(warnings, "审批", async () =>
    z
      .object({
        approved: z.boolean().optional(),
        approved_by: z.array(z.object({ user: who })),
      })
      .parse((await reader.detail(base + "/approvals")).data),
  );
  info.approved = approvals?.approved;
  info.approvedBy = approvals?.approved_by.map((x) => person(x.user)) ?? [];
  const diffs = await optional(warnings, "差异", () =>
    pages(
      reader,
      base,
      "diffs",
      z.object({
        new_path: z.string(),
        diff: z.string().nullish(),
        collapsed: z.boolean().optional(),
        too_large: z.boolean().optional(),
      }),
      warnings,
    ),
  );
  let budget = 60000;
  for (const f of diffs ?? []) {
    const text = redact(f.diff || "").slice(0, Math.min(10000, budget));
    if (
      f.collapsed ||
      f.too_large ||
      !text ||
      text.length < (f.diff?.length ?? 0)
    )
      warnings.push(f.new_path + " 内容不完整或已脱敏");
    info.diffs.push({ name: f.new_path, text });
    budget -= text.length;
  }
  if (diffs && mr.changes_count && Number(mr.changes_count) !== diffs.length)
    warnings.push("变更文件数与详情不一致，差异可能被截断");
  const commits = await optional(warnings, "提交", () =>
    pages(
      reader,
      base,
      "commits",
      z.object({ id: z.string(), title: z.string() }),
      warnings,
    ),
  );
  info.commits =
    commits?.map(
      (x) => x.id.slice(0, 10) + " " + redact(x.title).slice(0, 300),
    ) ?? [];
  const discussions = await optional(warnings, "讨论", () =>
    pages(
      reader,
      base,
      "discussions",
      z.object({
        notes: z.array(
          z.object({
            body: z.string(),
            author: who,
            resolvable: z.boolean().optional(),
            resolved: z.boolean().nullish(),
            system: z.boolean().optional(),
            position: z.object({ new_path: z.string().optional() }).nullish(),
          }),
        ),
      }),
      warnings,
    ),
  );
  const notes =
    discussions?.flatMap((x) => x.notes).filter((n) => !n.system) ?? [];
  if (notes.length > 200) warnings.push("讨论仅展示前 200 条");
  info.notes = notes
    .slice(0, 200)
    .map(
      (n) =>
        (n.resolvable ? (n.resolved ? "已解决" : "待解决") : "讨论") +
        " · " +
        (n.position?.new_path || "") +
        " " +
        person(n.author) +
        " " +
        redact(n.body).slice(0, 500),
    );
  const pipelines = await optional(warnings, "流水线", () =>
    pages(
      reader,
      base,
      "pipelines",
      z.object({ id: scalar, status: z.string(), sha: z.string() }),
      warnings,
    ),
  );
  info.pipelines =
    pipelines?.map(
      (x) => "#" + x.id + " " + x.status + " · " + x.sha.slice(0, 10),
    ) ?? [];
  if (!info.pipelines.length) warnings.push("未获取流水线记录");
  const current = await optional(warnings, "版本复核", async () =>
    z.object({ sha: z.string() }).parse((await reader.detail(base)).data),
  );
  if (!current || current.sha !== info.sha)
    throw new Problem("读取期间版本变化或无法核对，请重新读取");
  return info;
}
const ref = z.union([scalar, z.object({ id: scalar }).transform((x) => x.id)]);
const story = z.object({
  id: scalar,
  product: ref,
  title: z.string().min(1),
  status: z.string(),
  stage: z.string().optional(),
  assignedTo: assignee,
  tasks: z
    .union([z.array(ref), z.record(z.string(), ref).transform(Object.values)])
    .nullish(),
});
const task = z.object({
  id: scalar,
  name: z.string().min(1),
  story: ref,
  status: z.string(),
  deadline: z.string().nullish(),
  assignedTo: assignee,
  consumed: scalar.nullish(),
});
/** 使用服务返回的产品和需求编号复核归属，未知工时、缺失任务均显式保留。 */
export async function readStory(
  reader: Reader,
  space: Workspace,
  host: string,
): Promise<StoryInfo> {
  const row = story.parse(
    (await reader.detail("/stories/" + space.number)).data,
  );
  if (row.id !== space.number || row.product !== space.product)
    throw new Problem("需求编号或产品 ID 不匹配");
  const result: StoryInfo = {
    time: Date.now(),
    product: row.product,
    name: row.title,
    status: row.status,
    stage: row.stage || "未知",
    owner: person(row.assignedTo),
    tasks: [],
    errors: [],
  };
  const ids = [...new Set([...(row.tasks ?? []), ...space.taskIds])];
  if (!row.tasks) result.errors.push("未返回关联任务列表，可手动填写任务编号");
  if (ids.length > 100) result.errors.push("仅同步前 100 个任务");
  for (const id of ids.slice(0, 100)) {
    await optional(result.errors, "任务 #" + id, async () => {
      if (!/^[1-9]\d*$/.test(id)) throw new Problem("编号无效");
      const item = task.parse((await reader.detail("/tasks/" + id)).data);
      if (item.id !== id || item.story !== space.number)
        throw new Problem("不属于当前需求");
      result.tasks.push({
        id,
        name: item.name,
        status: item.status,
        due:
          item.deadline && item.deadline !== "0000-00-00"
            ? item.deadline
            : undefined,
        owner: person(item.assignedTo),
        account:
          typeof item.assignedTo === "string"
            ? item.assignedTo
            : item.assignedTo?.account,
        hours:
          item.consumed && Number.isFinite(Number(item.consumed))
            ? Number(item.consumed)
            : undefined,
        url: host + "/task-view-" + id + ".html",
      });
    });
  }
  return result;
}
/** 版本取 Jenkins 插件明确给出的提交，多仓库返回多个版本时不猜测。 */
async function revision(reader: Reader, base: string, number: number) {
  const data = z
    .object({
      number: z.number(),
      actions: z.array(
        z
          .object({
            lastBuiltRevision: z
              .object({
                SHA1: z.string(),
                branch: z.array(z.object({ name: z.string() })).optional(),
              })
              .nullish(),
          })
          .nullable(),
      ),
    })
    .parse(
      await reader.jenkinsGet(
        base + "/" + number,
        "number,actions[lastBuiltRevision[SHA1,branch[name]]]",
      ),
    );
  if (data.number !== number) throw new Problem("构建编号不符");
  const refs = data.actions.flatMap((x) =>
    x?.lastBuiltRevision ? [x.lastBuiltRevision] : [],
  );
  if (refs.length !== 1) throw new Problem("缺少可唯一识别的提交");
  return {
    sha: refs[0].SHA1,
    branch: refs[0].branch?.map((x) => x.name).join(", "),
  };
}
/** 读取指定构建的版本、阶段及最近一次成功构建。日志只返回脱敏错误附近的片段。 */
export async function readCi(
  reader: Reader,
  run: BuildRun,
): Promise<BuildInfo> {
  if (!run.number) throw new Problem("暂无构建编号");
  const warnings: string[] = [],
    result: BuildInfo = { warnings, lines: [], stages: [] },
    base = jobPath(run.job),
    num = run.number;
  const ver = await optional(warnings, "版本", () =>
    revision(reader, base, num),
  );
  result.sha = ver?.sha;
  result.branch = ver?.branch;
  const flow = await optional(warnings, "阶段", async () =>
    z
      .object({
        id: scalar,
        stages: z.array(
          z.object({
            name: z.string(),
            status: z.string(),
            durationMillis: z.number().optional(),
          }),
        ),
      })
      .parse((await reader.detail(base + "/" + num + "/wfapi/describe")).data),
  );
  if (flow?.id === String(num))
    result.stages = flow.stages.map(
      (s) =>
        redact(s.name) +
        " · " +
        s.status +
        (s.durationMillis != null
          ? " · " + Math.round(s.durationMillis / 1000) + "秒"
          : ""),
    );
  else if (flow) warnings.push("阶段对应构建编号不符");
  const list = await optional(warnings, "构建历史", () =>
    history(reader, run.job),
  );
  const old = list
    ?.filter((x) => x.number < num && x.status === "成功")
    .sort((a, b) => b.number - a.number)[0];
  if (old) {
    result.previous = old.number;
    result.previousSha = (
      await optional(warnings, "历史版本", () =>
        revision(reader, base, old.number),
      )
    )?.sha;
    result.previousValues = (
      await optional(warnings, "历史参数", () =>
        readBuild(
          reader,
          { ...run, queue: undefined, number: old.number },
          true,
          true,
        ),
      )
    )?.values;
  } else warnings.push("最近 30 次构建未找到可比较的成功版本");
  return result;
}
/** 单独由用户或已授权的本地失败规则请求，不将原始日志写入持久层。 */
export async function errorsFor(
  reader: Reader,
  run: BuildRun,
  result: BuildInfo,
) {
  if (!run.number) throw new Problem("暂无构建编号");
  const log = await optional(result.warnings, "日志", () =>
    reader.consoleText(jobPath(run.job) + "/" + run.number),
  );
  if (!log) return;
  if (log.truncated) result.warnings.push("仅检查日志前 512 KiB");
  const rows = redact(log.text).split(/\r?\n/),
    indices = new Set<number>();
  for (let i = 0; i < rows.length && indices.size < 40; i++)
    if (/error|failed|fatal|exception|失败|错误|ERR!|异常/i.test(rows[i]))
      for (
        let n = Math.max(0, i - 1);
        n <= Math.min(rows.length - 1, i + 2);
        n++
      )
        indices.add(n);
  result.lines = [...indices].map((n) => n + 1 + "  " + rows[n].slice(0, 300));
  if (!result.lines.length) result.warnings.push("已读取范围内未匹配到错误行");
}

/** 自动化仅在已授权的构建上读失败阶段和错误，不查询历史参数。 */
export async function failureContext(reader: Reader, run: BuildRun) {
  const result: BuildInfo = { stages: [], lines: [], warnings: [] };
  if (!run.number) throw new Problem("构建编号未知");
  const flow = await optional(result.warnings, "失败阶段", async () =>
    z
      .object({
        id: scalar,
        stages: z.array(z.object({ name: z.string(), status: z.string() })),
      })
      .parse(
        (
          await reader.detail(
            jobPath(run.job) + "/" + run.number + "/wfapi/describe",
          )
        ).data,
      ),
  );
  if (flow?.id === String(run.number))
    result.stages = flow.stages
      .filter((x) => /fail|abort/i.test(x.status))
      .map((x) => redact(x.name + " · " + x.status));
  await errorsFor(reader, run, result);
  return result;
}

/** 只读一个已批准的子资源，前后校验同项目、分支及版本。任何身份漂移均丢弃本次材料。 */
export async function reviewEvidence(
  reader: Reader,
  target: ReviewTarget,
  field: ReviewField,
  extra?: ExtraRead,
): Promise<ReviewProof> {
  if (!/^\d+:\d+$/.test(target.key)) throw new Problem("目标不明确");
  const [project, iid] = target.key.split(":"),
    base = "/projects/" + project + "/merge_requests/" + iid;
  /** 版本检查不读取提交、审批、人员或流水线详情。 */
  async function version() {
    const mr = z
      .object({
        project_id: scalar,
        iid: scalar,
        sha: z.string().min(1),
        target_branch: z.string(),
        changes_count: scalar.nullish(),
      })
      .parse((await reader.detail(base)).data);
    if (
      mr.project_id !== project ||
      mr.iid !== iid ||
      mr.sha !== target.sha ||
      mr.target_branch !== target.branch
    )
      throw new Problem("目标或版本已变化，请重新取证");
    return mr;
  }
  if (field === "file" && extra?.kind === "file") {
    await version();
    const result = await commitLines(reader, target, extra);
    await version();
    return result;
  }
  if (!["version", "diff", "discussion"].includes(field))
    throw new Problem("未知补读范围");
  const mr = await version(),
    warnings: string[] = [],
    items: ReviewProof["items"] = [];
  let left = 60000;
  /** 片段编号不由外部文本提供，脱敏、折叠和本地截断均影响覆盖结论。 */
  function add(path: string, body: string, partial = false) {
    const text = redact(body).slice(0, Math.min(10000, left));
    if (partial || !text || text !== body)
      warnings.push("内容折叠、截断或已脱敏");
    left -= text.length;
    items.push({
      ref: (field === "diff" ? "D" : "C") + (items.length + 1),
      path: redact(path),
      text,
    });
  }
  if (field === "version")
    items.push({
      ref: "V1",
      path: "",
      text: target.key + " " + target.branch + " " + mr.sha,
    });
  else {
    try {
      if (field === "diff") {
        const files = await pages(
          reader,
          base,
          "diffs",
          z.object({
            new_path: z.string().min(1).max(4096),
            diff: z.string().nullish(),
            collapsed: z.boolean().optional(),
            too_large: z.boolean().optional(),
          }),
          warnings,
          true,
        );
        for (const f of files)
          add(f.new_path, f.diff ?? "", f.collapsed || f.too_large);
        if (
          !files.length ||
          Number(mr.changes_count) !== files.length ||
          new Set(files.map((x) => x.new_path)).size !== files.length
        )
          warnings.push("文件清单不完整或重复");
      } else {
        const threads = await pages(
          reader,
          base,
          "discussions",
          z.object({
            notes: z.array(
              z.object({ body: z.string(), system: z.boolean().optional() }),
            ),
          }),
          warnings,
          true,
        );
        for (const thread of threads)
          for (const note of thread.notes)
            if (!note.system) {
              if (items.length >= 500) {
                warnings.push("讨论截断");
                break;
              }
              add("", note.body);
            }
      }
    } catch (e) {
      const reason =
        e instanceof Problem && /权限|无权|分页/.test(e.message)
          ? e.message
          : "子资源不可用或响应异常";
      await version();
      return { field, sha: mr.sha, items: [], coverage: "unavailable", reason };
    }
    await version();
  }
  return {
    field,
    sha: mr.sha,
    items,
    coverage: warnings.length ? "partial" : "complete",
    reason: [...new Set(warnings)].join("、"),
  };
}
