import type { Knowledge } from "../skills/knowledge";
import type { TaskFiles } from "@orbit/protocol";
import type { Capabilities } from "../skills/capabilities";
import { localLines, externalRead, refreshTool, trusted } from "../skills/extra-read";
import { repository } from "../workspace/repositories";
import { refOf, skillKey } from "@orbit/protocol";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  modelDestination,
  agentPlan,
  agentContext,
  defaultPolicy,
  enabledModels,
  modelRoute,
  redact,
  Problem,
  type AgentAction,
  type AgentPlan,
  type AgentReceipt,
  type AgentSpec,
  type AgentCheckpoint,
  type ReviewRequest,
  type ReviewSession,
  type ReviewRole,
  type ReviewTarget,
  type ReviewDetail,
  type ReviewPreview,
  type ReviewField,
  type ReviewDraft,
  type ReviewProof,
  type ChatChoice,
  type PendingItem,
} from "@orbit/protocol";
import {
  fingerprint,
  type AgentMaterial,
  type AgentPayload,
} from "../agent/agent-access";
import { available } from "../automation/notices";
import type { Store } from "../store";
import type { Host } from "../engine";
import type { AgentScheduler } from "../agent/agent-scheduler";
import type { Outcome } from "../agent/agent-ledger";
import type { WorkspaceService } from "../workspace/workspace";
import type { Chat } from "../chat/chat";
import { reviewEvidence } from "../connections/details";
import { reviewSettings } from "./review-settings";
import type { ReviewEffect } from "@orbit/protocol";
import {
  reviewInstruction,
  roleId,
  reviewLimits,discussionLimits,
  reviewPrompt,
  sampleProof,
  parseReview,
  localSuggestion,
  validateReport,
} from "./review-turn";

const builtin: ReviewRole = {
  id: roleId,
  version: 1,
  name: "代码评审",
  instruction: reviewInstruction,
  fields: ["version", "diff", "discussion"],
  choice: null,
};
type Session = ReviewSession;
type Pending = {
  action: AgentAction;
  view: ReviewPreview;
  prompt?: ReturnType<typeof reviewPrompt>;
  exclude: ReviewField[];
  omit: string[];
};
const closed = ["已完成", "已取消", "已超期"];
/** 只从已验证清单定位授权，仓库显示名不能作为选择条件。 */
function target(db: Store, item: PendingItem): ReviewTarget {
  const a = db.auth(db.conn(db.task(item.task).conn).authId);
  if (item.s || a.s || !item.sha || !item.to || !/^\d+:\d+$/.test(item.key))
    throw new Problem("需要完整项目、分支和提交，请先同步清单");
  return {
    // 同一账号同一 GitLab 项目的多条 MR 共用模板，换账号或换站点不能串用。
    projectKey: "mr:" + fingerprint([a.id, a.host, a.uid, item.key.split(":")[0]]),
    identity: item.identity,
    repo: item.repo,
    key: item.key,
    sha: item.sha,
    branch: item.to,
    host: a.host,
    account: a.user,
    binding: fingerprint([
      a.id,
      a.host,
      a.uid,
      a.cipher,
      item.key,
      item.to,
      item.sha,
    ]),
  };
}
/** 执行计划只有当前决策链和验收步骤；已完成取证在后续修订中保持不变。 */
function planFor(s: Session, prior?: AgentPlan) {
  const finished = s.proofs.map((p) => p.field);
  const steps: AgentPlan["steps"] = finished.map((field) => ({
    id: field,
    inputs: ["target"],
    outputs: [field],
    depends: field === "version" ? [] : ["version"],
    acceptance: ["identity"],
    attempts: 1,
    state: "成功",
  }));
  const done = !!s.answer;
  if (s.next !== "model" && s.next !== "verify" && !finished.includes(s.next))
    steps.push({
      id: s.next,
      inputs: ["target"],
      outputs: [s.next],
      depends: s.next === "version" ? [] : ["version"],
      acceptance: ["identity"],
      attempts: 0,
      state: "可执行",
    });
  steps.push(
    {
      id: "decision",
      inputs: finished,
      outputs: ["proposal"],
      depends: finished,
      acceptance: ["single"],
      attempts: s.contexts.length,
      state:
        done || s.candidate ? "成功" : s.next === "model" ? "可执行" : "等待",
    },
    {
      id: "verify",
      inputs: ["proposal"],
      outputs: ["report"],
      depends: ["decision"],
      acceptance: ["coverage", "references"],
      attempts: done ? 1 : 0,
      state: done ? "成功" : s.candidate ? "可执行" : "待依赖",
    },
  );
  return agentPlan.parse({
    ...s.attempt,
    planId: prior?.planId ?? randomUUID(),
    revision: (prior?.revision ?? 0) + 1,
    parent: prior?.revision ?? null,
    reason: s.reason || "确认范围，按需取证，核对版本与引用",
    goalFingerprint: fingerprint(s.draft.goal),
    steps,
  });
}
/** 单个角色版本只能追加。绑定、执行许可与脱敏导入分别处理。 */
export class Reviews {
  private pending = new Map<string, Pending>();
  private streams = new Map<string, number>();
  private busy = new Set<string>();
  // 轮询只检查未结束任务的时间索引，不在每次监控 tick 反序列化全部差异。
  private deadlines = new Map<string, number>();
  private stopped = false;
  /** 沿用引擎的凭据、时钟、账本与调度器。 */
  constructor(
    private db: Store,
    private host: Host,
    private workspace: WorkspaceService,
    private chat: Chat,
    private queue: AgentScheduler,
    private now: () => number,
    private caps: Capabilities,
    private knowledge: Knowledge,
  ) {}
  /** 排队和实际发送均复查正式任务。独立评审没有额外归属。 */
  demandAllowed?: (id: string) => boolean;
  /** 只返回当前匹配依据，预览不创建评审尝试。 */
  demandSeal(id: string, revision: number) {
    const s = this.get(id, revision);
    if (
      s.attempt ||
      !isDeepStrictEqual(s.target, this.resolve(s.draft)) ||
      (s.draft.mode === "计划"
        ? s.status !== "待确认计划"
        : s.status !== "草稿")
    )
      throw new Problem("评审计划或目标变化");
    this.knowledge.live(s);
    const binding = s.draft.offline
      ? "offline"
      : s.role.choice && this.chat.reviewBinding(s.role.choice);
    if (!binding) throw new Problem("未绑定行动模型");
    return fingerprint([
      s.draft,
      s.target,
      s.role,
      this.caps.select(s),
      this.caps.binding(s),
      binding,
    ]);
  }
  /** 复核已完成评审，避免再次调用行动模型。 */
  demandValid(id: string) {
    const s = this.get(id);
    this.caps.live(s);
    this.knowledge.live(s);
    return isDeepStrictEqual(s.target, this.resolve(s.draft));
  }
  /** 合并技能和知识来源的实时授权检查。 */
  private live(s: Session) {
    if (this.demandAllowed?.(s.id) === false)
      throw new Problem("正式任务已冻结");
    this.caps.live(s);
    this.knowledge.live(s);
  }
  /** 内置模板没有默认模型和外发许可。 */
  roles() {
    return [...this.db.records<ReviewRole>("reviewRole"), builtin];
  }
  /** 展示可用模型，未验证组合不签发执行许可。 */
  private choices(discussion=false) {
    const choices: ChatChoice[] = [];
    for (const p of this.db
      .chatProviders()
      .filter((p) => p.enabled && p.allowProjects !== false))
      for (const model of enabledModels(p)) {
        const c: ChatChoice = {
          model,
          providerId: p.id,
          ...(p.codexAuthId && { codexAuthId: p.codexAuthId }),
          host: p.host,
          protocol: modelRoute(p, model).protocol,
          mode: "chat",
          effort: "auto",
        };
        try {
          if(discussion)discussionLimits(c);else reviewLimits(c);
          choices.push(c);
        } catch {
          continue;
        }
      }
    return choices;
  }
  /** 对同一身份做版本比较，重名导入始终生成新身份。 */
  private saveRole(
    m: Extract<ReviewRequest, { op: "reviewRole" | "reviewImport" }>,
  ) {
    const creating = m.op === "reviewImport" || !m.id;
    const profile =
      m.op === "reviewImport" ? { ...m.data, choice: null } : m.profile;
    if (profile.choice) {
      if (
        profile.choice.mode !== "chat" ||
        !this.choices().some((c) => isDeepStrictEqual(c, profile.choice))
      )
        throw new Problem("请绑定已验证的行动模型");
      this.chat.checkChoice(profile.choice);
    }
    return this.db.tx(() => {
      const id = (m.op === "reviewRole" && m.id) || randomUUID(),
        prior = this.roles().find((r) => r.id === id);
      if (
        m.op === "reviewRole" &&
        (creating ? m.base !== 0 : !prior || prior.version !== m.base)
      )
        throw new Problem("角色版本已变化");
      const role = {
        ...profile,
        id,
        version: (prior?.version ?? 0) + 1,
        name: redact(profile.name),
        instruction: redact(profile.instruction),
      };
      this.db.putRecord("reviewRole", id + ":" + role.version, role);
      return role;
    });
  }
  /** 只接受清单标识或固定样本，拒绝用户指定 URL。 */
  private resolve(d: ReviewDraft): ReviewTarget {
    const t = d.target;
    if ("sample" in t)
      return {
        identity: t.sample,
        repo: "demo/web",
        key: "17:42",
        sha: "S1",
        branch: "main",
        host: "合成样本",
        account: "sample",
        binding: fingerprint(t),
      };
    const row = this.db
      .checklist()
      .find((x) => x.identity === t.identity && !x.s);
    if (!row || d.offline)
      throw new Problem("请选有效 MR，本机演练仅限合成样本");
    return target(this.db, row);
  }
  /** 草稿可在缺少模型时保存。三入口共用同一个范围检查。 */
  private draft(id: string, d: ReviewDraft, files?: TaskFiles) {
    const role = this.roles().find(
      (x) => x.id === d.role && x.version === d.version,
    );
    if (
      !role ||
      d.fields.some((f) => !role.fields.includes(f)) ||
      (d.mode !== "咨询" &&
        (!d.fields.includes("version") || !d.fields.includes("diff")))
    )
      throw new Problem("受控评审需要角色允许核对版本和差异");
    if (d.mode === "咨询") d.fields = [];
    if (
      d.extra &&
      (d.offline ||
        d.mode === "咨询" ||
        !role.readers?.includes(d.extra.kind) ||
        (d.extra.kind === "file" && "sample" in d.target) ||
        redact(JSON.stringify(d.extra)) !== JSON.stringify(d.extra))
    )
      throw new Problem("补读范围未授权或含敏感参数");
    d.goal = redact(d.goal);
    d.input = redact(d.input);
    const old = this.db.record<Session>("reviewTask", id);
    if (old) {
      if (!isDeepStrictEqual(d, old.draft) || files?.length)
        throw new Problem("草稿编号冲突");
      return id;
    }
    const s: Session = {
      id,
      revision: 1,
      draft: d,
      role,
      target: this.resolve(d),
      status: "草稿",
      reason: "尚未执行",
      next: "model",
      proofs: [],
      trace: [],
      notes: [],
      contexts: [],
      excluded: [],
    };
    this.db.tx(() => {
      this.knowledge.attach(s, files);
      this.db.putRecord("reviewTask", id, s);
    });
    return id;
  }
  /** 从最新本地快照检查并发操作，拒绝旧窗口或迟到回调。 */
  private get(id: string, revision?: number) {
    const s = this.db.record<Session>("reviewTask", id);
    if (!s || (revision !== undefined && s.revision !== revision))
      throw new Problem("任务已变化，请刷新");
    return s;
  }
  /** 先落盘再发提醒，业务正文和证据不进入通知。 */
  private persist(s: Session) {
    this.get(s.id, s.revision);
    s.revision++;
    this.db.putRecord("reviewTask", s.id, s);
  }
  /** 按尝试和状态去重。免打扰期不补发已过时的等待通知。 */
  private notify(s: Session) {
    if (
      !s.attempt ||
      s.draft.offline ||
      ![
        "待授权",
        "待输入",
        "已阻塞",
        "待复核",
        "已完成",
        "已超期",
        "结果待核实",
      ].includes(s.status)
    )
      return;
    const key = s.attempt.attemptId + ":" + s.status;
    if (this.db.record("reviewAlert", key)) return;
    this.db.putRecord("reviewAlert", key, true);
    if (s.status === "已完成") this.host.desktopEvent?.("review", s.id);
    if (["待授权", "待输入", "待复核"].includes(s.status))
      this.host.desktopEvent?.("blocked", s.id);
    if (
      this.db.settings().alerts &&
      available(
        this.db.record("settings", "policy") ?? defaultPolicy,
        this.now(),
      )
    )
      this.host.notify("review:" + s.id, "智能体任务 · " + s.status);
  }
  /** 写入状态事件，等待与实际执行分开计时。 */
  private sync(s: Session, revise = false) {
    const a = s.attempt;
    if (a && s.status !== "草稿") {
      const h = this.db.agentHistory,
        { checkpoint: c, plan: p } = h.read(a.attemptId);
      if (
        closed.includes(s.status) ||
        s.status === "待复核" ||
        s.status === "结果待核实"
      )
        this.deadlines.delete(s.id);
      else this.deadlines.set(s.id, c.remaining.deadline);
      if (!closed.includes(c.state) && c.state !== "结果待核实") {
        const plan = revise ? planFor(s, p) : undefined;
        const state: AgentCheckpoint["state"] = s.status;
        if (state !== c.state || plan) {
          const sequence = c.sequence + 1,
            time = this.now();
          h.advance({
            checkpoint: {
              ...c,
              state,
              sequence,
              planRevision: plan?.revision ?? c.planRevision,
            },
            plan,
            event: {
              ...a,
              sequence,
              time,
              state,
              category:
                state === "待复核" || closed.includes(state)
                  ? "review"
                  : "wait",
              elapsedMs: Math.max(
                0,
                time - h.events(a.runId, c.sequence - 1)[0].time,
              ),
            },
            artifacts: [],
          });
        }
      }
    }
    this.notify(s);
  }
  /** 将一次明确的人为操作或恢复结果保留在本地。 */
  private update(s: Session, status: Session["status"], reason: string) {
    s.status = status;
    s.reason = reason;
    this.persist(s);
    this.sync(s);
  }
  /** 确认计划只建立执行快照，实际操作另行预览。 */
  private async start(s: Session) {
    if (!["草稿", "待确认计划"].includes(s.status) || s.attempt)
      throw new Problem("不能重复启动");
    if (s.draft.mode === "计划" && s.status !== "待确认计划")
      throw new Problem("请先生成计划");
    const d = s.draft,
      c = d.offline ? null : s.role.choice;
    if (!d.offline && !c)
      throw new Problem("未绑定可用行动模型，可先本机试运行");
    if (!isDeepStrictEqual(s.target, this.resolve(d)))
      throw new Problem("目标已变化，请重新分配");
    this.knowledge.live(s);
    s.selection = this.caps.select(s);
    s.readBinding = this.caps.binding(s);
    if (c) {
      reviewLimits(c);
      s.binding = this.chat.reviewBinding(c);
    }
    const account =
      c?.protocol === "codex"
        ? await this.chat.reviewAccount(c)
        : (s.binding ?? "offline");
    this.get(s.id, s.revision);
    if (this.demandAllowed?.(s.id) === false)
      throw new Problem("正式任务已冻结");
    const a = (s.attempt = {
      v: 1,
      taskId: s.id,
      runId: randomUUID(),
      attemptId: randomUUID(),
      generation: 1,
    });
    const project = fingerprint([
      s.target.host,
      s.target.key.split(":")[0],
      d.library?.project,
    ]);
    const tools = [...d.fields, ...(d.extra ? [d.extra.kind] : [])].map(
      (id) => ({ id, version: 1 }),
    );
    const spec: AgentSpec = {
      v: 1,
      taskId: s.id,
      revision: 1,
      project,
      role: { id: s.role.id, version: s.role.version },
      skills: s.selection.loaded.map((ref) =>
        /^[a-zA-Z0-9]/.test(ref.id)
          ? refOf(ref)
          : { id: "legacy." + fingerprint(ref.id), version: ref.version },
      ),
      tools,
      model: {
        provider: c?.providerId ?? "local",
        account,
        protocol: c?.protocol ?? "chat",
        endpoint: fingerprint(c?.host ?? "local"),
        model: c?.model ?? "fixture",
        version: fingerprint(c),
        toolsFingerprint: fingerprint([tools, s.readBinding]),
      },
      budget: {
        deadline: this.now() + 3600000,
        actions: 14,
        models: 8,
        tools: 6,
        costMicros: null,
        parallel: 1,
      },
      inputFingerprint: fingerprint([
        d,
        s.target,
        s.role,
        s.readBinding,
        s.reading?.stamp,
      ]),
    };
    const h = this.db.agentHistory;
    h.create({
      v: 1,
      taskId: s.id,
      rootId: s.id,
      parentId: null,
      revision: 1,
      source: d.source,
      sourceKey: s.id,
      goal: d.goal,
      project,
      scope: [s.target.binding],
      inputs: ["target"],
      deliverables: ["report"],
      acceptance: ["coverage", "references"],
      mode: d.mode === "咨询" ? "咨询" : "受控执行",
    });
    s.status = "待授权";
    s.reason = "逐次确认接收方和内容";
    const base = { ...a, sequence: 1, state: "待启动" as const };
    h.begin(
      spec,
      planFor(s),
      { ...base, refs: [], planRevision: 1, remaining: spec.budget },
      { ...base, time: this.now(), category: "queue" },
      () => this.persist(s),
    );
    this.sync(s);
    if (d.offline) {
      // 只有合成样本和固定决策器允许自动推进；任一等待或异常均立即停下。
      while (s.status === "待授权") {
        const pending = this.preview(s, []);
        await this.decide(s, pending.preview, true);
        s = this.get(s.id);
      }
    }
  }

  /** 每次发送都重新核对本机绑定。完整的模型输入只来自本次批准投影。 */
  private material(
    s: Session,
    spec: AgentSpec,
    fields: ReviewPreview["fields"],
  ): AgentMaterial {
    const model = s.next === "model",
      c = s.draft.offline ? null : s.role.choice;
    if (
      !isDeepStrictEqual(this.resolve(s.draft), s.target) ||
      (c && this.chat.reviewBinding(c) !== s.binding)
    )
      throw new Problem("连接或目标已变化");
    this.live(s);
    const extra = s.draft.extra?.kind === s.next ? s.draft.extra : undefined,
      external = extra?.kind === "external";
    const resource = s.target.binding,
      selected = fields.map((f) => f.name);
    const rule: AgentMaterial["policy"]["system"] = {
      resources: [resource],
      fields: selected,
      allow: model ? ["send"] : external ? ["tool", "send"] : ["read", "tool"],
    };
    const limits = reviewLimits(c);
    return {
      kind: model ? "model" : external ? "tool" : "read",
      subject: "owner",
      resource,
      model: spec.model,
      role: spec.role,
      account: model ? spec.model.account : extra ? s.readBinding! : resource,
      receiver: model
        ? spec.model.endpoint
        : extra
          ? s.readBinding!
          : fingerprint(s.target.host),
      capabilities: model
        ? {
            model: spec.model,
            evidence: c ? c.protocol + "-review-v1" : "fixture",
            native: "unsupported",
            structured: "verified",
            identity: "verified",
            completion: "verified",
            cancellation: "verified",
            returnControl: "verified",
            usage: "limited",
            costBound: "unknown",
            context: limits.limit,
            output: limits.output,
            efforts: ["auto"],
          }
        : undefined,
      version: spec.inputFingerprint,
      policyVersion: fingerprint([s.role, s.binding, s.target.binding]),
      revoked: false,
      paths: [],
      autoReturn: false,
      outbound: model || external,
      maxCost: null,
      fields: fields.map((f) => ({ ...f, sources: [] })),
      selected,
      policy: {
        system: rule,
        user: rule,
        agent: rule,
        project: rule,
        task: rule,
        parent: rule,
      },
    };
  }
  /** 旧预览只在当前进程存活，改选、暂停或关闭后不能继续审批。 */
  private forget(id: string) {
    const old = this.pending.get(id);
    if (old) this.db.agentHistory.ledger.revoke(old.action.actionId);
    this.pending.delete(id);
  }
  /** 清理和重绑后丢弃旧投影，即使本轮审批还未送达引擎。 */
  invalidateReading() {
    for (const id of this.knowledge.retired) {
      this.knowledge.retired.delete(id);
      const retired = this.get(id);
      if (!retired.active && retired.status === "已阻塞") this.sync(retired);
    }
    for (const id of this.pending.keys()) {
      const s = this.get(id);
      if (s.reading)
        try {
          this.knowledge.live(s);
        } catch {
          this.forget(id);
        }
    }
  }
  /** 显示逐字投影与实际目标；取证和回传分别申请。 */
  private preview(s: Session, exclude: ReviewField[], omit: string[] = []) {
    if (s.status !== "待授权" || !s.attempt)
      throw new Problem("当前步骤不能预览");
    this.forget(s.id);
    const h = this.db.agentHistory,
      { spec, checkpoint: c } = h.read(s.attempt.attemptId);
    if (
      c.remaining.deadline <= this.now() ||
      !c.remaining.actions ||
      !(s.next === "model" ? c.remaining.models : c.remaining.tools)
    ) {
      this.update(s, "已阻塞", "预算不足或任务超时");
      throw new Problem(s.reason);
    }
    const model = s.next === "model",
      op = s.next === "verify" ? "version" : s.next;
    const round = {
      roundId: randomUUID(),
      planRevision: c.planRevision,
      stepId: s.next === "model" ? "decision" : s.next,
    };
    if (exclude.some((f) => !model || !s.proofs.some((p) => p.field === f)))
      throw new Problem("字段不在当前证据中");
    if (!model && omit.length) throw new Problem("只有模型预览可取消资料");
    let prompt: Pending["prompt"];
    try {
      prompt = model
        ? reviewPrompt(
            s,
            round,
            exclude,
            this.caps.guides(s),
            this.knowledge.rows(s, omit),
          )
        : undefined;
    } catch (e) {
      if (e instanceof Problem) this.update(s, "已阻塞", e.message);
      throw e;
    }
    if (prompt) agentContext.parse(prompt.context);
    const [project, iid] = s.target.key.split(":"),
      base = "/projects/" + project + "/merge_requests/" + iid;
    const x = s.draft.extra?.kind === op ? s.draft.extra : undefined;
    const tool = x?.kind === "external" ? trusted(this.db, x).ref : undefined;
    const fields =
      prompt?.fields ??
      (x
        ? [
            {
              name: op,
              value: JSON.stringify(
                x.kind === "file"
                  ? {
                      ...x,
                      method: "GET",
                      project,
                      sha: s.target.sha,
                      checks: ["/user", base, base],
                    }
                  : x.kind === "external"
                    ? {
                        ...x,
                        source: tool!.source,
                        name: tool!.name,
                        version: tool!.key,
                      }
                    : x,
              ),
            },
          ]
        : [
            {
              name: op,
              value: JSON.stringify({
                method: "GET",
                paths: [
                  "/user",
                  base,
                  ...(op === "version"
                    ? []
                    : [base + "/" + op + "s?page=1…5&per_page=100", base]),
                ],
                branch: s.target.branch,
                sha: s.target.sha,
              }),
            },
          ]);
    const action: AgentAction = {
      ...s.attempt,
      ...round,
      actionId: randomUUID(),
      inputFingerprint: spec.inputFingerprint,
      operation: { id: op, version: 1 },
      parameters: fingerprint(fields),
      grantId: randomUUID(),
      reservationId: randomUUID(),
      retryOf: s.failed ?? null,
    };
    if (c.state === "待授权") h.ledger.wait(c.attemptId, "待启动", this.now());
    const result = h.ledger.preview(
      {
        action,
        live: () => this.material(s, spec, fields),
        priority: "foreground",
        expires: Math.min(c.remaining.deadline, this.now() + 300000),
      },
      this.now(),
    );
    const receiver = model
      ? s.draft.offline
        ? "本机规则"
        : modelDestination(s.role.choice!.host) +
          (s.role.choice!.protocol === "chat" ? "/chat/completions" : "") +
          " · " +
          s.role.choice!.model +
          " · " +
          spec.model.account.slice(0, 10)
      : tool
        ? tool.label + " · " + tool.name + " · 只读单次调用"
        : x?.kind === "local"
          ? "本地项目 · " + repository(this.db, x.repo).name
          : s.target.host +
            ("identity" in s.draft.target ? "/api/v4" : "") +
            " · " +
            s.target.account;
    const view = {
      receiver,
      fields: result.payload.fields,
      preview: result.preview,
      expires: result.expires,
      context: prompt?.context,
    };
    this.pending.set(s.id, { action, view, prompt, exclude, omit });
    return view;
  }
  /** 确认一个动作后只派发一次，迟到的旧窗口不能覆盖当前尝试。 */
  private async decide(s: Session, preview: string, approve: boolean) {
    const p = this.pending.get(s.id);
    if (!p || s.status !== "待授权" || p.view.preview !== preview)
      throw new Problem("请重新预览");
    const h = this.db.agentHistory,
      id = p.action.actionId;
    this.pending.delete(s.id);
    h.ledger.decide(
      id,
      {
        ...s.attempt,
        op: "decision",
        actionId: id,
        expectedRevision: 1,
        preview,
        approve,
        requestId: randomUUID(),
      },
      this.now(),
    );
    if (!approve) {
      s.notes.push("本人拒绝 " + s.next);
      this.update(s, "已暂停", "已拒绝本次操作，保留本机证据");
      return;
    }
    s.active = id;
    s.status = "执行中";
    s.reason = "已授权，等待回执";
    this.persist(s);
    try {
      await this.queue.submit(id, (payload, signal) =>
        this.execute(structuredClone(s), p, payload, signal),
      );
    } catch {
      // 由账本区分未发出与可能已发出，不能用异常直接判为请求失败。
    } finally {
      this.streams.delete(s.id);
      if (!this.stopped) this.reconcile(this.get(s.id));
    }
  }
  /** 经验证的业务结果与动作结算一起保存；未知结果保留占额和动作编号。 */
  private reconcile(s: Session) {
    if (!s.attempt) return;
    const c = this.db.agentHistory.read(s.attempt.attemptId).checkpoint;
    if (s.active) {
      if (c.state === "结果待核实") {
        if (s.status === "结果待核实") return;
        this.update(s, "结果待核实", "请求结果未知，需人工核实，禁止重放");
        return;
      }
      delete s.active;
      this.update(
        s,
        c.state === "已取消" ? "已取消" : "已暂停",
        "请求未采纳，请核对身份及执行记录",
      );
    } else this.sync(s, c.state === "执行中");
  }
  /** 只经工作区的已绑定只读连接取证，固定样本不需要任何连接。 */
  private async read(s: Session, field: ReviewField, signal: AbortSignal) {
    const t = s.draft.target;
    const extra = s.draft.extra;
    if (field === "local" && extra?.kind === "local")
      return localLines(this.db, extra, s.target.sha);
    if (field === "external" && extra?.kind === "external")
      return externalRead(this.db, extra, s.target.sha, signal, () =>
        this.live(s),
      );
    if ("sample" in t) return sampleProof(t.sample, field);
    const row = this.db.checklist().find((x) => x.identity === t.identity)!;
    const auth = this.db.conn(this.db.task(row.task).conn).authId;
    return this.workspace.read(
      auth,
      0,
      (r) => reviewEvidence(r, s.target, field, extra),
      signal,
    );
  }
  /** 仅在批准的投影内解析下一动作，固定工具和真实模型走同一验证分支。 */
  private async execute(
    s: Session,
    p: Pending,
    payload: AgentPayload,
    signal: AbortSignal,
  ): Promise<Outcome> {
    const a = s.attempt!,
      { actionId, roundId, stepId, planRevision } = p.action;
    const started = this.now(),
      next = s.next;
    let usage: AgentReceipt["usage"] = null,
      proof: ReviewProof | undefined,
      failed = false;
    const ref = "ref." + actionId;
    s.status = "待授权";
    s.trace.push(next);
    if (p.prompt) {
      const prompt = p.prompt;
      s.contexts.push(prompt.context);
      const actual =
        s.selection?.loaded.filter((item) =>
          prompt.context.included.includes(
            item.required ? "requiredSkills" : "optionalSkills",
          ),
        ) ?? [];
      if (actual.length)
        (s.skillActions ??= []).push({
          actionId,
          skills: actual.map(skillKey),
        });
      s.excluded = p.exclude;
      s.withheld = p.omit;
      const { spec } = this.db.agentHistory.read(a.attemptId);
      let raw: string;
      if (s.draft.offline) raw = localSuggestion(s, prompt);
      else {
        const [rules, ...data] = payload.fields;
        const result = await this.chat.review(
          s.role.choice!,
          s.binding!,
          spec.model.account,
          rules.value,
          data.map((f) => f.name + "=" + f.value).join("\n"),
          AbortSignal.any([signal, AbortSignal.timeout(120000)]),
          (n) => this.streams.set(s.id, n),
          () => {
            this.live(s);
            // 派发前只记动作及技能版本。回执被撤权丢弃时仍能核对可能已交出的内容。
            if (actual.length) {
              const prior =
                this.db.record<NonNullable<Session["skillActions"]>>(
                  "capDispatch",
                  s.id,
                ) ?? [];
              this.db.putRecord("capDispatch", s.id, [
                ...prior,
                { actionId, skills: actual.map(skillKey) },
              ]);
            }
          },undefined,
          {purpose:"评审",attempt:a.attemptId,action:actionId,project:spec.project},
        );
        raw = result.content;
        usage = result.usage;
      }
      signal.throwIfAborted();
      try {
        const proposal = parseReview(raw, prompt);
        if (proposal.action === "ask") {
          s.status = "待输入";
          s.reason = redact(proposal.question);
        } else if (proposal.action === "report") {
          const { summary, issues, gaps } = proposal;
          const answer = validateReport(
            { summary, issues, gaps },
            s.proofs,
            p.exclude,
            s.target.sha,
            s.draft.mode === "咨询",
          );
          if (s.draft.mode === "咨询") {
            s.answer = answer;
            s.status = "待复核";
            s.reason = "仅咨询，未执行取证";
          } else {
            s.candidate = answer;
            s.next = "verify";
            s.reason = "交付前复查版本";
          }
        } else {
          s.next = proposal.action;
          s.reason = "需要读取 " + s.next;
        }
        delete s.failed;
      } catch {
        failed = true;
        s.status = s.failed ? "已阻塞" : "待授权";
        s.reason = s.failed
          ? "重复无进展，停止纠正"
          : "动作或引用不合法，只能使用允许的动作和实际片段编号";
        s.failed = actionId;
      }
    } else {
      if (next === "model") throw new Problem("缺少本轮上下文");
      try {
        proof = await this.read(
          s,
          next === "verify" ? "version" : next,
          signal,
        );
      } catch (e) {
        signal.throwIfAborted();
        if (next === "external") throw e;
        // 只读 GET 的失败不会产生远端业务写入。身份或最终版本无法复核时只保留旧证据。
        s.reason =
          e instanceof Problem &&
          /权限|变化|认证|超时|文件|补读|提交|文本|路径/.test(e.message)
            ? e.message
            : "版本无法核实，请重新取证";
      }
      signal.throwIfAborted();
      if (!proof || proof.sha !== s.target.sha) {
        s.status = "已阻塞";
        if (proof) s.reason = "提交漂移，请重新取证";
        failed = true;
        proof = undefined;
        delete s.candidate;
      } else if (next === "verify") {
        s.answer = s.candidate;
        delete s.candidate;
        s.status = "待复核";
        s.reason = "执行完成，等待本人复核";
      } else {
        if (s.draft.extra?.kind === next)
          s.extraReceipt = {
            actionId,
            receiver: p.view.receiver,
            version:
              s.draft.extra.kind === "external" ? s.draft.extra.key : "v1",
            parameters: p.action.parameters,
          };
        s.proofs.push(proof);
        s.next =
          next === "diff" && s.draft.extra ? s.draft.extra.kind : "model";
        s.reason = "请核对下一轮外发范围";
      }
    }
    if (s.status === "待授权") {
      const b = this.db.agentHistory.read(a.attemptId).checkpoint.remaining;
      if (
        b.actions <= 1 ||
        (s.next === "model" ? b.models : b.tools) <=
          ((s.next === "model") === !!p.prompt ? 1 : 0)
      ) {
        s.status = "已阻塞";
        s.reason = "动作预算已耗尽";
      }
    }
    const coverage = failed
      ? "unavailable"
      : s.answer
        ? s.answer.gaps.length
          ? "partial"
          : "complete"
        : (proof?.coverage ?? "complete");
    const ended = this.now();
    const common = {
      ...a,
      actionId,
      project: this.db.agentHistory.read(a.attemptId).spec.project,
      ref,
      version: fingerprint(s.target.sha),
      fingerprint: fingerprint(
        s.answer ?? proof ?? [s.next, s.reason, s.candidate],
      ),
      expires: ended + 3600000,
      fields: [next],
    };
    const receipt: AgentReceipt = {
      ...a,
      roundId,
      stepId,
      planRevision,
      actionId,
      started,
      ended,
      usage,
      status: failed ? "failure" : "success",
      coverage,
      error: failed ? "invalid" : null,
      results: failed ? [] : [ref],
    };
    delete s.active;
    return {
      receipt,
      artifacts: failed
        ? []
        : s.answer
          ? [
              {
                ...common,
                kind: "report",
                issues: s.answer.issues.map((_, i) => "issue" + i),
                gaps: s.answer.gaps.map((_, i) => "gap" + i),
                coverage,
                evidence: this.db.agentHistory.read(a.attemptId).checkpoint
                  .refs,
              },
            ]
          : [
              {
                ...common,
                kind: "evidence",
                source: next,
                collected: ended,
                scope: [s.target.binding],
                coverage,
              },
            ],
      commit: () => this.persist(s),
    };
  }

  /** 恢复只校准账本，不恢复会话权限或自动执行旧动作。 */
  recover() {
    for (const s of this.db.records<Session>("reviewTask"))
      if (s.attempt && !closed.includes(s.status)) this.reconcile(s);
  }
  /** 空闲等待也受截止时间限制；未知动作先保留核实入口。 */
  expire() {
    for (const [id, p] of this.pending)
      if (p.view.expires <= this.now()) this.forget(id);
    for (const [id, deadline] of this.deadlines) {
      if (deadline <= this.now() && !this.busy.has(id)) {
        const s = this.get(id);
        if (
          !s.attempt ||
          closed.includes(s.status) ||
          s.active ||
          s.status === "待复核"
        )
          continue;
        this.forget(s.id);
        this.update(s, "已超期", "已超过任务截止时间");
      }
    }
  }
  /** 关闭后忽略全部迟到回调，授权由调度器统一撤销。 */
  close() {
    this.stopped = true;
    this.pending.clear();
  }
  /** 接管、补充和复核均记录来源，不能以接管替代自动验收。 */
  private async control(
    s: Session,
    m: Extract<ReviewRequest, { op: "reviewControl" }>,
  ) {
    const text = redact(m.text),
      a = s.attempt;
    if (closed.includes(s.status)) throw new Problem("任务已经结束");
    if (m.action === "start") return this.start(s);
    if (m.action === "plan" && s.status === "草稿") {
      this.update(
        s,
        "待确认计划",
        s.draft.mode === "咨询"
          ? "分析提供内容 → 人工复核"
          : "核对版本 → 差异 → " +
              (s.draft.fields.includes("discussion") ? "按需讨论 → " : "") +
              (s.draft.extra ? "单次补读 " + s.draft.extra.kind + " → " : "") +
              "校验引用 → 复查版本 → 本人复核",
      );
      return;
    }
    if (!a) throw new Problem("请先确认任务");
    this.forget(s.id);
    if (s.status === "结果待核实") {
      if (m.action !== "resolve" || !s.active || !text)
        throw new Problem("需要核实依据");
      const ledger = this.db.agentHistory.ledger,
        r = ledger.get(s.active);
      const { roundId, stepId, planRevision } = r.action;
      ledger.settle(
        s.active,
        {
          artifacts: [],
          receipt: {
            ...a,
            roundId,
            stepId,
            planRevision,
            actionId: s.active,
            status: "failure",
            error: "manual",
            results: [],
            coverage: "unavailable",
            started: r.stamp,
            ended: this.now(),
            usage: null,
          },
        },
        this.now(),
        { by: "owner", reference: fingerprint(text) },
      );
      delete s.active;
      s.notes.push("本人核实并放弃采纳 · " + text);
      this.update(s, "已阻塞", "旧结果已人工核实，需重新分配");
      return;
    }
    if (m.action === "cancel") {
      this.queue.cancel(s.id);
      if (!s.active) this.update(s, "已取消", "本人取消");
      return;
    }
    if (s.active) throw new Problem("请等待当前回执或中止");
    if (m.action === "pause" && s.status === "待授权")
      this.update(s, "已暂停", "本人暂停");
    else if (m.action === "resume" && s.status === "已暂停")
      this.update(s, "待授权", "恢复后请重新预览");
    else if (m.action === "takeover" && text) {
      s.notes.push("本人接管 · " + text);
      this.update(s, "已取消", "已交回人工，未验收");
    } else if (m.action === "input" && text && s.status === "待输入") {
      if (s.draft.input.length + text.length >= 8192)
        throw new Problem("补充内容过长");
      s.notes.push("本人补充 · " + text);
      s.draft.input += "\n" + text;
      // 输入改变记忆优先级时不可沿用旧引用编号和已批准的计划。
      try {
        this.knowledge.live(s);
      } catch (e) {
        this.update(
          s,
          "已阻塞",
          e instanceof Problem ? e.message : "引用已变化，请重新分配",
        );
        return;
      }
      this.update(s, "待授权", "输入已更新，重新确认发送范围");
    } else if (
      s.status === "待复核" &&
      s.answer &&
      (m.action === "accept" || m.action === "return") &&
      text
    ) {
      if (m.action === "accept") this.knowledge.live(s);
      s.decision = m.action === "accept" ? "采纳" : "退回";
      s.notes.push("本人" + s.decision + " · " + text);
      this.update(s, "已完成", "本人" + s.decision + "，未操作 MR");
    } else throw new Problem("当前状态不支持该操作或缺少说明");
  }
  /** 查询不改变授权和状态，不为通知跳转隐式发起请求。 */
  private detail(s: Session): ReviewDetail {
    delete s.candidate;
    // 文件在应用外被替换或自动过期时，隐藏失去依据的派生稿。人工退回仍可保留审计。
    if (s.reading && (s.answer || s.status === "待输入")) {
      try {
        this.knowledge.live(s);
      } catch {
        delete s.answer;
        s.reason = "知识或记忆依据已失效，原结果已隐藏，请重新分配";
      }
    }
    const a = s.attempt,
      h = this.db.agentHistory;
    if (!a) return { session: s, events: [] };
    const { checkpoint, plan } = h.read(a.attemptId);
    return {
      session: s,
      unconfirmedSkills: this.db
        .record<NonNullable<Session["skillActions"]>>("capDispatch", s.id)
        ?.filter(
          (x) => !s.skillActions?.some((item) => item.actionId === x.actionId),
        ),
      events: h.events(a.runId, 0),
      checkpoint,
      plan,
      stream: this.streams.get(s.id),
    };
  }
  /** 只收集当前已验证的评审目标，不为设置页额外请求远端。 */
  targets() {
    const targets: ReviewTarget[] = [];
    for (const item of this.db.checklist())
      if (!item.s)
        try {
          targets.push(target(this.db, item));
        } catch {
          continue;
        }
    return targets;
  }
  /** 设置和评审入口复用同一清单和授权绑定。 */
  settings(m:Exclude<ReviewEffect,{op:"codeNavigation"}>,confirmed:boolean){
    return reviewSettings(this.db, this.host, this.workspace, ()=>this.targets(),m,confirmed);
  }
  /** 协议入口只开放草稿、明确审批、有限控制及本地查询。 */
  async handle(m: ReviewRequest) {
    switch (m.op) {
      case "reviewList": {
        const targets = this.targets();
        return {
          roles: this.roles(),
          choices: this.choices(),
          discussions:this.choices(true),
          targets,
          tasks: this.db
            .records<Session>("reviewTask")
            .map(({ id, status, next, reason, revision, draft, target }) => ({
              id,
              status,
              next,
              reason,
              revision,
              goal: draft.goal,
              source: draft.source,
              repo: target.repo,
            })),
        };
      }
      case "reviewRole":
      case "reviewImport":
        return this.saveRole(m);
      case "reviewDraft":
        return this.draft(m.id, m.data, m.files);
      case "reviewRead":
        return this.detail(this.get(m.id));
    }
    const s = this.get(m.id, m.revision);
    if (
      this.demandAllowed?.(s.id) === false &&
      !(m.op === "reviewControl" && ["resolve", "cancel"].includes(m.action))
    )
      throw new Problem("正式任务已冻结");
    if (m.op === "reviewControl" && m.action === "cancel" && s.active) {
      await this.control(s, m);
      return s.id;
    }
    if (this.busy.has(s.id)) throw new Problem("任务正在处理");
    this.busy.add(s.id);
    try {
      if (m.op === "reviewPreview") {
        if (
          s.next === "external" &&
          s.draft.extra?.kind === "external" &&
          s.status === "待授权"
        ) {
          this.live(s);
          await refreshTool(this.db, s.draft.extra);
          this.get(s.id, s.revision);
        }
        return this.preview(
          s,
          m.exclude,
          m.omit ?? (s.next === "model" ? s.withheld : []),
        );
      }
      if (m.op === "reviewDecision") await this.decide(s, m.preview, m.approve);
      else await this.control(s, m);
      return s.id;
    } finally {
      this.busy.delete(s.id);
    }
  }
}
