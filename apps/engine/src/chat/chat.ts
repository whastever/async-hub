import type { UsageLink } from "../models/request-meter";
import {projectSource} from "../development/project-source";
import { generationDefaults } from "../settings/host-settings";
import { ChatStream, endedFrame } from "./chat-stream";
import { ChatIdle, ChatQuestions } from "./chat-interaction";
import { usesModelProxy } from "@orbit/protocol";
import { ChatHandoffs,type ApprovedHandoff,type HandoffCommand,type HandoffDemands } from "./chat-handoff";
import {ChatMaterialChecks,outboundFiles,outgoingContext,replayInput} from "./chat-materials";
import { runDirect } from "../development/project-direct";
import { fingerprint } from "../agent/agent-access";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  Problem,
  directApproval,
  type KnowledgeSource,
  type ToolReview,
  type CodexTool,
  enabledModels,
  matchesConnection,
  canReceiveQuestions,
  modelRequestIssue,
  codexEnabled,
  modelRoute,
  incompatibleHistory,requiresHandoff,
  promptInput,
  sameDestination,
  compatibleSteer,
  chatSuggestion,
  followUp,
  type ChatChoice,
  type ModelAccess,
  type ModelProvider,
  type ChatRequest,
  type ChatThread,
  type ChatTurn,
  type ProviderInput,
} from "@orbit/protocol";
import type { Store, StoredProvider } from "../store";
import type { Host } from "../engine";
import { discoverModels, fetchPrices, generate, generateFollowUp, reviewModel } from "../models/model-api";
import { ChatMentions, chatProjectScope } from "./chat-mentions";
import { chatResources } from "./chat-resources";
import { primaryFolderId, ProjectFolders } from "../development/project-folders";
import { ProjectAccess, type Grant } from "../development/project-access";
import { ReadScopeError } from "../development/project-codex";
import { Knowledge } from "../skills/knowledge";
import { historyStats, restoreImageErrors, DeliveredReplies } from "../codex/codex-history-stats";
import { ChatUpdates } from "./chat-updates";
import type { Queue, QueueItem } from "./chat-delivery";
import { CodexAccounts } from "../codex/codex-accounts";
import {
  executeCodexTool,
  listCodexTools,
  codexDirectory,
  codexEfforts,
  codexSkills,
  codexModes,
  reviewAccount,
  readQuota,
} from "../codex/codex";

/** 按来源隔离生图样本，只保留最近九次耗时，不扫描包含图片的对话历史。 */
function imageHistory(db: Store, choice: ChatChoice, append?: number[]) {
  const key = JSON.stringify([choice.providerId, choice.codexAuthId, choice.protocol, choice.model]);
  try {
    const stored = db.record<unknown>("chatImageDurations", key);
    const samples: number[] = Array.isArray(stored)
      ? stored.filter(ms => Number.isSafeInteger(ms) && ms > 0).slice(-9)
      : [];
    if (append?.length) db.putRecord("chatImageDurations", key, [...samples, ...append].slice(-9));
    return samples;
  } catch {
    // 辅助统计损坏或不可写时仍要交付成图。
    return [];
  }
}

type ProjectSend = Extract<ChatRequest, { op: "chatProjectSend" }>;
// 旧数据没有权限字段。损坏的字段不允许按旧会话重放。
const segmentRecord = z
  .object({
    segment: z.uuid().optional(),
    snapshot: z
      .strictObject({
        worktree: z.uuid().optional(),
        direct: directApproval.optional(),
        development: z.strictObject({
          revision: z.int().nonnegative(),
          kind: z.enum(["edit", "review", "verify"]),
        }).optional(),
        folderId: z.uuid(),
        name: z.string().min(1),
        captured: z.int().nonnegative(),
        files: z.int().nonnegative(),
        excluded: z.int().nonnegative(),
      })
      .optional(),
  })
  .refine(({ snapshot, segment }) =>
    !snapshot || (!!segment && (!snapshot.worktree || !!snapshot.direct) && !(snapshot.direct && snapshot.development)),
  );
type Job = {
  dispatch?: ReturnType<Store["delivery"]["start"]>;
  steering?: ReturnType<Store["delivery"]["start"]>;
  expectedAccount?:string;
  reviewedPreference?:string;
  checkHandoff?:()=>void;
  checkpointTimer?:ReturnType<typeof setTimeout>;
  // 新会话收到正式轮次编号之前，停止操作只关联这次发送，不写入历史。
  requestId?: string;
  verify?: boolean;
  project?: Grant;
  updates?: ChatUpdates;
  remember?: () => void;
  // 只在内存中传递本次剩余额度，重试、恢复和分支均不重新获得授权。
  remaining?: number;
  steerReady?: boolean;
  idle?: ChatIdle;
  background?: boolean;
  native?: import("../codex/native-approvals").NativeApprovals;
  // 审批弹窗进入校验状态也会刷新，只对新增的请求提醒一次。
  notified?: Set<string>;
  review?: ToolReview;
  decide?: (ok: boolean) => void;
  turn: ChatTurn;
  binding?: ChatUpdates["binding"];
  revision: number;
  stream: ChatStream;
  controller: AbortController;
  timer?: NodeJS.Timeout;
  // 只有 Telegram 发起的轮次才将终态交还给发起私聊。
  onFinish?: (turn: ChatTurn) => void;
};
type Send = Extract<ChatRequest, { op: "chatSend" }>;

/** 只向渲染进程报告可处理的错误，原始异常可能包含请求地址、凭据或响应片段。 */
function failure(e: unknown, signal: AbortSignal) {
  if (signal.aborted) return "请求超时，请检查网络或更换模型";
  return e instanceof Problem
    ? e.message
    : "无法连接模型服务，请检查网络和 API 根地址";
}

/** 对话独立于任务调度和工作台快照。每个会话串行生成，切换页面不打断其他会话。 */
export class Chat {
  readonly projectAccess: ProjectAccess;
  // 只在当前引擎内保留授权，按来源、会话和工具签名区分。
  private grants = new Map<string, Set<string>>();
  // 连接为短连接，只记录上次主动读取的结果，不当作实时在线证明。
  private probes = new Map<string, { time: number; count: number; failed: boolean }>();
  // 只有本进程有权调度。重启加载的是暂停的待发内容，不继承上一次的项目授权。
  private queues = new Map<string, Queue>();
  private jobs = new Map<string, Job>();
  // 建议不占用会话生成锁，用户随时可以继续发送或删除会话。
  private suggestions = new Map<string, { controller: AbortController; provider: string }>();
  // 终态写入失败时保留当前回复供复制，避免后台异常中断任务引擎或重复扣费。
  private unsaved = new Map<string, ChatTurn>();
  private stopped = new AbortController();
  // 启动预热和同时进入页面的目录查询共用一个请求，不缓存账号或凭据。
  private catalogs = new Map<string, ReturnType<typeof codexEfforts>>();

  /** 只上传运行身份，私聊不提供会话入口，等待确认的历史队列仍归原会话。 */
  work(){
    const result:import("@orbit/protocol").EngineTask[]=[];
    for(const [id,job] of this.jobs){
      const target=job.turn.privateChannel?undefined:id;
      result.push({kind:"对话",id:job.turn.id,target,since:job.turn.time,
        stage:job.review||job.native?.views().length?"等待处理":job.controller.signal.aborted?"停止中":"执行中"});
      if(job.steering)result.push({kind:"引导",id:job.steering.id,target,stage:"等待回执"});
    }
    for(const [id,queue] of this.queues){
      if(queue.items.length)result.push({kind:"消息队列",id,target:id,
        stage:(queue.paused||queue.restored?"暂停待核对":"等待发送")+" · "+queue.items.length+" 条"});
    }
    return result;
  }
  /** 迷你窗只获得计数。主进程根据当前仍在运行的会话定位，不接受路径或任意编号。 */
  pulse() {
    const active = [...this.jobs].filter(([, j]) => !j.onFinish);
    const waiting = active.filter(([, j]) => j.review || j.native?.views().length);
    return {
      running: active.length,
      waiting: waiting.length,
      runningId: active[0]?.[0],
      waitingId: waiting[0]?.[0],
    };
  }

  /** 数据库和系统凭据通道由所属引擎提供。 */
  constructor(
    private db: Store,
    private host: Host,
    private now: () => number,
    private readonly knowledge = new Knowledge(db,now),
    private accounts = new CodexAccounts(db, now),
  ) {
    this.receipts=new DeliveredReplies(db,accounts,now);
    this.queues = db.delivery.restore();
    this.mentions = new ChatMentions(db, this.knowledge);
    this.materials=new ChatMaterialChecks(db,accounts,this.mentions,now);
    this.folders = new ProjectFolders(db);
    this.projectAccess = new ProjectAccess(
      db,
      accounts,
      (choice) => this.checkChoice(choice),
      (id) => this.mutable(id),
      (id) => {
        const queue = this.queues.get(id);
        if (queue) {
          queue.revoked = true;
          queue.paused = "项目授权已撤销，请取回或移除原消息";
        }
        const job = this.jobs.get(id);
        if (job?.project) this.stop(id, job.turn.id);
      },
      (id) => this.host.chatChanged?.("chat", id),
      host.patchAddon,
    );
    this.handoffs=new ChatHandoffs(db,accounts,this.projectAccess,choice=>this.checkChoice(choice),id=>{
      this.mutable(id);
      if(this.unsaved.has(id))throw new Problem("请先保存原轮次");
      this.projectAccess.recovery.protect(undefined,id);
    });
    // 启动时仅预热旧配置。绑定认证在进入对应对话页读取目录时才预热。
    const local = db.chatProviders().find(p => p.enabled && p.protocol === "codex" && !p.codexAuthId);
    if (local) void this.efforts(local).catch(() => {});
  }

  /** 冷启动不阻塞引擎就绪。每次刷新都会重新检查账号与目录。 */
  private efforts(provider: StoredProvider) {
    const key = JSON.stringify([provider.id, provider.codexAuthId, provider.codexEffort, provider.useProxy, this.accounts.network.configure()]);
    let request = this.catalogs.get(key);
    if (!request) {
      const signal = AbortSignal.any([this.stopped.signal, AbortSignal.timeout(30000)]);
      request = this.accounts.useModel(provider, undefined, () =>
        codexEfforts(signal, provider.codexEffort, this.accounts.runtime(provider.codexAuthId))
      ).finally(() => {
        if (this.catalogs.get(key) === request) this.catalogs.delete(key);
      });
      this.catalogs.set(key, request);
    }
    return request;
  }

  /** 供应商变化后丢弃旧目录请求，只保留仍有启用引用的认证进程。 */
  private releaseUnused() {
    this.accounts.releaseUnused();
    this.catalogs.clear();
  }
  private readonly receipts:DeliveredReplies;
  private readonly handoffs:ChatHandoffs;
  private readonly materials:ChatMaterialChecks;
  private readonly mentions: ChatMentions;
  private readonly folders: ProjectFolders;

  /** 窗口只可知道密钥是否存在。 */
  private providers(): ModelProvider[] {
    const auths=this.db.codexAccounts();
    return this.db
      .chatProviders()
      .map(({ cipher, ...p }) => ({ ...p, hasKey: !!cipher,
        ...(p.codexAuthId && {codexAuthName:auths.find(a=>a.id===p.codexAuthId)?.name??"认证已移除"}),
      }));
  }

  /** 旧窗口不能引用已被移除的供应商。 */
  private provider(id: string) {
    const found = this.db.chatProviders().find((p) => p.id === id);
    if (!found) throw new Problem("供应商已移除，请重新选择模型");
    return found;
  }

  /** 本机登录和 HTTP 凭据不能通过编辑或旧窗口的测试命令相互替换。 */
  private original(data: ModelAccess) {
    if (!data.id) return;
    const old = this.provider(data.id);
    if (old.codexAuthId && !data.codexAuthId)
      throw new Problem("请重新选择 Codex 认证");
    if ((old.protocol === "codex") !== (data.protocol === "codex"))
      throw new Problem("请新建供应商以切换本地 Codex 和 HTTP 服务");
    return old;
  }

  /** 将密钥同时绑定到本地编号、完整地址和接口协议。 */
  private vault(
    action: "seal" | "unlock",
    id: string,
    data: ModelAccess,
    value: string,
  ) {
    if (!this.host.chatVault) throw new Problem("本机凭据保护不可用");
    return this.host.chatVault(
      action,
      JSON.stringify([id, data.protocol, data.host]),
      value,
    );
  }

  /** 编辑时省略密钥仅能复用原端点的凭据。 */
  private retained(old: StoredProvider | undefined, data: ModelAccess) {
    if (data.token !== undefined || !old?.cipher) return;
    if (data.protocol !== old.protocol || data.host !== old.host)
      throw new Problem("地址或协议已改变，请重新输入密钥或选择清除密钥");
    return old.cipher;
  }

  /** 只在连接测试、拉取目录和发送时解密，不向窗口回传令牌。 */
  private async access(data: ModelAccess, anonymous = false) {
    const old = this.original(data);
    if (data.protocol === "codex")
      return { host: data.host, protocol: data.protocol };
    const cipher = this.retained(old, data);
    const token = anonymous
      ? undefined
      : cipher
        ? await this.vault("unlock", old!.id, data, cipher)
        : data.token;
    return {
      host: data.host,
      protocol: data.protocol,
      catalogPath: data.catalogPath,
      token,
    };
  }

  /** 模型生成时保留当轮使用的供应商，避免编辑操作与在途凭据请求发生竞争。 */
  private editable(id: string) {
    if ([...this.jobs.values()].some((j) => j.turn.choice.providerId === id))
      throw new Problem("该供应商仍有对话正在生成，请先停止生成");
    for (const pending of this.suggestions.values())
      if (pending.provider === id) pending.controller.abort();
  }

  /** 首个可用模型作为初始默认值，删除、停用和移除模型后重新检查。 */
  private ensureDefault() {
    const providers = this.db.chatProviders();
    if (providers.some((p) => p.preferred)) return;
    const first = providers.find((p) => p.enabled && enabledModels(p).length);
    if (first)
      this.db.putChatProvider({ ...first, preferred: enabledModels(first)[0] });
  }

  /** 保存不隐式调用计费端点，测试由用户显式发起。 */
  private async save(data: ProviderInput) {
    const { id = randomUUID(), token, ...config } = data;
    const old = this.original(data);
    if(data.codexAuthId)this.accounts.resolve(data.codexAuthId);
    const cipher = token
      ? await this.vault("seal", id, data, token)
      : this.retained(old, data);
    this.stopped.signal.throwIfAborted();
    this.editable(id);
    if (old && JSON.stringify(old) !== JSON.stringify(this.provider(id)))
      throw new Problem("供应商配置已变化，请重新打开");
    if (
      this.db.chatProviders().some((p) => p.id !== id && p.name === data.name)
    )
      throw new Problem("供应商名称已存在");
    const preferred =
      old?.preferred &&
      data.enabled &&
      enabledModels(data).includes(old.preferred)
        ? old.preferred
        : undefined;
    this.db.tx(() => {
      this.db.putChatProvider({ ...config, id, cipher, preferred });
      this.db.usage.backfill({...config,id,cipher},this.now());
      this.ensureDefault();
    });
    if (old) {
      this.handoffs.invalidate(id);
      this.accounts.network.health.cancel(undefined, id);
    }
    if (old) this.projectAccess.invalidate((g) => g.view.providerId === id);
    this.releaseUnused();
    return id;
  }

  /** 列出模型使用只读目录，测试对话只发送固定短句，不附带真实上下文或写入历史。 */
  private async probe(
    m: Extract<
      ChatRequest,
      {
        op:
          | "chatModels"
          | "chatCodexShortcuts"
          | "chatCodexDirectory"
          | "chatCodexSkills"
          | "chatCodexModes"
          | "chatCodexEfforts"
          | "chatTest"
          | "chatPrices";
      }
    >,
  ) {
    const signal = AbortSignal.any([
      AbortSignal.timeout(30000),
      this.stopped.signal,
    ]);
    try {
      if (m.op === "chatCodexDirectory") return await codexDirectory(signal);
      if (m.op === "chatPrices") return await this.accounts.network.run(m.useProxy !== false, () => fetchPrices(m.url, signal));
      if (
        m.op === "chatCodexEfforts" ||
        m.op === "chatCodexShortcuts" ||
        m.op === "chatCodexSkills" ||
        m.op === "chatCodexModes"
      ) {
        const provider = this.provider(m.id);
        if (provider.protocol !== "codex" || !provider.enabled)
          throw new Problem("请选择已启用的本地 Codex 供应商");
        if((m.op==="chatCodexShortcuts"||m.op==="chatCodexSkills")&&this.db.settings().appliedPreferences?.plugins===false)return [];
        if (m.op === "chatCodexShortcuts") {
          const { entries } = await this.accounts.useModel(provider, undefined, ()=>codexDirectory(signal));
          const policy = this.db.settings().codexItems;
          return entries.filter((e) => codexEnabled(e, policy));
        }
        if (m.op === "chatCodexSkills")
          return await this.accounts.useModel(provider, undefined, ()=>codexSkills(signal, this.db.settings().codexItems));
        if (m.op === "chatCodexModes") return await this.accounts.useModel(provider, undefined, ()=>codexModes(signal));
        if(m.details&&m.details.account!==(provider.codexAuthId??null))
          throw new Problem("供应商认证已变化，请重新选择模型");
        const enabled = new Set(enabledModels(provider));
        const models = await this.efforts(provider);
        // 目录异步完成时，原供应商可能已换绑或认证已撤销，不能向窗口发布旧能力。
        const current=this.provider(m.id);
        if(!current.enabled||current.protocol!=="codex"||current.codexAuthId!==provider.codexAuthId||
           current.codexEffort!==provider.codexEffort||current.useProxy!==provider.useProxy||
           JSON.stringify(enabledModels(current))!==JSON.stringify([...enabled]))
          throw new Problem("模型配置已变化，请重新读取目录");
        if(current.codexAuthId)this.accounts.resolve(current.codexAuthId);
        return models.filter(row=>enabled.has(row.model)).map(row=>{
          if(m.details)return row;
          const {runtime,...legacy}=row;
          return legacy;
        });
      }
      return await this.accounts.useModel(m.data, undefined, async () => {
        const access = await this.access(
          m.data,
          m.op === "chatTest" && m.auth === "none",
        );
        if (m.op === "chatModels") return discoverModels(access, signal);
        const protocol = m.modelProtocol ?? access.protocol;
        const choice:ChatChoice={providerId:m.data.id??randomUUID(),codexAuthId:m.data.codexAuthId,model:m.model,host:access.host,protocol,mode:"chat",effort:"auto"};
        // 编辑中的临时密钥不借用原连接的价格和计价身份。
        const saved=m.data.id?this.db.chatProviders().find(x=>x.id===m.data.id&&x.host===access.host&&x.protocol===access.protocol&&x.codexAuthId===m.data.codexAuthId):undefined;
        const source=saved && m.data.token===undefined?saved:{id:choice.providerId,host:access.host,protocol,cipher:randomUUID()};
        const meter=this.db.usage.meter(source,choice,{purpose:"连接测试"},this.now);
        return meter.track(signal,ledger=>generate(
          { ...access, protocol, auth: m.auth }, choice,
          [], {text:"请只回复 OK",files:[]},signal,()=>{},undefined,undefined,undefined,ledger,
        ));
      });
    } catch (e) {
      throw new Problem(failure(e, signal));
    }
  }

  /** 对话不能误归到已被移除的分组。 */
  private project(id: string) {
    const p = this.db.chatProjects().find((p) => p.id === id);
    if (!p) throw new Problem("项目已移除");
    return p;
  }

  /** 生成期间禁止改变历史或删除会话，其他会话仍可独立操作。 */
  private idle(id: string) {
    if (this.jobs.has(id)) throw new Problem("请先停止该对话的生成");
  }

  /** 移动、归档与删除前先处理正在生成和未发送队列。普通出队发送不使用这个限制。 */
  private mutable(id: string) {
    this.idle(id);
    if (this.queues.has(id)) throw new Problem("请先处理该对话的排队消息");
  }

  /** 批量管理不能丢弃未保存结果、占用恢复中的项目或中断已绑定的机器人。 */
  checkBatch(id:string) {
    this.mutable(id);
    if(this.unsaved.has(id))throw new Problem("请先处理尚未保存的对话");
    if(this.db.telegramBots().some(bot=>this.db.telegramChat(bot.id)?.thread===id))
      throw new Problem("请先解除该对话的机器人绑定");
    this.projectAccess.recovery.protect(undefined,id);
  }

  private archiveAt=0;
  /** 每小时至多一轮，保留固定、恢复中、未发送及已绑定外部机器人的对话。 */
  archiveInactive(){
    const now=this.now();
    const days=Number.parseInt(String(this.db.settings().appliedPreferences?.archiveAfter),10);
    if(!Number.isFinite(days)||days<1||this.archiveAt>now)return;
    this.archiveAt=now+3600000;
    const linked=new Set(this.db.telegramBots().map(b=>this.db.telegramChat(b.id)?.thread));
    for(const t of this.db.chatThreads()){
      if(t.pinned||t.archived||t.snapshot||t.origin?.scheduled||linked.has(t.id)||this.jobs.has(t.id)||this.queues.has(t.id)||this.unsaved.has(t.id)||now-t.updated<days*86400000)continue;
      try{
        this.projectAccess.recovery.protect(undefined,t.id);
        this.mutable(t.id);
        this.suggestions.get(t.id)?.controller.abort();
        this.db.putChatThread({...t,archived:true,archivedAt:now});
        this.host.chatChanged?.("chat",t.id);
      }catch{continue}
    }
  }
  /** 归档确认包含确切的会话编号和置顶状态，不把确认后新建的会话收入操作。 */
  private archiveStamp(threads: ChatThread[]) {
    return fingerprint(threads.filter(t=>!t.archived).map(t=>[t.id,t.pinned]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
  }
  /** 删除分组的确认覆盖绑定、项目指令版本、会话及失效资料的范围，不读取磁盘文件。 */
  private projectState(id:string) {
    const project=this.project(id),scope=chatProjectScope(id)!;
    const threads=this.db.chatThreads().filter(t=>t.projectId===id).sort((a,b)=>a.id.localeCompare(b.id));
    const sources=this.db.records<KnowledgeSource>("kbSource").filter(s=>s.project===scope).sort((a,b)=>a.id.localeCompare(b.id));
    const memories=this.db.memories(scope).sort((a,b)=>a.id.localeCompare(b.id));
    const removeStamp=fingerprint([id,project.name,project.pinned,project.folders?.map(f=>f.id),project.primaryFolderId,
      project.instructions?.revision,threads.map(t=>[t.id,t.archived,t.pinned]),
      sources.map(s=>[s.id,s.revision]),memories.map(m=>[m.id,m.revision])]);
    return {project,scope,threads,sources,memories,removeStamp};
  }
  /** 项目详情只查询本项目的绑定与资料数量，正文只来自本机手写指令。 */
  private projectDetail(id:string) {
    const {project:p,scope,threads,sources,memories,removeStamp}=this.projectState(id);
    return {
      project:this.folders.list(id)[0],
      instructions:p.instructions??{text:"",revision:0},
      scope,
      knowledgeCount:sources.length,memoryCount:memories.length,
      threadCount:threads.length,archivedCount:threads.filter(t=>t.archived).length,
      pinnedCount:threads.filter(t=>!t.archived&&t.pinned).length,
      archiveStamp:this.archiveStamp(threads),removeStamp,
    };
  }

  /** 手写指令是独立版本。改名、置顶和主目录变化均不能覆盖另一处未读的编辑。 */
  private saveProjectInstructions(m:Extract<ChatRequest,{op:"chatSaveProjectInstructions"}>) {
    const project=this.project(m.id),previous=project.instructions??{text:"",revision:0};
    if(previous.revision!==m.revision)throw new Problem("项目指令已变化，请重新加载");
    if(previous.text===m.text)return previous;
    const instructions={text:m.text,revision:previous.revision+1};
    this.db.putChatProject({...project,instructions});
    this.host.chatChanged?.("chat",project.id);
    return instructions;
  }

  /** 从指定轮次前后创建独立副本，不共享后续追加、归档和删除操作。 */
  private fork(m: Extract<ChatRequest, { op: "chatFork" }>) {
    const source = this.db.chatThread(m.id);
    const turns = this.db.chatTurns(m.id);
    const index = turns.findIndex((t) => t.id === m.turnId);
    if (index < 0 || (!m.before && turns[index].status === "生成中"))
      throw new Problem("该消息暂时不能创建分支");
    const id = randomUUID();
    // 编辑切换后的第一轮也必须沿用目标段的权限提示，不能回到上段自动补历史。
    const inherited = turns[index];
    // 开发版本按对话独立保存，分支不能暗示继承原对话的成果或其可写上下文。
    const detached = inherited.snapshot && (!source.projectId || !!inherited.snapshot.direct || !!inherited.snapshot.development);
    this.db.tx(() => {
      this.db.putChatThread({
        ...source,
        segment: detached ? randomUUID() : inherited.segment,
        snapshot: detached ? undefined : inherited.snapshot,
        id,
        title: ("分支 · " + source.title).slice(0, 100),
        createdAt: this.now(),
        archivedAt: undefined,
        pinned: false,
        archived: false,
        updated: this.now(),
        parentId: source.id,
        choice: turns[index].choice,
      });
      for (const t of turns.slice(0, index + (m.before ? 0 : 1))) {
        this.db.putChatTurn(id, t);
        const binding = this.db.nativeBinding(source.id, t.id);
        if (binding && !binding.pending) this.db.putNativeBinding(id, t.id, binding);
      }
    });
    return id;
  }

  /** 绑定与每次实际发送都校验目标。已失效的模型不能自动回退到其他供应商。 */
  checkChoice(choice: ChatChoice) {
    const p = this.provider(choice.providerId);
    if (!matchesConnection(p,choice)) throw new Problem("模型配置已变化，请重新选择可用模型");
    if(p.codexAuthId)this.accounts.resolve(p.codexAuthId);
    const issue=modelRequestIssue(choice,{allowProjects:p.allowProjects});
    if(issue) throw new Problem(issue);
    return p;
  }

  /** 绑定到本机供应商配置、密钥版本及逐模型线路，禁止继承聊天线程授权。 */
  reviewBinding(choice: ChatChoice) {
    const p = this.checkChoice(choice);
    if (p.allowProjects === false)
      throw new Problem("当前供应商不允许携带项目资料");
    return fingerprint([choice, p.cipher ?? null, modelRoute(p, choice.model)]);
  }

  /** 预览与正式发送必须使用同一条供应商认证，不能从其他登录签发确认。 */
  reviewAccount(choice:ChatChoice) {
    const provider = this.checkChoice(choice);
    return this.accounts.useModel(provider, choice.model, ()=>reviewAccount(AbortSignal.timeout(15000)));
  }

  /** 解密期间配置可能改变，发送前和接纳回执时分别复核。 */
  async review(
    choice: ChatChoice,
    binding: string,
    account: string,
    instructions: string,
    text: string,
    signal: AbortSignal,
    progress: (size: number) => void,
    recheck: () => void,
    onText?: (content: string) => void,
    usage:UsageLink={purpose:"智能体"},
  ) {
    const p = this.checkChoice(choice),
      route = modelRoute(p, choice.model);
    const result = await this.accounts.useModel(p, choice.model, async () => {
      const access = await this.access(p, route.auth === "none");
      if (this.reviewBinding(choice) !== binding)
        throw new Problem("模型配置已变化");
      const meter=this.db.usage.meter(p,choice,usage,this.now);
      return meter.track(signal,ledger=>reviewModel(
        { ...access, ...route },
        choice,
        account,
        instructions,
        text,
        signal,
        progress,
        () => {
          if (this.reviewBinding(choice) !== binding)
            throw new Problem("模型配置已变化");
          recheck();
        },
        onText,ledger,
      ));
    });
    if (this.reviewBinding(choice) !== binding)
      throw new Problem("模型配置已变化");
    return result;
  }

  /** Telegram 只能从本机授权中取得模型和专属会话，不能附加文件或读取指定对话。 */
  fromTelegram(bot: string, label: string, text: string, signal: AbortSignal) {
    const link = this.db.telegramChat(bot);
    if (!link) throw new Problem("对话模式已关闭");
    signal.throwIfAborted();
    return new Promise<ChatTurn>((resolve) => {
      this.send(
        {
          op: "chatSend",
          id: link.thread,
          choice: link.choice,
          input: promptInput.parse({ text, files: [] }),
        },
        { bot, label, signal, resolve },
      );
    });
  }

  /** 引导通道必须确实可用。审批和验证中的任务继续由原有队列处理。 */
  private canSteer(job?: Job): job is Job {
    return !!job?.updates?.steer && !job.updates.questions?.views().length && !job.native?.views().length && !job.review && !job.verify;
  }
  /** 只把当前权限段能原样接收的文本送给该轮，避免静默丢弃技能、附件或模型设置。 */
  private steerable(job: Job | undefined, item: QueueItem) {
    const { input, choice } = item.send;
    return (
      this.canSteer(job) &&
      !item.project?.verify &&
      job.project?.view.version === item.project?.version &&
      compatibleSteer(job.turn, choice, input)
    );
  }

  /** 列表只传展示信息，文件副本留在引擎，避免每次刷新重复传输。 */
  private queueView(id: string, job?: Job) {
    const queue = this.queues.get(id);
    if (!queue) return;
    return {
      version: queue.version, restored: queue.restored,
      paused: queue.paused, pending: queue.pending, revoked: queue.revoked,
      items: queue.items.map(item => ({
        id: item.id, text: item.send.input.text, model: item.send.choice.model,
        ...((item.project?.verify || item.verify) && { verify: true }),
        files: item.send.input.files.map(file => file.name),
        steerable: !queue.restored && this.steerable(job, item),
      })),
    };
  }

  /** 目标包含密钥版本、实际模型路由及项目段，指纹只用于比较，不提供任何权限。 */
  private target(id:string,choice:ChatChoice,p:StoredProvider) {
    const thread=this.db.chatThread(id);
    const auth=p.codexAuthId?this.accounts.resolve(p.codexAuthId):undefined;
    return fingerprint([choice.providerId,choice.host,choice.protocol,choice.model,choice.mode,choice.effort,choice.speed,choice.codexAuthId,
      auth?.homeKey,auth?.identityKey,
      p.cipher??null,modelRoute(p,choice.model),thread.projectId,thread.segment,
      thread.snapshot?.folderId,thread.snapshot?.worktree,thread.snapshot?.direct]);
  }

  /** 只有事务成功才发布下一版本，失败时旧界面仍可重新取回原内容。 */
  private saveQueue(id:string,next:Queue) {
    next.version=this.db.tx(()=>this.db.delivery.save(id,next));
    this.publishQueue(id,next);
    return next.version;
  }

  /** 只在持久化完成后交换会话视图，保留引导回执所需的稳定条目编号。 */
  private publishQueue(id:string,next:Queue) {
    if(next.items.length)this.queues.set(id,next);
    else this.queues.delete(id);
  }

  /** 只在上一轮成功保存后串行推进。出队时重新执行供应商、资料授权及历史校验。 */
  private advance(id: string, queue: Queue) {
    if (queue.revoked || queue.paused || queue.pending || this.jobs.has(id) ||
        this.stopped.signal.aborted || this.queues.get(id)!==queue) return;
    try {
      const item = queue.items[0];
      if(item.restricted&&!item.project)throw new Problem("项目已撤权，请取回原消息");
      const send=this.db.delivery.resolve(id,item);
      const p=this.checkChoice(send.choice);
      if (item.target!==this.target(id,send.choice,p)) throw new Problem("接收方、账号或项目已变化，请取回草稿后重新确认");
      if(queue.restored && send.choice.protocol==="codex" && !item.account)
        throw new Problem("无法确认原登录账号，请取回草稿后重新选择");
      this.send(send, undefined, item.project, false, item.remaining,queue);
    } catch (error) {
      // 自动续跑没有用户待发内容或跨进程授权。预检失败时结束续跑，避免形成无版本的待发消息。
      if(!queue.version && queue.items[0]?.remaining!==undefined){
        this.queues.delete(id);
        return;
      }
      queue.paused = error instanceof Problem ? error.message : "发送失败，请检查消息";
    }
  }

  /** 按会话、条目和版本修改，编辑过程中过期的按钮不能提交旧内容或自动恢复发送。 */
  private changeQueue(m: Extract<ChatRequest, { op: "chatQueue" | "chatQueueTake" }>) {
    const current=this.queues.get(m.id);
    const index=current?.items.findIndex(item=>item.id===m.item)??-1;
    if(!current || index<0 || current.pending || m.version!==current.version)
      throw new Problem("队列状态已变化，请重新打开对话");
    const queue={...current,items:[...current.items]};
    const item=queue.items[index];
    if(m.op==="chatQueueTake"){
      const {choice,input}=this.db.delivery.resolve(m.id,item);
      // 先暂停并保留原件。只有输入框接收后，才按同一条目和新版本确认移除。
      queue.paused ??= "取回草稿时已暂停队列，请核对后继续";
      const queueVersion=this.saveQueue(m.id,queue);
      this.host.chatChanged?.("chat",m.id);
      // 草稿只取回提交内容，原有自动续跑、引导和一次性授权均失效。
      delete input.continuePlan;
      delete input.reverseQueue;
      return {choice,input,queueVersion};
    }
    if(queue.revoked && m.action!=="remove")throw new Problem("项目授权已撤销，请取回或移除原消息");
    const job=this.jobs.get(m.id);
    switch(m.action) {
      case "remove": queue.items.splice(index,1); break;
      case "up":
      case "down": {
        const to=index+(m.action==="up"?-1:1);
        if(queue.items[to])[queue.items[to],queue.items[index]]=[item,queue.items[to]];
        break;
      }
      case "pause": queue.paused??="队列已暂停"; break;
      case "edit": {
        const send=this.db.delivery.resolve(m.id,item);
        const parsed=promptInput.safeParse({...send.input,text:m.text});
        if(!parsed.success)throw new Problem("请检查消息内容及引用标记");
        queue.items[index]={...item,send:{...send,input:parsed.data}};
        break;
      }
      case "resume": {
        if(index!==0 && queue.restored)throw new Problem("请重新核对队首");
        queue.paused=undefined;
        break;
      }
      case "steer": {
        if (queue.restored || !job || job.turn.id!==m.turnId || !this.steerable(job,item))
          throw new Problem("当前轮次无法引导，请保留排队消息");
        const p=this.checkChoice(item.send.choice);
        if(item.target!==this.target(m.id,item.send.choice,p))throw new Problem("接收方已变化，请取回草稿");
        if(item.project)this.projectAccess.require(item.project);
        const text=item.send.input.text;
        queue.pending=item.id;
        const attempt=this.db.tx(()=>{
          queue.version=this.db.delivery.save(m.id,queue);
          return this.db.delivery.start(m.id,job.turn.id,item.target,"steer",item.id);
        });
        this.publishQueue(m.id,queue);
        job.steering=attempt;
        /** 只有原轮次、原引导和发送中的条目全部匹配才能移除。 */
        const settle=(accepted:boolean,rejected=false)=>{
          const latest=this.queues.get(m.id);
          if(this.jobs.get(m.id)!==job||job.steering!==attempt||latest?.pending!==item.id)return;
          const next={...latest,pending:undefined,items:latest.items.filter(q=>!accepted||q.id!==item.id)};
          const input={...job.turn.input,text:[job.turn.input.text,text].filter(Boolean).join("\n\n")};
          if(!accepted)next.paused="引导未确认，请核对后继续";
          next.version=this.db.tx(()=>{
            if(accepted||rejected)this.db.delivery.record(attempt,accepted?"accepted":"rejected");
            if(accepted){
              const original=this.db.linkedChatTurn(m.id,job.turn.id)!;
              this.db.putChatTurn(m.id,{...original,input});
            }
            this.db.delivery.finish(attempt,accepted);
            return this.db.delivery.save(m.id,next);
          });
          job.steering=undefined;
          this.publishQueue(m.id,next);
          if(accepted){
            job.turn.input=input;
            job.updates?.guided();
            job.revision++;
          }
          this.host.chatChanged?.("chat",m.id);
        };
        try {
          job.updates!.steer!(text,settle,()=>this.db.delivery.record(attempt,"writing"));
        }catch(error){settle(false);throw error;}
        this.host.chatChanged?.("chat",m.id);
        return {version:queue.version};
      }
    }
    const version=this.saveQueue(m.id,queue);
    if(m.action==="resume")this.advance(m.id,queue);
    this.host.chatChanged?.("chat",m.id);
    return {version};
  }

  /** 跨分段只提交本人核对的纯文本，不继承权限、工具、偏好、预测或自动续跑。 */
  async handoff(m:HandoffCommand,demands:HandoffDemands){
    if(m.op==="chatHandoffList")return this.handoffs.list(m,demands);
    if(m.op==="chatHandoffCheck")return this.handoffs.check(m,demands);
    if(m.op==="chatHandoffCancel")return this.handoffs.cancel(m.ticket);
    const approved=await this.handoffs.accept(m,demands);
    this.stopped.signal.throwIfAborted();
    return this.send({
      op:"chatSend",id:approved.id,choice:approved.choice,plainChat:true,
      input:promptInput.parse({text:approved.body,files:[],skipPreference:true})
    },undefined,undefined,false,undefined,undefined,approved);
  }

  /** 预览不建立目录授权或模型线程。未绑定认证的旧连接用只读握手锁定实际接收方。 */
  private async previewMaterials(m:Extract<ChatRequest,{op:"chatMaterials"}>){
    const p=this.checkChoice(m.choice);
    const account=p.protocol==="codex"&&!p.codexAuthId
      ?fingerprint(await this.reviewAccount(m.choice)):undefined;
    const provider=this.checkChoice(m.choice);
    if(m.id)this.idle(m.id);
    const projectId=m.id?this.db.chatThread(m.id).projectId??undefined:m.projectId;
    const grant=m.version&&projectId?this.projectAccess.require({id:m.id,projectId,version:m.version,choice:m.choice}):undefined;
    if(m.version&&!grant||!grant&&projectId&&this.projectAccess.get({id:m.id,projectId}))
      throw new Problem("项目授权已变化，请重新预览");
    return this.materials.preview(m,provider,grant,account);
  }

  /** 仅由主窗口的专用请求进入，普通发送永远不能继承项目授权。 */
  projectSend(m: ProjectSend) {
    return this.send(
      {
        op: "chatSend",
        materials:m.materials,
        id: m.id,
        projectId: m.projectId,
        choice: m.choice,
        input: m.input,
        retry: m.retry,
        queueAfter: m.queueAfter,
      },
      undefined,
      m,
    );
  }

  /** 桌面和私聊共用发送、上下文校验与生成流程，只有新建的私聊对话会绑定机器人。 */
  private send(
    m: Send,
    telegram?: {
      bot: string;
      label: string;
      signal: AbortSignal;
      resolve: (turn: ChatTurn) => void;
    },
    project?: ProjectSend,
    background = false,
    remaining?: number,
    claimed?: Queue,
    handoff?:ApprovedHandoff,
  ) {
    const { choice, input } = m;
    const grant = project ? this.projectAccess.require(project) : undefined;
    if(input.files.some(f=>f.sourceSegment&&(!grant?.view.direct||f.sourceSegment!==grant.view.segment||f.folderId!==grant?.view.folderId)))
      throw new Problem("源码片段的授权已变化，请移除后在当前目录重新选取");
    if (project?.verify && grant?.view.development?.kind !== "edit")
      throw new Problem("请先授权副本开发");
    if (
      (grant?.view.direct || grant?.view.development?.kind === "edit") &&
      (input.codexMode || choice.mode !== "chat")
    )
      throw new Problem("请先切换至项目只读或副本只读，再进入计划");
    if (
      !grant && !handoff &&
      ((m.id && this.db.chatThread(m.id).snapshot) ||
        (!m.id &&
          m.projectId &&
          this.projectAccess.get({ projectId: m.projectId })))
    )
      throw new Problem("请先重新授权项目权限，或明确切回普通对话");
    const p = this.checkChoice(choice);
    if (
      input.tool &&
      (telegram ||
        p.protocol !== "codex" ||
        choice.mode !== "chat" ||
        this.db.settings().codexItems?.[input.tool.source] !== "on")
    )
      throw new Problem(
        "工具仅允许在本地 Codex 普通对话中启用，请检查插件设置",
      );
    if ((input.tool||input.skills?.length)&&this.db.settings().appliedPreferences?.plugins===false) throw new Problem("插件已停用，请先在通用设置中启用");
    if ((input.skills?.length || input.codexMode) && p.protocol !== "codex")
      throw new Problem("本机技能和协作模式只能发送给本地 Codex");
    const id = m.id ?? randomUUID();
    if (this.queues.get(id)?.revoked)
      throw new Problem("请先取回或移除已撤权的项目消息");
    if(m.materials&&(m.queueAfter||m.retry||background||telegram||claimed))
      throw new Problem("本轮材料仅可用于已核对的直接发送");
    if (m.queueAfter) {
      const job = this.jobs.get(id);
      if (
        !job ||
        job.turn.id !== m.queueAfter ||
        job.onFinish ||
        m.retry ||
        telegram ||
        job.project !== grant
      )
        throw new Problem("当前轮次已变化，请重新发送");
      if (requiresHandoff(job.turn.choice, choice))
        throw new Problem("排队时请使用当前供应商，切换供应商需等待本轮结束");
      const prior=this.queues.get(id);
      const queue:Queue={...prior,version:prior?.version??0,items:[...(prior?.items??[])]};
      const item: QueueItem = {
        id: randomUUID(),
        target:this.target(id,choice,p),
        account:job.updates?.account?fingerprint(job.updates.account):undefined,
        fileHash:input.files.length?fingerprint(input.files):undefined,
        send: { op: "chatSend", id, choice, input, suggest: m.suggest },
        project,
      };
      queue.items.push(item);
      this.saveQueue(id,queue);
      // 只引导未被其他消息占用的当前轮。附件、工具、暂停和待审批等沿用普通队列。
      if (
        queue.items.length === 1 &&
        !queue.paused &&
        !queue.pending &&
        ((this.db.settings().followUpMode === "steer") !== !!input.reverseQueue) &&
        this.steerable(job, item)
      ) {
        try {
          this.changeQueue({
            op: "chatQueue",
            id,
            item: item.id,
            version:queue.version,
            turnId: m.queueAfter,
            action: "steer",
          });
        } catch {
          // 原生引导可能已送达，不自动重发或恢复队列。
          queue.paused = "引导未确认，请核对后继续";
        }
      }
      this.host.chatChanged?.("chat", id);
      return id;
    }
    this.idle(id);
    const now = this.now();
    const thread: ChatThread = m.id
      ? {...this.db.chatThread(id),...(handoff&&{segment:randomUUID(),snapshot:undefined,plainChat:true as const})}
      : {
          id,
          projectId: m.projectId,
          ...(grant && {
            segment: grant.view.segment,
            snapshot: grant.snapshot.info,
          }),
          createdAt: now,
          updated: now,
          pinned: false,
          archived: false,
          choice,
          title: (
            (telegram ? "Telegram · " + telegram.label + " · " : "") +
            (input.text.trim().replace(/\s+/g, " ") || input.files[0].name)
          ).slice(0, 64),
        };
    if (thread.archived) throw new Problem("请先恢复归档对话");
    if((input.continuePlan || remaining !== undefined)&&(thread.projectId||project||background||telegram||m.retry||m.queueAfter||input.skills?.length||input.tool||input.codexMode||choice.mode!=="chat"||p.protocol!=="codex"||!this.db.settings().appliedPreferences?.persistent))
      throw new Problem("本次不适用自动续跑，请重新核对当前对话。");
    if (thread.projectId && p.allowProjects === false)
      throw new Problem("此供应商未允许项目使用，请选择其他模型");
    if (thread.projectId) this.project(thread.projectId);
    this.mentions.check(thread.projectId, input.files, p.allowProjects);
    const all = m.id ? this.db.chatTurns(id) : [];
    if (
      !segmentRecord.safeParse(thread).success ||
      all.some((t) => !segmentRecord.safeParse(t).success)
    )
      throw new Problem("历史权限信息异常，请新建对话");
    const history = all.filter((t) => t.segment === thread.segment);
    if (
      history.some((t) => !!t.snapshot !== !!grant ||
        t.snapshot?.worktree !== grant?.view.worktree ||
        !!t.snapshot?.direct !== !!grant?.view.direct ||
        !!t.snapshot?.development !== !!grant?.view.development) ||
      thread.snapshot?.worktree !== grant?.view.worktree ||
      thread.snapshot?.direct !== grant?.view.direct ||
      thread.snapshot?.development?.kind !== grant?.view.development?.kind ||
      !!thread.snapshot !== !!grant
    )
      throw new Problem("历史权限段不一致，请新建对话");
    if (p.protocol !== "codex") {
      const issue = incompatibleHistory(history);
      if (issue) throw new Problem(issue);
    }
    const last = history.at(-1);
    if (
      m.retry &&
      (last?.id !== m.retry ||
        last.status === "已完成" ||
        !!project?.verify !== (last.snapshot?.development?.kind === "verify"))
    )
      throw new Problem("该消息已变化，请重新打开对话");
    const prior = history.findLast((t) => t.status === "已完成");
    // 旧版布尔确认不再能转发历史或附件。重试报错消息同样不能改变其接收方。
    if ((prior && requiresHandoff(prior.choice, choice)) ||
        (m.retry && last && requiresHandoff(last.choice, choice)))
      throw new Problem("请确认文字交接后再切换接收方，不会自动发送旧历史或附件");
    const turn: ChatTurn = {
      ...(telegram&&{privateChannel:true as const}),
      ...(handoff&&{handoff:handoff.count}),
      ...(thread.segment && {
        segment: thread.segment,
        snapshot:
          project?.verify && thread.snapshot?.development
            ? {
                ...thread.snapshot,
                development: { ...thread.snapshot.development, kind: "verify" },
              }
            : thread.snapshot,
      }),
      id: randomUUID(),
      time: now,
      providerName: p.name,
      choice,
      input,
      reply: "",
      status: "生成中",
    };
    const review=m.materials?this.materials.consume(m.materials,{
      op:"chatMaterials",choice,input,id:m.id,projectId:m.projectId,version:project?.version,verify:project?.verify
    },p,grant,all):undefined;
    const nextQueue=claimed?{...claimed,items:claimed.items.slice(1)}:undefined;
    const dispatch=this.db.tx(() => {
      // 上次本地写入失败时，先补存失败状态，不能让它永远显示为生成中。
      const previous = this.unsaved.get(id);
      if (previous && !m.retry) this.db.putChatTurn(id, previous);
      this.db.putChatThread({
        ...thread, choice, updated: now,
        ...(m.plainChat && thread.projectId && !grant && { plainChat: true }),
      });
      if (telegram && !m.id) this.db.setTelegramThread(telegram.bot, id);
      if (!telegram && m.id) this.db.detachTelegramThread(id);
      // 重试替换失败轮次时保留已分配的线程，避免外键级联删除唯一的定位。
      const retryBinding = m.retry ? this.db.nativeBinding(id, m.retry) : undefined;
      if (m.retry) this.db.removeChatTurn(id, m.retry);
      if(!m.id&&!thread.projectId&&!telegram&&!background){
        const dest=this.db.record("standalone-root","current");
        if(dest)this.db.putRecord("standalone-session",id,dest);
      }
      this.db.putChatTurn(id, turn);
      if (retryBinding?.pending) this.db.putNativeBinding(id, turn.id, retryBinding);
      if(telegram)return;
      if(nextQueue)nextQueue.version=this.db.delivery.save(id,nextQueue);
      return this.db.delivery.start(id,turn.id,this.target(id,choice,p),m.retry?"retry":claimed?.version?"queue":"send",
        claimed?.items[0].id,m.retry,claimed?.items[0]);
    });
    // 新段与提问同时落库后再释放旧授权，事务失败保留原段与授权。
    if(handoff?.grant)this.projectAccess.release(handoff.grant.view,false);
    if(nextQueue)this.publishQueue(id,nextQueue);
    this.unsaved.delete(id);
    if (grant) this.projectAccess.bind(grant, id);
    const job: Job = {
      dispatch,expectedAccount:handoff?.account??review?.account??claimed?.items[0].account,reviewedPreference:review?.revision,
      checkHandoff:handoff?.check,
      controller: new AbortController(),
      remaining: remaining ?? (input.continuePlan === true ? 1 : input.continuePlan),
      turn,
      revision: 0,
      stream: new ChatStream(),
      project: grant,
      requestId: project?.requestId,
      background: background || !!telegram,
      verify: project?.verify,
    };
    if (telegram) {
      /** 解绑或关闭对话模式时，只停止该私聊当前发起的轮次。 */
      const cancel = () => this.stop(id, turn.id);
      telegram.signal.addEventListener("abort", cancel, { once: true });
      job.onFinish = (result) => {
        telegram.signal.removeEventListener("abort", cancel);
        telegram.resolve(result);
      };
    }
    this.jobs.set(id, job);
    this.host.chatChanged?.("chat", id);
    this.suggestions.get(id)?.controller.abort();
    void this.run(id, job, history, p, !!m.suggest && !telegram);
    return id;
  }

  /** 单独合并生成信号，长回复不会让托盘和全局快照反复刷新。 */
  private async run(
    id: string,
    job: Job,
    history: ChatTurn[],
    provider: StoredProvider,
    suggest: boolean,
  ) {
    const { turn, controller } = job;
    // 桌面对话按实际活动续期。后台消息保持固定时限，不能在无人值守时长期占用连接。
    const idle = job.idle = new ChatIdle();
    const signal = AbortSignal.any([controller.signal, idle.signal]);
    // 首个公开阶段和首段正文分别立即保存。其余变化在窗口末尾补写，即使之后再无事件。
    let checkpointAt=0, savedText=false, writing=false;
    /** 仅在本次派发已写出且仍然有效时缓存公开进度。 */
    const checkpoint=()=>{
      clearTimeout(job.checkpointTimer);
      job.checkpointTimer=undefined;
      if(!job.dispatch || signal.aborted || this.jobs.get(id)!==job)return;
      if(this.db.delivery.checkpoint(job.dispatch,turn)){
        checkpointAt=Date.now();
        savedText=!!turn.reply;
      }
    };
    /** 摘要可能早于第一段回答到达，按同一序号合并通知，停止后不再唤醒窗口。 */
    const changed = (activity = true) => {
      if (signal.aborted) return;
      if (activity && !job.background) idle.touch();
      if(writing && (turn.reply || turn.progress || turn.plan)){
        const wait=checkpointAt+1000-Date.now();
        if(wait<=0 || (!savedText && turn.reply))checkpoint();
        else job.checkpointTimer??=setTimeout(()=>{
          try{ checkpoint(); }catch{
            // 临时写入失败时下一次变化重试，不能由异步定时器终止引擎。
            checkpointAt=0;
          }
        },wait);
      }
      job.revision++;
      // 首次打开引导通道后刷新已排队条目的按钮，不随正文增量传输队列。
      if (job.updates?.steer && !job.steerReady) {
        job.steerReady = true;
        if (this.queues.has(id) || this.db.settings().followUpMode === "steer")
          this.host.chatChanged?.("chat", id);
      }
      job.timer ??= setTimeout(() => {
        job.timer = undefined;
        this.host.chatChanged?.("chatProgress", id);
      }, 60);
    };
    // 默认排除所有历史引用。只允许当前账号、相同接收方的原生对话恢复已授权的副本。
    const originals = new Map(history.map(t => [t.id, t.input]));
    for (const t of history)t.input=replayInput(t.input);
    const retained: ChatTurn["input"]["files"] = [];
    const runtime = !job.onFinish && turn.choice.protocol === "codex" && !job.project
      ? this.accounts.runtime(turn.choice.codexAuthId) : undefined;
    const updates = job.onFinish ? undefined : new ChatUpdates(turn, changed, runtime, id, (account, homeKey, changedHome) => {
      const latest = this.db.latestNativeBinding(id, turn.segment);
      if (!latest) return;
      const { binding } = latest;
      if (binding.projectKey !== job.project?.snapshot.key)
        throw new Problem("原线程的项目范围已变化，请重新授权");
      const prior = binding.pending?.choice ?? latest.choice;
      // 未绑定的旧供应商首次指定认证仍需经过发送前确认，且只能使用原账号。
      const firstBinding = !prior.codexAuthId && !!turn.choice.codexAuthId &&
        sameDestination({ ...prior, codexAuthId: turn.choice.codexAuthId }, turn.choice);
      if (binding.account !== account || (!firstBinding && !sameDestination(prior, turn.choice)))
        throw new Problem("原 Codex 账号或供应商已变化，请切回原配置或新建对话");
      // 跨目录仅用当前权限段内的 Orbit 问答。旧引用仍保持排除，绝不向新线程重放项目材料。
      if (binding.temporary || !homeKey || firstBinding ||
          (binding.homeKey ? binding.homeKey !== homeKey : changedHome)) {
        if (job.project) throw new Problem("项目登录目录已变化，请重新授权并开始新段");
        return;
      }
      const through = binding.pending?.through ?? latest.turn;
      const end = through ? history.findIndex(t => t.id === through && t.status === "已完成") : -1;
      if (through && end < 0) throw new Problem("原线程与对话历史不一致，请新建对话");
      const references = new Set(binding.references);
      const completed = history.slice(0, end + 1).filter(t => t.status === "已完成");
      for (const t of completed) {
        if (!references.has(t.id)) continue;
        const original = originals.get(t.id)!;
        const refs = original.files.filter(f => f.mention || f.slot);
        if (!refs.length) throw new Problem("原线程的引用已清理，请新建对话");
        retained.push(...refs);
      }
      // 资料撤权、内容改变或清理附件后，不再打开含旧副本的原生线程。
      try {
        this.mentions.check(this.db.chatThread(id).projectId, retained, provider.allowProjects);
      } catch {
        throw new Problem("原线程的引用已变化或失效，请新建对话");
      }
      const files = completed.reduce((n, t) => n + t.input.files.length, retained.length);
      if (binding.files !== files) throw new Problem("原线程的附件已变化，请新建对话");
      for (const t of completed) {
        if (!references.has(t.id)) continue;
        const original = originals.get(t.id)!;
        t.input = { ...original, files: outboundFiles(original.files) };
      }
      return { ...binding, through };
    }, this.now, binding => {
      signal.throwIfAborted();
      if (job.project) binding.projectKey = job.project.snapshot.key;
      this.db.putNativeBinding(id, turn.id, binding);
    }, () => imageHistory(this.db, turn.choice));
    job.updates = updates;
    if (updates) updates.interactive = !job.background;
    const attempt=job.dispatch;
    if(updates && attempt){
      updates.delivery=stage=>{
        signal.throwIfAborted();
        if(this.jobs.get(id)!==job)throw new Problem("本次派发已结束");
        if(stage==="writing")job.checkHandoff?.();
        if(stage==="writing"&&job.reviewedPreference){
          const projectId=this.db.chatThread(id).projectId;
          this.mentions.check(projectId,turn.input.files,this.checkChoice(turn.choice).allowProjects);
          if(outgoingContext(this.db,this.accounts,id,turn,projectId).revision!==job.reviewedPreference)
            throw new Problem("发送清单已变化，请重新核对本轮材料");
        }
        if(stage==="writing" && this.target(id,turn.choice,this.checkChoice(turn.choice))!==attempt.target)
          throw new Problem("接收方或模型已变化，请重新确认");
        if(this.db.delivery.record(attempt,stage) && stage==="writing"){
          writing=true;
          // 连接阶段早于写出回调。即使等待响应头期间中断，也能找回该阶段。
          if(turn.progress || turn.plan)checkpoint();
        }
      };
      updates.identify=account=>{
        const identity=account?fingerprint(account):undefined;
        if(job.expectedAccount && identity!==job.expectedAccount)throw new Problem("原登录账号已变化，请核对原会话后再发送");
        const queue=this.queues.get(id);
        if(!identity||!queue||queue.restored||queue.items.every(q=>q.account))return;
        this.saveQueue(id,{...queue,items:queue.items.map(item=>({...item,account:item.account??identity}))});
        this.host.chatChanged?.("chat",id);
      };
    }
    if (updates?.interactive) updates.touch = () => idle.touch();
    if (updates && canReceiveQuestions(turn.choice,{interactive:updates.interactive,questions:this.db.settings().appliedPreferences?.questions!==false})) {
      updates.questions = new ChatQuestions(turn.id, pending => {
        idle.wait(pending);
        this.host.answerNotice?.(id, pending);
        job.revision++;
        this.host.chatChanged?.("chat", id);
      }, (key, text, pending) => updates.question(key, text, pending));
    }
    let route: Parameters<typeof generate>[0] | undefined;
    let invalidScope = false;
    /** 用户确认发送时就固定本轮线路，异步解密、准备副本和生成期间都不能切到另一代理。 */
    const generateTurn = async () => {
      // 用已保存的供应商绑定解密，逐模型覆盖仅改变该地址下的请求编码与认证头。
      const { protocol, auth } = modelRoute(provider, turn.choice.model);
      const access = await this.access(provider, auth === "none");
      signal.throwIfAborted();
      // HTTP 在获取凭据后复核。本地 Codex 还要等待线程就绪，交给适配器在发送前复核。
      const recheck = protocol === "codex" || turn.input.files.some((file) => file.mention || file.folderId)
        ? () => {
          if (job.project) this.projectAccess.require({ ...job.project.view, choice: turn.choice });
          this.mentions.check(
            this.db.chatThread(id).projectId,
            [...retained, ...turn.input.files],
            this.checkChoice(turn.choice).allowProjects,
          );
        }
        : undefined;
      if (protocol !== "codex") recheck?.();
      route = { ...access, protocol, auth, useProxy: usesModelProxy(provider, turn.choice.model) };
      // 偏好只以用户级文字随当前请求发送，历史、后台任务、补充建议与跨模型重放不拼接旧偏好。
      const {profile,text,revision}=outgoingContext(this.db,this.accounts,id,turn,this.db.chatThread(id).projectId,!!updates?.interactive);
      if(job.reviewedPreference&&revision!==job.reviewedPreference)throw new Problem("发送清单已变化，请重新核对本轮材料");
      job.remember=profile?.commit;
      // 验证轮次和开发轮次都使用独立副本，原始基准不能直接交由可写线程。
      const metering:UsageLink={
        thread:id,turn:turn.id,attempt:attempt?.id,submission:attempt?.submission,project:this.db.chatThread(id).projectId??undefined,
        purpose:job.onFinish?"消息":attempt?.kind==="retry"?"重试":job.verify?"验证":job.background?"后台对话":"对话"
      };
      /** 每次提交独立计量，拒绝和未发出的准备操作不混入已知用量。 */
      const request = (copy?: Grant["snapshot"]) => this.accounts.use(provider.codexAuthId, ()=>
        this.db.usage.meter(provider,turn.choice,metering,this.now).track(signal,ledger=>generate(
        route!,
        turn.choice,
        history,
        {
          ...turn.input,
          text,
          files: outboundFiles(turn.input.files),
        },
        signal,
        (text, replace) => {
          if (signal.aborted) return;
          if (text.trim()) updates?.firstText();
          turn.reply = replace ? text : turn.reply+text;
          changed();
        },
        this.db.settings().codexItems,
        {
          prefs: () => this.db.settings(),
          recipient: profile?.recipient,
          observedTool: profile?.observedTool,
          generation:updates?.interactive&&protocol==="codex"&&!copy?generationDefaults(this.db,this.accounts,turn.choice.codexAuthId??"local"):undefined,
          project: copy,
          recheck:()=>{recheck?.();profile?.verify()},
          native: copy?.execution || copy?.direct
            ? {
                turnId: turn.id,
                /** 每次审批独立计算有效期，长轮次后半段仍可触发新审批。 */
                get deadline() { return idle.deadline; },
                connect: (session) => {
                  job.native = session;
                },
                dismiss: (nonce) => this.host.dismissNative?.(nonce),
                stop: () => this.stop(id, turn.id),
                recheck: () => {
                  signal.throwIfAborted();
                  if (
                    this.jobs.get(id) !== job ||
                    !job.project ||
                    this.projectAccess.get(job.project.view) !== job.project
                  )
                    throw new ReadScopeError("开发授权已失效");
                  recheck?.();
                },
                update: (decision) => {
                  if (this.jobs.get(id) !== job) return;
                  if (decision) (turn.nativeDecisions ??= []).push(decision);
                  const reviews = job.native?.views() ?? [];
                  idle.approval(reviews.length ? Math.min(...reviews.map(v => v.deadline)) : undefined);
                  for (const review of reviews) {
                    if (job.notified?.has(review.nonce)) continue;
                    (job.notified ??= new Set()).add(review.nonce);
                    this.host.desktopEvent?.("approval", id);
                  }
                  job.revision++;
                  this.host.chatChanged?.("chat", id);
                },
              }
            : undefined,
          approve: (tool, args, signal) =>
            this.approve(id, job, tool, args, signal),
        },
        updates,ledger,
      )));
      const grant = job.project;
      /** 在现有执行锁内采集。无关的文件读取失败只降低证据完整度，不能吞掉真实请求异常。 */
      const execute = async (copy?:Grant["snapshot"])=>{
        if(!grant||!copy||(!copy.direct&&!copy.execution)||job.verify||!attempt||!updates)return request(copy);
        const capture=this.db.changes.start(grant,copy.cwd,id,turn.id,attempt.id);
        if(!capture)return request(copy);
        await capture.begin(AbortSignal.any([signal,AbortSignal.timeout(5000)])).catch(()=>undefined);
        signal.throwIfAborted();
        updates.fileEvent=(method,p)=>capture.events.receive(method,p);
        try{
          return await request(copy);
        }finally{
          updates.fileEvent=undefined;
          if(!signal.aborted&&this.jobs.get(id)===job&&this.projectAccess.get(grant.view)===grant){
            try{
              await capture.seal(AbortSignal.any([signal,AbortSignal.timeout(5000)]));
              if(!signal.aborted&&this.jobs.get(id)===job&&this.projectAccess.get(grant.view)===grant)
                this.db.tx(()=>this.db.changes.finish(capture.record,grant));
            }catch{
              // 保留已落盘的中断标记，不能据此判定文件未变化。
            }
          }
        }
      };
      if (grant?.development && grant.view.development?.kind === "edit") {
        await grant.development.run(id, !!job.verify, signal, execute);
        signal.throwIfAborted();
        Object.assign(grant.view, grant.snapshot.info);
        const thread = this.db.chatThread(id);
        if (thread.segment !== grant.view.segment)
          throw new ReadScopeError("开发授权已变化");
        this.db.putChatThread({ ...thread, snapshot: grant.snapshot.info });
        if (!job.verify) turn.snapshot = { ...grant.snapshot.info };
      } else if (grant?.snapshot.direct) {
        await runDirect(grant.plan.root, this.projectAccess.recovery, () => execute(grant.snapshot));
      } else await execute(grant?.snapshot);
      signal.throwIfAborted();
      job.binding = updates?.binding;
      if (job.binding && job.project)
        job.binding.projectKey = job.project.snapshot.key;
    };
    try {
      await this.accounts.network.run(usesModelProxy(provider, turn.choice.model), generateTurn);
      signal.throwIfAborted();
      turn.status = "已完成";
    } catch (e) {
      turn.status = "失败";
      invalidScope = e instanceof ReadScopeError;
      if (idle.signal.aborted && !job.background) {
        const reason = idle.expiredApproval
          ? "审批等待已超时，原授权请求已失效。"
          : "连续 5 分钟未收到新进展，本轮已中断。";
        turn.error = reason + (job.project?.view.direct
          ? "请核对工作区中的实际修改。"
          : "请核对已有内容后重试。");
      } else turn.error = failure(e, signal);
    }
    // 主动停止已同步保存结果，晚到的旧请求不得覆盖重试或已关闭的库。
    if (this.jobs.get(id) !== job) return;
    this.finish(id, job);
    if (invalidScope && job.project) this.projectAccess.suspend(job.project);
    if (!this.jobs.has(id) && !this.queues.has(id) && suggest && this.db.settings().appliedPreferences?.predictions!==false && route && turn.status === "已完成" && !turn.awaitingReply && !this.unsaved.has(id) && !followUp(turn))
      void this.suggest(id, turn, route,provider,attempt, updates?.account);
  }

  /** 正文已保存并通知桌面后，才向本轮同一接收方补取一次建议。失败不改变回答状态。 */
  private async suggest(
    id: string,
    turn: ChatTurn,
    route: Parameters<typeof generate>[0],
    provider:StoredProvider,
    attempt:Job["dispatch"],
    account?: string,
  ) {
    const controller = new AbortController();
    this.suggestions.set(id, { controller, provider: turn.choice.providerId });
    // 限制后台等待，晚到结果没有重试价值。
    const signal = AbortSignal.any([controller.signal, this.stopped.signal, AbortSignal.timeout(30000)]);
    try {
      const meter=this.db.usage.meter(provider,turn.choice,{purpose:"后台追问",thread:id,turn:turn.id,
        attempt:attempt?.id,submission:attempt?.submission,project:this.db.chatThread(id).projectId??undefined},this.now);
      const text = await this.accounts.useModel({ ...route, codexAuthId: turn.choice.codexAuthId }, turn.choice.model, ()=>meter.track(signal,ledger=>generateFollowUp(route, turn, account, signal,ledger)));
      if (signal.aborted) return;
      const prediction = chatSuggestion(text);
      if (prediction && this.db.saveChatSuggestion(id, turn.id, prediction))
        this.host.chatChanged?.("chat", id);
    } catch {
      // 不回显供应商错误，不自动重发或扣减下一轮的可用时间。
    } finally {
      if (this.suggestions.get(id)?.controller === controller) this.suggestions.delete(id);
    }
  }

  /** 终态写入后再通知界面加载最后一次结果。 */
  private finish(id: string, job: Job) {
    job.updates?.questions?.close();
    job.idle?.close();
    clearTimeout(job.timer);
    clearTimeout(job.checkpointTimer);
    // 过程截图与操作索引同轮提交，未完成的生图占位和中间帧不写入历史。
    delete job.turn.imageGeneration;
    delete job.turn.imageSlots;
    delete job.turn.imageTimings;
    delete job.turn.imageRevision;
    delete job.turn.recovering;
    if (job.turn.error === job.turn.imageError) delete job.turn.imageError;
    job.turn.elapsedMs = Math.max(0, this.now() - job.turn.time);
    if (job.updates) job.turn.stats = job.updates.finishStats(job.turn.elapsedMs);
    if (job.turn.status !== "已完成") {
      delete job.turn.prediction;
      delete job.turn.awaitingReply;
    }
    try {
      this.db.tx(() => {
        this.db.putChatTurn(id, job.turn);
        if(job.dispatch)this.db.delivery.finish(job.dispatch,job.turn.status==="已完成");
        if(job.steering)this.db.delivery.finish(job.steering,false);
        job.remember?.();
        if (job.binding && job.turn.status === "已完成")
          this.db.putNativeBinding(id, job.turn.id, job.binding);
      });
      if (job.turn.status === "已完成" && job.updates?.imageDurations.length)
        imageHistory(this.db, job.turn.choice, job.updates.imageDurations);
    } catch {
      this.unsaved.set(id, {
        ...job.turn,
        status: "失败",
        error:
          "回复未能写入本机，请先复制内容并检查存储空间。重试会重新请求模型。",
      });
    }
    this.jobs.delete(id);
    // 有待答问题、用户追加、停止、失败或撤销开关均不再发起后续请求。
    if (
      job.remaining && !this.queues.has(id) && !this.unsaved.has(id) && !this.stopped.signal.aborted &&
      !job.onFinish && !job.project && job.turn.status === "已完成" && !job.turn.awaitingReply &&
      job.turn.plan?.some((step) => step.status !== "completed") &&
      this.db.settings().appliedPreferences?.persistent === true
    ) {
      this.queues.set(id, {
        version:0,
        items: [{
          id: randomUUID(),
          target:job.dispatch?.target??"",
          account:job.updates?.account?fingerprint(job.updates.account):undefined,
          remaining: job.remaining - 1,
          send: {
            op: "chatSend", id, choice: job.turn.choice,
            input: {
              text: "继续完成当前计划中的待办。遇到缺少的信息、权限或额度限制时停下并说明。",
              files: [], skipPreference: true,
            },
          },
        }],
      });
    }
    const queue = this.queues.get(id);
    if (queue) {
      if (queue.revoked) queue.paused = "项目授权已撤销，请取回或移除原消息";
      else if (queue.pending) queue.paused = "引导未确认，请核对后继续";
      else if (job.turn.status !== "已完成" || this.unsaved.has(id)) queue.paused = "上一轮未完成，队列已暂停";
      else if (job.turn.awaitingReply) queue.paused ??= "上一轮有待确认的问题，队列已暂停";
      queue.pending = undefined;
      // 结束时形成新的暂停原因，旧编辑器的自动继续请求不能越过暂停。
      if(queue.version && queue.paused && queue.paused!=="队列已暂停"){
        try{this.saveQueue(id,queue);}
        catch{queue.paused="待发消息暂未同步，请检查本机存储后重新打开对话";}
      }
      this.advance(id, queue);
    }
    const final = this.unsaved.get(id) ?? job.turn;
    if (!job.onFinish && (final.status === "已完成" || final.status === "失败"))
      this.host.desktopEvent?.(final.status === "已完成" ? "complete" : "failure", id);
    job.onFinish?.(final);
    this.host.chatChanged?.("chat", id);
  }

  /** 停止只影响指定轮次，保留已显示的文本。 */
  private stop(id: string, turnId: string) {
    const job = this.jobs.get(id);
    if (!job || job.turn.id !== turnId) return;
    job.controller.abort();
    job.turn.status = "已停止";
    this.finish(id, job);
  }

  /** 退出引擎前取消网络请求，在数据库关闭前完成本机收尾。 */
  close() {
    this.stopped.abort();
    this.projectAccess.close();
    for (const [id, job] of this.jobs) this.stop(id, job.turn.id);
  }

  /** 按来源与会话统计尚未撤销的工具授权，不向界面暴露工具签名、参数或登录标识。 */
  toolPermissions() {
    return [...new Set([...this.probes.keys(), ...this.grants.keys()])].map((source) => {
      const sessions = new Map<string, number>();
      for (const grant of this.grants.get(source) ?? []) {
        const thread = grant.split(":")[0];
        sessions.set(thread, (sessions.get(thread) ?? 0) + 1);
      }
      return {
        source,
        probe: this.probes.get(source),
        sessions: [...sessions].map(([thread, tools]) => ({ thread, tools })),
      };
    });
  }
  /** 撤销后取消待审批和准备中的调用，已提交到外部的操作无法撤回。 */
  revokeTools(source: string) {
    this.grants.delete(source);
    for (const [id, job] of this.jobs)
      if (job.turn.input.tool?.source === source) this.stop(id, job.turn.id);
  }

  /** 页面提交的只能是请求编号和候选序号，确认票据仅在主进程与本次作业之间传递。 */
  nativeDecision(
    m: Extract<ChatRequest, { op: "chatNativeDecision" }>,
    action?: string,
  ) {
    const job = this.jobs.get(m.id);
    if (!job?.native || job.turn.id !== m.turnId || !job.project)
      throw new Problem("原生审批已失效");
    const result = job.native.decide(m.nonce, m.file, action);
    if (result) {
      const g = job.project.view;
      if (g.direct)
        return {
          ...result,
          detail: [g.account, job.turn.choice.model, g.path, result.detail].join("\n\n"),
        };
      return {
        ...result,
        detail: [
          g.account,
          job.turn.choice.model,
          g.name,
          job.verify ? "验证副本" : "开发副本",
          result.detail,
          "仅允许本轮读取所选依赖文件，后续命令也可读取。内容可能发送给模型。其余文件不授权。",
        ].join("\n\n"),
      };
    }
  }
  /** 每次请求绑定独立随机标识，审批参数仅保存在内存中。 */
  private approve(
    id: string,
    job: Job,
    tool: CodexTool,
    args: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (tool.reusable && this.grants.get(tool.source)?.has(id + ":" + (job.turn.choice.codexAuthId??"") + ":" + tool.key))
      return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const { key, name, label, source, readOnly, reusable } = tool;
      job.idle?.approval(job.idle.deadline);
      job.review = {
        nonce: randomUUID(),
        turnId: job.turn.id,
        tool: { key, name, label, source },
        arguments: args,
        readOnly,
        reusable,
      };
      // 中止或超时必须同时释放等待中的异步生成。
      const cancel = () => job.decide?.(false);
      job.decide = (ok) => {
        signal.removeEventListener("abort", cancel);
        job.idle?.approval();
        delete job.review;
        delete job.decide;
        resolve(ok);
        this.host.chatChanged?.("chat", id);
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.host.desktopEvent?.("approval", id);
      this.host.chatChanged?.("chat", id);
    });
  }

  /** 所有操作均使用主进程和引擎双重校验后的业务字段。 */
  handle(m: ChatRequest, selectedFolders: string[] = []) {
    switch (m.op) {
      case "chatAnswer": {
        const job = this.jobs.get(m.id);
        if (!job?.updates?.questions || job.turn.id !== m.turnId || job.turn.status !== "生成中")
          throw new Problem("当前问题已失效");
        return job.updates.questions.answer(m);
      }
      case "chatToolDecision": {
        const job = this.jobs.get(m.id),
          r = job?.review;
        if (!job?.decide || !r || r.nonce !== m.nonce || r.turnId !== m.turnId)
          throw new Problem("本次审批已失效");
        if (m.decision === "session") {
          if (!r.reusable) throw new Problem("此工具需要逐次确认");
          const grants = this.grants.get(r.tool.source) ?? new Set<string>();
          grants.add(m.id + ":" + (job.turn.choice.codexAuthId??"") + ":" + r.tool.key);
          this.grants.set(r.tool.source, grants);
        }
        job.decide(m.decision !== "deny");
        return;
      }
      case "chatToolRevoke":
        return this.revokeTools(m.source);
      case "chatCodexTools":
        if(this.db.settings().appliedPreferences?.plugins===false)throw new Problem("插件已停用");
        return listCodexTools(
          m.source,
          { prefs: () => this.db.settings() },
          AbortSignal.any([this.stopped.signal, AbortSignal.timeout(45000)]),
          m.manage,
        ).then(
          (tools) => {
            this.probes.set(m.source, { time: this.now(), count: tools.length, failed: false });
            return tools;
          },
          (error) => {
            this.probes.set(m.source, { time: this.now(), count: 0, failed: true });
            throw error;
          },
        );
      case "chatToolManual": {
        let args: unknown;
        try {
          args = JSON.parse(m.arguments);
        } catch {
          throw new Problem("请输入有效的 JSON 参数");
        }
        return executeCodexTool(
          m.tool,
          args,
          { prefs: () => this.db.settings() },
          AbortSignal.any([this.stopped.signal, AbortSignal.timeout(120000)]),
        );
      }
      case "chatUsage":
        return this.db.usage.report(m);
      case "chatQuota": {
        const p=this.provider(m.id);
        if (!p.enabled||p.protocol!=="codex")throw new Problem("请选择启用的 Codex 账号");
        return this.accounts.useModel(p,undefined,()=>readQuota(AbortSignal.any([this.stopped.signal,AbortSignal.timeout(15000)]),this.now)).then(data=>{
          if(JSON.stringify(this.provider(m.id))!==JSON.stringify(p))throw new Problem("连接已变更，请重新读取额度");
          return data;
        });
      }
      case "chatProviders":
        return this.providers();
      case "chatModels":
      case "chatCodexShortcuts":
      case "chatCodexDirectory":
      case "chatCodexSkills":
      case "chatCodexModes":
      case "chatCodexEfforts":
      case "chatPrices":
      case "chatTest":
        return this.probe(m);
      case "chatSaveProvider":
        return this.save(m.data);
      case "chatRemoveProvider":
        this.editable(m.id);
        this.db.tx(() => {
          this.db.removeChatProvider(m.id);
          this.ensureDefault();
        });
        this.handoffs.invalidate(m.id);
        this.accounts.network.health.cancel(undefined, m.id);
        this.projectAccess.invalidate((g) => g.view.providerId === m.id);
        return this.releaseUnused();
      case "chatDefault": {
        const selected = this.provider(m.id);
        if (!selected.enabled || !enabledModels(selected).includes(m.model))
          throw new Problem("请选择可用模型");
        return this.db.tx(() => {
          for (const p of this.db.chatProviders())
            if (p.preferred || p.id === m.id)
              this.db.putChatProvider({
                ...p,
                preferred: p.id === m.id ? m.model : undefined,
              });
        });
      }
      case "chatList": {
        const pendingQuestions = Object.fromEntries(
          [...this.jobs].map(([key, job]) => [key, job.updates?.questions?.views().length]).filter(([, count]) => !!count),
        );
        const pending = Object.fromEntries(
          [...this.jobs]
            .map(([key, j]) => [key, j.native?.views().length])
            .filter(([, count]) => !!count),
        );
        return {
          ...(Object.keys(pending).length&&{pendingApprovals:pending}),
          ...(Object.keys(pendingQuestions).length && { pendingQuestions }),
          ...(this.projectAccess.recovery.count()&&{
            recoveryCount:this.projectAccess.recovery.count()-this.projectAccess.recovery.reminders(),
            reminderCount:this.projectAccess.recovery.reminders(),
          }),
          ...(this.projectAccess.views().length&&{readAccess:this.projectAccess.views()}),
          threads: this.db.chatThreads(),
          // 仅提供主目录编号，打开列表不探测磁盘，也不创建授权。
          projects: this.db.chatProjects().map(p => ({
            id: p.id, name: p.name, pinned: p.pinned,
            primaryFolderId: primaryFolderId(p) ?? undefined,
          })),
          running: [...this.jobs.keys()],
          meta: this.db.chatThreadMeta().map(t=>({
            ...t,queued:this.queues.get(t.id)?.items.length??0,
            status:this.jobs.get(t.id)?.turn.status??this.unsaved.get(t.id)?.status??t.status,
          })),
        };
      }
      case "chatProjectDetail":
        return this.projectDetail(m.id);
      case "chatSaveProjectInstructions":
        return this.saveProjectInstructions(m);
      case "chatResourceIndex":
        return chatResources(this.db,this.knowledge,this.mentions,this.now());
      case "chatMentions":
        return this.mentions.search(m.projectId, m.query, m.category, m.hybrid);
      case "chatMentionRead":
        return this.mentions.read(m.projectId, m.source);
      case "chatSearch":
        if(m.projectId)this.project(m.projectId);
        return this.db.searchChats(m.query, m.limit, m.projectId);
      case "chatProgress": {
        const job = this.jobs.get(m.id);
        if(!job)return m.since ? endedFrame(m.id,m.since) : null;
        return job.stream.frame(m.id,job.turn,job.revision,m.since,m.knownImages);
      }
      case "chatMaterials":
        return this.previewMaterials(m);
      case "chatHistoryStats":
        return historyStats(this.db, this.accounts, m.id, m.turns);
      case "chatContent":
        return this.receipts.read(m.id,m.turn,m.key,m.offset) ?? this.db.contents.read(m.id,m.turn,m.key,m.offset);
      case "chatRecall":
        return this.db.recallTurn(m.id, m.turn, m.older);
      case "chatRead": {
        const thread = this.db.chatThread(m.id);
        const job = this.jobs.get(m.id);
        // 补读原生证据可能异步返回。活动内容和修订号须在同一时刻截取。
        const pending = job && !m.page?.before ? structuredClone(job.turn) : this.unsaved.get(m.id);
        if(pending&&job)job.stream.remember(pending,job.revision);
        const selected = m.page && this.db.chatPage(m.id,m.page.before,job?.turn.id??pending?.id);
        const turns = selected ? selected.turns : (m.overview ? this.db.contents.overview(m.id) : this.db.chatTurns(m.id))
          .map((t) => t.id === pending?.id ? pending : t);
        if (selected && !m.page?.before && pending) turns.push(pending);
        if(selected && !m.page?.before && m.page?.finishing){
          const index=turns.findIndex(t=>t.id===m.page?.finishing && t.content?.length);
          if(index>=0){
            const final=this.db.linkedChatTurn(m.id,turns[index].id);
            if(final)turns[index]={...final,openedKeys:turns[index].content!.map(ref=>ref.key)};
          }
        }
        this.db.delivery.annotate(m.id,turns);
        this.db.changes.annotate(m.id,turns);
        const history = {thread, turns, ...(selected && { page:selected.page })};
        const view = m.page?.before ? history : {
          ...history,
          queue: this.queueView(m.id, job),
          steerReady: !this.queues.has(m.id) && this.canSteer(job),
          review: job?.review,
          nativeReviews: job?.native?.views(),
          questions: job?.updates?.questions?.views(),
          revision: job?.revision,
          epoch: job?.stream.epoch,
        };
        return Promise.all([
          restoreImageErrors(this.db,this.accounts,m.id,turns.filter(t=>t!==pending)),
          this.receipts.preview(m.id,turns.at(-1)),
        ]).then(()=>view);
      }
      case "chatFolders":
        return this.folders.list(m.projectId);
      case "chatFolderPick":
        return this.folders.pick(m, selectedFolders);
      case "chatFolderDiscard":
        return this.folders.discard(m.draft);
      case "chatFolderFiles":
        return this.folders.search(m.projectId, m.query);
      case "chatSourceList":
      case "chatSourceRead":
      case "chatSourceIDE":
        return projectSource(this.db,this.projectAccess,m);
      case "chatFolderRead":
        return this.folders.read(m.projectId, m.ticket);
      case "chatProject": {
        if(m.id&&m.folders)this.projectAccess.recovery.protect(m.id,undefined,new Set(m.folders.selected));
        const id=this.folders.save(m);
        const folders = this.project(id).folders ?? [];
        this.projectAccess.detach(id, new Set(folders.map((f) => f.id)));
        this.host.chatChanged?.("chat",id);
        return id;
      }
      case "chatRemoveProject": {
        this.projectAccess.recovery.protect(m.id);
        const {threads,removeStamp}=this.projectState(m.id);
        if(m.stamp&&m.stamp!==removeStamp)throw new Problem("项目范围已变化，请重新打开确认");
        threads.forEach(t=>this.mutable(t.id));
        this.projectAccess.detach(m.id);
        this.db.removeChatProject(m.id);
        this.knowledge.files.invalidateProject(chatProjectScope(m.id)!);
        threads.forEach(t=>this.suggestions.get(t.id)?.controller.abort());
        this.host.chatChanged?.("chat",m.id);
        return;
      }
      case "chatArchiveProject": {
        this.project(m.id);
        const threads=this.db.chatThreads().filter(t=>t.projectId===m.id&&!t.archived);
        if(m.stamp&&m.stamp!==this.archiveStamp(threads))throw new Problem("项目会话已变化，请重新打开确认");
        // 所有目标先统一核对，避免有一条排队时归档了一半。
        threads.forEach(t=>this.mutable(t.id));
        this.projectAccess.detach(m.id);
        this.db.tx(() =>
          threads.forEach((t) =>
            this.db.putChatThread({
              ...this.db.chatThread(t.id),
              archived: true,
              archivedAt: this.now(),
              pinned: false,
            }),
          ),
        );
        threads.forEach(t=>this.suggestions.get(t.id)?.controller.abort());
        this.host.chatChanged?.("chat",m.id);
        return;
      }
      case "chatUpdate": {
        const t = this.db.chatThread(m.id);
        if (m.data.projectId) this.project(m.data.projectId);
        const moving="projectId" in m.data && (t.projectId??null)!==(m.data.projectId??null);
        if (m.data.archived || moving) this.mutable(m.id);
        if (moving) this.projectAccess.recovery.protect(undefined,m.id,undefined,true);
        if ((m.data.archived || moving) && t.projectId)
          this.projectAccess.release(
            { id: t.id, projectId: t.projectId },
            true,
          );
        if (m.data.archived || moving) this.suggestions.get(m.id)?.controller.abort();
        const updated = { ...this.db.chatThread(m.id), ...m.data };
        if (updated.archived) updated.pinned = false;
        if (updated.archived !== t.archived)
          updated.archivedAt = updated.archived ? this.now() : undefined;
        this.db.putChatThread(updated);
        this.host.chatChanged?.("chat",m.id);
        return;
      }
      case "chatDelete":
        this.mutable(m.id);
        this.projectAccess.recovery.protect(undefined,m.id);
        if(m.expected){
          const t=this.db.chatThread(m.id),meta=this.db.chatThreadMeta().find(x=>x.id===m.id);
          const branches=this.db.chatThreads().filter(x=>x.parentId===m.id).length;
          if(m.expected.title!==t.title||m.expected.turns!==(meta?.turns??0)||
            m.expected.attachments!==(meta?.attachments??0)||m.expected.branches!==branches)
            throw new Problem("对话内容或分支已变化，请重新打开确认");
        }
        this.suggestions.get(m.id)?.controller.abort();
        this.projectAccess.invalidate((g) => g.view.id === m.id);
        this.db.removeChatThread(m.id);
        for (const grants of this.grants.values())
          for (const key of grants) if (key.startsWith(m.id + ":")) grants.delete(key);
        this.queues.delete(m.id);
        this.unsaved.delete(m.id);
        this.host.chatChanged?.("chat",m.id);
        return;
      case "chatFork": {
        const id=this.fork(m);
        this.host.chatChanged?.("chat",id);
        return id;
      }
      case "chatSendPreview":
        // 编排、简报和建议确认页只能发送已预览内容，不得等待桌面对话答复。
        return this.send({
          op: "chatSend", choice: m.choice, input: promptInput.parse({ text: m.text, files: [] }),
        }, undefined, undefined, true);
      case "chatSend":
        return this.send(m);
      case "chatTurnDiff":
        return this.projectAccess.turnDiff(m);
      case "chatGitSummary":
        return this.projectAccess.gitSummary(m);
      case "chatDevelopmentDiff":
        if (this.jobs.has(m.id)) throw new Problem("请等待本轮结束后查看已保存差异");
        return this.projectAccess.diff(m);
      case "chatAccessCancel":
        this.projectAccess.cancel(m);
        // 提交已到引擎但窗口还未拿到会话编号时，沿用原有的停轮与队列逻辑。
        for (const [id, job] of this.jobs) {
          if (job.requestId === m.requestId && job.project?.view.projectId === m.projectId &&
              (!m.id || m.id === id)) {
            this.stop(id, job.turn.id);
            break;
          }
        }
        return;
      case "chatAccessRevoke":
        return this.projectAccess.revoke(m);
      case "chatDevelopmentPublish":
      case "chatAccessSet":
      case "chatProjectSend":
        throw new Problem("项目权限仅允许由桌面主窗口发起");
      case "chatQueue":
      case "chatQueueTake":
        return this.changeQueue(m);
      case "chatStop":
        return this.stop(m.id, m.turnId);
    }
  }
}
