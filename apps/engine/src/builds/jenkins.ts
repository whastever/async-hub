import { z } from "zod";
import {buildVersion} from "./build-version";
import { parseFragment } from "parse5";
import {
  Problem,
  validBuildValue,
  jobName,
  type BuildRun,
  type BuildFeedback,
  type JobDetails,
  type JobSummary,
  type JobView,
  type RemoteBuild,
} from "@orbit/protocol";
import { Reader, JenkinsMissing, jenkinsHeaders } from "../connections/reader";
import {
  parameter,
  resolveParameters,
  sensitiveName,
} from "./build-parameters";

const number = z.number().int().positive();
const result = z.enum([
  "SUCCESS",
  "FAILURE",
  "UNSTABLE",
  "ABORTED",
  "NOT_BUILT",
]);
const statuses = {
  SUCCESS: "成功",
  FAILURE: "失败",
  UNSTABLE: "不稳定",
  ABORTED: "已终止",
  NOT_BUILT: "未构建",
} as const;
const build = z.object({
  number,
  building: z.boolean(),
  result: result.nullable(),
  timestamp: z.number(),
  duration: z.number(),
  description: z.string().nullish().catch(undefined),
  displayName: z.string().nullish().catch(undefined),
  actions: z
    .array(
      z
        .object({
          parameters: z.array(z.unknown()).optional().catch(undefined),
          lastBuiltRevision:z.unknown().optional(),
          causes: z
            .array(z.object({ userName: z.string().nullish() }))
            .optional(),
        })
        .nullable(),
    )
    .optional()
    .catch(undefined),
});
const named = z.object({ name: z.string().min(1) });
const job = named.extend({
  _class: z.string(),
  buildable: z.boolean().optional(),
  inQueue: z.boolean().optional(),
});
const catalog = z.object({
  jobs: z.array(job.extend({ lastBuild: build.nullish() })),
  views: z
    .array(
      named.extend({ _class: z.string().optional(), jobs: z.array(named) }),
    )
    .optional(),
});
const property = z.object({
  _class: z.string().optional(),
  parameterDefinitions: z.array(parameter).optional(),
});
const details = job.extend({
  property: z.array(property),
  actions: z.array(property.nullable()).optional(),
});
const buildFields = "number,building,result,duration,timestamp";
const feedbackFields = buildFields + ",description,displayName,queueId";
// 普通文本也可能误填认证信息。可疑内容整项隐藏，不截取后继续展示。
const sensitiveText =
  /(?:token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|authorization|cookie|密码|密钥|令牌|凭据)["']?\s*[:=：]|\b(?:bearer|basic)\s+\S+|(?:glpat-|gh[pousr]_|github_pat_|-----BEGIN .*PRIVATE KEY)|https?:\/\/[^\s/]+@/i;
// 仅已知的普通任务可以提交，避免对多分支容器触发扫描。
const supported = new Set([
  "hudson.model.FreeStyleProject",
  "org.jenkinsci.plugins.workflow.job.WorkflowJob",
  "hudson.maven.MavenModuleSet",
]);
const containers = new Set([
  "com.cloudbees.hudson.plugins.folder.Folder",
  "org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject",
  "jenkins.branch.OrganizationFolder",
]);
/** 校验响应并隔离未经筛选的远端数据。 */
function decode<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new Problem("Jenkins 响应不完整，请核对任务和读取权限");
  return parsed.data;
}
/** 始终从原始任务名构造路径，防止把远端链接或用户地址用于认证请求。 */
export function jobPath(parts: string[]) {
  return parts
    .map((p) => "/job/" + encodeURIComponent(jobName.parse(p)))
    .join("");
}
/** 将 Jenkins 富文本描述转为纯文本，不转发标记、链接属性或脚本。 */
function plainText(raw?: string | null) {
  if (!raw) return;
  const stack = parseFragment(raw.slice(0, 16384)).childNodes.slice().reverse();
  let text = "";
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeName === "#text" && "value" in node) text += node.value;
    if (
      !("tagName" in node) ||
      ["script", "style", "template"].includes(node.tagName)
    )
      continue;
    if (["br", "p", "div", "li"].includes(node.tagName)) text += " ";
    stack.push(...node.childNodes.slice().reverse());
  }
  text = text.replace(/\s+/g, " ").trim();
  return text && !sensitiveText.test(text) ? text.slice(0, 2048) : undefined;
}
/** 只取构建自身的摘要，排除默认编号和重复的显示名。 */
function feedback(b: z.infer<typeof build>): BuildFeedback {
  const description = plainText(b.description);
  const title = plainText(b.displayName);
  const actor = plainText(
    b.actions?.flatMap((a) => a?.causes ?? []).find((c) => c.userName)
      ?.userName,
  );
  const data: BuildFeedback = { time: b.timestamp };
  if (description) data.description = description;
  if (title && title !== "#" + b.number && title !== description)
    data.displayName = title;
  if (actor) data.actor = actor;
  return data;
}
/** 列表仅展示摘要，参数在查看本机单条详情时单独读取。 */
function summary(b: z.infer<typeof build>): RemoteBuild {
  return {
    number: b.number,
    ...feedback(b),
    duration: b.duration,
    status: b.building || !b.result ? "构建中" : statuses[b.result],
  };
}
/** 按 Jenkins 原始顺序组装视图。成员只能引用当前目录的可见任务，避免跨目录构造错误的构建路径。 */
export async function loadJobs(
  reader: Reader,
  folder: string[],
): Promise<JobView[]> {
  const data = decode(
    catalog,
    await reader.jenkinsGet(
      jobPath(folder),
      "jobs[name,_class,buildable,inQueue,lastBuild[" +
        buildFields +
        "]],views[_class,name,jobs[name]]",
    ),
  );
  const jobs = new Map<string, JobSummary>();
  for (const j of data.jobs)
    jobs.set(j.name, {
      name: j.name,
      folder: containers.has(j._class),
      buildable: supported.has(j._class) && j.buildable === true,
      queued: j.inQueue === true,
      last: j.lastBuild ? summary(j.lastBuild) : undefined,
    });
  // 只在单个视图内去重，同一个 Job 可以出现在多个原生视图里。
  const remaining = new Map(jobs);
  const views: JobView[] = (data.views ?? []).map((view) => {
    const members: JobSummary[] = [];
    for (const name of new Set(view.jobs.map((j) => j.name))) {
      const item = jobs.get(name);
      if (!item) continue;
      members.push(item);
      remaining.delete(name);
    }
    return {
      name: view.name,
      all: view._class === "hudson.model.AllView",
      jobs: members,
    };
  });
  if (remaining.size)
    views.push({ name: null, all: false, jobs: [...remaining.values()] });
  return views;
}
/** 仅打开单项后请求插件候选。部分自由风格任务同时返回两份定义，优先采用 property。 */
export async function loadDetails(
  reader: Reader,
  parts: string[],
): Promise<JobDetails> {
  const fields =
    "parameterDefinitions[_class,name,choices,allValueItems[values[value],errors]]";
  const data = decode(
    details,
    await reader.jenkinsGet(
      jobPath(parts),
      "name,_class,buildable,inQueue,property[_class," +
        fields +
        "],actions[parameterDefinitions[_class,name]]",
    ),
  );
  /** 整单禁用时清空候选，避免渲染或保存不完整参数。 */
  const blocked = (reason: string) => ({ fields: [], blocked: reason });
  if (
    data.name !== parts.at(-1) ||
    !supported.has(data._class) ||
    !data.buildable
  )
    return blocked("此任务不可直接构建，请在 Jenkins 中查看");
  const defs = data.property.flatMap((p) => p.parameterDefinitions ?? []);
  const other =
    data.actions?.flatMap((p) => p?.parameterDefinitions ?? []) ?? [];
  if (
    data.property.some(
      (p) =>
        p._class === "hudson.model.ParametersDefinitionProperty" &&
        !p.parameterDefinitions?.length,
    ) ||
    other.some(
      (p) => !defs.some((d) => d.name === p.name && d._class === p._class),
    )
  )
    return blocked("任务参数定义不完整，请在 Jenkins 中核对");
  return resolveParameters(defs, () => reader.jenkinsBuildForm(jobPath(parts)));
}
/** 保存和提交都重新验证字段集合与远端候选，拒绝过期预设或额外参数。 */
export function validateValues(
  spec: JobDetails,
  values: Record<string, string>,
) {
  if (spec.blocked) throw new Problem(spec.blocked);
  if (
    Object.keys(values).length !== spec.fields.length ||
    spec.fields.some(
      (f) =>
        !Object.hasOwn(values, f.name) || !validBuildValue(f, values[f.name]),
    )
  )
    throw new Problem("参数缺失或选项已变化，请重新选择");
}
/** 查询指定任务最近的构建，避免在列表页遍历全部任务历史。 */
export async function history(
  reader: Reader,
  parts: string[],
): Promise<RemoteBuild[]> {
  const data = decode(
    z.object({ builds: z.array(build) }),
    await reader.jenkinsGet(
      jobPath(parts),
      "builds[" + feedbackFields + ",actions[causes[userName]]]{0,30}",
    ),
  );
  return data.builds.map(summary);
}
/** 只对已核验的本机字段留存快照。与提交表单分离，隐藏内容不影响实际请求。 */
export function submittedInputs(values: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      sensitiveName.test(name) || sensitiveText.test(value) ? "已隐藏" : value,
    ]),
  );
}

// 旧记录没有本地快照。只接收明确的普通参数类型，跳过密码、凭据及未知插件。
const historicalParameter = z.object({
  _class: z.enum([
    "hudson.model.StringParameterValue",
    "hudson.model.BooleanParameterValue",
    "net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterValue",
    "com.cwctravel.hudson.plugins.extended_choice_parameter.ExtendedChoiceParameterValue",
  ]),
  name: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  value: z.union([z.string().max(2048), z.boolean()]),
});
/** 只根据本机记录中的编号查询，远端返回的其他构建不能参与回填。 */
export async function readBuild(
  reader: Reader,
  run: BuildRun,
  includeInputs = false,
  // 远端历史指定编号没有本机队列记录，现有提交回填仍严格核对队列。
  remoteHistory = false,
) {
  if (!run.number) throw new Problem("暂无构建编号");
  const b = decode(
    build.extend({ queueId: z.number().optional() }),
    await reader.jenkinsGet(
      jobPath(run.job) + "/" + run.number,
      feedbackFields +
        (includeInputs
          ? ",actions[causes[userName],parameters[_class,name,value],lastBuiltRevision[SHA1]]"
          : ",actions[causes[userName],lastBuiltRevision[SHA1]]"),
    ),
  );
  if (
    b.number !== run.number ||
    (!remoteHistory && b.queueId !== undefined && b.queueId !== run.queue)
  )
    throw new Problem("构建编号不匹配");
  const entries = new Map<string, string>();
  if (includeInputs) {
    for (const param of b.actions?.flatMap((a) => a?.parameters ?? []) ?? []) {
      const parsed = historicalParameter.safeParse(param);
      if (!parsed.success) continue;
      const { name, value } = parsed.data;
      if (sensitiveName.test(name) || sensitiveText.test(String(value)))
        continue;
      entries.set(
        name,
        entries.has(name) ? entries.get(name) + "," + value : String(value),
      );
    }
  }
  return {
    feedback: feedback(b),
    revision:buildVersion(run,b.queueId,b.actions?.map(a=>a?.lastBuiltRevision)??[]),
    status:b.building || !b.result ? "构建中" as const : statuses[b.result],
    duration: b.duration,
    result: b.result,
    building: b.building,
    values: entries.size ? Object.fromEntries(entries) : undefined,
  };
}
/** 队列消失时只按 queueId 精确关联，不能把他人的最新构建当作本次提交。 */
export async function progress(
  reader: Reader,
  run: BuildRun,
): Promise<BuildRun> {
  let n = run.number;
  if (!n) {
    if (!run.queue) throw new Problem("缺少队列编号");
    try {
      const q = decode(
        z.object({
          id: number,
          cancelled: z.boolean().optional(),
          executable: z.object({ number }).nullish(),
        }),
        await reader.jenkinsGet(
          "/queue/item/" + run.queue,
          "id,cancelled,executable[number]",
        ),
      );
      if (q.id !== run.queue) throw new Problem("队列编号不匹配");
      if (q.cancelled) return { ...run, status: "已取消" };
      n = q.executable?.number;
      if (!n) return run;
    } catch (e) {
      if (!(e instanceof JenkinsMissing)) throw e;
      const recent = decode(
        z.object({
          builds: z.array(z.object({ number, queueId: z.number().optional() })),
        }),
        await reader.jenkinsGet(
          jobPath(run.job),
          "builds[number,queueId]{0,100}",
        ),
      );
      n = recent.builds.find((b) => b.queueId === run.queue)?.number;
      if (!n)
        return {
          ...run,
          status: "提交未确认",
          warning: "队列已不可见，请到 Jenkins 核对",
        };
    }
    return { ...run, number: n, status: "构建中" };
  }
  const b = await readBuild(reader, run);
  return {
    ...run,
    feedback: b.feedback,
    status: b.status,
    revision: b.revision,
    duration: b.duration,
  };
}
/** 仅供独立手动命令调用。一次 POST 后只接受同源、同安装目录的队列编号，不重试、不跟随跳转。 */
export async function submitOnce(
  host: string,
  token: string,
  run: BuildRun,
  spec: JobDetails,
  values: Record<string, string>,
  signal: AbortSignal,
): Promise<BuildRun> {
  // 只发送本次复核的普通字段。多选逐项提交同名键，密码由 Jenkins 自行填充。
  const params = new URLSearchParams();
  for (const field of spec.fields) {
    const value = values[field.name];
    for (const item of field.kind === "多选" ? value.split(",") : [value])
      params.append(field.name, item);
  }
  const path =
    jobPath(run.job) +
    (params.size || spec.usesDefaultPassword
      ? "/buildWithParameters"
      : "/build");
  const unknown: BuildRun = {
    ...run,
    status: "提交未确认",
    warning: "未取得可信队列编号，请先到 Jenkins 核对，切勿重复提交",
  };
  try {
    const res = await fetch(host + path, {
      method: "POST",
      headers: jenkinsHeaders(run.user, token),
      redirect: "manual",
      body: params,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    await res.body?.cancel();
    if ([400, 401, 403, 404, 405].includes(res.status))
      return {
        ...run,
        status: "已拒绝",
        warning:
          "Jenkins 拒绝提交，请核对权限及参数（HTTP " + res.status + "）",
      };
    const loc = res.headers.get("location");
    if (!loc || res.status !== 201) return unknown;
    const u = new URL(loc, host + path);
    const prefix = host + "/queue/item/";
    if (u.username || u.password || !u.href.startsWith(prefix)) return unknown;
    const match = /^([1-9]\d*)\/?$/.exec(u.href.slice(prefix.length));
    if (!match || !Number.isSafeInteger(+match[1])) return unknown;
    return { ...run, queue: +match[1], status: "排队中" };
  } catch {
    return unknown;
  }
}
