import { randomUUID } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import {
  Problem,
  sameDestination,
  type ChatChoice,
  type ChatReadAccess,
  type ChatRequest,
} from "../../../packages/protocol/src";
import type { Store, StoredProvider } from "./store";
import type { CodexAccounts } from "./codex-accounts";
import { fingerprint } from "./agent-access";
import { readIdentity, verifyProject } from "./codex";
import { projectRootAvailable } from "./project-folders";
import {
  captureProject,
  readPlan,
  recoverSnapshots,
  type ProjectSnapshot,
  type ReadPlan,
} from "./project-snapshot";

type Selection = Extract<ChatRequest, { op: "chatAccessSet" }>;
type Target = { projectId: string; id?: string };
export type Grant = {
  view: ChatReadAccess;
  choice: ChatChoice;
  snapshot: ProjectSnapshot;
  plan: ReadPlan;
};
const expired = "项目只读授权已失效，请重新确认目录";
/** 草稿使用项目内唯一的输入框，首次发送后只允许通过真实会话取用。 */
function owner(m: Target) {
  return m.id ?? "draft:" + m.projectId;
}

/** 只有引擎持有快照与确认票据。主窗口销毁会中止所有进行中的准备并清理快照。 */
export class ProjectAccess {
  private grants = new Map<string, Grant>();
  // 仅在有授权时检查目录身份，原目录内容变更仍由用户显式更新。
  private watcher?: NodeJS.Timeout;
  private pending = new Map<
    string,
    { controller: AbortController; ticket: string; digest?: string }
  >();
  /** 复用聊天模块的接收方、账号和忙碌校验。 */
  constructor(
    private db: Store,
    private accounts: CodexAccounts,
    private check: (choice: ChatChoice) => StoredProvider,
    private mutable: (id: string) => void,
    private stop: (id: string) => void,
    private changed: (id: string) => void,
  ) {
    recoverSnapshots(dirname(dirname(db.codexRoot())));
  }
  /** 只向当前桌面窗口提供展示信息，原生线程身份和快照路径留在引擎。 */
  views() {
    return [...this.grants.values()].map((g) => g.view);
  }
  /** 读取当前会话或新对话草稿的运行授权。 */
  get(target: Target) {
    return this.grants.get(owner(target));
  }
  /** 忙碌或配置已经失效时，不允许换档或沿用旧版本。 */
  private resolve(m: Selection) {
    if (m.id) this.mutable(m.id);
    const thread = m.id ? this.db.chatThread(m.id) : undefined;
    const provider = this.check(m.choice);
    if (
      provider.protocol !== "codex" ||
      m.choice.protocol !== "codex" ||
      provider.allowProjects === false
    )
      throw new Problem("项目只读需要允许项目使用的本地 Codex");
    if (
      (thread && (thread.projectId !== m.projectId || thread.archived)) ||
      this.get(m)?.view.version !== m.version
    )
      throw new Problem(expired);
    const project = this.db.chatProjects().find((p) => p.id === m.projectId);
    const root = project?.folders?.find((r) => r.id === m.folderId);
    if (!root || !project) throw new Problem("请先在项目中绑定有效源文件夹");
    return { thread, provider, project, root };
  }
  /** 主进程先取系统确认文案，再以同一个窗口和引擎的私有回执消费票据。 */
  async select(m: Selection, action: string) {
    const key = owner(m);
    if (action === "preview") {
      this.pending.get(key)?.controller.abort();
      this.pending.set(key, {
        controller: new AbortController(),
        ticket: randomUUID(),
      });
    }
    const pending = this.pending.get(key);
    if (
      !pending ||
      ![
        "preview",
        "accept:" + pending.ticket,
        "cancel:" + pending.ticket,
      ].includes(action)
    )
      throw new Problem(expired);
    if (action.startsWith("cancel:")) {
      this.pending.delete(key);
      pending.controller.abort();
      return null;
    }
    const preview = action === "preview";
    const expected = pending.digest;
    if (!preview) {
      if (!expected) throw new Problem(expired);
      delete pending.digest;
    }
    const signal = AbortSignal.any([
      pending.controller.signal,
      AbortSignal.timeout(120000),
    ]);
    let staged: ProjectSnapshot | undefined;
    try {
      const { root, project, thread, provider } = this.resolve(m);
      const base = dirname(dirname(this.db.codexRoot()));
      const account = await this.accounts.use(provider.codexAuthId, () =>
        readIdentity(signal),
      );
      signal.throwIfAborted();
      const plan = readPlan(root, account, isAbsolute(base) ? base : tmpdir());
      const digest = fingerprint([
        m,
        plan,
        project.name,
        provider,
        thread?.segment,
        thread?.updated,
      ]);
      if (preview) {
        pending.digest = digest;
        const rules = plan.guides.map((g) => g.file);
        return {
          ticket: pending.ticket,
          detail: [
            [project.name, provider.name, m.choice.model, account.label].join(
              " · ",
            ),
            root.path,
            "仅为当前窗口的本对话复制此目录及其子目录（上限 64 MiB）。Codex 可自动在 Orbit 私有只读副本中运行分析命令，不逐次询问。命令禁止写入项目和联网。跳过链接、隐藏资料、常见凭据、依赖和生成目录。文件名过滤无法排除所有敏感内容。",
            rules.length
              ? "一并读取以下说明文件（含所列上级及全局规则）\n" +
                rules.join("\n")
              : "未发现自动加载的项目说明。",
            "文件片段和命令结果可能发送给所选账号的模型。快照不会自动更新，更新或切换范围会开始新上下文。关窗或撤销后清理副本，已发送内容仍可能留在原生历史。",
          ].join("\n\n"),
        };
      }
      if (digest !== expected) throw new Problem(expired);
      const snapshot = await captureProject(
        plan,
        fingerprint([
          project.id,
          provider.id,
          provider.host,
          provider.codexAuthId,
        ]),
        signal,
      );
      staged = snapshot;
      await this.accounts.use(provider.codexAuthId, () =>
        verifyProject(snapshot, signal),
      );
      signal.throwIfAborted();
      const fresh = this.resolve(m);
      if (
        fingerprint([
          m,
          readPlan(fresh.root, account, plan.base),
          fresh.project.name,
          fresh.provider,
          fresh.thread?.segment,
          fresh.thread?.updated,
        ]) !== digest
      )
        throw new Problem(expired);
      const prior =
        thread?.snapshot && thread.segment
          ? this.db.latestNativeBinding(thread.id, thread.segment)
          : undefined;
      const resume =
        !m.version &&
        prior?.binding.projectKey === snapshot.key &&
        thread?.snapshot?.folderId === root.id;
      const segment = resume ? thread!.segment! : randomUUID();
      const view: ChatReadAccess = {
        ...snapshot.info,
        version: randomUUID(),
        id: m.id,
        projectId: m.projectId,
        segment,
        providerId: provider.id,
        account: account.label,
        path: root.path,
      };
      if (thread)
        this.db.putChatThread({ ...thread, segment, snapshot: snapshot.info });
      const previous = this.grants.get(key);
      this.grants.set(key, { view, snapshot, choice: m.choice, plan });
      this.watcher ??= setInterval(
        () => this.invalidate((g) => !projectRootAvailable(g.plan.root)),
        2000,
      ).unref();
      staged = undefined;
      previous?.snapshot.close();
      this.changed(m.id ?? m.projectId);
      return view;
    } finally {
      staged?.close();
      if ((!preview || !pending.digest) && this.pending.get(key) === pending)
        this.pending.delete(key);
    }
  }
  /** 每轮、出队、引导及实际发送前核对授权与源目录，禁止自动切换接收方。 */
  require(m: Target & { version: string; choice: ChatChoice }) {
    const grant = this.get(m);
    if (
      !grant ||
      grant.view.version !== m.version ||
      grant.view.projectId !== m.projectId ||
      !sameDestination(grant.choice, m.choice)
    )
      throw new Problem(expired);
    const t = m.id ? this.db.chatThread(m.id) : undefined;
    const root = this.db
      .chatProjects()
      .find((p) => p.id === m.projectId)
      ?.folders?.find((f) => f.id === grant.view.folderId);
    if (
      (t &&
        (t.archived ||
          t.projectId !== m.projectId ||
          t.segment !== grant.view.segment ||
          !t.snapshot)) ||
      !root ||
      root.identity !== grant.plan.root.identity ||
      root.path !== grant.plan.root.path ||
      !projectRootAvailable(root) ||
      this.check(m.choice).allowProjects === false
    )
      throw new Problem(expired);
    return grant;
  }
  /** 草稿只有成功写入对话之后才转移所有权。 */
  bind(grant: Grant, id: string) {
    if (grant.view.id) return;
    this.grants.delete(owner(grant.view));
    grant.view = { ...grant.view, id };
    this.grants.set(id, grant);
  }
  /** 撤销时先断开授权，暂停排队并中断在途请求。关窗不封存，显式撤权封存历史段。 */
  release(target: Target, seal: boolean) {
    const key = owner(target),
      grant = this.grants.get(key);
    this.pending.get(key)?.controller.abort();
    this.pending.delete(key);
    this.grants.delete(key);
    if (!this.grants.size) {
      clearInterval(this.watcher);
      this.watcher = undefined;
    }
    if (grant && target.id) this.stop(target.id);
    grant?.snapshot.close();
    if (seal && target.id) {
      const t = this.db.chatThread(target.id);
      if (t.snapshot)
        this.db.putChatThread({
          ...t,
          segment: randomUUID(),
          snapshot: undefined,
        });
    }
    this.changed(target.id ?? target.projectId);
  }
  /** 旧窗口不能撤销新窗口或另一个项目的许可。 */
  revoke(m: Extract<ChatRequest, { op: "chatAccessRevoke" }>) {
    const t = m.id ? this.db.chatThread(m.id) : undefined;
    if (
      (t && t.projectId !== m.projectId) ||
      this.get(m)?.view.version !== m.version
    )
      throw new Problem(expired);
    this.release(m, true);
  }
  /** 身份或策略异常时封存旧段并停在待授权，防止重试时转为普通对话。 */
  suspend(grant: Grant) {
    if (this.get(grant.view) !== grant) return;
    this.release(grant.view, false);
    if (grant.view.id) {
      const thread = this.db.chatThread(grant.view.id);
      this.db.putChatThread({ ...thread, segment: randomUUID() });
    }
  }
  /** 项目解绑或供应商变化后立即中断关联授权。 */
  invalidate(match: (g: Grant) => boolean) {
    for (const g of this.grants.values())
      if (match(g)) this.release(g.view, true);
  }
  /** 移除项目或解绑目录时，同时封存关窗后尚未恢复的只读段。 */
  detach(projectId: string, remaining?: Set<string>) {
    this.invalidate(
      (g) => g.view.projectId === projectId && !remaining?.has(g.view.folderId),
    );
    for (const t of this.db.chatThreads())
      if (
        t.projectId === projectId &&
        t.snapshot &&
        !remaining?.has(t.snapshot.folderId)
      )
        this.release({ projectId, id: t.id }, true);
  }
  /** 主窗口和引擎退出均不恢复未发送的项目请求。 */
  close() {
    for (const value of this.pending.values()) value.controller.abort();
    this.pending.clear();
    for (const grant of this.grants.values()) this.release(grant.view, false);
  }
}
