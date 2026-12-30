import { createHash, randomUUID } from "node:crypto";
import {
  Problem,
  publicChatReply,
  personalText,
  mentionTag,
  sameDestination,
  requiresHandoff,
  modelDestination,
  modelRoute,
  redact,
  attachmentIssue,
  materialTokens,
  snapshotSize,
  incompatibleHistory,
  type ChatFile,
  type ChatMaterials,
  type ChatRequest,
  type ChatTurn,
  type MaterialRow,
  type LocalTemplate,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import type { Store, StoredProvider } from "../store";
import { personalContext } from "../settings/host-profile";
import { CodexAttachments } from "../codex/codex-attachments";
import type { CodexAccounts } from "../codex/codex-accounts";
import type { Grant } from "../development/project-access";
import { chatProjectScope, type ChatMentions } from "./chat-mentions";

type Request = Extract<ChatRequest, { op: "chatMaterials" }>;
type Draft = Pick<
  ChatTurn,
  "status" | "choice" | "input" | "snapshot" | "operations"
>;
type Proof = { digest: string; account?: string };
const invalid = "发送清单已变化或失效，请重新核对本轮材料";
/** 首次发送和重建历史共用脱敏名称，避免会话标题泄漏未选中的首问。 */
export function outboundFiles(files: ChatTurn["input"]["files"]) {
  return files.map((file) =>
    file.mention?.source.kind === "对话"
      ? { ...file, name: mentionTag(file) || "@对话片段" }
      : file.slot
        ? {
            ...file,
            name:
              mentionTag(file) +
              " " +
              (file.mention ? file.name.replace(/^@[^ ]+ · /, "") : file.name),
          }
        : file,
  );
}

/** 历史仅重放普通附件。已进入同一原生线程的引用另行按绑定与版本复核。 */
export function replayInput(input: ChatTurn["input"]) {
  const files = input.files.filter((f) => !f.mention && !f.slot);
  return {
    ...input,
    files,
    text: !files.length && !input.text.trim() ? "（引用未重发）" : input.text,
  };
}

/** 与真正提交共用偏好选择、去重和优先级，预览绝不执行记忆写回。 */
export function outgoingContext(
  db: Store,
  accounts: CodexAccounts,
  id: string | undefined,
  t: Draft,
  projectId?: string | null,
  interactive = true,
) {
  const enabled = interactive && !t.input.skipPreference;
  const project = projectId
    ? db.record<LocalTemplate>("template:personal", projectId)
    : undefined;
  const template =
    project ?? db.record<LocalTemplate>("template:personal", "default");
  const profile = enabled
    ? personalContext(db, accounts, id, t, projectId)
    : undefined;
  const manual =
    template?.value.kind === "personal" ? personalText(template.value) : "";
  const automatic =
    enabled && template?.value.kind === "personal" && template.value.automatic;
  const preference = [profile?.text, automatic ? manual : ""]
    .filter(Boolean)
    .join("\n");
  const inserted = !!preference && !t.input.text.includes(preference);
  const text = inserted
    ? "我的回答偏好（本次明确要求优先）\n" +
      preference +
      "\n\n本次提问\n" +
      t.input.text
    : t.input.text;
  const revision = fingerprint([
    enabled,
    projectId ?? null,
    template?.revision,
    profile?.revision,
    profile?.recipient,
    preference,
  ]);
  return {
    text,
    profile,
    template,
    manual,
    automatic,
    project: !!project,
    inserted,
    revision,
  };
}

/** 只展示短摘录，全文和任何附件字节均由原发送通道处理。 */
function excerpt(value: string) {
  return (
    redact(value.slice(0, 300)).slice(0, 180) + (value.length > 180 ? "…" : "")
  );
}

/** 内容版本只用于本机比对，不把材料原文拼成一个大型 JSON。 */
function fileVersion(file: ChatFile) {
  return fingerprint([
    file.name,
    file.type,
    file.mention,
    file.folderId,
    file.slot,
    file.chip,
    file.sourceSegment,
    createHash("sha256").update(file.data, "utf16le").digest("hex"),
  ]);
}

/** 本机阅读凭据只存摘要，按实际账户、输入、历史和授权段复核；它不能授权任何操作。 */
export class ChatMaterialChecks {
  // 一次性核对标识只在本进程存活，老窗口或重启后必须重新打开清单。
  private tickets = new Map<string, Proof>();

  /** 使用与聊天相同的存储、账号及知识校验入口。 */
  constructor(
    private db: Store,
    private accounts: CodexAccounts,
    private mentions: ChatMentions,
    private now: () => number,
  ) {}

  /** 收集实际会发送的材料。当前临时授权只能由调用方在 ProjectAccess 中取得。 */
  private collect(
    m: Request,
    p: StoredProvider,
    grant: Grant | undefined,
    all: ChatTurn[],
  ) {
    const { choice, input, id } = m;
    const local = choice.protocol === "codex";
    const thread = id ? this.db.chatThread(id) : undefined;
    const projectId = thread ? (thread.projectId ?? undefined) : m.projectId;
    if (thread?.archived || (m.projectId && m.projectId !== projectId))
      throw new Problem("会话或归属已变化，请重新选择");
    const project = projectId
      ? this.db.chatProjects().find((row) => row.id === projectId)
      : undefined;
    if (projectId && (!project || p.allowProjects === false))
      throw new Problem("项目或供应商的项目权限已变化");
    const segment = grant?.view.segment ?? thread?.segment;
    const history = all.filter((t) => t.segment === segment);
    const auth = p.codexAuthId
      ? this.accounts.resolve(p.codexAuthId)
      : undefined;
    const name = p.codexAuthId
      ? this.db.codexAccounts().find((a) => a.id === p.codexAuthId)?.name
      : undefined;
    const context = outgoingContext(
      this.db,
      this.accounts,
      id,
      { input, choice, status: "生成中", snapshot: grant?.view },
      projectId,
    );
    const rows: MaterialRow[] = [];
    const issues: string[] = [];
    const priorComplete = history.findLast((t) => t.status === "已完成");
    if (priorComplete && requiresHandoff(priorComplete.choice, choice))
      throw new Problem("切换接收方请使用文字交接");
    const data: ChatMaterials = {
      recipient: [
        p.name,
        modelDestination(p.host),
        name ?? (local ? "本机当前登录" : choice.protocol),
        choice.model,
      ].join(" · "),
      project: project?.name,
      budget: {
        textTokens: materialTokens(context.text),
        count: input.files.length,
        snapshot: input.files.reduce((n, f) => n + snapshotSize(f), 0),
        encoded: local
          ? undefined
          : input.files.reduce((n, f) => n + f.data.length, 0),
      },
      mode: choice.mode === "plan" ? "计划" : "对话",
      rows,
      issues,
    };
    const issue =
      attachmentIssue(input.files, local) ||
      (!local && incompatibleHistory(history));
    if (issue) issues.push(issue);
    if (thread?.snapshot && !grant)
      issues.push("原项目权限已失效，请重新授权或明确切回普通对话");
    if (m.verify && grant?.view.development?.kind !== "edit")
      issues.push("当前没有副本开发授权");
    if (
      input.files.some(
        (f) =>
          f.sourceSegment &&
          (!grant?.view.direct ||
            f.sourceSegment !== segment ||
            f.folderId !== grant.view.folderId),
      )
    )
      issues.push("源码片段授权已变化，请重新选择");
    if (input.text)
      rows.push({
        title: "本轮提问",
        scope: "当前草稿",
        state: "新增发送",
        version: fingerprint(input.text).slice(0, 10),
        reason: "用户输入",
        bytes: Buffer.byteLength(input.text),
        excerpt: excerpt(input.text),
      });
    if (context.template) {
      const included = context.automatic && context.inserted;
      rows.push({
        title: "回答偏好",
        scope: context.project ? "项目" : "个人",
        version: context.template.revision.slice(0, 10),
        state: included ? "新增发送" : "不发送",
        bytes: Buffer.byteLength(context.manual),
        reason: input.skipPreference
          ? "本轮跳过偏好"
          : !context.automatic
            ? "未启用自动加入"
            : !included
              ? "提问已含相同偏好"
              : "自动加入本次提问",
        excerpt: included ? excerpt(context.manual) : undefined,
      });
    }
    for (const part of context.profile?.parts ?? []) {
      rows.push({
        title: part.name,
        scope: "当前登录",
        version: context.profile!.revision!.slice(0, 10),
        bytes: Buffer.byteLength(part.text),
        state: context.inserted ? "新增发送" : "不发送",
        reason: context.inserted ? "已启用的个性化设置" : "提问已含相同偏好",
        excerpt: excerpt(part.text),
      });
    }
    if (grant) {
      const g = grant.view;
      rows.push({
        title: g.name,
        scope: "项目",
        state: "按需读取",
        version: g.version.slice(0, 8),
        reason: m.verify
          ? "临时验证副本"
          : g.direct
            ? "直接开发，按当前审批策略访问工作区"
            : g.development?.kind === "edit"
              ? "独立开发副本"
              : "只读授权，模型按需查看",
      });
    }
    const latest =
      local && id ? this.db.latestNativeBinding(id, segment) : undefined;
    const prior = latest?.binding.pending?.choice ?? latest?.choice;
    const possible =
      latest &&
      prior &&
      sameDestination(prior, choice) &&
      !latest.binding.temporary &&
      auth?.homeKey &&
      (!latest.binding.homeKey || latest.binding.homeKey === auth.homeKey) &&
      latest.binding.projectKey === grant?.snapshot.key
        ? latest
        : undefined;
    const through = possible?.binding.pending?.through ?? possible?.turn;
    const end = through ? history.findIndex((t) => t.id === through) : -1;
    const measured = history.findLast((t) => t.status === "已完成");
    if (
      measured &&
      sameDestination(measured.choice, choice) &&
      measured.choice.model === choice.model
    ) {
      data.budget.window = measured.stats?.contextWindow;
      if (end >= 0 && measured.id === through)
        data.budget.prior = measured.stats?.contextTokens;
    }
    const retained = new Set(possible?.binding.references);
    const attachments = local ? new CodexAttachments() : undefined;
    const historyProof: string[] = [];
    let skipped = all.length - history.length;
    let pastRefs = 0;
    let historicFiles = 0;

    const historical: MaterialRow[] = [];
    const held: ChatFile[] = [];
    for (const [index, t] of history.entries()) {
      if (t.status !== "已完成") {
        skipped++;
        continue;
      }
      const known = index <= end;
      const replay = replayInput(t.input);
      const answer =
        publicChatReply(t) || (t.generatedImages?.length ? "[已生成图片]" : "");
      const borrowed = known && retained.has(t.id);
      const files = borrowed ? t.input.files : replay.files;
      const refs = t.input.files.filter((f) => f.mention || f.slot);
      if (borrowed) {
        if (!refs.length) issues.push("原线程的引用已清理，请新建对话");
        held.push(...refs);
      } else pastRefs += refs.length;
      let bytes = Buffer.byteLength(replay.text) + Buffer.byteLength(answer);
      if (!known)
        data.budget.textTokens +=
          materialTokens(replay.text) + materialTokens(answer);
      let deferred = 0;
      const versions = files.map((f) => {
        historicFiles++;
        const reference = attachments?.reference(f);
        if (reference) deferred++;
        if (!known)
          data.budget.textTokens += materialTokens(
            reference ?? (f.type === "text" ? f.data : ""),
          );
        bytes += Buffer.byteLength(reference ?? f.data);
        return fileVersion(f);
      });
      const version = fingerprint([
        t.id,
        t.choice,
        fingerprint(replay.text),
        fingerprint(answer),
        versions,
        known,
      ]);
      historyProof.push(version);
      historical.push({
        scope: "当前权限段",
        title: "历史问答 · 第 " + (index + 1) + " 轮",
        version: version.slice(0, 10),
        bytes,
        state: known ? "线程可能已有" : "新增发送",
        reason:
          (known ? "原生检查点范围，能否续接以握手为准" : "已完成的可见问答") +
          (files.length ? " · " + files.length + " 个附件或副本" : "") +
          (deferred ? "，其中 " + deferred + " 个按需读取" : "") +
          (borrowed ? " · 复核原有引用，不向新线程重发" : ""),
      });
    }
    if (held.length)
      try {
        this.mentions.check(projectId, held, p.allowProjects);
      } catch {
        issues.push("原线程的引用已失效，请新建对话");
      }
    if (
      possible &&
      possible.binding.files !== historicFiles &&
      end === history.length - 1
    )
      issues.push("原线程的附件已变化，请新建对话");
    if (local)
      rows.push({
        title: "原生线程与工具",
        scope: "当前登录",
        state: "待核实",
        version: through?.slice(0, 8) ?? "未知",
        reason:
          "服务端已有内容和实际工具结果未知。仅在相同身份、权限和检查点核验通过后续接，其他情况依运行时重建公开问答或停止。",
      });
    if (
      local &&
      !possible &&
      !input.files.some((f) => f.type.startsWith("image/"))
    ) {
      for (let i = history.length - 1; i >= 0; i--) {
        const t = history[i];
        if (t.status !== "已完成") continue;
        if (!sameDestination(t.choice, choice)) break;
        if (t.generatedImages?.length) {
          const version = fingerprint(
            t.generatedImages.map((image) => fingerprint(image)),
          );
          historyProof.push(version);
          rows.push({
            title: "上次生成图 · " + t.generatedImages.length + " 张",
            scope: "当前权限段",
            state: "待核实",
            version: version.slice(0, 10),
            bytes: t.generatedImages.reduce(
              (n, v) => n + Buffer.byteLength(v),
              0,
            ),
            reason: "只在新建原生线程且生图能力生效时，作为参考图附带",
          });
          break;
        }
        if (t.input.files.some((f) => f.type.startsWith("image/"))) break;
      }
    }
    // 未主动选用的记忆只读当前作用域元数据，不打开关联文件，也不从别的项目取同名条目。
    const scopes = [
      "user",
      ...(projectId ? [chatProjectScope(projectId)!] : []),
    ];
    const memories = scopes.flatMap((scope) => this.db.memories(scope));
    const mentioned = new Set<string>();
    const files = outboundFiles(input.files);
    const versions = files.map((f, index) => {
      const original = input.files[index];
      const source = f.mention?.source;
      const memory =
        source?.kind === "记忆"
          ? memories.find((v) => v.id === source.id)
          : undefined;
      if (memory) mentioned.add(memory.id);
      let error = "";
      try {
        this.mentions.check(projectId, [original], p.allowProjects);
      } catch (e) {
        error =
          memory?.expires != null && memory.expires <= this.now()
            ? "记忆已过期，请移除或重新选择"
            : e instanceof Problem
              ? e.message
              : "引用校验失败，请重新选择";
        issues.push(error);
      }
      const version = fileVersion(original);
      const reference = attachments?.reference(f);
      if (!error)
        data.budget.textTokens += materialTokens(
          reference ?? (f.type === "text" ? f.data : ""),
        );
      const portion = f.mention
        ? " · 选中第 " + (f.mention.start + 1) + "–" + f.mention.end + " 个字符"
        : "";
      rows.push({
        title: redact(f.name),
        file: index,
        scope: memory
          ? memory.scope === "user"
            ? "个人记忆"
            : "项目记忆"
          : f.folderId
            ? "项目文件"
            : (source?.kind ?? (f.slot ? "手选引用" : "本轮附件")),
        version: memory
          ? "v" + memory.revision
          : (f.mention?.version ?? version).slice(0, 10),
        bytes: Buffer.byteLength(f.data),
        state: error ? "不发送" : reference ? "按需读取" : "新增发送",
        reason:
          error ||
          (reference
            ? "先提供附件编号，本轮可按需分段读取"
            : f.mention || f.slot
              ? "手动选取的副本" + portion
              : "用户添加的完整附件"),
        excerpt: !error && f.type === "text" ? excerpt(f.data) : undefined,
        ...(memory && { validUntil: memory.expires }),
      });
      return version;
    });
    for (const skill of input.skills ?? [])
      rows.push({
        title: redact(skill.name),
        version: skill.key.slice(0, 10),
        scope: "本机技能",
        state: "待核实",
        reason: "发送时按当前策略重读选定技能说明，正文大小待核实",
      });
    if (input.tool)
      rows.push({
        title: redact(input.tool.label + " · " + input.tool.name),
        version: input.tool.key.slice(0, 10),
        scope: "指定工具",
        state: "待核实",
        reason: "发送前核对工具签名和说明，实际调用按原有策略审批",
      });
    if (!local && (input.skills?.length || input.tool || input.codexMode))
      issues.push("当前接口无法接收本机技能、协作模式或工具");
    const prefs = this.db.settings();
    if (
      ((input.skills?.length || input.tool) &&
        prefs.appliedPreferences?.plugins === false) ||
      (input.tool && prefs.codexItems?.[input.tool.source] !== "on")
    )
      issues.push("工具或技能授权已停用，请重新核对");
    // 长会话合并更早的同类行，返回大小不随历史正文线性增长。
    const old = historical.slice(0, -32);
    for (const state of ["新增发送", "线程可能已有"] as const) {
      const earlier = old.filter((r) => r.state === state);
      if (earlier.length)
        rows.push({
          title: "更早的 " + earlier.length + " 轮已完成问答",
          scope: "当前权限段",
          state,
          version: fingerprint(earlier.map((r) => r.version)).slice(0, 10),
          bytes: earlier.reduce((n, r) => n + (r.bytes ?? 0), 0),
          reason: "合并展示，未删减发送内容",
        });
    }
    rows.push(...historical.slice(-32));
    if (pastRefs)
      rows.push({
        title: "历史手选引用 · " + pastRefs + " 项",
        scope: "历史",
        version: "原轮次",
        state: "不发送",
        reason: "引用只在原轮使用，不向新接收方重放",
      });
    if (skipped)
      rows.push({
        title: "未完成或其他权限段 · " + skipped + " 轮",
        scope: "历史",
        version: "原轮次",
        state: "不发送",
        reason: "仅重建当前权限段已完成的公开问答",
      });
    for (const scope of scopes) {
      const rest = memories.filter(
        (v) => v.scope === scope && !mentioned.has(v.id),
      );
      const group = scope === "user" ? "个人" : "项目";
      for (const expired of [true, false]) {
        const items = rest.filter(
          (v) =>
            (v.state === "已过期" ||
              (v.expires !== null && v.expires <= this.now())) === expired,
        );
        if (!items.length) continue;
        rows.push({
          title: group + "记忆 · " + items.length + " 项",
          scope: group,
          version: fingerprint(items.map((v) => [v.id, v.revision])).slice(
            0,
            10,
          ),
          state: "不发送",
          reason: expired ? "已过期" : "未手选，普通对话不会自动加入知识库记忆",
          bytes: items.reduce((n, v) => n + Buffer.byteLength(v.text), 0),
        });
      }
    }
    const digest = fingerprint([
      id,
      projectId,
      segment,
      grant?.view.version,
      m.verify === true,
      choice,
      modelRoute(p, choice.model),
      this.accounts.reviewRoute(p, choice.model),
      p.name,
      p.cipher,
      p.allowProjects,
      auth?.identityKey,
      auth?.homeKey,
      name,
      { ...input, files: versions },
      context.revision,
      historyProof,
      latest,
      prefs.appliedPreferences,
      prefs.codexItems,
      issues,
    ]);
    return { data, digest, revision: context.revision };
  }

  /** 只返回一次性标识。无效的手选项要先由用户修改，不允许静默丢弃。 */
  preview(m: Request, p: StoredProvider, grant?: Grant, account?: string) {
    const { data, digest } = this.collect(
      m,
      p,
      grant,
      m.id ? this.db.chatTurns(m.id) : [],
    );
    if (!data.issues.length) {
      data.stamp = randomUUID();
      this.tickets.set(data.stamp, { digest, account });
      if (this.tickets.size > 32)
        this.tickets.delete(this.tickets.keys().next().value!);
    }
    return data;
  }

  /** 同步复核后才能创建轮次。等候解密与原生握手期间还须复核个人偏好和引用。 */
  consume(
    stamp: string,
    m: Request,
    p: StoredProvider,
    grant: Grant | undefined,
    all: ChatTurn[],
  ) {
    const proof = this.tickets.get(stamp);
    this.tickets.delete(stamp);
    if (!proof) throw new Problem(invalid);
    const { digest, revision } = this.collect(m, p, grant, all);
    if (proof.digest !== digest) throw new Problem(invalid);
    return { account: proof.account, revision };
  }
}
