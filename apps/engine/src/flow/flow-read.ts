import {
  exchange,
  skillFit,
  nodeGuides,
  sourceMR,
} from "@orbit/protocol";
import { z } from "zod";
import { createHash } from "node:crypto";
import {
  Problem,
  redact,
  enabledModels,
  modelDestination,
  modelRoute,
  proof,
  type SavedPlan,
  type FlowNode,
  type Consent,
  type Proof,
  type SourceRef,
  type BuildRun,
} from "@orbit/protocol";
import type { Store } from "../store";
import type { WorkspaceService } from "../workspace/workspace";
import { jobPath } from "../builds/jenkins";
import { failureContext } from "../connections/details";
import type { Reader } from "../connections/reader";
type Approved = { row: Consent; binding: string; auth?: string };
export type Reading = { proof: Proof; ref?: SourceRef };
/** 生成内部变更标记。实际凭据和认证密文不进入计划、历史或授权清单。 */
export function stamp(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
/** 对服务身份、资源绑定与角色配置进行独立核对，不在预览时发起网络请求。 */
export function permission(db: Store, plan: SavedPlan, n: FlowNode): Approved {
  const role = plan.agents.find((a) => a.id === n.agent);
  const s = plan.subjects.find((x) => x.id === n.subject);
  const row: Consent = {
    node: n.id,
    title: n.name,
    identity: role?.name || "未知角色",
    tool: n.tool,
    scope: s?.name || plan.name,
    fields: [],
    recipient: "仅本机",
    logs: !!n.logs,
  };
  const guides = nodeGuides(plan, n);
  let id: string | undefined, identity: unknown;
  try {
    if (!role?.tools.includes(n.tool)) throw new Problem("角色不允许该工具");
    if (n.skills?.length) {
      const problems = skillFit(n, role, plan.skillBook ?? []);
      const disabled = guides.find((s) => db.record("disabledSkill", s.id));
      if (disabled)
        throw new Problem(disabled.name + " 已停用，请核对所需技能");
      if (problems.length) throw new Problem(problems.join("，"));
    }
    if (n.tool === "GitLab") {
      const x = db.checklist().find((x) => x.identity === n.mr && !x.s);
      const bound = sourceMR(plan, n.subject);
      if (
        !x ||
        !s ||
        x.repo !== s.name ||
        (bound && bound.identity !== x.identity)
      )
        throw new Problem("清单已变化或 MR 项目不是所选仓库全路径");
      const c = db.conn(db.task(x.task).conn);
      if (c.s !== 0 || !c.active) throw new Problem("GitLab 连接不可用");
      id = c.authId;
      row.scope = x.repo + " " + x.code + " → " + s.branch + " · " + s.sha;
      row.fields = [
        "版本",
        "目标分支",
        "审批",
        ...(plan.requireDiscussion ? ["未解决讨论数量"] : []),
      ];
    } else if (n.tool === "Jenkins") {
      const b = n.build && db.build(n.build);
      if (!b || !b.number || !s || b.job.join("/") !== s.job)
        throw new Problem("Job 与目标不一致或尚未取得构建号");
      id = b.authId;
      if (db.auth(id).user !== b.user)
        throw new Problem("Jenkins 登录身份变化");
      row.scope =
        s.name + " · " + s.job + " #" + b.number + " · " + s.environment;
      // 计划环境保持不变时，本机绑定的实际环境也可能已经切换。
      if (b.environment !== s.environment) row.scope += " · 本机提交环境 " + b.environment;
      row.fields = ["编号", "实际结果", "提交", "本机提交环境"];
    } else if (n.tool === "禅道") {
      if (
        !n.auth ||
        ![plan.product, plan.story].every((x) => /^[1-9]\d*$/.test(x))
      )
        throw new Problem("请指定产品、需求及账号");
      if (plan.spaceAuth && n.auth !== plan.spaceAuth)
        throw new Problem("禅道账号与关联需求不一致");
      id = n.auth;
      row.scope =
        "产品 " + plan.product + " 的缺陷分页，本机仅保留需求 " + plan.story;
      row.fields = ["需求归属", "缺陷编号", "优先级", "状态", "分页完整性"];
    } else if (n.tool === "模型") {
      const choice = role.choice;
      const p = db.chatProviders().find((x) => x.id === choice?.providerId);
      if (
        !choice ||
        !p ||
        !p.enabled ||
        p.host !== choice.host ||
        p.codexAuthId !== choice.codexAuthId ||
        !enabledModels(p).includes(choice.model) ||
        modelRoute(p, choice.model).protocol !== choice.protocol
      )
        throw new Problem("原模型或接收方不可用");
      identity = stamp([p.id, p.host, p.cipher, p.name, choice]);
      row.recipient =
        p.name + " · " + modelDestination(choice.host) + " · " + choice.model;
      row.fields = [
        "已确认目标",
        "节点输入",
        "获准的上游字段",
        "发送前再次核对正文",
      ];
    } else
      row.fields =
        n.tool === "人工举证"
          ? ["用户填写的证据与来源"]
          : ["计划范围", "依赖结论与已选字段"];
    if (id) {
      const a = db.auth(id);
      if (
        a.s !==
        ({ GitLab: 0, Jenkins: 3, 禅道: 1 } as Record<string, number>)[n.tool]
      )
        throw new Problem("服务类型不匹配");
      identity = stamp([id, a.user, a.uid, a.host, a.cipher]);
      row.identity =
        a.name + " · " + a.host + " · " + a.user + " (" + a.uid + ")";
    }
  } catch (err) {
    row.error = err instanceof Problem ? err.message : "资源不可用";
  }
  if (guides.length)
    row.fields.push(
      ...guides.map(
        (x) =>
          (n.tool === "模型" ? "发送技能说明 · " : "本机核验 · ") +
          x.name +
          " v" +
          x.version,
      ),
    );
  if (n.transfers?.length)
    row.fields.push(
      ...n.transfers.map(
        (x) =>
          (plan.nodes.find((y) => y.id === x.from)?.name || x.from) +
          " → " +
          exchange[x.field][0] +
          " (" +
          x.type +
          ")",
      ),
    );
  if (n.kind === "单端检查" && s)
    row.scope =
      s.name +
      " · " +
      s.sha +
      " · " +
      s.environment +
      " · " +
      plan.parity?.condition;
  if (n.recipe)
    row.scope += " · 子流程 " + n.recipe.id + " v" + n.recipe.version;
  return {
    row,
    auth: id,
    binding: stamp([
      row,
      identity,
      role && { ...role, skills: undefined },
      n,
      s,
      plan.product,
      plan.story,
      plan.space,
      plan.spaceAuth,
      ...(plan.free || guides.length ? [plan.free, guides] : []),
    ]),
  };
}
const scalar = z.union([z.string(), z.number()]).transform(String);
const mrShape = z.object({
  project_id: scalar,
  iid: scalar,
  sha: z.string().min(1),
  target_branch: z.string(),
  state: z.enum(["opened", "merged", "closed"]),
  draft: z.boolean().optional(),
  work_in_progress: z.boolean().optional(),
});
/** 分页只统计未解决的可解决讨论，不把分页异常当成零。 */
async function openDiscussions(reader: Reader, path: string) {
  const ids = new Set<string>();
  let count = 0;
  for (let page = 1; page <= 50; page++) {
    const { data, h } = await reader.detail(path + "/discussions", {
      page: String(page),
      per_page: "100",
    });
    const rows = z
      .array(
        z.object({
          id: scalar,
          notes: z.array(
            z.object({
              resolvable: z.boolean(),
              resolved: z.boolean().nullish(),
            }),
          ),
        }),
      )
      .parse(data);
    for (const r of rows) {
      if (
        ids.has(r.id) ||
        r.notes.some((note) => note.resolvable && note.resolved == null)
      )
        throw new Problem("讨论状态不完整");
      ids.add(r.id);
      if (r.notes.some((x) => x.resolvable && !x.resolved)) count++;
    }
    const next = h.get("x-next-page");
    if (next === "" || (next === null && rows.length < 100)) {
      if (h.has("x-total") && Number(h.get("x-total")) !== ids.size)
        throw new Problem("讨论数量已变化");
      return count;
    }
    if (next !== null && Number(next) !== page + 1)
      throw new Problem("讨论分页异常");
  }
  throw new Problem("未能完整读取讨论");
}
/** 锁定目标 MR 与提交头，不能把读取期间新提交的审批交给旧版本。 */
export async function reviewProof(
  reader: Reader,
  key: string,
  discussions: boolean,
): Promise<Proof> {
  if (!/^\d+:\d+$/.test(key)) throw new Problem("MR 编号无效");
  const [project, iid] = key.split(":"),
    base = "/projects/" + project + "/merge_requests/" + iid;
  /** 按同一结构校验采集审批前后的合并请求。 */
  const get = async () => mrShape.parse((await reader.detail(base)).data);
  const x = await get();
  if (x.project_id !== project || x.iid !== iid)
    throw new Problem("MR 返回编号不匹配");
  const data: Proof = {
    citation: "GitLab 项目 " + project + " !" + iid,
    facts: "状态 " + x.state,
    version: x.sha,
    branch: x.target_branch,
  };
  const blocked = x.state === "closed" || x.draft || x.work_in_progress;
  if (blocked) data.approved = false;
  else
    try {
      const a = z
        .object({ approved: z.boolean(), sha: z.string().nullish() })
        .parse((await reader.detail(base + "/approvals")).data);
      if (a.sha && a.sha !== x.sha) data.facts += " · 审批版本冲突";
      else data.approved = a.approved;
    } catch {
      data.facts += " · 审批信息不可见";
    }
  if (discussions)
    try {
      data.open = await openDiscussions(reader, base);
    } catch {
      data.facts += " · 讨论未完整读取";
    }
  if (JSON.stringify(await get()) !== JSON.stringify(x))
    throw new Problem("MR 读取过程中版本或状态变化，请重查");
  return data;
}
/** 只查询授权的单次构建。没有唯一实际版本时保留成功事实但不推测 SHA。 */
export async function buildProof(
  reader: Reader,
  b: BuildRun,
  logs: boolean,
): Promise<Proof> {
  const data = z
    .object({
      number: z.number(),
      queueId: z.number().optional(),
      building: z.boolean(),
      result: z.string().nullable(),
      actions: z
        .array(
          z
            .object({
              lastBuiltRevision: z.object({ SHA1: z.string() }).nullish(),
            })
            .nullable(),
        )
        .optional(),
    })
    .parse(
      await reader.jenkinsGet(
        jobPath(b.job) + "/" + b.number,
        "number,queueId,building,result,actions[lastBuiltRevision[SHA1]]",
      ),
    );
  if (
    data.number !== b.number ||
    (b.queue !== undefined &&
      data.queueId !== undefined &&
      b.queue !== data.queueId)
  )
    throw new Problem("构建编号或队列不匹配");
  const revisions =
    data.actions?.flatMap((a) =>
      a?.lastBuiltRevision ? [a.lastBuiltRevision.SHA1] : [],
    ) ?? [];
  const states: Record<string, string> = {
    SUCCESS: "成功",
    FAILURE: "失败",
    ABORTED: "已终止",
    UNSTABLE: "不稳定",
    NOT_BUILT: "未构建",
  };
  const status = data.building ? "构建中" : states[data.result || ""] || "未知";
  let facts = "环境按本机提交记录核对";
  if (status !== "成功") {
    facts += logs ? "" : " · 未读取日志";
    if (logs)
      try {
        const info = await failureContext(reader, b);
        facts +=
          " · " +
          (info.stages.join("、") || "失败阶段未知") +
          " · " +
          (info.lines.length
            ? "匹配到错误上下文 " + info.lines.length + " 行"
            : "无可确认的错误行");
      } catch {
        facts += " · 失败日志不可读";
      }
  }
  return {
    citation: "Jenkins " + b.job.join("/") + " #" + b.number,
    job: b.job.join("/"),
    number: String(b.number),
    environment: b.environment === "其他" ? undefined : b.environment,
    version: revisions.length === 1 ? revisions[0] : undefined,
    status,
    facts: redact(facts).slice(0, 4000),
  };
}
/** 三个只读连接器共用身份复核和中止信号。工具无任意 URL、写操作或 Shell 入口。 */
export async function collectProof(
  db: Store,
  workspace: WorkspaceService,
  plan: SavedPlan,
  n: FlowNode,
  grant: Approved,
  logs: boolean,
  signal: AbortSignal,
): Promise<Reading> {
  const id = grant.auth;
  if (!id || grant.row.error) throw new Problem("未取得资源授权");
  if (n.tool === "GitLab") {
    const x = db.checklist().find((t) => t.identity === n.mr);
    if (!x) throw new Problem("MR 已移出所选范围");
    const data = await workspace.read(
      id,
      0,
      (r) => reviewProof(r, x.key, plan.requireDiscussion),
      signal,
    );
    return {
      proof: proof.parse(data),
      ref: { kind: "原单", id: x.identity, version: data.version },
    };
  }
  if (n.tool === "Jenkins" && n.build) {
    const b = db.build(n.build);
    if (!b || b.authId !== id) throw new Problem("构建记录已变化");
    const data = await workspace.read(
      id,
      3,
      (r) => buildProof(r, b, logs && !!n.logs),
      signal,
    );
    return {
      proof: proof.parse(data),
      ref: { kind: "构建", id: b.id, version: data.version },
    };
  }
  if (n.tool === "禅道") {
    const rows = await workspace.read(
      id,
      1,
      (r) => r.scopedBugs(plan.product, plan.story),
      signal,
    );
    const active = rows.filter((x) => x.status === "active");
    const blockers = active
      .filter((x) => plan.block.some((p) => p === x.priority))
      .map((x) => x.code);
    const pending = rows
      .filter((x) => x.status === "resolved")
      .map((x) => x.code);
    const unknown = active.some(
      (x) => !["P1", "P2", "P3", "P4"].includes(x.priority),
    );
    return {
      proof: proof.parse({
        citation: "禅道产品 " + plan.product + " · 需求 " + plan.story,
        story: plan.story,
        product: plan.product,
        complete: true,
        blockers,
        pending,
        unknown,
        facts:
          "已读取全部分页 · 激活 " + active.length + " · 总计 " + rows.length,
      }),
      ref: plan.space ? { kind: "需求", id: plan.space } : undefined,
    };
  }
  throw new Problem("没有相符的只读工具");
}
