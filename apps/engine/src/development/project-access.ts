import {TurnRestore} from "./turn-restore";
import { gitSummary, Worktrees } from "./project-worktree";
import { runDirect, directWorkspace, directWarning } from "./project-direct";
import { writeStep } from "./project-write-files";
import type { PublishRequest } from "./project-write";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import {
  Problem,
  sameDestination,
  type ChatChoice,
  type ChatReadAccess,
  type ChatRequest,
} from "@orbit/protocol";
import type { Store, StoredProvider } from "../store";
import type { CodexAccounts } from "../codex/codex-accounts";
import { fingerprint } from "../agent/agent-access";
import { readIdentity, verifyProject } from "../codex/codex";
import { ProjectRecovery } from "./project-recovery";
import {
  Development,
  developmentPlan,
  recordPath,
  running,
} from "./project-development";
import { primaryFolderId, projectRootAvailable } from "./project-folders";
import {
  captureProject,
  readPlan,
  recoverSnapshots,
  contains,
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
  source: ReadPlan["root"];
  development?: Development;
  // 续写前用原受控样本复核 CLI 用户、信任和权限，不把原目录交给模型。
  sample?: ProjectSnapshot;
  // 用户已确认降权时，阻止旧授权在只读预检过程中继续派发。
  downgrading?: boolean;
};
const expired = "项目授权已失效，请重新确认目录";
/** 草稿使用项目内唯一的输入框，首次发送后只允许通过真实会话取用。 */
function owner(m: Target) {
  return m.id ?? "draft:" + m.projectId;
}

/** 只有引擎持有快照与确认票据。主窗口销毁会中止所有进行中的准备并清理快照。 */
export class ProjectAccess {
  private readonly restore:TurnRestore;
  readonly recovery: ProjectRecovery;
  readonly worktrees: Worktrees;
  private grants = new Map<string, Grant>();
  // 仅在有授权时检查目录身份，原目录内容变更仍由用户显式更新。
  private watcher?: NodeJS.Timeout;
  private pending = new Map<
    string,
    { controller: AbortController; ticket: string; digest?: string; requestId?: string; projectId: string }
  >();
  /** 复用聊天模块的接收方、账号和忙碌校验。 */
  constructor(
    private db: Store,
    private accounts: CodexAccounts,
    private check: (choice: ChatChoice) => StoredProvider,
    private mutable: (id: string) => void,
    private stop: (id: string) => void,
    private changed: (id: string) => void,
    private patchAddon?: string,
  ) {
    recoverSnapshots(dirname(dirname(db.codexRoot())));
    this.restore=new TurnRestore(db.changes,patchAddon);
    this.recovery = new ProjectRecovery(db, patchAddon);
    this.worktrees = new Worktrees(db, this.recovery, (path) =>
      [...this.grants.values()].some(
        (g) =>
          contains(path, g.plan.root.path) || contains(g.plan.root.path, path),
      ),
      async(source,tree,choice,script)=>{
        const provider=this.check(choice);
        if(provider.protocol!=="codex"||provider.allowProjects===false)throw new Problem("当前模型不可访问项目");
        const signal=AbortSignal.timeout(120000);
        const account=await this.accounts.useModel(provider,choice.model,()=>readIdentity(signal));
        const base=dirname(dirname(this.db.codexRoot()));
        readPlan(source,account,base);
        const plan=readPlan(tree,account,base);
        const isolated=directWorkspace(plan,"environment","user");
        try{
          isolated.direct!.source=source.path;
          this.recovery.check(tree);
          await isolated.verify();
          await this.accounts.useModel(provider,choice.model,()=>verifyProject(isolated,signal,script));
        }finally{isolated.close();}
      },
    );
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
    if ((m.worktree && m.mode !== "direct") || (m.setup && !m.worktree))
      throw new Problem("工作树参数仅适用于 Worktree");
    if (m.approval && m.mode !== "direct")
      throw new Problem("仅当前工作区支持选择审批方式");
    if (
      (m.mode === "develop" || m.mode === "direct") &&
      m.choice.mode !== "chat"
    )
      throw new Problem("请先退出计划再授权项目开发");
    if (m.keepChanges && (m.primaryOnly || (m.mode!=="develop" && m.mode!=="direct")))
      throw new Problem("请在开发设置中手动确认是否保留变更快照");
    if (m.dependencies && m.mode !== "develop")
      throw new Problem("仅开发验证可使用独立依赖");
    if (
      provider.protocol !== "codex" ||
      m.choice.protocol !== "codex" ||
      provider.allowProjects === false
    )
      throw new Problem("项目只读或开发需要允许项目使用的本地 Codex");
    if (
      (thread && (thread.projectId !== m.projectId || thread.archived)) ||
      this.get(m)?.view.version !== m.version
    )
      throw new Problem(expired);
    const project = this.db.chatProjects().find((p) => p.id === m.projectId);
    const root = project?.folders?.find((r) => r.id === m.folderId);
    if (!root || !project) throw new Problem("请先在项目中绑定有效源文件夹");
    // 默认发送只用输入框对应的主目录，不能因切换主目录或撤权而改写其他位置。
    if (m.primaryOnly && (
      m.mode !== "direct" || m.worktree || m.approval === "full" ||
      primaryFolderId(project) !== root.id || thread?.plainChat ||
      (thread?.segment && (!thread.snapshot?.direct || thread.snapshot.worktree ||
        thread.snapshot.folderId !== root.id || thread.snapshot.direct !== m.approval))
    )) throw new Problem("项目权限或主目录已变化，请核对后重新发送");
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
        projectId: m.projectId,
        requestId: m.primaryOnly ? m.requestId : undefined,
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
    const active = this.grants.get(key);
    const downgrade =
      !preview &&
      (active?.view.direct ||
        (m.mode !== "develop" && active?.view.development?.kind === "edit")) &&
      active.view.version === m.version
        ? active
        : undefined;
    if (downgrade) downgrade.downgrading = true;
    try {
      const { root, project, thread, provider } = this.resolve(m);
      const base = dirname(dirname(this.db.codexRoot()));
      const account = await this.accounts.useModel(provider, m.choice.model, () =>
        readIdentity(signal),
      );
      signal.throwIfAborted();
      const folder = isAbsolute(base) ? base : tmpdir();
      const tree = m.worktree
        ? await this.worktrees.resolve(root, m.worktree)
        : undefined;
      if (tree) readPlan(root, account, folder);
      const plan = readPlan(tree?.root ?? root, account, folder);
      const scope = fingerprint([
        project.id,
        provider.id,
        provider.host,
        provider.codexAuthId,
      ]);
      const authorize = () => {
        if (m.mode !== "develop" && m.mode !== "direct") return;
        if (tree) {
          if (
            !projectRootAvailable(tree.root) ||
            [...this.grants.values()].some(
              (g) => g !== active && g.plan.root.path === tree.root.path,
            ) ||
            [...running].some(
              (p) => contains(p, tree.root.path) || contains(tree.root.path, p),
            )
          )
            throw new Problem("Worktree 已变化或仍在使用，请先撤销其他授权");
          this.recovery.check(tree.root);
        }
        if (
          [...running].some(
            (path) =>
              contains(path, plan.root.path) || contains(plan.root.path, path),
          )
        )
          throw new Problem("目录仍在使用，请稍后再试");
        this.recovery.check(
          root,
          m.mode === "develop" && m.id
            ? recordPath(plan, scope, m.id)
            : undefined,
          "authorize",
        );
      };
      authorize();
      const direct =
        m.mode === "direct" ? (m.approval ?? "auto_review") : undefined;
      const dev =
        m.mode && !direct
          ? developmentPlan(
              plan,
              scope,
              m.id,
              m.mode === "review",
              !!m.dependencies,
            )
          : undefined;
      const digest = fingerprint([
        dev,
        root,
        tree?.saved,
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
            ...(m.keepChanges?["本次授权的开发轮次将保留可核对的文本快照，包含原有修改与同期变化。仅存本机，随原轮次删除。无法识别所有敏感内容。"]:[]),
            ...(direct
              ? [
                  directWarning(direct, !!tree),
                  ...(tree
                    ? [
                        "实际执行目录 " + tree.root.path,
                        "仅本次 Codex 进程信任该工作树，共享 Git 元数据。",
                        ...(m.setup
                          ? [
                              "授权后先执行以下初始化命令（工作树内可写、无网络）。失败仍保留文件。",
                              m.setup,
                            ]
                          : []),
                      ]
                    : []),
                ]
              : dev
                ? [
                    dev.prior
                      ? "将载入本机保存的开发版本 v" +
                        dev.prior.revision +
                        "，不自动同步原目录变化。"
                      : "以当前项目内容建立独立基准。",
                    dev.review
                      ? "只读审阅已保存版本。查看差异时会在本机读取对应的当前原件，不允许修改。"
                      : "在独立副本内自动修改和执行离线命令，不逐次询问。验证另建临时副本。查看差异时会在本机读取对应原件。仅在逐文件选择并另行系统确认后才回写原项目。成功轮次在本机私有目录保留基准和最新源码，关窗撤权不删除。失败或停止放弃该轮修改。源码限 64 MiB，排除隐藏资料、链接、常见凭据、依赖和生成目录。文件名过滤不能识别全部敏感内容。",
                    ...Object.values(dev.tools)
                      .filter(Boolean)
                      .map((t) => "复制本机工具或配置：" + t!.path),
                    ...(dev.deps
                      ? [
                          "另复制源目录 node_modules（上限 512 MiB），验证轮次只读使用。开发轮次可另行审批单个包清单或类型声明，仅本轮可读。依赖代码和输出也可能发给模型。",
                        ]
                      : []),
                  ]
                : [
                    "仅为当前窗口的本对话复制此目录及其子目录（上限 64 MiB）。Codex 可自动在 Orbit 私有只读副本中运行分析命令，不逐次询问。命令禁止写入项目和联网。跳过链接、隐藏资料、常见凭据、依赖和生成目录。文件名过滤无法排除所有敏感内容。",
                  ]),
            rules.length
              ? "一并读取以下说明文件（含所列上级及全局规则）\n" +
                rules.join("\n")
              : "未发现自动加载的项目说明。",
            dev || direct
              ? "仅授权当前窗口和对话。文件片段与命令结果可能发送给所选账号的模型并留在原生历史。"
              : "文件片段和命令结果可能发送给所选账号的模型。快照不会自动更新，更新或切换范围会开始新上下文。关窗或撤销后清理副本，已发送内容仍可能留在原生历史。",
          ].join("\n\n"),
        };
      }
      if (digest !== expected) throw new Problem(expired);
      // 续用版本时只重建说明文件，原项目新增、超限的源码不应影响已保存成果。
      const snapshot = direct
        ? directWorkspace(plan, scope, direct)
        : await captureProject(plan, scope, signal, !!dev?.prior);
      staged = snapshot;
      if (tree && m.worktree && snapshot.direct) {
        const id = m.worktree;
        snapshot.direct.source = root.path;
        snapshot.info.worktree = id;
        snapshot.info.name = "Worktree · " + id.slice(0, 8);
        const verify = snapshot.verify;
        // 每次使用时重新证明这是登记过的同一工作树，不能仅靠目录或 .git 文件名。
        snapshot.verify = async () => {
          await verify();
          const next = await this.worktrees.resolve(root, id);
          if (fingerprint(next) !== fingerprint(tree))
            throw new Problem(expired);
          this.recovery.check(root);
        };
      }
      const development = dev
        ? new Development(
            snapshot,
            plan,
            dev,
            m.id,
            writeStep(this.patchAddon),
            (dir, batch) => this.recovery.check(root, dir, batch),
          )
        : undefined;
      await development?.prepare(signal);
      const sample = development
        ? await development.preflight(signal)
        : snapshot;
      const checkProject = () =>
        this.accounts.useModel(provider, m.choice.model, () =>
          verifyProject(sample, signal, m.setup),
        );
      if (tree && m.setup)
        await runDirect(tree.root, this.recovery, checkProject);
      else await checkProject();
      signal.throwIfAborted();
      const fresh = this.resolve(m);
      if (
        fingerprint([
          dev
            ? developmentPlan(
                readPlan(fresh.root, account, plan.base),
                scope,
                m.id,
                dev.review,
                dev.deps,
              )
            : undefined,
          fresh.root,
          tree?.saved,
          m,
          readPlan(tree?.root ?? fresh.root, account, plan.base),
          fresh.project.name,
          fresh.provider,
          fresh.thread?.segment,
          fresh.thread?.updated,
        ]) !== digest
      )
        throw new Problem(expired);
      authorize();
      if (development && m.mode === "develop" && m.id) {
        await development.repairInitial(signal);
        signal.throwIfAborted();
        this.resolve(m);
        authorize();
        development.adopt(m.id, project.id);
        this.recovery.refresh();
      }
      const prior =
        thread?.snapshot && thread.segment
          ? this.db.latestNativeBinding(thread.id, thread.segment)
          : undefined;
      const resume =
        (!m.version ||
          (direct &&
            active?.view.direct &&
            direct !== "full" &&
            active.view.direct !== "full")) &&
        prior?.binding.projectKey === snapshot.key &&
        thread?.snapshot?.folderId === root.id;
      const segment = resume ? thread!.segment! : randomUUID();
      const view: ChatReadAccess = {
        ...(m.keepChanges && { keepChanges:true }),
        ...snapshot.info,
        ...(dev &&
          !dev.review && {
            toolchain:
              [dev.tools.node && "Node", dev.tools.pnpm && "pnpm"]
                .filter(Boolean)
                .join(" + ") || "系统命令",
            dependencies: dev.deps,
          }),
        version: randomUUID(),
        id: m.id,
        projectId: m.projectId,
        segment,
        providerId: provider.id,
        account: account.label,
        path: plan.root.path,
      };
      if (thread)
        this.db.putChatThread({ ...thread, plainChat: undefined, segment, snapshot: snapshot.info });
      const previous = this.grants.get(key);
      this.grants.set(key, {
        view,
        snapshot,
        source: root,
        choice: m.choice,
        plan,
        development,
        sample: development ? sample : undefined,
      });
      this.watcher ??= setInterval(
        () =>
          this.invalidate(
            (g) =>
              !projectRootAvailable(g.source) ||
              !projectRootAvailable(g.plan.root),
          ),
        2000,
      ).unref();
      staged = undefined;
      previous?.snapshot.close();
      this.changed(m.id ?? m.projectId);
      return view;
    } finally {
      staged?.close();
      // 已确认降权即不可再使用旧写许可。新授权成功时，suspend 会识别已替换的对象。
      if (downgrade) this.suspend(downgrade);
      if ((!preview || !pending.digest) && this.pending.get(key) === pending)
        this.pending.delete(key);
    }
  }
  /** 每轮、出队、引导及实际发送前核对授权与源目录，禁止自动切换接收方。 */
  require(m: Target & { version: string; choice: ChatChoice }) {
    const grant = this.get(m);
    if (
      !grant ||
      grant.downgrading ||
      grant.view.version !== m.version ||
      grant.view.projectId !== m.projectId ||
      ((grant.view.direct || grant.view.development?.kind === "edit") &&
        m.choice.mode !== "chat") ||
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
      root.identity !== grant.source.identity ||
      root.path !== grant.source.path ||
      !projectRootAvailable(grant.plan.root) ||
      !projectRootAvailable(root) ||
      this.check(m.choice).allowProjects === false
    )
      throw new Problem(expired);
    return grant;
  }
  /** 只查看已授权的真实目录，返回前复查会话和工作树身份。 */
  async gitSummary(m: Extract<ChatRequest, { op: "chatGitSummary" }>) {
    const grant = this.get(m);
    if (!grant?.view.direct || grant.view.id !== m.id) throw new Problem(expired);
    const target = { ...m, choice: grant.choice };
    this.require(target);
    await grant.snapshot.verify();
    if(m.review&&!this.db.settings().appliedPreferences?.gitReview)throw new Problem("基于 Git 的审查未启用");
    const result = await gitSummary(grant.plan.root,m.review);
    if(m.review&&!this.db.settings().appliedPreferences?.gitReview)throw new Problem("基于 Git 的审查已停用");
    await grant.snapshot.verify();
    if (this.require(target) !== grant) throw new Problem(expired);
    return result;
  }

  /** 原轮次仅对实际执行树及同一授权账号开放。迟到的结果也要重新检查撤权。 */
  async turnDiff(m:Extract<ChatRequest,{op:"chatTurnDiff"}>){
    const grant=this.get(m);
    if (!grant||grant.view.id!==m.id||(!grant.view.direct&&!grant.development))throw new Problem(expired);
    const target={...m,choice:grant.choice};
    this.require(target);
    if(grant.view.direct)await grant.snapshot.verify();
    const result=await this.db.changes.review(grant,m,!!this.db.settings().appliedPreferences?.gitReview);
    if(result.kind==="detail"&&m.detail?.pair==="turn")Object.assign(result,this.restore.availability(grant,this.db.changes.bound(grant,m),m.detail.index));
    if(grant.view.direct)await grant.snapshot.verify();
    if(this.require(target)!==grant|| (m.detail&&m.detail.pair!=="turn"&&!this.db.settings().appliedPreferences?.gitReview))throw new Problem(expired);
    return result;
  }
  /** 轮次撤销和重做共用直接开发的目录锁、主进程确认、账号及原生信任复核。 */
  async applyTurn(m:Extract<ChatRequest,{op:"chatTurnApply"}>,decision:string){
    const grant=this.get(m);
    if(!grant?.view.direct||grant.view.id!==m.id)throw new Problem(expired);
    /** 复核具体会话，队列、旧窗口及同名目录都不能继承答复。 */
    const guard=()=>{
      this.mutable(m.id);
      if(this.require({...m,choice:grant.choice})!==grant)throw new Problem(expired);
    };
    guard();
    try{
      return await runDirect(grant.plan.root,this.recovery,async()=>{
        await grant.snapshot.verify();
        if(!decision.startsWith("cancel:")){
         const p=this.check(grant.choice);
         await this.accounts.useModel(p,grant.choice.model,()=>verifyProject(grant.snapshot,AbortSignal.timeout(30000)));
         await grant.snapshot.verify();
        }
        guard();
        return this.restore.submit(grant,m,decision,guard);
      });
    }catch(e){
      if(e instanceof Problem&&/中断/.test(e.message))throw new Problem("写入中断，请在「待恢复回写」核对。保留现场和隐藏临时文件。");
      if(e instanceof Problem&&/回写清单|原件、临时/.test(e.message))throw new Problem("文件或权限与本轮记录冲突，已阻止覆盖。请核对现有修改。");
      throw e;
    }finally{
      this.recovery.refresh();
      this.changed(m.id);
    }
  }
  /** 仅接受当前授权的会话、项目和版本，读取结束后再次确认没有撤权或换档。 */
  async diff(m: Extract<ChatRequest, { op: "chatDevelopmentDiff" }>) {
    const grant = this.get(m);
    if (!grant?.development || grant.view.id !== m.id)
      throw new Problem(expired);
    const target = { ...m, choice: grant.choice };
    this.require(target);
    const result = await grant.development.diff(m.revision, m.detail);
    if (this.require(target) !== grant) throw new Problem(expired);
    if (result.kind === "list" && this.recovery.interrupted(grant.plan.root)) {
      result.interrupted = true;
      if (
        result.recovery &&
        this.recovery.hasPeer(grant.plan.root, result.recovery.batch)
      )
        result.recovery.localOnly = true;
    }
    return result;
  }
  /** 模型、只读授权、草稿及其他会话都不能代替当前开发授权。 */
  async publish(m: PublishRequest, decision: string) {
    const grant = this.get(m);
    if (
      !grant?.development ||
      grant.view.id !== m.id ||
      grant.view.development?.kind !== "edit"
    )
      throw new Problem(expired);
    const verify = () => {
      this.mutable(m.id);
      if (this.require({ ...m, choice: grant.choice }) !== grant)
        throw new Problem(expired);
    };
    verify();
    try {
      if (m.action.kind !== "restore" && !decision.startsWith("cancel:")) {
        const sample = grant.sample;
        if (!sample) throw new Problem(expired);
        const p = this.check(grant.choice);
        try {
          await this.accounts.useModel(p, grant.choice.model, () =>
            verifyProject(sample, AbortSignal.timeout(30000)),
          );
        } catch {
          this.suspend(grant);
          throw new Problem(
            "回写需要重新核对 Codex 身份和信任。可从待恢复回写进行本机恢复",
          );
        }
        verify();
      }
      return await grant.development.publish(m, decision, verify);
    } finally {
      this.recovery.refresh();
      this.changed(m.id);
    }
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
  /** 仅取消本次默认授权的预览或确认，不撤销已有授权，也不切断历史段。 */
  cancel(m: Extract<ChatRequest, { op: "chatAccessCancel" }>) {
    const key = owner(m);
    const pending = this.pending.get(key);
    if (pending?.requestId !== m.requestId || pending.projectId !== m.projectId) return;
    this.pending.delete(key);
    pending.controller.abort();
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
    this.worktrees.close();
    this.recovery.close();
    for (const value of this.pending.values()) value.controller.abort();
    this.pending.clear();
    for (const grant of this.grants.values()) this.release(grant.view, false);
  }
}
