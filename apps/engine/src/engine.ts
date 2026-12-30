import { NativeMcp, type LoginConsent } from "./extensions/native-mcp";
import {LocalMcp} from "./extensions/local-mcp";
import {standalone} from "./chat/standalone-chat";
import { orbitMarket } from "./extensions/orbit-market";
import { nativeProvider } from "./codex/native-provider";
import { inspectHost } from "./settings/host-settings";
import { GitPreparationService } from "./development/git-preparation";
import { CodeNavigation } from "./development/code-navigation";
import {DataImport} from "./data/data-import";
import { checkDevelopmentRequest } from "./data/development-policy";
import {runtimes} from "./settings/workspace-runtime";
import {withSettingsClient as verifySettingsLogin} from "./codex/codex";
import { hostProfile, profileTarget } from "./settings/host-profile";
import { delivery } from "./settings/desktop-events";
import { localTemplates } from "./settings/local-templates";
import { deviceStorage } from "./data/device-storage";
import { AgentScheduler } from "./agent/agent-scheduler";
import { CodexAccounts } from "./codex/codex-accounts";
import { PortableService } from "./data/portable-service";
import { Flows } from "./flow/flows";
import { Rules } from "./automation/rules";
import { handleBrief } from "./brief/brief";
import {
  actionHome,
  dailyActions,
  desktopEvents,
  type DesktopEvent,
  type HookEntry,
} from "@orbit/protocol";
import { Patches } from "./patches/patches";
import { publisher } from "./patches/patch-files";
import { PlatformGate } from "./isolation/isolation";
import {Discussions} from "./discussion/discussion";
import {discussionSource} from "./discussion/discussion-source";
import { Demands } from "./demand/demands";
import { Knowledge } from "./skills/knowledge";
import { Capabilities } from "./skills/capabilities";
import { Reviews } from "./review/reviews";
import { extraTodos, WorkspaceService } from "./workspace/workspace";
import { workSchedule } from "./workspace/schedule";
import type { JobView } from "@orbit/protocol";
import {
  requested,
  recoverNotices,
  noticeReceipt,
  trace,
  type Route,
} from "./automation/notice-trail";
import { prepareNotices, flushNotices } from "./automation/notices";
import {
  invalidateReminder,
  saveFollow,
  reminderIndex,
  reviewReminder,
  reminderReceipt,
  recoverReminders,
} from "./automation/reminders";
import { randomUUID } from "node:crypto";
import { Dws } from "./connections/dws";
import { Inbox } from "./automation/inbox";
import { Telegram } from "./connections/telegram";
import type { BotFetch } from "./connections/telegram-api";
import { Builds } from "./builds/builds";
import { Chat } from "./chat/chat";
import { Store, type Secured } from "./store";
import {
  collect,
  Reader,
  original,
  type Context,
  type Executor,
} from "./connections/reader";
import {
  allowed,
  backup,
  connection,
  draft,
  dwsState,
  jenkins,
  message,
  next,
  planKey,
  Problem,
  rangeKey,
  request,
  scopeSummary,
  type Backup,
  type ImportPlan,
  type Change,
  type Connection,
  type Authentication,
  type Binding,
  type Credentials,
  type Draft,
  type Entry,
  type Origin,
  type Prefs,
  type Request,
  type Run,
  type Task,
} from "@orbit/protocol";

export interface Host {
  // 仅由主进程指定应用内置的写入模块，页面不得提供路径。
  patchAddon?: string;
  // 应用版本由桌面读取，周期备份使用独立的系统凭据用途。
  version?: string;
  backupVault?: (
    action: "seal" | "unlock",
    id: string,
    value: string,
  ) => Promise<string>;
  // 保护服务密钥的工作由主进程负责，任务引擎仅在请求期间解密。
  seal: (c: Credentials) => Promise<string>;
  unlock: (c: Secured) => Promise<string>;
  // 单独绑定到提交编号，参数密文不能作为 Jenkins 认证解密。
  buildVault?: (
    action: "seal" | "unlock",
    id: string,
    value: string,
  ) => Promise<string>;
  telegramVault?: (
    action: "seal" | "unlock",
    id: string,
    value: string,
  ) => Promise<string>;
  // 只通知变更的会话编号，窗口按需拉取正文。
  dismissNative?: (nonce: string) => void;
  // 仅转发固定事件名称和本机编号，不携带对话、工具参数与构建输出。
  desktopEvent?: (event: DesktopEvent, id: string) => void;
  answerNotice?: (id: string, active: boolean, backgroundOnly?: boolean) => void;
  chatChanged?: (kind: "chat" | "chatProgress", id: string) => void;
  chatVault?: (
    action: "seal" | "unlock",
    target: string,
    value: string,
  ) => Promise<string>;
  refresh: () => void;
  notify: (id: string, text: string, backgroundOnly?: boolean) => void;
  hook?: (event: DesktopEvent) => void;
  mcpConsent?: LoginConsent;
  open: (url: string) => void;
}
type Work = {
  task: Task;
  run: Run;
  controller: AbortController;
  executor: string;
};
/** 对比完整快照，同一条对象的多种变化合并展示。 */
export function compare(
  previous: Entry[] | undefined,
  rows: Entry[],
  run: Run,
): Change[] {
  if (previous === undefined) return [];
  const before = new Map(previous.map((x) => [x.key, x]));
  const result: Change[] = [];
  for (const x of rows) {
    const old = before.get(x.key);
    before.delete(x.key);
    if (x.draft) continue;
    const reasons: string[] = [];
    if (!old)
      reasons.push(
        x.s
          ? "新进入列表"
          : x.reviewRequested || run.scope === "指定我审核"
            ? "新增审核"
            : "新增关注",
      );
    else if (!x.s) {
      // 仅在已明确记录过关系时比较，旧版快照的缺失字段不代表未指派。
      if (old.reviewRequested === false && x.reviewRequested)
        reasons.push("新增审核");
      if (old.assigned === false && x.assigned) reasons.push("新增指派");
      if (old.draft) reasons.push("转为正式");
      if (old.sha && x.sha && old.sha !== x.sha) reasons.push("新提交");
    } else {
      if (
        x.status === "激活" &&
        (old.status === "已解决" ||
          old.status === "已关闭" ||
          (old.activations !== undefined &&
            x.activations !== undefined &&
            x.activations > old.activations))
      )
        reasons.push("重新激活");
      else if (old.status !== x.status)
        reasons.push(x.status === "已解决" ? "待验证" : x.status);
      if (old.priority !== x.priority) reasons.push("优先级变化");
      if (old.who !== x.who) reasons.push("指派变化");
    }
    if (reasons.length)
      result.push({
        ...x,
        id: randomUUID(),
        task: run.task,
        run: run.id,
        time: run.end ?? run.time,
        read: false,
        type: reasons.join(" · "),
      });
  }
  // 离开范围只写入可追溯的历史，不猜测关闭原因，不占用未读提醒。
  for (const x of before.values())
    result.push({
      ...x,
      id: randomUUID(),
      task: run.task,
      run: run.id,
      time: run.end ?? run.time,
      read: true,
      type: "已移出关注范围",
    });
  return result;
}
/** 统一管理手动、计划、补查与未来事件触发的并发和持久化。 */
export class Engine {
  private queue: Work[] = [];
  private running = new Map<string, Work>();
  private executors = new Map<string, Executor>([
    ["gitlab", collect],
    ["zentao", collect],
  ]);
  private stopped = false;
  readonly agents: AgentScheduler;
  private shutdownJob?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private trials = new Set<AbortController>();
  // 消息预览只属于当前引擎会话，不随任务、快照或配置导出。
  private inbox: Inbox;
  private telegram: Telegram;
  private builds: Builds;
  private chat: Chat;
  private codexAccounts: CodexAccounts;
  private localMcp:LocalMcp;
  private nativeMcp = new NativeMcp();
  private portable: PortableService;
  private flows: Flows;
  private patches: Patches;
  private lab = new PlatformGate();
  private discussions:Discussions;
  private demands: Demands;
  private knowledge: Knowledge;
  private imports: DataImport;
  private navigation: CodeNavigation;
  private gitPreparation:GitPreparationService;
  private capabilities: Capabilities;
  private reviews: Reviews;
  private workspace: WorkspaceService;
  private rules: Rules;
  // 与最近执行相同，只保留本次引擎中的事件，避免把临时状态写入换机包。
  private hookLog: HookEntry[] = [];
  /** 事件只允许生成固定文案和本机操作记录，记录失败不能改变业务执行结果。 */
  private desktopEvent(event: DesktopEvent, id: string) {
    if (this.stopped) return;
    const prefs = this.db.settings();
    const action = prefs.hooks?.[event];
    if (action && action !== "off") {
      this.hookLog.unshift({ event, time: this.now(), action });
      this.hookLog.length = Math.min(this.hookLog.length, 100);
      if (action === "banner") this.host.hook?.(event);
    }
    const mode = event === "approval" || event === "complete" || event === "failure"
      ? delivery(prefs, event) : "never";
    if (mode !== "never")
      this.host.notify("chat:" + id, desktopEvents[event], mode === "background");
  }
  /** 时钟可替换以验证休眠与错过的计划。 */
  constructor(
    readonly db: Store,
    private host: Host,
    private now = Date.now,
    private dws = new Dws(),
    botFetch: BotFetch = fetch,
  ) {
    // 外部通知没有可用的开发通道，包括绕过全局提醒开关的待答通知。
    if (db.development) {
      const original = host;
      host = {
        ...original,
        notify: () => {},
        answerNotice: undefined,
        telegramVault: undefined,
        buildVault: undefined,
        // 即使开发调试时手工写入 Jenkins 记录，也不得凭该记录查询或启动构建。
        unlock: async (auth) => {
          if (auth.s === jenkins) throw new Problem("隔离开发版已停用 Jenkins");
          return original.unlock(auth);
        },
      };
      this.host = host;
    }
    // 使用本引擎的事件通道，不修改可由多个实例共享的宿主对象。
    const eventHost = {
      ...host,
      desktopEvent: (event: DesktopEvent, id: string) => this.desktopEvent(event, id),
      answerNotice: (id: string, active: boolean) => {
        const mode = active ? delivery(db.settings(), "answer") : "never";
        host.answerNotice?.(id, mode !== "never", mode === "background");
      },
    };
    this.agents = new AgentScheduler(db.agentHistory.ledger, now);
    this.portable = new PortableService(db, host, now);
    recoverReminders(db, now());
    this.workspace = new WorkspaceService(db, host, now, (id) =>
      this.flows.changedScope(id),
    );
    this.rules = new Rules(
      db,
      host,
      this.workspace,
      (target, text, signal) => this.telegram.research(target, text, signal),
      now,
    );
    this.builds = new Builds(db, host, now, (prior, next, merged) => {
      if (prior.status !== next.status && next.status === "失败")
        this.desktopEvent("build", next.id);
      this.rules.build(prior, next, merged);
      if (prior.status !== next.status) this.flows.changedBuild(next);
      this.rules.tick();
    });
    this.knowledge = new Knowledge(db, now);
    this.navigation = new CodeNavigation(db);
    this.imports=new DataImport(db,this.knowledge,now,d=>this.preferences(d),id=>host.chatChanged?.("chat",id));
    this.localMcp=new LocalMcp(db,host);
    this.codexAccounts = new CodexAccounts(db, now);
    this.chat = new Chat(db, eventHost, now, this.knowledge, this.codexAccounts);
    this.discussions=new Discussions(db,this.chat,now);
    this.agents.configure({
      parallel: 3,
      perAccount: 1,
      perProvider: 2,
      perTool: 2,
      maxDepth: 1,
      maxChildren: 3,
    });
    this.flows = new Flows(db, host, this.workspace, this.chat, now);
    this.capabilities = new Capabilities(db, this.flows.skills);
    this.patches = new Patches(db,now,publisher(host.patchAddon),undefined,()=>this.demands.patchBranches());
    this.gitPreparation=new GitPreparationService(db,this.workspace);
    this.reviews = new Reviews(
      db,
      eventHost,
      this.workspace,
      this.chat,
      this.agents,
      now,
      this.capabilities,
      this.knowledge,
    );
    this.demands = new Demands(db, now, this.flows, this.knowledge, this.chat, this.reviews,this.agents,()=>this.inbox);
    this.telegram = new Telegram(
      db,
      host,
      dws,
      this.chat,
      (id) => this.inbox.read(id),
      (id) => this.inbox.find(id),
      now,
      botFetch,
    );
    this.inbox = new Inbox(
      dws,
      db,
      now,
      () => host.refresh(),
      (id, text) => {
        const prefs = this.db.settings();
        if (prefs.alerts && prefs.messageAlerts !== false) host.notify("dws:" + id, text);
      },
      (item, target) => this.telegram.forward(item, target),
      (id) => this.telegram.markRead(id),
    );
  }
  /** 唤醒后立即补查消息，任务调度仍按原有效时段执行。 */
  resume() {
    if (this.db.development) return;
    this.inbox.resume();
    this.tick();
  }
  /** 注册只在引擎内显式装配的执行器，渲染层无动态载入权限。 */
  register(key: string, executor: Executor) {
    this.executors.set(key, executor);
  }
  /** 开始后台轮询并恢复此前尚未投递的摘要。 */
  start() {
    if (this.timer || this.stopped) return;
    this.db.agentHistory.ledger.recover(this.now(),(id,unknown)=>{
      this.db.interrupted.push({kind:"智能体",id,stage:unknown?"结果待核实":"已暂停"});
    });
    this.reviews.recover();
    // DWS 与 Telegram 的订阅早于普通暂停判断，开发实例只恢复本地账本。
    if (this.db.development) return;
    void this.telegram.start();
    for (const auth of this.db.dwsAuths()) this.inbox.configure(auth);
    recoverNotices(this.db, this.now());
    for (const r of this.db.pending()) this.deliver(r);
    this.tick();
    this.timer = setInterval(() => this.tick(), 5000);
  }
  /** 每次唤醒根据持久化计划至多补查一次。 */
  tick() {
    if (this.stopped || this.db.development) return;
    this.reviews.expire();
    this.flows.tick();
    this.builds.tick();
    if (this.db.settings().pause) return;
    this.chat.archiveInactive();
    this.imports.tick();
    void this.portable.tick();
    const now = this.now();
    this.rules.tick();
    flushNotices(
      this.db,
      now,
      (id, text) => this.host.notify(id, text),
      () => this.host.refresh(),
    );
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    for (const t of this.db.tasks()) {
      if (t.zone !== zone) {
        // 计划以本机时间为准，切换时区时重新计算，避免在旧时区的时刻执行。
        this.db.putTask({ ...t, zone, due: next(t, now) });
        this.host.refresh();
        continue;
      }
      if (!t.on || t.arch || t.due === null || t.due > now) continue;
      const due = t.due;
      this.db.tx(() => {
        this.db.putTask({ ...t, due: next(t, now) });
        if (allowed(t, now))
          this.enqueue(t.id, now - due >= 60000 ? "补查" : "定时", due);
      });
    }
    this.drain();
  }
  /** 为当前查询范围建立新基准，保留旧执行与变化。 */
  private reset(t: Task) {
    this.db.replace(t.id);
    return {
      ...t,
      range: t.range + 1,
      last: undefined,
      count: undefined,
      error: undefined,
      errorRun: undefined,
    };
  }
  /** 保存配置，分开判断计划变更和查询范围变更。 */
  save(input: Draft, id?: string) {
    const d = draft.parse(input);
    if (!d.scope || (!d.s && d.scope === 1)) d.target = "";
    const old = id ? this.db.task(id) : undefined;
    if (old?.arch) throw new Problem("请先恢复归档任务");
    if (this.db.tasks().some((t) => t.name === d.name && t.id !== id))
      throw new Problem("任务名已存在");
    if (d.conn) {
      const c = this.db.conn(d.conn);
      if (c.s !== d.s || !c.active) throw new Problem("请选择已验证的同类服务");
    } else if (d.on) throw new Problem("请先绑定连接");
    let t: Task = {
      ...old,
      ...d,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      id: id ?? randomUUID(),
      arch: false,
      version: (old?.version ?? 0) + 1,
      range: old?.range ?? 1,
      due: old && planKey(old) === planKey(d) ? old.due : next(d, this.now()),
    };
    this.db.tx(() => {
      if (old && rangeKey(old) !== rangeKey(d)) t = this.reset(t);
      this.db.putTask(t);
    });
    this.host.refresh();
    return t.id;
  }
  /** 全局暂停与任务启停独立，恢复时跳过主动暂停期间错过的计划。 */
  private preferences(change: Partial<Prefs>) {
    const old = this.db.settings(),
      value = { ...old, ...change };
    // 主机与会话独立更新，防止其他窗口用旧快照覆盖未编辑项。
    if (change.showCustomPermissions)
      value.showCustomPermissions = {
        ...old.showCustomPermissions,
        ...change.showCustomPermissions,
      };
    // 每个会话单独覆盖，恢复继承只移除该会话的设置。
    if (change.contextByChat) {
      value.contextByChat = { ...old.contextByChat };
      for (const [id, visible] of Object.entries(change.contextByChat)) {
        if (visible === null) delete value.contextByChat[id];
        else value.contextByChat[id] = visible;
      }
    }
    // 渲染层不能直接升级历史草稿。仅提升本次明确操作的字段。
    value.appliedPreferences = old.appliedPreferences;
    value.branchPrefixActive = change.branchPrefixDraft===undefined?old.branchPrefixActive:!!change.branchPrefixDraft;
    if (change.preferenceDrafts) {
      if(change.preferenceDrafts.navigation===false)this.navigation.cancel();
      value.preferenceDrafts = { ...old.preferenceDrafts, ...change.preferenceDrafts };
      value.appliedPreferences = { ...old.appliedPreferences, ...change.preferenceDrafts };
    }
    if (change.hooks) value.hooks = { ...old.hooks, ...change.hooks };
    if (change.codexToolRules) {
      value.codexToolRules = { ...old.codexToolRules };
      for (const [source, rules] of Object.entries(change.codexToolRules))
        value.codexToolRules[source] = {
          ...old.codexToolRules?.[source],
          ...rules,
        };
    }
    if (change.codexReadOnly)
      value.codexReadOnly = { ...old.codexReadOnly, ...change.codexReadOnly };
    for (const source of [
      ...Object.keys(change.codexItems ?? {}),
      ...Object.keys(change.codexReadOnly ?? {}),
      ...Object.keys(change.codexToolRules ?? {}),
    ])
      this.chat.revokeTools(source);
    if (change.codexItems)
      value.codexItems = { ...old.codexItems, ...change.codexItems };
    this.db.tx(() => {
      if (old.pause && !value.pause)
        for (const t of this.db.tasks())
          this.db.putTask({ ...t, due: next(t, this.now()) });
      for (const source of new Set([
        ...Object.keys(change.codexItems ?? {}),
        ...Object.keys(change.codexReadOnly ?? {}),
        ...Object.keys(change.codexToolRules ?? {}),
      ])) {
        if (
          old.codexItems?.[source] !== value.codexItems?.[source] ||
          old.codexReadOnly?.[source] !== value.codexReadOnly?.[source] ||
          JSON.stringify(old.codexToolRules?.[source]) !==
            JSON.stringify(value.codexToolRules?.[source])
        )
          this.capabilities.invalidate(source);
      }
      this.db.setPrefs(value);
      if (old.pause !== value.pause) this.rules.pause();
    });
    this.host.refresh();
  }
  /** 入队过程复用同任务并发请求；唯一的计划时间索引防止重复触发。 */
  private enqueue(
    id: string,
    way: Origin,
    plan?: number,
    retry?: string,
    executor?: string,
  ) {
    if (this.stopped) throw new Problem("应用正在退出");
    const same =
      this.running.get(id) ?? this.queue.find((w) => w.task.id === id);
    if (same) return same.run.id;
    const t = this.db.task(id);
    if (t.arch || !t.conn) throw new Problem("请先绑定有效连接");
    const service = this.db.conn(t.conn);
    if (!service.active || service.s !== t.s)
      throw new Problem("请先绑定同类服务的有效连接");
    if (retry && this.db.run(retry).task !== id)
      throw new Problem("重试任务不匹配");
    const r: Run = {
      id: randomUUID(),
      task: id,
      name: t.name,
      s: t.s,
      scope: scopeSummary(t),
      range: t.range,
      version: t.version,
      time: this.now(),
      plan,
      way,
      retry,
      result: "排队中",
      note: "等待执行",
      pages: 0,
      tries: 0,
      n: 0,
    };
    this.db.putRun(r);
    this.queue.push({
      task: t,
      run: r,
      controller: new AbortController(),
      executor: executor ?? (t.s ? "zentao" : "gitlab"),
    });
    return r.id;
  }
  /** 所有触发来源复用同一队列。 */
  trigger(id: string, way: Origin = "手动", retry?: string, executor?: string) {
    const run = this.enqueue(id, way, undefined, retry, executor);
    this.drain();
    this.host.refresh();
    return run;
  }
  /** 全局最多三个任务并行，开跑前检查归档、版本和时段。 */
  private drain() {
    while (!this.stopped && this.running.size < 3 && this.queue.length) {
      const job = this.queue.shift()!;
      const t = this.db.task(job.task.id);
      if (
        t.arch ||
        t.version !== job.task.version ||
        !t.conn ||
        (job.run.plan !== undefined &&
          (this.db.settings().pause || !allowed(t, this.now())))
      ) {
        this.db.putRun({
          ...job.run,
          result: "已跳过",
          note: "计划或配置已变更",
          end: this.now(),
        });
        this.host.refresh();
        continue;
      }
      this.running.set(t.id, job);
      void this.execute(job).finally(() => {
        this.running.delete(t.id);
        this.drain();
        if (!this.stopped) this.host.refresh();
      });
    }
  }
  /** 核对令牌后发起只读查询；过期执行只能保留自己的历史。 */
  private async execute(job: Work) {
    const { task: t, run: r, controller } = job;
    r.started = this.now();
    r.result = "执行中";
    r.note = "验证账号";
    this.db.putRun(r);
    this.host.refresh();
    const c = this.db.conn(t.conn);
    const ctx: Context = {
      signal: controller.signal,
      way: r.way,
      run: r.id,
      deadline: (ts) => {
        if (this.stopped) return false;
        const current = this.db.task(t.id);
        return (
          current.range === t.range &&
          // 休眠恢复时调度器可能已经推进 due，旧请求仍受入队时的下一计划限制。
          (!t.due || t.due > ts) &&
          (!current.due || current.due > ts) &&
          (r.plan === undefined ||
            (!this.db.settings().pause && allowed(current, ts)))
        );
      },
      progress: (p) => {
        if (this.stopped) return;
        r.pages = p.pages;
        r.tries = p.tries;
        r.note = p.scope;
        this.db.putRun(r);
        this.host.refresh();
      },
    };
    try {
      const executor = this.executors.get(job.executor);
      if (!executor) throw new Problem("执行器不可用");
      const token = await this.unlock(c);
      controller.signal.throwIfAborted();
      const rows = await executor(t, c, token, ctx);
      if (this.stopped) return;
      const current = this.db.task(t.id);
      if (
        current.range !== t.range ||
        current.arch ||
        controller.signal.aborted
      ) {
        this.interrupt(r);
        return;
      }
      const previous = this.db.list(t.id);
      r.result = "成功";
      r.end = this.now();
      r.count = rows.length;
      const prior = new Map(previous?.map((x) => [x.key, x]));
      const enriched = rows.map((x) => {
        const old = prior.get(x.key);
        if (!x.matches && !x.s) return x;
        return {
          ...x,
          discovered: old?.discovered ?? r.end,
          reviewSince:
            x.reviewRequested && !x.draft
              ? (old?.reviewSince ?? r.end)
              : undefined,
        };
      });
      const events = compare(previous, enriched, r);
      const visible = events.filter((e) => !e.read);
      r.n = visible.length;
      r.note =
        previous === undefined
          ? "首次完整检查，已建立基准"
          : "已读取全部分页，移出范围 " + (events.length - r.n) + " 条";
      if (r.n) {
        r.summary =
          (t.s ? "禅道" : "GitLab") +
          " · " +
          [...new Set(visible.map((e) => e.type))].join("、") +
          " · " +
          r.n +
          " 条";
        r.delivery =
          current.notify && this.db.settings().alerts ? "待投递" : "静音";
      }
      this.db.tx(() => {
        this.db.replace(t.id, enriched);
        const covered = prepareNotices(this.db, c, r, visible, r.end!);
        this.rules.observe(current, c, r, previous, enriched, covered, visible);
        if (events.some((x) => x.read)) {
          const currentKeys = new Set(
            this.db.checklist().map((row) => row.identity),
          );
          for (const x of events.filter((x) => x.read)) {
            const key = JSON.stringify([c.s, c.host, c.uid, x.key]);
            if (!currentKeys.has(key)) {
              invalidateReminder(
                this.db,
                key,
                this.now(),
                "事项已移出监控范围",
              );
              this.db.dropRecord("follow", key);
            }
          }
        }
        for (const event of events)
          this.db.add({
            ...event,
            identity: JSON.stringify([c.s, c.host, c.uid, event.key]),
          });
        this.db.putTask({
          ...current,
          last: r.end,
          count: rows.length,
          error: undefined,
          errorRun: undefined,
        });
        this.db.putRun(r);
        this.flows.observe(c, previous, enriched);
      });
    } catch (e) {
      if (this.stopped) return;
      const current = this.db.task(t.id);
      if (
        current.range !== t.range ||
        current.arch ||
        controller.signal.aborted
      ) {
        this.interrupt(r);
        return;
      }
      const reason = message(e);
      r.result = "失败";
      r.end = this.now();
      r.note = r.note + " · " + reason;
      r.n = 0;
      r.count = undefined;
      r.summary = undefined;
      r.delivery = undefined;
      if (current.error !== reason) {
        r.summary = (t.s ? "禅道" : "GitLab") + " · " + reason;
        r.delivery =
          current.notify && this.db.settings().alerts ? "待投递" : "静音";
      }
      this.db.tx(() => {
        this.db.putRun(r);
        this.db.putTask({ ...current, error: reason, errorRun: r.id });
        this.rules.unavailable(current,r);
      });
    }
    if (r.delivery === "待投递") this.deliver(r);
    this.rules.tick();
  }
  /** 旧任务执行只改历史，不覆盖新查询范围。 */
  private interrupt(r: Run) {
    this.db.putRun({
      ...r,
      result: "已中断",
      end: this.now(),
      note: "配置已变更或引擎退出，未更新快照",
    });
  }
  /** 发送通知前再次应用静音偏好，通知故障不影响检查结果。 */
  private deliver(r: Run) {
    if (!r.summary) return;
    const routes = this.db.record<Route[]>("noticeRoutes", r.id) ?? [
      { channel: "基础通知" as const, run: r.id, range: r.range },
    ];
    if (!this.db.settings().alerts || !this.db.task(r.task).notify) {
      for (const route of routes)
        trace(this.db, route, this.now(), "静音", "提交前全局或任务通知已关闭");
      this.db.putRun({ ...r, delivery: "静音" });
      return;
    }
    this.db.tx(() => requested(this.db, r.id, routes, this.now()));
    this.host.notify(r.id, r.summary);
  }
  /** 回执仅变更通知状态。 */
  receipt(id: string, ok: boolean | undefined) {
    const delivery = ok === undefined ? "结果未知" : ok ? "已提交" : "投递失败";
    if (this.stopped) return;
    if (id.startsWith("desk:") && !id.startsWith("desk:digest:")) {
      if (
        reminderReceipt(this.db, id, ok ?? false, this.now()) ||
        this.db.tx(() => noticeReceipt(this.db, id, ok, this.now()))
      )
        this.host.refresh();
      return;
    }
    const batch = this.db.record<string[]>("batch", id);
    if (batch) {
      this.db.tx(() => {
        noticeReceipt(this.db, id, ok, this.now());
        for (const key of batch) {
          const run = this.db.run(key);
          if (run.delivery === "待投递") this.db.putRun({ ...run, delivery });
        }
        this.db.dropRecord("batch", id);
      });
      this.host.refresh();
      return;
    }
    if (id.startsWith("desk:")) return;
    const r = this.db.run(id);
    if (r.delivery !== "待投递") return;
    this.db.tx(() => {
      noticeReceipt(this.db, id, ok, this.now());
      this.db.putRun({ ...r, delivery });
      if (ok !== false) this.db.dropRecord("noticeRoutes", id);
    });
    this.host.refresh();
  }
  /** 对于用户主动试查，不写任务快照且允许快速报错。 */
  private async trial<T>(run: (ctx: Context) => Promise<T>) {
    const ctl = new AbortController();
    this.trials.add(ctl);
    try {
      return await run({
        signal: ctl.signal,
        way: "手动",
        run: "preview",
        deadline: () => false,
        progress: () => {},
      });
    } finally {
      this.trials.delete(ctl);
    }
  }
  /** 使用连接的地址和类型再次校验绑定，凭据始终从认证表解析。 */
  private async unlock(c: Connection) {
    if (!c.active) throw new Problem("请先绑定认证");
    const a = this.db.auth(c.authId);
    if (a.host !== c.host || a.s !== c.s) throw new Problem("认证与服务不匹配");
    return this.host.unlock(a);
  }
  /** 令牌更换时中止旧执行，只有实际身份或服务地址变化才重建基准。 */
  private refreshBindings(
    ids: Set<string>,
    before: Authentication,
    after: Authentication,
  ) {
    const changed =
      before.host !== after.host ||
      before.uid !== after.uid ||
      before.user !== after.user;
    for (const t of this.db.tasks()) {
      if (!ids.has(t.conn)) continue;
      this.running.get(t.id)?.controller.abort();
      this.db.putTask({
        ...(changed ? this.reset(t) : t),
        version: t.version + 1,
      });
    }
  }
  /** 所有认证共用名称空间，避免选择时混淆不同来源的账号。 */
  private checkAuthName(name: string, id: string) {
    if (
      [...this.db.auths(), ...this.db.dwsAuths()].some(
        (a) => a.id !== id && a.name === name,
      )
    )
      throw new Problem("认证名称重复");
  }
  /** 绑定或复查本机账号。等待 CLI 时若原引用已被移除，不得再写回。 */
  private async checkDws(cmd: Extract<Request, { op: "bindDws" | "testDws" }>) {
    const prior = cmd.op === "testDws" ? this.db.dwsAuth(cmd.id) : cmd;
    const info = await this.dws.inspect(
      prior.profile,
      cmd.op === "testDws" ? "renew" : "readonly",
    );
    if (this.stopped) throw new Problem("正在退出");
    // 检查期间用户可能已调整消息开关，提交时读取最新配置。
    const current = cmd.op === "testDws" ? this.db.dwsAuth(cmd.id) : undefined;
    const id = current?.id ?? randomUUID();
    const tested = this.now();
    if (!info && cmd.op === "bindDws")
      throw new Problem("请先通过 dws auth login 重新登录");
    // 明确未登录时保留用户选择的引用，清除已失效的时间，防止重开页面误报成功。
    const identity = info ?? {
      ...this.db.dwsAuth(id),
      authenticated: false,
      refreshable: false,
      expires: 0,
      refreshUntil: 0,
    };
    const a = {
      ...identity,
      ...(current?.inbox ? { inbox: current.inbox } : {}),
      ...(current?.relays ? { relays: current.relays } : {}),
      name: prior.name,
      id,
      tested,
      renewalFailed:
        cmd.op === "testDws" &&
        (!identity.authenticated || identity.expires <= tested),
    };
    if (cmd.op === "bindDws") {
      if (this.db.dwsAuths().some((v) => v.profile === a.profile))
        throw new Problem("已添加此 DWS 组织和账号");
      this.checkAuthName(a.name, id);
      if (dwsState(a, a.tested) === "需重新登录")
        throw new Problem("请先通过 dws auth login 重新登录");
    }
    this.db.putDwsAuth(a);
    this.inbox.configure(a);
    this.host.refresh();
    return a;
  }
  /** 独立核验身份与权限。保存时重新核验，禁止用其他地址覆盖共享认证。 */
  private async authenticate(
    data: Credentials,
    save: boolean,
    serviceId?: string,
  ): Promise<Authentication> {
    const prior = data.id ? this.db.auth(data.id) : null;
    if (prior && (prior.s !== data.s || prior.host !== data.host))
      throw new Problem("服务类型或地址变化时请另建认证");
    const who = await this.trial((ctx) =>
      new Reader(data, data.token, ctx).account(true),
    );
    const a: Authentication = {
      name: data.name,
      host: data.host,
      s: data.s,
      id: data.id ?? randomUUID(),
      ...who,
      tested: this.now(),
    };
    if (save) {
      const cipher = await this.host.seal(data);
      if (this.stopped) throw new Problem("正在退出");
      if (prior && this.db.auth(prior.id).cipher !== prior.cipher)
        throw new Problem("认证已更改，请重试");
      if (
        prior &&
        (prior.host !== a.host || prior.uid !== a.uid || prior.user !== a.user)
      )
        this.workspace.checkAuth(prior.id);
      if (prior?.s === jenkins && prior.user !== a.user)
        this.checkBuildReferences(prior.id);
      this.checkAuthName(a.name, a.id);
      this.db.tx(() => {
        // 新服务只填一次名称，任意一项冲突都不能遗留孤立认证。
        if (serviceId && data.s !== jenkins) {
          if (this.db.connections().some((c) => c.name === a.name))
            throw new Problem("服务名称已存在，请换一个名称");
          this.db.putConn({
            ...connection.parse(data),
            id: serviceId,
            authId: a.id,
          });
        }
        this.db.putAuth({ ...a, cipher });
        if (prior) {
          const refs = this.db.connections().filter((c) => c.authId === a.id);
          this.refreshBindings(new Set(refs.map((c) => c.id)), prior, a);
        }
      });
      this.host.refresh();
    }
    return a;
  }
  /** 将服务绑定到明确选择的认证，只使用该认证已验证的根地址。 */
  private connect(data: Extract<Request, { op: "connect" }>["data"]) {
    const prior = data.id ? this.db.conn(data.id) : undefined;
    const auth = this.db.auth(data.authId);
    if (auth.s !== data.s || (prior && prior.s !== data.s))
      throw new Problem("请选择同类服务的认证");
    const id = data.id ?? randomUUID();
    if (this.db.connections().some((c) => c.id !== id && c.name === data.name))
      throw new Problem("连接名称重复");
    this.db.tx(() => {
      this.db.putConn({ ...data, id, host: auth.host });
      if (prior && prior.authId !== auth.id)
        this.refreshBindings(new Set([id]), prior, auth);
    });
    this.host.refresh();
    return this.db.conn(id);
  }
  /** 独立认证与连接测试共用身份检查，避免旧测试结果覆盖新密钥。 */
  private async testAuth(id: string, connId?: string) {
    const a = this.db.auth(id);
    const key = await this.host.unlock(a);
    const who = await this.trial((ctx) =>
      new Reader(a, key, ctx).account(true),
    );
    if (who.uid !== a.uid || who.user !== a.user)
      throw new Problem("登录身份已变化，请重新验证");
    if (
      this.db.auth(id).cipher !== a.cipher ||
      (connId && this.db.conn(connId).authId !== id)
    )
      throw new Problem("认证或连接已变化，请重试");
    this.db.putAuth({ ...a, tested: this.now() });
    this.host.refresh();
    return who.user;
  }
  /** 移除连接前先停用相关任务并隔离在途请求。 */
  private remove(id: string) {
    this.db.tx(() => {
      for (const t of this.db.tasks().filter((t) => t.conn === id)) {
        this.running.get(t.id)?.controller.abort();
        this.db.putTask({
          ...this.reset(t),
          version: t.version + 1,
          on: false,
          conn: "",
          due: null,
        });
      }
      this.db.deleteConn(id);
    });
    this.host.refresh();
  }
  /** 导出白名单字段。迁移时绝不继承密钥或运行状态。 */
  export(): Backup {
    return backup.parse({
      version: 1,
      alerts: this.db.settings().alerts,
      connections: this.db.connections(),
      tasks: this.db.tasks().filter((t) => !t.arch),
    });
  }
  /** 导入使用新编号和未验证连接，重名项跳过，不替换本机已存在的任务。 */
  import(data: Backup, commit: boolean): ImportPlan {
    const tasks = new Set(this.db.tasks().map((t) => t.name));
    const connections = new Set(this.db.connections().map((c) => c.name));
    const empty =
      tasks.size === 0 &&
      connections.size === 0 &&
      this.db.auths().length === 0 &&
      this.db.dwsAuths().length === 0 &&
      !this.db.telegramBots().length;
    const plan: ImportPlan = {
      names: [],
      skip: 0,
      connections: [],
      skippedTasks: [],
      skippedConnections: [],
      unbound: [],
    };
    const links = new Map<string, Binding>();
    const added: Task[] = [];
    // 先迁移全部连接，保留尚未关联任务的配置。重名项不映射到本机已授权的账号。
    for (const source of data.connections) {
      if (connections.has(source.name)) {
        plan.skippedConnections.push(source.name);
        continue;
      }
      connections.add(source.name);
      plan.connections.push(source.name);
      links.set(source.id, {
        ...connection.parse(source),
        id: randomUUID(),
        authId: "",
      });
    }
    for (const source of data.tasks) {
      if (tasks.has(source.name)) {
        plan.skippedTasks.push(source.name);
        continue;
      }
      const conn = links.get(source.conn)?.id ?? "";
      if (!conn) plan.unbound.push(source.name);
      tasks.add(source.name);
      plan.names.push(source.name);
      added.push({
        ...draft.parse(source),
        id: randomUUID(),
        conn,
        on: false,
        arch: false,
        range: 1,
        version: 1,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        due: null,
      });
    }
    plan.skip = plan.skippedTasks.length;
    if (commit && (added.length || links.size)) {
      this.db.tx(() => {
        for (const c of links.values()) this.db.putConn(c);
        for (const t of added) this.db.putTask(t);
        if (empty)
          this.db.setPrefs({ ...this.db.settings(), alerts: data.alerts });
      });
      this.host.refresh();
    }
    return plan;
  }
  /** 换账号和删除前防止收藏、预设引用失效或失去正在跟踪的构建。 */
  private checkBuildReferences(id: string) {
    if (this.db.builds(true).some((r) => r.authId === id))
      throw new Problem("仍有构建正在跟踪，请稍后操作");
    if (this.db.buildPresets().some((p) => p.authId === id))
      throw new Problem("请先移除引用此账号的构建预设");
    if (this.db.buildFavorites().some((t) => t.authId === id))
      throw new Problem("请先在常用构建中取消此账号的任务收藏");
  }
  /** 主进程私有的窗口销毁消息，不提供可由页面传入的关窗凭据。 */
  releaseProjectAccess(){
    this.codexAccounts.network.health.cancel();
    this.chat.projectAccess.close();
  }
  /** 只处理约定的业务操作，所有跨进程输入须再次校验。 */
  async handle(input: Request, selectedPath?: string | string[]): Promise<unknown> {
    if (this.stopped) throw new Problem("引擎已停止");
    const m = request.parse(input);
    if (this.db.development) checkDevelopmentRequest(this.db.development, m, selectedPath);
    if (m.op === "chatFolderPick")
      return this.chat.handle(m, Array.isArray(selectedPath) ? selectedPath : []);
    if (Array.isArray(selectedPath)) throw new Problem("此操作不支持多个目录");
    if (m.op === "modelProxyHealth") {
      const { health } = this.codexAccounts.network;
      if (m.action.kind === "cancel") {
        health.cancel(m.action.id);
        return [];
      }
      return health.run(m.action, selectedPath);
    }
    if (m.op==="orbitMarket") return orbitMarket(this.db,m.action,selectedPath==="confirmed-market");
    if (m.op==="nativeProvider") return nativeProvider(this.codexAccounts,m,selectedPath,()=>this.chat.pulse().running);
    if(m.op==="dataImport")return this.imports.handle(m.action,selectedPath);
    if(m.op==="treePolicy")return this.chat.projectAccess.worktrees.policy(m.action,selectedPath);
    if(m.op==="treeExcess")return this.chat.projectAccess.worktrees.excess(m.created);
    if(m.op==="treeChat"){
      const id=await this.chat.projectAccess.worktrees.newChat(m);
      this.host.chatChanged?.("chat",id);
      return id;
    }
    if(m.op==="workspaceRuntime")return runtimes(this.db,this.codexAccounts,m,selectedPath);
    if(m.op==="nativeMcp")return this.nativeMcp.handle(this.codexAccounts,m,
      () => this.db.settings().appliedPreferences?.plugins !== false,this.host.mcpConsent);
    if(m.op==="localMcp")return this.localMcp.handle(m,selectedPath);
    if(m.op==="standaloneChat")return standalone(this.db,m.action,selectedPath);
    if(m.op==="hostSettings")return inspectHost(this.db,this.codexAccounts,m);
    if(m.op==="hostProfile"){
      const a=m.action;
      const unbound=a.kind==="apply"&&(a.enabled||a.sendInstructions&&a.instructions||Object.values(a.style).some(s=>s!=="默认"))&&!profileTarget(this.codexAccounts,m.host).identity;
      const checked=unbound?await verifySettingsLogin(this.codexAccounts,m.host,async c=>c.identity):undefined;
      return this.db.tx(()=>hostProfile(this.db,this.codexAccounts,m,selectedPath==="confirmed-agents",checked));
    }
    if (m.op === "chatInventory") return this.db.chatInventory();
    if (m.op === "chatBatch") {
      if (selectedPath!=="confirmed-batch") throw new Problem("请在桌面窗口重新确认本机聊天操作");
      const index=new Map(this.db.chatInventory().items.map(i=>[i.id,i.stamp]));
      const skipped:{id:string;reason:string}[]=[];
      // 重用单条处理路径，运行中、排队、待恢复的项目和外部文件仍受原有保护。
      for(const item of m.selected){
        try{
          if(index.get(item.id)!==item.stamp) throw new Problem("范围或记录已变化");
          if (m.archive && this.db.chatThread(item.id).archived) throw new Problem("已归档");
          this.chat.checkBatch(item.id);
          this.chat.handle(m.archive ? {op:"chatUpdate",id:item.id,data:{archived:true}} : {op:"chatDelete",id:item.id});
        }catch(e){
          skipped.push({id:item.id,reason:e instanceof Problem?e.message:"操作失败，请刷新核对"});
        }
      }
      return {done:m.selected.length-skipped.length, skipped};
    }
    if (m.op === "chatStorage") return this.db.chatStorage(m.action, selectedPath);
    if(m.op==="chatRecoveryStop")return this.chat.projectAccess.recovery.stop(m.batch);
    if(m.op==="chatRecoveryList")return this.chat.projectAccess.recovery.list();
    if(m.op==="chatRecoverWrite"){
      if(!selectedPath)throw new Problem("恢复仅允许由桌面主窗口确认");
      try{return await this.chat.projectAccess.recovery.submit(m,selectedPath)}
      finally{this.host.chatChanged?.("chat",m.batch)}
    }
    if (m.op === "chatWorktrees") return this.chat.projectAccess.worktrees.list(m);
    if (m.op === "chatWorktreeOpen") return this.chat.projectAccess.worktrees.open(m);
    if (m.op === "chatWorktree") {
      if (!selectedPath) throw new Problem("Worktree 操作仅允许由桌面主窗口确认");
      return this.chat.projectAccess.worktrees.manage(m, selectedPath);
    }
    if(m.op==="chatTurnApply"){
      if(!selectedPath)throw new Problem("轮次文件修改仅允许由桌面主窗口确认");
      return this.chat.projectAccess.applyTurn(m,selectedPath);
    }
    if (m.op === "chatDevelopmentPublish") {
      if (!selectedPath) throw new Problem("回写仅允许由桌面主窗口确认");
      return this.chat.projectAccess.publish(m, selectedPath);
    }
    if (m.op === "chatNativeDecision") {
      if (!selectedPath) throw new Problem("原生审批仅允许由桌面主窗口发起");
      return this.chat.nativeDecision(m, selectedPath);
    }
    if (m.op === "chatAccessSet" && selectedPath)
      return this.chat.projectAccess.select(m, selectedPath);
    if (m.op === "chatProjectSend" && selectedPath === "desktop")
      return this.chat.projectSend(m);
    switch (m.op) {
      case "patchBranches":
    case "patchCombine":
    case "patchVerify":
    case "patchFreeze":
      case "patchPreview":
      case "patchInspect":
      case "patchDecide":
      case "patchHistory":
      case "patchCheck":
      case "patchEvidence":
        return this.patches.handle(m, selectedPath);
      case "labCheck":
      case "labRequest":
      case "labRevoke":
        return this.lab.desktop(
          m,
          m.op === "labRequest" && m.entry.kind === "skill"
            ? this.capabilities.scriptCard(m.entry.ref)
            : undefined,
        );
      case "draftChange":return this.discussions.change(m);
      case "draftPreview":
      case "draftGenerate":
      case "draftManual":return this.discussions.handle(m);
      case "draftMaterials":return discussionSource(this.db,m).rows;
      case "draftIndex":return this.db.discussions.index(m.thread,m.offset);
      case "draftRead":return this.db.discussions.read(m.thread,m.id);
      case "demandMode":
        if(m.enabled===false)this.rules.disableDrafts();
        return this.demands.handle(m);
      case "demandRemoval":
      case "demandRemove":
      case "demandTrace":
      case "demandSegments":
      case "demandPatterns":
      case "demandTrial":
      case "demandMetrics":
    case "demandIndex":
      case "demandSuggestion":
    case "demandSync":
    case "demandHistory":
    case "demandCapture":
    case "demandSourceMatch":
    case "demandDocument":
    case "demandSearch":
      case "demandRead":
      case "demandPosition":
      case "demandProgress":
      case "demandStop":
      case "demandPreview":
      case "demandDecide":
        if ((m.op==="demandDecide"||m.op==="demandPreview")&&"dws" in m.action&&m.action.dws&&selectedPath!=="desktop")
          throw new Problem("钉钉摘录只能在桌面主窗口核对");
        return this.demands.handle(m);
      case "knowledgeModels":
      case "knowledgeBuild":
      case "knowledgeCancel":
      case "knowledgeUnindex":
        return this.knowledge.handle(m,selectedPath);
      case "knowledgeIndex":
      case "knowledgeBind":
      case "knowledgeRevoke":
      case "knowledgeSearch":
      case "knowledgeClean":
      case "memoryList":
      case "memoryImpact":
      case "memoryPropose":
      case "memoryCorrect":
      case "memoryChange":
        try {
          return await this.knowledge.handle(m, selectedPath);
        } finally {
          if (
            !["knowledgeIndex", "knowledgeSearch", "memoryList", "memoryImpact"].includes(m.op)
          )
            this.reviews.invalidateReading();
        }
      case "capIndex":
      case "capPreview":
      case "capInstall":
      case "capCopy":
      case "capUpgrade":
      case "capToggle":
      case "capInspect":
      case "capProbe":
      case "capTrust":
      case "capRevoke":
        return this.capabilities.handle(m, selectedPath);
      case "gitPreparation":
        return this.gitPreparation.handle(m.action,selectedPath);
      case "codeNavigation":
        return this.navigation.handle(m.action,selectedPath);
      case "reviewLink":
      case "reviewScope":
      case "reviewFile":
        return this.reviews.settings(m,selectedPath==="confirm-review-file");
      case "reviewList":
      case "reviewRole":
      case "reviewImport":
      case "reviewRead":
      case "reviewDraft":
      case "reviewPreview":
      case "reviewDecision":
      case "reviewControl":
        return this.reviews.handle(m);
      case "chatProxy":
        if (m.expected !== undefined && m.expected !== this.codexAccounts.configureProxy())
          throw new Problem("当前代理已更改，请重新打开模型设置");
        return this.codexAccounts.configureProxy(m.address);
      case "codexLogin":
      case "codexAccounts": {
        const result = await this.codexAccounts.network.run(true, () => this.codexAccounts.handle(m));
        if(m.op==="codexAccounts"&&m.action.kind==="logout"){
          const id=m.action.id;
          this.chat.projectAccess.invalidate(g=>g.choice.codexAuthId===id);
        }
        return result;
      }
      case "chatHandoffList":
      case "chatHandoffCheck":
      case "chatHandoffSend":
      case "chatHandoffCancel":
        if(m.op==="chatHandoffSend"&&selectedPath!=="desktop")throw new Problem("交接只能通过桌面主窗口确认");
        return this.chat.handoff(m, (id,turns)=>this.demands.handoff(id,turns));
      case "chatUsage":
      case "chatQuota":
      case "chatProviders":
      case "chatModels":
      case "chatCodexShortcuts":
      case "chatCodexTools":
      case "chatToolDecision":
      case "chatToolRevoke":
      case "chatToolManual":
      case "chatCodexDirectory":
      case "chatCodexSkills":
      case "chatCodexModes":
      case "chatCodexEfforts":
      case "chatPrices":
      case "chatTest":
      case "chatSaveProvider":
      case "chatRemoveProvider":
      case "chatDefault":
      case "chatList":
      case "chatProjectDetail":
      case "chatSaveProjectInstructions":
      case "chatResourceIndex":
      case "chatMentions":
      case "chatMentionRead":
      case "chatSearch":
      case "chatMaterials":
      case "chatHistoryStats":
      case "chatContent":
      case "chatRecall":
      case "chatRead":
      case "chatProgress":
      case "chatFolders":
      case "chatFolderDiscard":
      case "chatFolderFiles":
      case "chatSourceList":
      case "chatSourceRead":
      case "chatSourceIDE":
      case "chatFolderRead":
      case "chatProject":
      case "chatArchiveProject":
      case "chatUpdate":
      case "chatDelete":
      case "chatFork":
      case "chatSend":
      case "chatSendPreview":
      case "chatAccessSet":
      case "chatTurnDiff":
      case "chatGitSummary":
      case "chatDevelopmentDiff":
      case "chatAccessCancel":
      case "chatAccessRevoke":
      case "chatProjectSend":
      case "chatQueue":
      case "chatQueueTake":
      case "chatAnswer":
      case "chatStop":
        return this.chat.handle(m);
      case "chatRemoveProject": {
        const result=await this.chat.handle(m);
        this.reviews.invalidateReading();
        return result;
      }
      case "ciCatalog":
        return this.workspace.cacheJobs(
          m,
          (await this.builds.handle(m)) as JobView[],
        );
      case "ciMapping":
      case "ciDetails":
      case "ciHistory":
      case "ciRunInputs":
      case "ciRunFeedback":
      case "ciOpen":
      case "ciFavorite":
      case "ciSave":
      case "ciRename":
      case "ciRemove":
      case "ciStopTracking":
      case "ciSubmit":
        return this.builds.handle(m, selectedPath);
      case "readScope":
        this.db.readScope(m.source, m.through);
        this.host.refresh();
        return;
      case "history":
        return this.db.history(m);
      case "detail":
        return m.kind === "log"
          ? { log: this.db.run(m.id) }
          : { item: this.db.change(m.id) };
      case "diagnosticFacts":
        return this.db.diagnostics(
          this.now(),
          this.queue.length,
          this.running.size,
        );
      case "monitor":
        return this.db.monitor();
      case "templates":
      case "templateSave":
      case "templateReset":
      case "snippets":
      case "snippetImport":
      case "snippetRemove":
        return localTemplates(this.db, this.reviews, m);
      case "modelEvidence":
        return this.db.modelEvidence();
      case "toolPermissions":
        return this.chat.toolPermissions();
      case "diskReport":
        return deviceStorage(this.db, this.chat.projectAccess.worktrees);
      case "treeCheck":
        return this.chat.projectAccess.worktrees.check(m);
      case "hookLog":
        if (m.clear) this.hookLog = [];
        return this.hookLog.slice();
      case "desktopPulse": {
        const prefs = this.db.settings();
        const failed = this.db.tasks().filter((t) => !t.arch && !!t.error);
        const builds = this.db.builds(true);
        return {
          ...this.chat.pulse(),
          failed: failed.length,
          failedId: failed[0]?.id,
          checking: this.running.size,
          checkingId: this.running.keys().next().value,
          builds: builds.length,
          buildsId: builds[0]?.id,
          mode: prefs.mode,
          pinned: prefs.miniPinned !== false,
          ...(prefs.miniPet && prefs.miniPet !== "none" &&
            {pet: {id:prefs.miniPet, size:prefs.petSize ?? 60}}),
        };
      }
      case "trayState":
        return {
          prefs: this.db.settings(),
          unread:
            this.db.unread()[0] +
            this.inbox.snapshot().dwsMessages.filter((x) => !x.read).length,
        };
      case "noticePolicy":
        this.db.putRecord("settings", "policy", m.data);
        this.host.refresh();
        return;
      case "reminderIndex":
        return reminderIndex(this.db, m.key);
      case "reminderReview":
        reviewReminder(this.db, m.id);
        this.host.refresh();
        return;
      case "follow": {
        const x =
          this.db.checklist().find((x) => x.identity === m.key) ??
          extraTodos(this.db, m.key).find((x) => x.identity === m.key);
        if (!x) throw new Problem("事项已移出清单");
        saveFollow(this.db, x, m.data, this.now());
        this.host.refresh();
        return;
      }
      case "workSchedule":
      case "workScheduleSave": {
        const view = workSchedule(this.db, this.workspace.index(), this.demands.scheduleSources(),
          this.now(), m.op === "workScheduleSave" ? m : undefined);
        if (m.op === "workScheduleSave") this.host.refresh();
        return view;
      }
      case "remoteFile":
        return this.workspace.remoteFiles.handle(m,selectedPath);
      case "workMatch":
      case "deliveryNodes":
      case "deliveryBuilds":
      case "deliveryCheck":
      case "deliveryRead":
      case "deliveryPreview":
      case "deliveryFreeze":
      case "workDelivery":
      case "workIndex":
      case "workSave":
      case "workRemove":
      case "workSync":
      case "workOpen":
      case "mrInspect":
      case "ciInspect":
      case "repoSelect":
      case "repoGrant":
      case "repoRefresh":
      case "repoRemove":
      case "repoOpen":
        return this.workspace.handle(m);
      case "briefFacts":
      case "briefList":
      case "briefSave":
      case "briefRemove":
      case "briefExport":
      case "taskSeed":
      case "taskSeeds":
      case "seedRemove":
        return handleBrief(this.db, m, this.now(), () => this.host.refresh());
      case "briefBuildOpen": {
        const b = this.db.build(m.id);
        if (!b || !b.number) throw new Problem("构建缺少远端编号");
        return this.builds.handle({
          op: "ciOpen",
          job: b.job,
          authId: b.authId,
          user: b.user,
          number: b.number,
        });
      }
      case "noticeExecution":
      case "noticeTrail":
      case "ruleIndex":
      case "rulePreview":
      case "ruleSave":
      case "ruleDisable":
      case "ruleRemove":
      case "shortcutGet":
      case "shortcutSave":
      case "serviceScripts":
      case "serviceSave":
      case "serviceRemove":
      case "serviceStatus":
      case "serviceInfo":
      case "serviceStart":
      case "serviceStop":
        return this.rules.handle(m);
      case "recipeIndex":
      case "recipeSave":
      case "recipeExtract":
      case "recipePlan":
      case "flowReplay":
      case "flowCopy":
        return this.flows.templates.handle(m);
      case "flowSkillImpact":
      case "flowSkillUpgrade":
      case "flowSkillTrial":
      case "flowSkills":
      case "flowFeedback":
      case "flowSkillSave":
      case "flowSkillToggle":
      case "flowIndex":
      case "flowAgentRead":
      case "flowSearch":
      case "flowTrial":
      case "flowAgent":
      case "flowAgentRemove":
      case "flowPlan":
      case "flowSave":
      case "flowPreview":
      case "flowStart":
      case "flowRead":
      case "flowResumeView":
      case "flowControl":
      case "flowStep":
      case "flowProof":
      case "flowReview":
      case "flowModelPreview":
      case "flowModel":
      case "flowSignView":
      case "flowRecheck":
      case "flowSign":
        return this.flows.handle(m);
      case "state": {
        const snapshot = this.db.snapshot(true),
          flows = snapshot.flowHome!;
        const actions = dailyActions(
          [...(snapshot.checklist ?? []), ...extraTodos(this.db)],
          flows.rows,
          this.now(),
        );
        return {
          ...snapshot,
          daily: actionHome(actions, flows.waiting - flows.rows.length),
          ...this.inbox.snapshot(),
          telegramBots: this.telegram.snapshot(),
          codexAccounts: this.codexAccounts.list(),
        };
      }
      case "telegramPrepare":
      case "telegramBind":
      case "telegramRename":
      case "telegramChat":
      case "telegramChatChoice":
      case "telegramSwitchModel":
      case "telegramTest":
      case "telegramRemove":
      case "telegramRoute":
        return this.telegram.handle(m);
      case "dwsOptions": {
        const auth = { ...this.db.dwsAuth(m.id), inbox: m.data };
        // 关闭来源同时收回所有对应的转发权限，重新监听时不能自动恢复外发。
        auth.relays = auth.relays?.map((route) => {
          const direct = route.direct && m.data.direct,
            mention = route.mention && m.data.mention;
          if (direct === route.direct && mention === route.mention)
            return route;
          this.telegram.invalidate(auth.id, route.bot);
          return {
            ...route,
            direct,
            mention,
            reply: route.reply && (direct || mention),
          };
        });
        this.db.putDwsAuth(auth);
        this.inbox.configure(auth);
        this.host.refresh();
        return;
      }
      case "dwsHistory":
        if(selectedPath!=="desktop")throw new Problem("历史消息只能在桌面主窗口手动补查");
        return this.inbox.history(m.id,m.end);
      case "readDws":
        return this.inbox.read(m.id, m.ids);
      case "save":
        return this.save(m.data, m.id);
      case "archive": {
        const t = this.db.task(m.id);
        this.db.putTask({
          ...t,
          on: false,
          due: null,
          arch: m.value,
          version: t.version + 1,
        });
        if (m.value) this.running.get(m.id)?.controller.abort();
        this.host.refresh();
        return;
      }
      case "pref":
        return this.preferences(m.data);
      case "list":
        return this.db.list(m.id) ?? [];
      case "run":
        return this.trigger(m.id, m.retry ? "重试" : "手动", m.retry);
      case "all": {
        const tasks = this.db.tasks().filter((t) => t.on && !t.arch && t.conn);
        for (const t of tasks) this.trigger(t.id);
        return tasks.length;
      }
      case "preview": {
        const c = this.db.conn(m.data.conn);
        if (c.s !== m.data.s || !c.active)
          throw new Problem("请选择已绑定的连接");
        const key = await this.unlock(c);
        return this.trial((ctx) => collect(m.data, c, key, ctx));
      }
      case "dwsAccounts":
        return this.dws.accounts();
      case "bindDws":
      case "testDws":
        return this.checkDws(m);
      case "authenticate":
        return this.authenticate(m.data, m.save);
      case "addService": {
        const id = randomUUID();
        await this.authenticate(m.data, true, id);
        return this.db.conn(id);
      }
      case "testAuth":
        return this.testAuth(m.id);
      case "removeAuth":
        this.workspace.checkAuth(m.id);
        this.checkBuildReferences(m.id);
        this.db.deleteAuth(m.id);
        this.telegram.invalidate(m.id);
        this.inbox.remove(m.id);
        this.host.refresh();
        return;
      case "connect":
        return this.connect(m.data);
      case "test": {
        const c = this.db.conn(m.id);
        if (!c.active) throw new Problem("请重新绑定认证");
        return this.testAuth(c.authId, c.id);
      }
      case "remove":
        return this.remove(m.id);
      case "read":
        this.db.mark(m.value, m.id);
        this.host.refresh();
        return;
      case "cleanupInspect":
      case "cleanupCancel":
      case "cleanupApply": {
        const result = this.db.retention.handle(m, this.db, this.now());
        if (m.op === "cleanupApply") this.host.refresh();
        return result;
      }
      case "portableStatus":
      case "portableWrite":
      case "portableStop":
      case "portableInspect":
      case "portableApply":
      case "portableCancel":
      case "portableJobs":
      case "portableBind":
      case "portableDiscard":
      case "portableHistory":
      case "portableRead":
        return this.portable.handle(m, selectedPath);
      case "assetList":
        return this.db.assets.read(this.db);
      case "export":
        return this.export();
      case "import":
        return this.import(m.data, m.commit);
      case "retryNotice": {
        const run = this.db.run(m.id);
        if (run.delivery !== "投递失败") throw new Problem("通知无需重试");
        const pending: Run = { ...run, delivery: "待投递" };
        this.db.putRun(pending);
        this.deliver(pending);
        this.host.refresh();
        return;
      }
      case "open": {
        const row = m.change
          ? this.db.change(m.id)
          : this.db.list(m.id)?.find((i) => i.key === m.key);
        if (!row) throw new Problem("找不到该单据");
        const t = this.db.task("task" in row ? String(row.task) : m.id);
        const c = this.db.conn(t.conn);
        if (!c.active || row.s !== c.s) throw new Problem("原连接已改变");
        this.host.open(original(c.host, row.url));
        return;
      }
      default:
        throw new Problem("不支持的操作");
    }
  }
  /** 汇总现有执行者持有的任务，不读取正文、不触发补查，排队和执行使用同一条运行记录。 */
  work(){
    const work:import("@orbit/protocol").EngineTask[]=[];
    for(const {task,run} of [...this.running.values(),...this.queue])
      work.push({kind:"监控",id:run.id,target:task.id,stage:run.result,since:run.started??run.time});
    work.push(...this.chat.work(),...this.builds.work());
    for(const id of this.rules.activeIds())work.push({kind:"自动化",id,stage:"执行中"});
    for(const row of this.db.summaries.active())
      work.push({kind:"流程",id:row.id,stage:row.phase,since:row.started});
    const agents=this.agents.status();
    for(const id of agents.active)work.push({kind:"智能体",id,stage:"执行中"});
    for(const {id} of agents.queued)work.push({kind:"智能体",id,stage:"排队中"});
    return work;
  }
  /** 显式退出受主进程期限约束，确认账本落库后才关闭数据库。 */
  shutdown(timeoutMs: number) {
    if (this.shutdownJob) return this.shutdownJob;
    if (this.stopped) return Promise.resolve();
    this.stopServices();
    this.shutdownJob = Promise.all([this.agents.shutdown(timeoutMs), this.codexAccounts.close()])
      .then(() => undefined)
      .finally(() => this.db.close());
    return this.shutdownJob;
  }
  /** 同步关闭供本机测试和直接销毁使用，在途结果不明时保留占额。 */
  close() {
    if (this.stopped) return;
    this.stopServices();
    try {
      void this.codexAccounts.close().catch(() => {});
      this.agents.close();
    } finally {
      this.db.close();
    }
  }
  /** 退出中断未提交的执行并停止所有定时器。 */
  private stopServices() {
    if (this.stopped) return;
    this.stopped = true;
    this.patches.close();
    this.navigation.cancel();
    this.knowledge.files.vectors.close();
    this.reviews.close();
    this.portable.close();
    this.rules.close();
    this.workspace.close();
    this.flows.close();
    this.chat.close();
    this.builds.close();
    this.telegram.close();
    this.inbox.close();
    clearInterval(this.timer);
    for (const c of this.trials) c.abort();
    for (const w of [...this.queue, ...this.running.values()]) {
      w.controller.abort();
      this.interrupt(w.run);
    }
  }
}
