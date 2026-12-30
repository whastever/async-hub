import { randomUUID } from "node:crypto";
import {
  Problem,
  publicChatReply,
  mentionTag,
  modelDestination,
  modelRoute,
  materialTokens,
  sameDestination,
  redact,
  type HandoffCandidate,
  type HandoffList,
  type HandoffReview,
  type ChatChoice,
  type ChatRequest,
  type ChatThread,
  type ChatTurn,
} from "@orbit/protocol";
import type { Store, StoredProvider } from "../store";
import type { CodexAccounts } from "../codex/codex-accounts";
import { reviewAccount } from "../codex/codex";
import type { ProjectAccess, Grant } from "../development/project-access";
import { fingerprint } from "../agent/agent-access";

export type HandoffDemand = {
  canvas: string;
  revision: number;
  items: { id: string; kind: "已确认决定" | "未决项"; text: string }[];
};
export type HandoffDemands = (id: string, turns: string[]) => HandoffDemand[];
export type HandoffCommand = Extract<
  ChatRequest,
  {
    op:
      | "chatHandoffList"
      | "chatHandoffCheck"
      | "chatHandoffSend"
      | "chatHandoffCancel";
  }
>;
type Source = Extract<HandoffCommand, { op: "chatHandoffList" }>;
type Selection = Extract<
  HandoffCommand,
  { op: "chatHandoffCheck" | "chatHandoffSend" }
>;
type Candidate = HandoffCandidate & { text: string };
type Ticket = {
  query: Source;
  digest: string;
  login: string;
  account?: string;
  approval?: { id: string; proof: string };
};
export type ApprovedHandoff = {
  id: string;
  choice: ChatChoice;
  body: string;
  count: number;
  grant?: Grant;
  account?: string;
  check: () => void;
};
const stale = "交接来源、授权或接收方已变化，请重新核对";

/** 可见文字仍可能包含本地路径、内嵌位图或用户粘贴的凭据，先脱敏，再供本人检查。 */
function transferable(value: string) {
  return redact(value)
    .replace(/data:[\w.+/-]+;base64,[A-Za-z0-9+/=]+/gi, "[已排除内嵌数据]")
    .replace(
      /(?:file:\/\/\/|\/(?:Users|home|private|var|Volumes)\/|[A-Za-z]:[\\/])[^\s"'<>]+/gi,
      "[本机路径]",
    );
}

/** 按连续完成轮次生成纯文字选项。任何受限材料都不能通过附带的助手回答绕过。 */
function extract(
  history: ChatTurn[],
  thread: ChatThread,
  privateChannel: boolean,
  demands: HandoffDemands,
  p: StoredProvider,
) {
  const items: Candidate[] = [];
  const omissions: string[] = [];
  const eligible: string[] = [];
  /** 选项摘要只用于选择；核对正文和派发均从同一条原始记录重新投影。 */
  function add(
    kind: Candidate["kind"],
    from: string,
    source: string,
    value: string,
  ) {
    const text = transferable(value);
    if (!text.trim()) return;
    items.push({
      key: fingerprint([source, kind, text]),
      kind,
      from,
      text,
      chars: text.length,
      excerpt: text.slice(0, 160) + (text.length > 160 ? "…" : ""),
    });
  }
  if (privateChannel) {
    omissions.push("已排除私聊来源的整个分段及相关需求。");
    return { items, omissions, boards: [] };
  }
  let skipped = 0,
    hidden = 0;
  for (const [i, t] of history.entries()) {
    if (t.status !== "已完成") {
      skipped++;
      continue;
    }
    const from = "第 " + (i + 1) + " 轮";
    let text = t.input.text;
    for (const file of t.input.files)
      if (file.slot && !file.chip) text = text.replaceAll(mentionTag(file), "");
    // 旧工具输入可能在正文中包含参数，项目执行和附件依赖的回复不进入候选。
    if (t.input.tool || t.input.skills?.length) {
      hidden++;
      continue;
    }
    add("提问", from, t.id, text);
    if (
      t.input.files.length ||
      t.snapshot ||
      // 过程列表只是有界窗口，不能因淘汰或旧版缺少分类就把依赖工具的回复视为纯文本。
      t.stats?.toolCalls ||
      t.omittedActivity?.running || t.omittedActivity?.done || t.omittedActivity?.failed ||
      (t.activity?.length && !t.activityEntries) ||
      t.activityEntries?.some(entry=>entry.kind==="operation") ||
      Object.keys(t.operations ?? {}).length ||
      t.nativeDecisions?.length ||
      t.generatedImages?.length ||
      t.activityImages?.length
    ) {
      hidden++;
      continue;
    }
    eligible.push(t.id);
    add(
      t.awaitingReply?.length ? "未决项" : "回复",
      from,
      t.id,
      publicChatReply(t),
    );
  }
  if (skipped) omissions.push("未完成或失败 " + skipped + " 轮。");
  if (hidden)
    omissions.push(
      "含附件、项目、审批或工具的 " + hidden + " 轮未提供相关回复。",
    );
  const boards = p.allowProjects === false ? [] : demands(thread.id, eligible);
  for (const b of boards)
    for (const item of b.items)
      add(
        item.kind,
        "需求 " + b.canvas.slice(0, 8) + " · v" + b.revision,
        b.canvas + ":" + item.id,
        item.text,
      );
  return { items, omissions, boards };
}

/** 两次核查使用本机短期票据，只记稳定摘要与选择目标，不缓存任何对话或密钥明文。 */
export class ChatHandoffs {
  private tickets = new Map<string, Ticket>();
  /** 复用引擎拥有的权限、模型和会话互斥检查。 */
  constructor(
    private db: Store,
    private accounts: CodexAccounts,
    private access: ProjectAccess,
    private target: (choice: ChatChoice) => StoredProvider,
    private available: (id: string) => void,
  ) {}

  /** 只读检查原登录与目标登录。改绑供应商时仍须校验旧分段绑定的独立目录。 */
  private async identities(source: ChatChoice, target: ChatChoice) {
    const proofs = new Map<string, string>();
    for (const choice of [source, target]) {
      if (choice.protocol !== "codex") continue;
      if (this.db.development && !choice.codexAuthId)
        throw new Problem("隔离开发版仅能核对独立登录");
      const key = choice.codexAuthId ?? "local";
      if (proofs.has(key)) continue;
      const provider = this.db
        .chatProviders()
        .find((p) => p.id === choice.providerId);
      const raw = await this.accounts.useModel(
        { ...provider, codexAuthId: choice.codexAuthId },
        choice.model,
        () => reviewAccount(AbortSignal.timeout(15000)),
      );
      proofs.set(key, raw);
    }
    const dest =
      target.protocol === "codex"
        ? proofs.get(target.codexAuthId ?? "local")
        : undefined;
    return {
      login: fingerprint([...proofs]),
      account: dest ? fingerprint(dest) : undefined,
      source:
        source.protocol === "codex"
          ? proofs.get(source.codexAuthId ?? "local")
          : undefined,
    };
  }

  /** 登录握手前后均重新解析权限。普通历史、在用目录、工作树与失效段彼此隔离。 */
  private scope(q: Source) {
    this.available(q.id);
    const thread = this.db.chatThread(q.id);
    if (thread.archived) throw new Problem("请先恢复归档对话");
    const provider = this.target(q.choice);
    const project = thread.projectId
      ? this.db.chatProjects().find((p) => p.id === thread.projectId)
      : undefined;
    if (thread.projectId && (!project || provider.allowProjects === false))
      throw new Problem("当前接收方未获准使用项目资料");
    const grant = project
      ? this.access.get({ id: q.id, projectId: project.id })
      : undefined;
    if (!!q.version !== !!grant || !!thread.snapshot !== !!grant)
      throw new Problem("原项目授权已失效，请重新核对");
    if (grant && project)
      this.access.require({
        id: q.id,
        projectId: project.id,
        version: q.version!,
        choice: grant.choice,
      });
    const history = this.db
      .chatTurns(thread.id)
      .filter((t) => t.segment === thread.segment);
    if (!history.length) throw new Problem("当前权限段没有可交接的轮次");
    if (history.some((t) => !!t.snapshot !== !!grant))
      throw new Problem("原权限段不一致，请新建对话");
    const prior =
      history.findLast((t) => t.status === "已完成") ?? history.at(-1)!;
    const binding = this.db.latestNativeBinding(thread.id, thread.segment);
    const sender = grant?.choice ?? prior.choice;
    if (
      binding &&
      binding.choice.protocol === "codex" &&
      sender.protocol === "codex" &&
      !sameDestination(sender, binding.choice)
    )
      throw new Problem("旧线程的原生登录归属不一致，请先核对来源");
    return {
      thread,
      provider,
      history,
      grant,
      binding,
      sender,
      prior,
      project,
    };
  }

  /** 只保存可影响发送的来源；追问预测、滚动位置等异步补写不改变用户选择。 */
  private capture(q: Source, demands: HandoffDemands) {
    const {
      thread,
      provider,
      history,
      grant,
      binding,
      sender,
      prior,
      project,
    } = this.scope(q);
    const privateChannel =
      history.some((t) => t.privateChannel) ||
      /^(?:分支 · )*Telegram · /.test(thread.title) ||
      this.db
        .telegramBots()
        .some((b) => this.db.telegramChat(b.id)?.thread === q.id);
    const { items, boards, omissions } = extract(
      history,
      thread,
      privateChannel,
      demands,
      provider,
    );
    /** 接收方展示仅含已配置名称和用户可核对的线路，不返回目录或登录原始信息。 */
    const label = (c: ChatChoice, name: string) => {
      const account = c.codexAuthId
        ? this.db.codexAccounts().find((a) => a.id === c.codexAuthId)?.name
        : c.protocol === "codex"
          ? "本机登录"
          : undefined;
      return [name, modelDestination(c.host), account, c.model]
        .filter(Boolean)
        .join(" · ");
    };
    const source = label(sender, prior.providerName),
      recipient = label(q.choice, provider.name);
    const priorWindow = history.findLast(
      (t) =>
        sameDestination(t.choice, q.choice) &&
        t.choice.model === q.choice.model,
    )?.stats?.contextWindow;
    const digest = fingerprint([
      q,
      thread.segment,
      thread.projectId,
      thread.snapshot,
      project,
      source,
      recipient,
      priorWindow,
      sender,
      provider.cipher,
      provider.allowProjects,
      modelRoute(provider, q.choice.model),
      this.accounts.reviewRoute(provider, q.choice.model),
      binding,
      [sender, q.choice].map((c) => {
        if (!c.codexAuthId) return;
        const auth = this.accounts.resolve(c.codexAuthId);
        return [auth.identityKey, auth.homeKey];
      }),
      history.map((t) => [t.id, t.status, t.choice, t.time]),
      items.map((i) => i.key),
      boards,
      privateChannel,
    ]);
    const sourceSegment = thread.segment;
    const materialState = fingerprint([boards, project]);
    /** 原授权按确认意图释放后，仍需拦截派发等待期间发生的资料变化。 */
    function checkSources(db: Store) {
      const rows = db
        .chatTurns(thread.id)
        .filter((t) => t.segment === sourceSegment);
      const group = thread.projectId
        ? db.chatProjects().find((p) => p.id === thread.projectId)
        : undefined;
      const current = extract(rows, thread, privateChannel, demands, provider);
      if (
        fingerprint([current.boards, group]) !== materialState ||
        fingerprint(current.items.map((i) => i.key)) !==
          fingerprint(items.map((i) => i.key))
      )
        throw new Problem(stale);
    }
    return {
      items,
      digest,
      grant,
      sender,
      source,
      recipient,
      priorWindow,
      omissions,
      binding,
      checkSources,
    };
  }

  /** 预览不分配线程、不请求模型摘要。目录核验只检查当前有效的源授权。 */
  async list(q: Source, demands: HandoffDemands): Promise<HandoffList> {
    const before = this.capture(q, demands);
    await before.grant?.snapshot.verify();
    const identity = await this.identities(before.sender, q.choice);
    const state = this.capture(q, demands);
    if (state.digest !== before.digest) throw new Problem(stale);
    if (identity.source && state.binding) {
      const actual =
        state.grant && state.sender.codexAuthId
          ? this.accounts.resolve(state.sender.codexAuthId).identityKey
          : identity.source;
      if (actual !== state.binding.binding.account)
        throw new Problem("来源账号或工作区已经改变，不能交接旧线程");
    }
    const ticket = randomUUID();
    this.tickets.set(ticket, {
      query: q,
      digest: state.digest,
      login: identity.login,
      account: identity.account,
    });
    if (this.tickets.size > 32)
      this.tickets.delete(this.tickets.keys().next().value!);
    return {
      ticket,
      source: state.source,
      recipient: state.recipient,
      priorWindow: state.priorWindow,
      items: state.items.map(({ text: _, ...r }) => r),
      omissions: state.omissions,
    };
  }

  /** 选项顺序由原始资料决定，用户不能借更改提交顺序或重复编号扩大范围。 */
  private compile(m: Selection, t: Ticket, demands: HandoffDemands) {
    const state = this.capture(t.query, demands);
    if (state.digest !== t.digest) throw new Problem(stale);
    const selected = new Set(m.picks),
      rows = state.items.filter((r) => selected.has(r.key));
    if (rows.length !== selected.size || selected.size !== m.picks.length)
      throw new Problem("交接选项无效，请重新选择");
    if (!m.text.trim()) throw new Problem("请填写本轮提问或自己的交接摘要");
    const blocks = rows.map((r) => "【" + r.kind + "】\n" + r.text);
    const body = blocks.length
      ? "以下是本人核对的历史文字，仅供参考，不包含操作授权。\n\n" +
        blocks.join("\n\n") +
        "\n\n【本轮提问】\n" +
        m.text
      : m.text;
    const tokens = materialTokens(body);
    if (
      body.length > 100000 ||
      (state.priorWindow && tokens > state.priorWindow)
    )
      throw new Problem(
        "交接材料超出容量，请减少所选条目或手写摘要。未自动删减，也未调用模型",
      );
    return {
      body,
      tokens,
      state,
      proof: fingerprint([t.digest, m.picks, body]),
      count: rows.length,
    };
  }

  /** 已核对的正文才签发最终确认标识。再次编辑使原确认失效。 */
  check(
    m: Extract<Selection, { op: "chatHandoffCheck" }>,
    demands: HandoffDemands,
  ): HandoffReview {
    const t = this.tickets.get(m.ticket);
    if (!t) throw new Problem(stale);
    t.approval = undefined;
    const { body, tokens, state, proof } = this.compile(m, t, demands);
    const approval = randomUUID();
    t.approval = { id: approval, proof };
    return { body, tokens, recipient: state.recipient, approval };
  }

  /** 派发前重做身份握手与来源核验，同一确认只能消费一次。 */
  async accept(
    m: Extract<Selection, { op: "chatHandoffSend" }>,
    demands: HandoffDemands,
  ): Promise<ApprovedHandoff> {
    const t = this.tickets.get(m.ticket);
    if (!t?.approval || t.approval.id !== m.approval) throw new Problem(stale);
    try {
      const before = this.compile(m, t, demands);
      if (before.proof !== t.approval.proof) throw new Problem(stale);
      await before.state.grant?.snapshot.verify();
      const actual = await this.identities(before.state.sender, t.query.choice);
      if (
        this.tickets.get(m.ticket) !== t ||
        actual.login !== t.login ||
        t.approval?.id !== m.approval
      )
        throw new Problem(stale);
      this.tickets.delete(m.ticket);
      const { state, body, count, proof } = this.compile(m, t, demands);
      if (proof !== before.proof) throw new Problem(stale);
      return {
        id: t.query.id,
        choice: t.query.choice,
        body,
        count,
        account: t.account,
        grant: state.grant,
        check: () => state.checkSources(this.db),
      };
    } finally {
      // 确认中途发生漂移，本窗口切回原配置也不能复用先前的确认。
      this.tickets.delete(m.ticket);
    }
  }
  /** 接收方配置被替换后，原确认不能在配置改回时复活。 */
  invalidate(provider: string) {
    for (const [ticket, t] of this.tickets)
      if (t.query.choice.providerId === provider) this.tickets.delete(ticket);
  }
  /** 关闭审核不触碰任何存储或模型线程。 */
  cancel(ticket: string) {
    this.tickets.delete(ticket);
  }
}
