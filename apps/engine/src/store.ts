import { RequestUsage, usageSchema } from "./models/request-usage";
import { TurnChanges, changeSchema, snapshotTable } from "./development/turn-changes";
import { ChatContents, previewSchema, previewTrigger } from "./chat/chat-content";
import { pageSchema, pageTriggers, migrateChatPages, chatPage, recallTurn } from "./chat/chat-pages";
import { ChatDelivery, deliverySchema, deliveryTables } from "./chat/chat-delivery";
import { ChatSessions, sessionSchema, sessionTriggers } from "./chat/chat-sessions";
import { conversationInventory } from "./chat/conversation-inventory";
import type { NativeBinding } from "./chat/chat-updates";
import type { StoredCodexAccount } from "./codex/codex-accounts";
import { dirname, join } from "node:path";
import {DiscussionStore,discussionSchema,discussionTables,discussionTriggers} from "./discussion/discussion-store";
import {
  DemandSources,
  demandSourceTables,
  sourceTriggers,
} from "./demand/demand-sources";
import { Retention } from "./data/retention";
import { checkDevelopmentStore } from "./data/development-store";
import { checkDevelopmentFile, type DevelopmentProfile } from "@orbit/protocol/data/development-profile";
import { AgentHistory, agentSchema, agentTables } from "./agent/agent-history";
import { AssetCatalog } from "./data/assets";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { SummaryIndex, summaryIndexes } from "./flow/flow-index";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { sql, type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import {
  prefs,
  defaultPolicy,
  eventStamp,
  type EngineTask,
  type DiagnosticFacts,
  symptom,
  type HistoryQuery,
  type DeskSummary,
  type Follow,
  type Policy,
  Problem,
  relayOptions,
  type Prefs,
  type Snapshot,
  type BuildPreset,
  type BuildTarget,
  type BuildRun,
  type DwsAuth,
  type Connection,
  type Binding,
  type Authentication,
  type Task,
  type Run,
  type Entry,
  type Change,
  type PendingItem,
  type ModelProvider,
  type ChatChoice,
  type ChatRequest,
  type ChatProject,
  type ProjectInstructions,
  type ChatThreadMeta,
  type ChatThread,
  type ChatTurn,
  type ChatCursor,
} from "@orbit/protocol";

// 仅引擎持有目录身份，旧版项目没有 folders 字段，按空列表读取。
export type ProjectRoot = { id: string; path: string; identity: string };
export type StoredChatProject = ChatProject & { folders?: ProjectRoot[]; primaryFolderId?: string | null; instructions?: ProjectInstructions };
export type Secured = Authentication & { cipher: string };
export type StoredProvider = Omit<ModelProvider, "hasKey"> & {
  cipher?: string;
};
/** 高版本数据库需要更新应用才能打开，不能重试、覆盖或重新建库。 */
export class NewerDatabaseError extends Problem {}
/** 迁移准备失败和事务失败需要不同恢复提示，底层异常仅保留在进程内部。 */
export class DatabaseUpgradeError extends Problem {
  constructor(
    readonly protectedCopy: boolean,
    cause: unknown,
  ) {
    super(
      protectedCopy
        ? "数据升级未完成，已保留升级前副本"
        : "无法创建升级前保护副本，未开始迁移",
      { cause },
    );
  }
}
// 只在迁移时读取旧版连接内的凭据，运行时统一使用独立认证表。
type LegacyConnection = Secured & Pick<Connection, "s" | "active">;
// 所有读取路径都要求类型和根地址完全匹配，避免把令牌发送到被替换的地址。
const authJoin = sql`auths.id = json_extract(connections.data,'$.authId')
  AND json_extract(auths.data,'$.s') = json_extract(connections.data,'$.s')
  AND json_extract(auths.data,'$.host') = json_extract(connections.data,'$.host')`;
/** 在查询时补全展示字段，不把身份或密文复制进连接记录。 */
const resolved = sql`SELECT json_set(connections.data,
  '$.active', json(CASE WHEN auths.id IS NULL THEN 'false' ELSE 'true' END),
  '$.user', coalesce(json_extract(auths.data,'$.user'), ''),
  '$.uid', coalesce(json_extract(auths.data,'$.uid'), ''),
  '$.tested', coalesce(json_extract(auths.data,'$.tested'), 0)) AS data
  FROM connections LEFT JOIN auths ON ${authJoin}`;
/** 唯一写入点为引擎进程。绑定参数交给 Drizzle，执行使用 Electron 内置 SQLite，避免原生 ABI 重编译。 */
export class Store {
  // 仅报告本次启动实际处理的中断任务，绝不从这些记录二次调度。
  readonly interrupted:EngineTask[]=[];
  readonly development?: DevelopmentProfile;
  private db: DatabaseSync;
  private sessions?: ChatSessions;
  readonly usage:RequestUsage;
  readonly changes:TurnChanges;
  readonly delivery: ChatDelivery;
  readonly contents: ChatContents;
  readonly assets: AssetCatalog;
  readonly retention: Retention;
  readonly summaries: SummaryIndex;
  readonly agentHistory: AgentHistory;
  readonly discussions:DiscussionStore;
  readonly demandSources: DemandSources;
  private dialect = new SQLiteSyncDialect();
  /** 打开独立数据库，迁移前先备份，在事务中初始化新版本。 */
  constructor(private path: string, identity?: Pick<DevelopmentProfile, "root" | "id">) {
    if (identity) this.development = checkDevelopmentStore(path, identity);
    const prior = existsSync(path);
    this.db = new DatabaseSync(path);
    this.usage=new RequestUsage(this.db);
    this.changes = new TurnChanges(this.db);
    this.delivery = new ChatDelivery(this.db);
    this.contents = new ChatContents(this.db);
    this.discussions=new DiscussionStore(this.db);
    this.demandSources = new DemandSources(this.db, (work) => this.tx(work));
    this.summaries = new SummaryIndex(this.db);
    this.agentHistory = new AgentHistory(this.db, (work) => this.tx(work));
    this.assets = new AssetCatalog(this.db, path);
    this.retention = new Retention(this.db);
    try {
      this.initialize(prior);
      if (path !== ":memory:") this.sessions = new ChatSessions(this.db, path);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  /** 保持高版本检查在写入前，遇到迁移失败时释放连接并阻止重复升级。 */
  private initialize(prior: boolean) {
    this.db.exec("PRAGMA busy_timeout=5000");
    const version = Number(
      this.db.prepare("PRAGMA user_version").get()?.user_version,
    );
    if (version > 3) {
      throw new NewerDatabaseError("数据版本较新，请更新应用");
    }
    this.db.exec("PRAGMA foreign_keys=ON;PRAGMA journal_mode=WAL;");
    // 独立增表沿用 v3，旧版仍可打开原任务和认证。
    const requiredTables = [
      ...agentTables,
      ...demandSourceTables,
      ...discussionTables,
      "orbit_records",
      "ci_presets",
      "ci_runs",
      "ci_inputs",
      "telegram_bots",
      "telegram_names",
      "telegram_chats",
      "dws_receipts",
      "ci_favorites",
      "chat_providers",
      "chat_projects",
      "chat_threads",
      "chat_session_files",
      "chat_session_manifest",
      "chat_storage",
      "chat_storage_cleanup",
      "chat_turns",
      "chat_turn_index",
      "chat_turn_previews",
      "chat_turn_changes",snapshotTable,
      ...deliveryTables,
      "model_requests",
      "codex_bindings",
      "codex_accounts",
    ];
    const existingTables = new Set(
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row) => row.name),
    );
    // 旧版仅有一个槽。读到实际绑定时才迁移，保留空表供同机旧版识别。
    const legacyBot =
      existingTables.has("telegram_bot") &&
      this.db.prepare("SELECT 1 FROM telegram_bot WHERE slot=1").get();
    const existingIndexes = new Set(
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='index'")
        .all()
        .map((r) => r.name),
    );
    const registered = new Set(
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger'")
        .all()
        .map((r) => r.name),
    );
    const upgradePages = !existingTables.has("chat_turn_index") || pageTriggers.some(name => !registered.has(name));
    const upgradeSources =
      demandSourceTables.some((name) => !existingTables.has(name)) ||
      sourceTriggers.some((name) => !registered.has(name));
    if (
      upgradePages || !existingIndexes.has("chat_page_thread") || !registered.has(previewTrigger) ||
      sessionTriggers.some(name => !registered.has(name)) ||
      upgradeSources || discussionTriggers.some(name=>!registered.has(name)) ||
      Object.keys(summaryIndexes).some((name) => !existingIndexes.has(name)) ||
      version < 3 ||
      legacyBot ||
      requiredTables.some((name) => !existingTables.has(name))
    ) {
      let protectedCopy = false;
      try {
        if (prior) protectedCopy = this.protect() !== undefined;
        this.tx(() => {
          this.db.exec(agentSchema);
          this.db.exec(`
 CREATE TABLE IF NOT EXISTS orbit_records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
 CREATE TABLE IF NOT EXISTS dws_auths(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS dws_receipts(auth TEXT NOT NULL REFERENCES dws_auths(id) ON DELETE CASCADE, digest TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(auth,digest));
 CREATE UNIQUE INDEX IF NOT EXISTS dws_identity ON dws_auths(json_extract(data,'$.profile'));
 CREATE TABLE IF NOT EXISTS auths(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS telegram_bots(id TEXT PRIMARY KEY NOT NULL, cipher TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS telegram_names(bot TEXT PRIMARY KEY NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE, name TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS ci_presets(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS ci_favorites(data TEXT PRIMARY KEY NOT NULL);
 CREATE TABLE IF NOT EXISTS ci_runs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS ci_inputs(id TEXT PRIMARY KEY REFERENCES ci_runs(id) ON DELETE CASCADE, cipher TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_providers(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_accounts(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_projects(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_threads(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS telegram_chats(bot TEXT PRIMARY KEY NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE, choice TEXT NOT NULL, thread TEXT UNIQUE REFERENCES chat_threads(id) ON DELETE SET NULL, stamp INTEGER NOT NULL, last_update INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_turns(thread TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(thread,id));
 CREATE TABLE IF NOT EXISTS codex_bindings(thread TEXT NOT NULL,turn TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(thread,turn),FOREIGN KEY(thread,turn) REFERENCES chat_turns(thread,id) ON DELETE CASCADE);
 CREATE INDEX IF NOT EXISTS chat_in_progress ON chat_turns(thread) WHERE json_extract(data,'$.status')='生成中';
 CREATE TABLE IF NOT EXISTS prefs (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS run_order ON runs(json_extract(data,'$.time') DESC);
 CREATE UNIQUE INDEX IF NOT EXISTS scheduled ON runs(json_extract(data,'$.task'),json_extract(data,'$.plan')) WHERE json_extract(data,'$.plan') IS NOT NULL;
 CREATE TABLE IF NOT EXISTS snapshots(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS changes(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS run_task_time ON runs(json_extract(data,'$.task'),json_extract(data,'$.time'));
 CREATE INDEX IF NOT EXISTS run_busy ON runs(id) WHERE json_extract(data,'$.end') IS NULL;
 CREATE INDEX IF NOT EXISTS run_notice ON runs(json_extract(data,'$.time')) WHERE json_extract(data,'$.delivery') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS changes_unread ON changes(json_extract(data,'$.s'),json_extract(data,'$.time')) WHERE json_extract(data,'$.read')=0;
 CREATE INDEX IF NOT EXISTS changes_run ON changes(json_extract(data,'$.run'));
 CREATE INDEX IF NOT EXISTS change_order ON changes(json_extract(data,'$.time') DESC);
 `);
          if (legacyBot) this.migrateTelegram();
          if (version < 2) {
            // 不按地址或账号合并，多个同名身份可能持有权限不同的令牌。
            for (const old of this.rows<LegacyConnection>(
              sql`SELECT data FROM connections`,
            )) {
              const { id, s, name, host, user, uid, tested, cipher } = old;
              const authId = old.active && cipher ? randomUUID() : "";
              if (authId)
                this.putAuth({
                  id: authId,
                  s,
                  name,
                  host,
                  user,
                  uid,
                  tested,
                  cipher,
                });
              this.putConn({ id, name, s, host, authId });
            }
          }
          // 仅在首次建表时保留旧版亮星的任务，取消收藏后不能再由预设恢复。
          if (!existingTables.has("ci_favorites")) {
            for (const preset of this.buildPresets())
              this.setBuildFavorite(preset, true);
          }
          for (const [name, definition] of Object.entries(summaryIndexes))
            this.db.exec(
              "CREATE INDEX IF NOT EXISTS " +
                name +
                " ON orbit_records" +
                definition,
            );
          this.db.exec(discussionSchema);
          this.db.exec(sessionSchema);
          this.db.exec(deliverySchema);
          this.db.exec(usageSchema);
          this.db.exec(pageSchema);
          this.db.exec(previewSchema);
          this.db.exec(changeSchema);
          if (upgradePages) migrateChatPages(this.db);
          // 和新库结构在同一事务中登记归属，不能为缺标记的既有库补签。
          if (!prior && this.development)
            this.putRecord("development", "profile", this.development.id);
          if (upgradeSources) this.demandSources.migrate();
          this.db.exec("PRAGMA user_version=3");
        });
      } catch (cause) {
        if (!prior) throw cause;
        throw new DatabaseUpgradeError(protectedCopy, cause);
      }
    }
    this.demandSources.resumeCleanup();
    this.tx(() => {
      const delivery=this.delivery.interrupt();
      this.interrupted.push(...delivery);
      // 旧版生成记录可能没有派发账本。让用户核对，不推断已发送或允许自动重试。
      const handled=new Set(delivery.filter(x=>x.kind==="对话").map(x=>x.id));
      for(const r of this.db.prepare("SELECT id,thread,json_extract(data,'$.privateChannel') AS privateChannel FROM chat_turns WHERE json_extract(data,'$.status')='生成中'").iterate())
        if(!handled.has(String(r.id)))this.interrupted.push({kind:"对话",id:String(r.id),
          target:r.privateChannel?undefined:String(r.thread),stage:"已停止，回执缺失"});
      this.usage.interrupt();
      // 非正常退出时不重发已提交的请求，允许用户在原会话手动重试。
      this.write(
        sql`UPDATE chat_turns SET data=json_set(data,'$.status','已停止') WHERE json_extract(data,'$.status')='生成中'`,
      );
      // POST 期间意外退出时无法判断远端是否已受理，不能自动重发。
      for(const row of this.db.prepare("SELECT id FROM ci_runs WHERE json_extract(data,'$.status')='提交中'").iterate())
        this.interrupted.push({kind:"构建",id:String(row.id),stage:"提交未确认"});
      this.write(
        sql`UPDATE ci_runs SET data=json_set(data,'$.status','提交未确认') WHERE json_extract(data,'$.status')='提交中'`,
      );
      for (const r of this.rows<Run>(
        sql`SELECT data FROM runs WHERE json_extract(data,'$.result') IN ('排队中','执行中')`,
      )) {
        this.interrupted.push({kind:"监控",id:r.id,target:r.task,stage:"已中断",since:r.started??r.time});
        this.putRun({
          ...r,
          result: "已中断",
          note: "上次执行未完成，保留最近成功结果",
          end: Date.now(),
        });
        const t = this.task(r.task);
        if (t.range === r.range)
          this.putTask({ ...t, error: "上次检查中断", errorRun: r.id });
      }
    });
  }
  /** 准备参数化查询，避免将业务值拼入 SQL。 */
  private compile(query: SQL) {
    const q = this.dialect.sqlToQuery(query);
    return { stmt: this.db.prepare(q.sql), args: q.params as SQLInputValue[] };
  }
  /** 写入单条记录。 */
  private write(query: SQL) {
    const { stmt, args } = this.compile(query);
    stmt.run(...args);
  }
  /** 恢复由本进程保存的结构化记录。 */
  private rows<T>(query: SQL): T[] {
    const { stmt, args } = this.compile(query);
    return stmt.all(...args).map((row) => JSON.parse(String(row.data)));
  }
  /** 批量应用换机资料前，保留本机完整数据库。空闲同名保护文件绝不覆盖。 */
  protect() {
    if (this.path === ":memory:") return;
    let time = Date.now();
    while (existsSync(this.path + ".backup-" + time)) time++;
    try {
      const backup = this.path + ".backup-" + time;
      this.db.prepare("VACUUM INTO ?").run(backup);
      // 整库保护保留候选与历史，但恢复后必须由本人重新确认。早期迁移尚无记录表。
      if (
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orbit_records'",
          )
          .get() &&
        this.db
          .prepare(
            "SELECT 1 FROM orbit_records WHERE kind IN ('kbMemory','kbFile') LIMIT 1",
          )
          .get()
      ) {
        const copy = new DatabaseSync(backup);
        try {
          copy.exec(`BEGIN;
 DELETE FROM orbit_records WHERE kind='kbFile';
 UPDATE orbit_records SET data=json_remove(json_set(data,'$.state','候选','$.revision',json_extract(data,'$.revision')+1),'$.owner','$.confirmed')
 WHERE kind='kbMemory' AND json_extract(data,'$.state')='已确认' AND id NOT IN (SELECT id FROM orbit_records WHERE kind='kbBlocked');
 COMMIT;`);
        } finally {
          copy.close();
        }
      }
      return time;
    } catch {
      throw new Problem(
        "无法生成本机保护副本，未应用任何变更，请检查目录和空间",
      );
    }
  }
  /** 提交一轮执行时保持日志、快照、变化与通知一致。 */
  tx<T>(work: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      this.sessions?.schedule();
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  /** 仅桌面主进程提供系统选择器的路径，当前设置不参加配置导出。 */
  chatStorage(action: Extract<ChatRequest, { op: "chatStorage" }>["action"], selectedPath?: string) {
    if (!this.sessions) throw new Problem("当前数据库没有本机存储目录");
    if (this.development && action === "pick" && selectedPath)
      checkDevelopmentFile(this.development, join(selectedPath, "Orbit Sessions"));
    return this.sessions.storage(action, selectedPath);
  }
  /** 账号目录由本机数据库位置推导，不接受窗口或备份指定的路径。 */
  codexRoot() {
    return join(dirname(this.path), "codex", "accounts");
  }
  /** 只存本机账号元数据，不加入供应商导出和可移植配置。 */
  codexAccounts() {
    return this.rows<StoredCodexAccount>(sql`SELECT data FROM codex_accounts ORDER BY rowid`);
  }
  /** 以稳定的 Orbit 编号更新身份核对结果和备注。 */
  putCodexAccount(account: StoredCodexAccount) {
    this.write(sql`INSERT INTO codex_accounts VALUES(${account.id},${JSON.stringify(account)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`);
  }
  /** 仅解除账号关联，不级联删除对话。 */
  removeCodexAccount(id: string) {
    this.write(sql`DELETE FROM codex_accounts WHERE id=${id}`);
  }
  /** 模型配置不进入任务快照或导出，密文只在引擎内解析。 */
  chatProviders() {
    return this.rows<StoredProvider>(
      sql`SELECT data FROM chat_providers ORDER BY rowid`,
    );
  }
  /** 保持供应商顺序，更新后仍能按原编号匹配已有对话。 */
  putChatProvider(provider: StoredProvider) {
    this.write(
      sql`INSERT INTO chat_providers VALUES(${provider.id},${JSON.stringify(provider)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 删除供应商和密文，不删除历史对话。 */
  removeChatProvider(id: string) {
    this.write(sql`DELETE FROM chat_providers WHERE id=${id}`);
  }
  /** 读取项目及本机绑定元数据，不遍历目录。 */
  chatProjects() {
    return this.rows<StoredChatProject>(
      sql`SELECT data FROM chat_projects ORDER BY json_extract(data,'$.pinned') DESC,rowid DESC`,
    );
  }
  /** 项目和已确认的源文件夹共用一条记录，保存、删除时不会遗留独立授权。 */
  putChatProject(project: StoredChatProject) {
    this.write(
      sql`INSERT INTO chat_projects VALUES(${project.id},${JSON.stringify(project)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 移除分组时保留所有对话，归档中的对话也解除关联。 */
  removeChatProject(id: string) {
    this.tx(() => {
      this.write(
        sql`UPDATE chat_threads SET data=json_remove(data,'$.projectId') WHERE json_extract(data,'$.projectId')=${id}`,
      );
      this.dropRecord("template:personal", id);
      this.dropRecord("template:git", id);
      this.write(sql`DELETE FROM chat_projects WHERE id=${id}`);
    });
  }
  /** 仅在用户查看用量或核对归档/删除范围时聚合，避免拖慢普通聊天列表。 */
  chatInventory(){return conversationInventory(this.db);}
  /** 侧栏只取会话摘要，刷新时不传输消息和附件。 */
  chatThreads() {
    return this.rows<ChatThread>(
      sql`SELECT data FROM chat_threads ORDER BY json_extract(data,'$.updated') DESC,rowid DESC`,
    );
  }
  /** 只聚合同一认证、接收方与模型的已完成轮次，不读取回答原文、文件数据或供应商密钥。 */
  modelEvidence() {
    const rows = this.db
      .prepare(
        `SELECT
      json_extract(t.data,'$.choice.providerId') provider, json_extract(t.data,'$.choice.model') model,
      json_extract(t.data,'$.choice.protocol') protocol,json_extract(t.data,'$.choice.host') host,
      json_extract(t.data,'$.choice.codexAuthId') account, max(json_extract(t.data,'$.time')) time,
      max(EXISTS(SELECT 1 FROM json_each(t.data,'$.input.files') f WHERE json_extract(f.value,'$.type') LIKE 'image/%')) image,
      max(json_extract(t.data,'$.progress.reasoningMs')>0) reasoning,
      max(json_extract(t.data,'$.stats.toolCalls')>0 OR json_type(t.data,'$.toolActivity')='integer') tool,
      max(json_type(t.data,'$.snapshot')='object') read,
      max(json_type(t.data,'$.snapshot.direct')='text' OR json_extract(t.data,'$.snapshot.development.kind') IN ('edit','verify')) edit
      FROM chat_turns t WHERE json_extract(t.data,'$.status')='已完成'
      GROUP BY 1,2,3,4,5`,
      )
      .all();
    return rows.map((r) => ({
      provider: String(r.provider),
      model: String(r.model),
      protocol: String(r.protocol),
      host: String(r.host),
      account: typeof r.account === "string" ? r.account : undefined,
      time: Number(r.time),
      image: !!r.image,
      reasoning: !!r.reasoning,
      tool: !!r.tool,
      read: !!r.read,
      edit: !!r.edit,
    }));
  }
  /** 只取历史轮次关联过的工作树编号，切回源目录后仍能定位此前的对话。 */
  treeThreads() {
    return this.db
      .prepare(
        `SELECT DISTINCT thread,json_extract(data,'$.snapshot.worktree') tree
      FROM chat_turns WHERE json_type(data,'$.snapshot.worktree')='text'`,
      )
      .all() as { thread: string; tree: string }[];
  }
  /** 按字面值检索本地标题、提问和回答。排除附件数据与配置字段。 */
  searchChats(query: string, limit?: number, project?: string) {
    const { stmt, args } = this.compile(sql`
      SELECT id FROM chat_threads WHERE (${project ?? null} IS NULL OR json_extract(data,'$.projectId')=${project ?? null})
      AND (instr(lower(json_extract(data,'$.title')),lower(${query}))
      OR id IN (SELECT thread FROM chat_turns WHERE instr(lower(json_extract(data,'$.input.text')),lower(${query}))
        OR instr(lower(json_extract(data,'$.reply')),lower(${query}))))
      ORDER BY json_extract(data,'$.updated') DESC,rowid DESC LIMIT ${limit ?? -1}`);
    return stmt.all(...args).map((row) => String(row.id));
  }
  /** 列表只返回轮次数、附件数和最后状态，不加载消息正文或附件副本。 */
  chatThreadMeta(): Omit<ChatThreadMeta, "queued">[] {
    const {stmt,args}=this.compile(sql`
      SELECT a.thread,a.turns,a.attachments,t.status
      FROM (SELECT thread, count(*) turns, sum(attachments) attachments,
        max(position) last FROM chat_turn_index GROUP BY thread) a JOIN chat_turn_index t ON t.position=a.last`);
    return stmt.all(...args).map(row => ({
      id: String(row.thread), turns: Number(row.turns), attachments: Number(row.attachments),
      status: String(row.status) as ChatTurn["status"],
    }));
  }
  /** 用户打开影响范围时才读取引用元数据。待发箱保留无正文的引用头，不打开附件副本。 */
  memoryImpact(id: string) {
    const chats=this.db.prepare(`
      WITH refs(thread,version,queued) AS (
        SELECT t.thread,json_extract(f.value,'$.mention.version'),0
        FROM chat_turn_index i JOIN chat_turns t ON t.thread=i.thread AND t.id=i.turn,
          json_each(t.data,'$.input.files') f
        WHERE i.attachments>0 AND json_extract(f.value,'$.mention.source.kind')='记忆'
          AND json_extract(f.value,'$.mention.source.id')=?
        UNION ALL
        SELECT o.thread,json_extract(f.value,'$.mention.version'),1
        FROM chat_outbox o,json_each(CASE WHEN json_valid(o.data) THEN o.data ELSE '[]' END) q,
          json_each(q.value,'$.send.input.files') f
        WHERE json_extract(f.value,'$.mention.source.kind')='记忆'
          AND json_extract(f.value,'$.mention.source.id')=?
      ) SELECT r.*,json_extract(h.data,'$.projectId') project,json_extract(h.data,'$.title') title,count(*) uses
        FROM refs r JOIN chat_threads h ON h.id=r.thread GROUP BY thread,version,queued ORDER BY queued DESC,uses DESC`).all(id,id);
    // 同一需求回复可能直接和间接使用资料，递归去重与 demand_gaps 的失效路径相同。
    const linked=this.db.prepare(`
      WITH RECURSIVE affected(id) AS (
        SELECT turn FROM demand_links WHERE source=?
        UNION SELECT d.turn FROM demand_links d JOIN affected a ON d.source='turn:'||a.id
      ) SELECT count(*) total,count(g.turn) blocked FROM affected a LEFT JOIN demand_gaps g ON a.id=g.turn
        JOIN orbit_records t ON t.kind='demandTurn' AND t.id=a.id`).get("kbMemory:"+id)!;
    return {chats,demands:Number(linked.total),invalidated:Number(linked.blocked)};
  }
  /** 历史引用治理只提取存在的来源编号、显示名称和版本，不返回文件数据。 */
  chatReferenceRows() {
    const {stmt,args}=this.compile(sql`
      SELECT t.thread, json_extract(f.value,'$.name') name,
        json_extract(f.value,'$.folderId') folderId,
        json_extract(f.value,'$.mention.source') source,
        json_extract(f.value,'$.mention.version') version, count(*) uses
      FROM chat_turns t,json_each(t.data,'$.input.files') f
      WHERE json_extract(f.value,'$.folderId') IS NOT NULL OR json_extract(f.value,'$.mention') IS NOT NULL
      GROUP BY t.thread,name,folderId,source,version ORDER BY max(t.rowid) DESC`);
    return stmt.all(...args);
  }
  /** 只返回当前分组已完成的问答索引，不把附件或工具材料带入候选。 */
  mentionTurns(project: string | undefined, query: string) {
    const {stmt,args}=this.compile(sql`
      SELECT t.thread,t.id,json_extract(h.data,'$.title') title,
        substr(json_extract(t.data,'$.input.text'),1,100) question,json_extract(t.data,'$.time') time
      FROM chat_turns t JOIN chat_threads h ON h.id=t.thread
      WHERE json_extract(h.data,'$.projectId') IS ${project??null}
        AND json_extract(h.data,'$.archived')=0 AND json_extract(t.data,'$.status')='已完成'
        AND length(trim(json_extract(t.data,'$.input.text')))>0
        AND (instr(lower(json_extract(h.data,'$.title')),lower(${query}))
          OR instr(lower(json_extract(t.data,'$.input.text')),lower(${query}))
          OR (json_array_length(t.data,'$.input.files')=0 AND json_extract(t.data,'$.input.tool') IS NULL
            AND coalesce(json_array_length(t.data,'$.input.skills'),0)=0
            AND instr(lower(json_extract(t.data,'$.reply')),lower(${query}))))
      ORDER BY t.rowid DESC LIMIT 40`);
    return stmt.all(...args);
  }
  /** 打开、续聊和分支操作前确认会话仍存在。 */
  chatThread(id: string) {
    const thread = this.rows<ChatThread>(
      sql`SELECT data FROM chat_threads WHERE id=${id}`,
    )[0];
    if (!thread) throw new Problem("对话已删除");
    return thread;
  }
  /** 使用更新语义保留原行，避免替换时触发消息级联删除。 */
  putChatThread(thread: ChatThread) {
    this.sessions?.schedule();
    this.write(
      sql`INSERT INTO chat_threads VALUES(${thread.id},${JSON.stringify(thread)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
    if (thread.archived || thread.projectId)
      this.detachTelegramThread(thread.id);
  }
  /** 仅删除指定会话及其消息，分支独立保留。 */
  removeChatThread(id: string) {
    this.sessions?.schedule();
    this.write(sql`DELETE FROM chat_threads WHERE id=${id}`);
  }
  /** 原生核对仅允许当前末轮。不能让分页的最后一行或同号分支获得旧回执。 */
  isLastChatTurn(thread:string,turn:string){
    return this.rows<string>(sql`SELECT json_quote(turn) AS data FROM chat_turn_index
      WHERE thread=${thread} ORDER BY position DESC LIMIT 1`)[0]===turn;
  }
  /** 需求引用仅核对指定会话的一轮，避免翻页时读取整段原对话和无关附件。 */
  linkedChatTurn(thread: string, turn: string) {
    return this.rows<ChatTurn>(
      sql`SELECT data FROM chat_turns WHERE thread=${thread} AND id=${turn}`,
    )[0];
  }
  /** 首屏和历史页独立于需要整段正文的模型重放、复制和分支。 */
  chatPage(thread: string, before?: ChatCursor, pending?: string) {
    return chatPage(this.db, this.contents, thread, before, pending);
  }
  /** 仅在方向键抵达已加载历史边界时读取相邻提问。 */
  recallTurn(thread: string, turn: string, older: boolean) {
    return recallTurn(this.db, thread, turn, older);
  }
  /** 同一会话串行写入，以插入顺序保留同毫秒内的多条消息。 */
  chatTurns(thread: string) {
    return this.rows<ChatTurn>(
      sql`SELECT data FROM chat_turns WHERE thread=${thread} ORDER BY rowid`,
    );
  }
  /** 生成期间只在内存追加，开始和终止时分别持久化一次。 */
  putChatTurn(thread: string, turn: ChatTurn):void {
    // 单独保存也要保证正文和摘要同进同退。批量迁移与发送已在外层开启事务。
    if(!this.db.isTransaction)return this.tx(()=>this.putChatTurn(thread,turn));
    this.sessions?.schedule();
    this.write(
      sql`INSERT INTO chat_turns VALUES(${thread},${turn.id},${JSON.stringify(turn)}) ON CONFLICT(thread,id) DO UPDATE SET data=excluded.data`,
    );
    this.contents.remember(thread,turn);
  }
  /** 只选取缺少统计且有本机绑定的已完成 Codex 轮次，不读取提问、正文或附件。 */
  missingChatStats(thread: string, turns?: string[]) {
    return this.rows<{
      id: string;
      auth: string | null;
      homeKey: string | null;
      thread: string;
      turn: string;
      elapsed: number;
    }>(sql`
      SELECT json_object('id', t.id, 'auth', json_extract(t.data,'$.choice.codexAuthId'),
        'homeKey', json_extract(b.data,'$.homeKey'),
        'thread', json_extract(b.data,'$.threadId'), 'turn', json_extract(b.data,'$.turnId'),
        'elapsed', json_extract(t.data,'$.elapsedMs')) AS data
      FROM chat_turns t JOIN codex_bindings b ON b.thread=t.thread AND b.turn=t.id
      WHERE t.thread=${thread} ${turns ? sql`AND t.id IN (SELECT value FROM json_each(${JSON.stringify(turns)}))` : sql``}
        AND json_extract(t.data,'$.choice.protocol')='codex'
        AND json_extract(t.data,'$.status')='已完成' AND json_extract(b.data,'$.pending') IS NULL
        AND json_extract(b.data,'$.temporary') IS NULL
        AND json_extract(t.data,'$.stats.contextTokens') IS NULL
        AND json_extract(t.data,'$.elapsedMs') IS NOT NULL`);
  }
  /** 旧日志没有会话编号。仅投影重算版本目录所需的本机历史字段，跨分段和移动保留。 */
  developmentOrigins() {
    return this.rows<{id:string; account:string; provider:string; host:string; auth:string|null}>(sql`
      SELECT DISTINCT json_object('id',b.thread,'account',json_extract(b.data,'$.account'),
        'provider',json_extract(t.data,'$.choice.providerId'),'host',json_extract(t.data,'$.choice.host'),
        'auth',json_extract(t.data,'$.choice.codexAuthId')) AS data
      FROM codex_bindings b JOIN chat_turns t ON t.thread=b.thread AND t.id=b.turn
      WHERE json_extract(b.data,'$.projectKey') IS NOT NULL`);
  }

  /** 原生定位只保存在本机，不能由窗口、导入文件或供应商指定。 */
  nativeBinding(thread: string, turn: string) {
    return this.rows<NativeBinding>(sql`SELECT data FROM codex_bindings WHERE thread=${thread} AND turn=${turn}`)[0];
  }

  /** 按 Orbit 轮次找最近的绑定，跨过中间的 HTTP 或隔离轮次，旧多线程会话从最后一次绑定续接。 */
  latestNativeBinding(thread: string, segment?: string) {
    return this.rows<{ turn: string; choice: ChatTurn["choice"]; binding: NativeBinding }>(sql`
      SELECT json_object('turn',t.id,'choice',json_extract(t.data,'$.choice'),'binding',json(b.data)) AS data
      FROM codex_bindings b JOIN chat_turns t ON t.thread=b.thread AND t.id=b.turn
      WHERE b.thread=${thread} AND json_extract(t.data,'$.segment') IS ${segment ?? null}
      ORDER BY t.rowid DESC LIMIT 1`)[0];
  }

  /** 与对应轮次在同一事务内保存，分支保留原所有者以便首次续聊时原生分叉。 */
  putNativeBinding(thread: string, turn: string, binding: NativeBinding) {
    this.write(sql`INSERT INTO codex_bindings VALUES(${thread},${turn},${JSON.stringify(binding)})
      ON CONFLICT(thread,turn) DO UPDATE SET data=excluded.data`);
  }

  /** 迟到的建议只能补写原会话最后一轮，禁止重建已删除的记录或覆盖已有预测。 */
  saveChatSuggestion(thread: string, turn: string, text: string) {
    // 仅补写建议时，大字段原件未变。保留已展开的内容编号。
    const preview=this.db.prepare("SELECT summary FROM chat_turn_previews WHERE thread=? AND turn=?").get(thread,turn);
    const { stmt, args } = this.compile(sql`UPDATE chat_turns SET data=json_set(data,'$.prediction',${text})
      WHERE thread=${thread} AND id=${turn} AND json_extract(data,'$.status')='已完成'
      AND json_extract(data,'$.prediction') IS NULL
      AND rowid=(SELECT MAX(rowid) FROM chat_turns WHERE thread=${thread})`);
    const saved = stmt.run(...args).changes === 1;
    if (saved && preview)
      this.db.prepare("INSERT OR REPLACE INTO chat_turn_previews(thread,turn,summary) VALUES(?,?,json_set(?,'$.prediction',?))")
        .run(thread,turn,preview.summary,text);
    if (saved) this.sessions?.schedule();
    return saved;
  }
  /** 重试仅替换末尾未完成的轮次。 */
  removeChatTurn(thread: string, id: string) {
    this.sessions?.schedule();
    this.write(sql`DELETE FROM chat_turns WHERE thread=${thread} AND id=${id}`);
  }
  /** 在升级事务中原样搬迁密文。原绑定编号参与解密，授权也只能归属这一个编号。 */
  private migrateTelegram() {
    const saved = this.db
      .prepare("SELECT id,cipher FROM telegram_bot WHERE slot=1")
      .get() as { id: string; cipher: string };
    this.putTelegram(saved.id, saved.cipher);
    for (const auth of this.rows<DwsAuth & { relay: unknown }>(
      sql`SELECT data FROM dws_auths WHERE json_type(data,'$.relay') IS NOT NULL`,
    )) {
      const old = relayOptions.safeParse(auth.relay);
      if (old.success && old.data.bot === saved.id)
        auth.relays = [...(auth.relays ?? []), old.data];
      this.putDwsAuth(auth);
    }
    this.write(sql`DELETE FROM telegram_bot WHERE slot=1`);
  }
  /** 每个绑定独立加密，令牌、机器人身份和接收私聊仅在引擎中解密。 */
  telegramBots() {
    return this.db
      .prepare(
        "SELECT b.id,b.cipher,n.name FROM telegram_bots b LEFT JOIN telegram_names n ON n.bot=b.id ORDER BY b.rowid",
      )
      .all() as { id: string; cipher: string; name: string | null }[];
  }
  /** 首次配对后才保存，拒绝覆盖其他绑定。 */
  putTelegram(id: string, cipher: string) {
    this.write(sql`INSERT INTO telegram_bots VALUES(${id},${cipher})`);
  }
  /** 名称按本机绑定单独保存，改名不读写凭据，移除绑定时由外键清理。 */
  renameTelegram(id: string, name: string | null) {
    if (name === null) {
      this.write(sql`DELETE FROM telegram_names WHERE bot=${id}`);
      return;
    }
    this.write(
      sql`INSERT INTO telegram_names(bot,name) VALUES(${id},${name}) ON CONFLICT(bot) DO UPDATE SET name=excluded.name`,
    );
  }
  /** 授权目标只供引擎和绑定详情使用，专属会话编号不对外返回。 */
  telegramChat(bot: string) {
    const row = this.db
      .prepare("SELECT choice,thread FROM telegram_chats WHERE bot=?")
      .get(bot);
    if (row)
      return {
        choice: JSON.parse(String(row.choice)) as ChatChoice,
        thread: row.thread ? String(row.thread) : undefined,
      };
  }
  /** 每次授权固定目标并开启新会话，不把旧的私聊上下文转交给另一个模型。 */
  setTelegramChat(bot: string, choice: ChatChoice | null, now: number) {
    if (!choice) {
      this.write(sql`DELETE FROM telegram_chats WHERE bot=${bot}`);
      return;
    }
    // 切换与最后一条消息可能发生在同一秒，保留该秒的消费进度，避免重投到新模型。
    this.write(sql`INSERT INTO telegram_chats(bot,choice,stamp,last_update)
      VALUES(${bot},${JSON.stringify(choice)},${Math.floor(now / 1000)},-1)
      ON CONFLICT(bot) DO UPDATE SET choice=excluded.choice,thread=NULL,
      stamp=MAX(stamp,excluded.stamp),last_update=CASE WHEN stamp<excluded.stamp THEN -1 ELSE last_update END`);
  }
  /** Telegram 可能在进程重启后重投更新。先记下时间和序号，避免同一提问重复计费。 */
  claimTelegramChat(bot: string, date: number, update: number) {
    const { stmt, args } = this
      .compile(sql`UPDATE telegram_chats SET stamp=${date},last_update=${update}
      WHERE bot=${bot} AND (stamp<${date} OR (stamp=${date} AND last_update<${update}))`);
    return stmt.run(...args).changes === 1;
  }
  /** 只允许引擎关联自己为该私聊新建的会话，Telegram 不能指定桌面会话编号。 */
  setTelegramThread(bot: string, thread: string | null) {
    this.write(
      sql`UPDATE telegram_chats SET thread=${thread} WHERE bot=${bot}`,
    );
  }
  /** 桌面接续、归档或移入项目后，后续私聊不能带上本机输入和附件。 */
  detachTelegramThread(thread: string) {
    this.write(
      sql`UPDATE telegram_chats SET thread=NULL WHERE thread=${thread}`,
    );
  }
  /** 仅撤销指向当前机器人的授权，保留同一来源对其它机器人的设置。 */
  removeTelegram(id: string) {
    this.tx(() => {
      this.write(sql`DELETE FROM telegram_bots WHERE id=${id}`);
      for (const auth of this.dwsAuths()) {
        if (!auth.relays?.some((r) => r.bot === id)) continue;
        this.putDwsAuth({
          ...auth,
          relays: auth.relays.filter((r) => r.bot !== id),
        });
      }
    });
  }
  /** 加载全局偏好，首次启动不注册自启。 */
  settings(): Prefs {
    const value = this.rows<Prefs>(sql`SELECT data FROM prefs WHERE id=1`)[0] ?? { ...prefs };
    if (!this.development) return value;
    // 调度与系统授权不由历史偏好决定。下载必须走已核验目录，不能再经 Chromium 二次选址。
    return { ...value, pause: true, alerts: false, auto: false,
      appliedPreferences: { ...value.appliedPreferences, downloadPrompt: false } };
  }
  /** 保存全局偏好。 */
  setPrefs(v: Prefs) {
    if (this.development) v = { ...v, pause: true, alerts: false, auto: false };
    this.write(
      sql`INSERT OR REPLACE INTO prefs VALUES(1,${JSON.stringify(v)})`,
    );
  }
  /** 列出脱敏认证，供引用选择和使用统计。 */
  auths() {
    return this.rows<Authentication>(
      sql`SELECT json_remove(data,'$.cipher') AS data FROM auths ORDER BY rowid`,
    );
  }
  /** 收藏按最近添加优先展示，无需连接 Jenkins 或读取参数。 */
  buildFavorites() {
    return this.rows<BuildTarget>(
      sql`SELECT data FROM ci_favorites ORDER BY rowid DESC`,
    );
  }
  /** 固定字段顺序作为唯一键，排除视图、预设参数和命令字段。 */
  setBuildFavorite({ authId, user, job }: BuildTarget, value: boolean) {
    const data = JSON.stringify({ authId, user, job });
    this.write(
      value
        ? sql`INSERT INTO ci_favorites(data) VALUES(${data}) ON CONFLICT(data) DO NOTHING`
        : sql`DELETE FROM ci_favorites WHERE data=${data}`,
    );
  }
  /** 场景分组由预设的分组名形成，跨实例保留独立身份。 */
  buildPresets() {
    return this.rows<BuildPreset>(
      sql`SELECT data FROM ci_presets ORDER BY rowid`,
    );
  }
  /** 仅保存通过 Job 定义核对的非敏感参数。 */
  putPreset(p: BuildPreset) {
    this.write(
      sql`INSERT INTO ci_presets VALUES(${p.id},${JSON.stringify(p)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 删除本地预设，不影响远端任务和历史。 */
  deletePreset(id: string) {
    this.write(sql`DELETE FROM ci_presets WHERE id=${id}`);
  }
  /** 获取进行中的提交及最近的本机历史。 */
  builds(activeOnly = false) {
    const active = sql`json_extract(data,'$.status') IN ('排队中','构建中','提交中')`;
    return this.rows<BuildRun>(
      activeOnly
        ? sql`SELECT data FROM ci_runs WHERE ${active}`
        : sql`SELECT data FROM ci_runs WHERE ${active} OR rowid IN (SELECT rowid FROM ci_runs ORDER BY rowid DESC LIMIT 100) ORDER BY rowid DESC`,
    );
  }
  /** 关联预设按最后一次提交展示。显式绑定的构建由调用方按 ID 读取，不受最近窗口影响。 */
  latestBuilds(ids: string[]) {
    if (!ids.length) return [];
    return this.rows<BuildRun>(sql`SELECT data FROM ci_runs WHERE rowid IN
      (SELECT max(rowid) FROM ci_runs WHERE json_extract(data,'$.presetId') IN (SELECT value FROM json_each(${JSON.stringify(ids)})) GROUP BY json_extract(data,'$.presetId'))`);
  }
  /** 只补回仍在跟进的窗口外构建，按本机提交 ID 定位，不能靠 Job 名或远端编号猜测。 */
  followedBuilds(recent: BuildRun[]) {
    const visible = new Set(recent.map((b) => b.id));
    const result: BuildRun[] = [];
    for (const f of this.records<Follow & { key?: string }>("follow")) {
      if (!f.key?.startsWith("ci:") || f.status === "已跟进") continue;
      const id = f.key.slice(3);
      if (visible.has(id)) continue;
      const b = this.build(id);
      if (b && (b.status === "失败" || b.status === "不稳定")) {
        visible.add(id);
        result.push(b);
      }
    }
    return result;
  }
  /** 通过提交编号识别重复请求，重启后仍然有效。 */
  build(id: string) {
    return this.rows<BuildRun>(sql`SELECT data FROM ci_runs WHERE id=${id}`)[0];
  }
  /** 提交标记与参数密文同时落库。仅保留历史窗口和仍在跟踪的提交参数。 */
  beginBuild(
    r: BuildRun,
    cipher: string,
    delivery?: { id: string; build: import("@orbit/protocol").DeliveryBuild },
  ) {
    this.tx(() => {
      this.putBuild(r);
      // 在任何外发前一并保存原清单引用。崩溃后即使没有队列号，也不能借新提交编号重复发送。
      if (delivery) {
        if (this.record("deliveryReceipt", delivery.id))
          throw new Problem("本版已关联构建，请先查询原回执");
        this.putRecord("deliveryReceipt", delivery.id, delivery.build);
      }
      this.write(sql`INSERT INTO ci_inputs VALUES(${r.id},${cipher})`);
      this.write(sql`DELETE FROM ci_inputs WHERE id NOT IN (
        SELECT id FROM ci_runs ORDER BY rowid DESC LIMIT 100
      ) AND id NOT IN (
        SELECT id FROM ci_runs WHERE json_extract(data,'$.status') IN ('排队中','构建中','提交中')
      )`);
    });
  }
  /** 只在打开单条详情时取密文，列表和配置导出均不包含参数。 */
  buildInputCipher(id: string) {
    return this.db.prepare("SELECT cipher FROM ci_inputs WHERE id=?").get(id)
      ?.cipher as string | undefined;
  }
  /** 只保留构建定位、结果与展示摘要，不存提交参数、响应体或认证数据。 */
  putBuild(r: BuildRun) {
    this.write(
      sql`INSERT INTO ci_runs VALUES(${r.id},${JSON.stringify(r)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 仅引擎在核验、更新或读取时获取密文。 */
  auth(id: string) {
    const a = this.rows<Secured>(sql`SELECT data FROM auths WHERE id=${id}`)[0];
    if (!a) throw new Problem("认证不存在，请重新选择");
    return a;
  }
  /** 只写已核验的身份与密文，防止调用方附带的明文或连接字段落库。 */
  putAuth({ id, name, s, host, user, uid, tested, cipher }: Secured) {
    const data = JSON.stringify({
      id,
      name,
      s,
      host,
      user,
      uid,
      tested,
      cipher,
    });
    this.write(
      sql`INSERT INTO auths VALUES(${id},${data}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 本地 DWS 引用独立于远程 REST 连接，不能用来解密令牌。 */
  dwsAuths() {
    return this.rows<DwsAuth>(sql`SELECT data FROM dws_auths ORDER BY rowid`);
  }
  /** 先登记再通知。只保存最近 2000 个消息摘要及已读位，重启后可恢复未读但不重复外发。 */
  rememberMessage(auth: string, digest: string) {
    const row = this.db
      .prepare(
        "SELECT acknowledged FROM dws_receipts WHERE auth=? AND digest=?",
      )
      .get(auth, digest);
    if (row) return row.acknowledged ? "read" : "seen";
    this.tx(() => {
      this.write(
        sql`INSERT INTO dws_receipts(auth,digest) VALUES(${auth},${digest})`,
      );
      this.write(
        sql`DELETE FROM dws_receipts WHERE rowid IN (SELECT rowid FROM dws_receipts WHERE auth=${auth} ORDER BY rowid DESC LIMIT -1 OFFSET 2000)`,
      );
    });
    return "new";
  }
  /** 标记只作用于 Orbit，不能向钉钉回写。 */
  acknowledgeMessage(auth: string, digest: string) {
    this.write(
      sql`UPDATE dws_receipts SET acknowledged=1 WHERE auth=${auth} AND digest=${digest}`,
    );
  }
  /** 按稳定的认证 ID 解析组织与账号，不使用 DWS 的默认账号。 */
  dwsAuth(id: string) {
    const a = this.rows<DwsAuth>(
      sql`SELECT data FROM dws_auths WHERE id=${id}`,
    )[0];
    if (!a) throw new Problem("本机 DWS 认证不存在");
    return a;
  }
  /** 仅保存引用和本地状态，不持久化 CLI 返回的其他字段。 */
  putDwsAuth({
    id,
    inbox,
    relays,
    name,
    profile,
    org,
    user,
    expires,
    refreshUntil,
    authenticated,
    refreshable,
    renewalFailed,
    tested,
  }: DwsAuth) {
    const data = JSON.stringify({
      id,
      inbox,
      relays: relays?.length ? relays : undefined,
      name,
      profile,
      org,
      user,
      expires,
      refreshUntil,
      authenticated,
      refreshable,
      renewalFailed,
      tested,
    });
    this.write(
      sql`INSERT INTO dws_auths VALUES(${id},${data}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 仍被使用时拒绝删除，避免共享认证失效。 */
  deleteAuth(id: string) {
    if (this.connections().some((c) => c.authId === id))
      throw new Problem("认证仍被引用，请先更换或删除关联连接");
    // 本机引用移除时不执行 DWS 注销，也不影响其他应用的登录态。
    if (this.dwsAuths().some((a) => a.id === id))
      this.write(sql`DELETE FROM dws_auths WHERE id=${id}`);
    else this.write(sql`DELETE FROM auths WHERE id=${id}`);
  }
  /** 将连接引用解析为当前账号，导入的空引用保持未绑定。 */
  connections() {
    return this.rows<Connection>(sql`${resolved} ORDER BY connections.rowid`);
  }
  /** 查找任务绑定的服务。 */
  conn(id: string) {
    const c = this.rows<Connection>(
      sql`${resolved} WHERE connections.id=${id}`,
    )[0];
    if (!c) throw new Problem("请重新绑定服务");
    return c;
  }
  /** 仅写入连接配置和引用，禁止持久化展示字段。 */
  putConn({ id, name, s, host, authId }: Binding) {
    const data = JSON.stringify({ id, name, s, host, authId });
    this.write(
      sql`INSERT INTO connections VALUES(${id},${data}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 删除连接保留共享认证。 */
  deleteConn(id: string) {
    this.write(sql`DELETE FROM connections WHERE id=${id}`);
  }
  /** 任务列表按创建时间倒序。 */
  tasks() {
    return this.rows<Task>(sql`SELECT data FROM tasks ORDER BY rowid DESC`);
  }
  /** 查询单任务最新配置，执行前重新验证。 */
  task(id: string) {
    const t = this.rows<Task>(sql`SELECT data FROM tasks WHERE id=${id}`)[0];
    if (!t) throw new Problem("任务不存在");
    return t;
  }
  /** 保存配置与持久化的下次触发时间。 */
  putTask(t: Task) {
    // 普通配置与加密备份共用落库入口，恢复的样例不得继承定时开关或通知授权。
    if (this.development) t = { ...t, on: false, due: null, notify: false };
    this.write(
      sql`INSERT INTO tasks VALUES(${t.id},${JSON.stringify(t)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 更新一次执行，自动重试沿用编号。 */
  putRun(r: Run) {
    this.write(
      sql`INSERT INTO runs VALUES(${r.id},${JSON.stringify(r)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 验证手动重试和通知回执指向的记录。 */
  run(id: string) {
    const r = this.rows<Run>(sql`SELECT data FROM runs WHERE id=${id}`)[0];
    if (!r) throw new Problem("执行记录不存在");
    return r;
  }
  /** 异常重启后补投递尚未交付的通知。 */
  pending() {
    return this.rows<Run>(
      sql`SELECT data FROM runs WHERE json_extract(data,'$.delivery')='待投递'`,
    );
  }
  /** 未开始同步与完整的空结果分别用 undefined 和空数组表示。 */
  list(id: string): Entry[] | undefined {
    return this.rows<Entry[]>(
      sql`SELECT data FROM snapshots WHERE id=${id}`,
    )[0];
  }
  /** 替换最近一次完整同步基准。 */
  replace(id: string, list?: Entry[]) {
    if (list)
      this.write(
        sql`INSERT OR REPLACE INTO snapshots VALUES(${id},${JSON.stringify(list)})`,
      );
    else this.write(sql`DELETE FROM snapshots WHERE id=${id}`);
  }
  /** 写入本机变化记录，不包含原始响应。 */
  add(x: Change) {
    this.write(sql`INSERT INTO changes VALUES(${x.id},${JSON.stringify(x)})`);
  }
  /** 归档列表按标题检索和分页，只在点选详情时单独读取正文。 */
  archivePage(
    filter: Extract<
      import("@orbit/protocol").MigrationRequest,
      { op: "portableHistory" }
    >,
  ) {
    const where =
      " FROM orbit_records WHERE kind='archive' AND (? IS NULL OR json_extract(data,'$.category')=?) AND instr(lower(json_extract(data,'$.item.title')), lower(?))>0";
    const args = [
      filter.category ?? null,
      filter.category ?? null,
      filter.query.trim(),
    ];
    const count = Number(
      this.db.prepare("SELECT count(*) n" + where).get(...args)!.n,
    );
    const rows = this.db
      .prepare(
        "SELECT id,json_extract(data,'$.category') category,json_extract(data,'$.item.time') time,json_extract(data,'$.item.title') title" +
          where +
          " ORDER BY time DESC,id LIMIT 30 OFFSET ?",
      )
      .all(...args, filter.offset);
    return { count, rows };
  }
  /** 再次换机时保留已恢复的只读资料，未勾选的类别不读取。 */
  *priorArchives(categories: string[]) {
    const q = this.db.prepare(
      "SELECT data FROM orbit_records WHERE kind='archive' AND json_extract(data,'$.category') IN (SELECT value FROM json_each(?))",
    );
    for (const row of q.iterate(JSON.stringify(categories)))
      yield JSON.parse(String(row.data)) as import("./data/restore").StoredArchive;
  }
  /** 比较归档只取标识，不为冲突预览载入历史正文或附件。 */
  archiveIds() {
    return this.db
      .prepare("SELECT id FROM orbit_records WHERE kind='archive'")
      .all()
      .map((r) => String(r.id));
  }
  /** 仅在导出时流式读完整历史，不复用界面分页上限，不开放任意表名或 SQL。 */
  *archiveRows<K extends "runs" | "changes" | "ci_runs" | "flow" | "turns">(
    source: K,
  ) {
    type Row = {
      runs: Run;
      changes: Change;
      ci_runs: BuildRun;
      flow: import("@orbit/protocol").FlowRun;
      turns: ChatTurn & { thread: string };
    };
    const queries = {
      runs: "SELECT data FROM runs",
      changes: "SELECT data FROM changes",
      ci_runs: "SELECT data FROM ci_runs",
      flow: "SELECT data FROM orbit_records WHERE kind='flow'",
      turns: "SELECT json_set(data,'$.thread',thread) data FROM chat_turns",
    };
    for (const row of this.db.prepare(queries[source]).iterate())
      yield JSON.parse(String(row.data)) as Row[K];
  }
  /** 报表与规则只读指定时间窗口，超出展示容量由调用方标明，不将原始 URL 传给模型。 */
  period(from: number, to: number) {
    const changes = this.rows<Change>(
      sql`SELECT data FROM changes WHERE json_extract(data,'$.time')>=${from} AND json_extract(data,'$.time')<${to} ORDER BY json_extract(data,'$.time') DESC, rowid DESC LIMIT 10001`,
    );
    const builds = this.rows<BuildRun>(
      sql`SELECT data FROM ci_runs WHERE json_extract(data,'$.time')>=${from} AND json_extract(data,'$.time')<${to} ORDER BY rowid DESC LIMIT 10001`,
    );
    return { changes, builds };
  }
  /** 从可信快照取原单链接，界面不能直接传任意地址。 */
  change(id: string) {
    const x = this.rows<Change>(
      sql`SELECT data FROM changes WHERE id=${id}`,
    )[0];
    if (!x) throw new Problem("找不到变化记录");
    return x;
  }
  /** 支持单条或批量已读，保留 JSON 布尔值。 */
  mark(value: boolean, id?: string) {
    this.write(
      sql`UPDATE changes SET data=json_set(data,'$.read',json(${JSON.stringify(value)})) WHERE (${id ?? null} IS NULL OR id=${id ?? null})`,
    );
  }
  /** 模块按命名空间保存本地记录，渲染端没有通用读写入口。 */
  putRecord(kind: string, id: string, data: unknown) {
    this.db
      .prepare(
        "INSERT INTO orbit_records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
      )
      .run(kind, id, JSON.stringify(data));
  }
  /** 读取单条记录，调用方根据自身协议验证输入。 */
  record<T>(kind: string, id: string): T | undefined {
    const row = this.db
      .prepare("SELECT data FROM orbit_records WHERE kind=? AND id=?")
      .get(kind, id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  /** 只允许固定的几种追踪维度。时间线按写入顺序倒查，旧事项不受最近操作窗口限制。 */
  traces(by: "key" | "event" | "rule" | "run" | "execution", id: string, source?: { event?: string }) {
    const column = (
      { key: "key", event: "event", rule: "rule", run: "run",execution:"execution" } as const
    )[by];
    // 只读详情优先保留动作和回执，避免大量手动查重把原始投递挤出窗口。最后按写入顺序还原。
    const order = by === "execution"
      ? "(json_extract(data,'$.phase')='已合并'),"
      : source ? "(json_extract(data,'$.channel')!='基础通知')," : "";
    const filter = source ? " AND json_extract(data,'$.event') IS ?" : "";
    return this.db
      .prepare(
        "SELECT data FROM (SELECT rowid AS seq,data FROM orbit_records WHERE kind='noticeTrail' AND json_extract(data,'$." +
          column + "')=?" + filter + " ORDER BY " + order + "rowid DESC LIMIT 300) ORDER BY seq DESC",
      )
      .all(id, ...(source ? [source.event ?? null] : []))
      .map(
        (x) =>
          JSON.parse(
            String(x.data),
          ) as import("@orbit/protocol").NoticeTrace,
      );
  }
  /** 自动匹配只在 SQLite 投影名称、工具和依赖等元数据，正文留到选中版本再读。 */
  skillHeaders() {
    return this.rows<
      Omit<import("@orbit/protocol").FlowSkill, "instructions">
    >(
      sql`SELECT json_remove(data,'$.instructions') AS data FROM orbit_records WHERE kind='skill' ORDER BY rowid DESC`,
    );
  }
  /** 只向引擎返回目标作用域内的记忆，避免把其他项目正文带入检索。 */
  memories(scope: string) {
    return this.rows<import("@orbit/protocol").MemoryItem>(
      sql`SELECT data FROM orbit_records WHERE kind='kbMemory' AND json_extract(data,'$.scope')=${scope} ORDER BY rowid DESC`,
    );
  }
  /** 原项目移除后仍需能按编号找到并删除残留记录，只列范围元数据。 */
  memoryScopes() {
    return this.rows<string>(
      sql`SELECT DISTINCT json_quote(json_extract(data,'$.scope')) AS data FROM orbit_records WHERE kind='kbMemory'`,
    );
  }
  /** 只列出指定业务域的记录。 */
  records<T>(kind: string): T[] {
    return this.rows<T>(
      sql`SELECT data FROM orbit_records WHERE kind=${kind} ORDER BY rowid DESC`,
    );
  }
  /** 执行记录和模拟只取有限历史，不把全部样本复制到桌面端。 */
  recentRecords<T>(kind: string, limit: number) {
    return this.rows<T>(
      sql`SELECT data FROM orbit_records WHERE kind=${kind} ORDER BY rowid DESC LIMIT ${limit}`,
    );
  }
  /** 按所属模块与编号精确删除。 */
  dropRecord(kind: string, id: string) {
    this.db
      .prepare("DELETE FROM orbit_records WHERE kind=? AND id=?")
      .run(kind, id);
  }
  /** 跨页标为已读，按用户最后看到的行号封顶，不影响后到记录。 */
  readScope(source: number, through: number) {
    this.db
      .prepare(
        "UPDATE changes SET data=json_set(data,'$.read',json('true')) WHERE rowid<=? AND json_extract(data,'$.read')=0 AND (?=0 OR json_extract(data,'$.s')=?-1)",
      )
      .run(through, source, source);
  }
  /** 只取托盘与首页需要的分来源计数。 */
  unread() {
    const counts = [0, 0];
    for (const r of this.db
      .prepare(
        "SELECT json_extract(data,'$.s') s,count(*) n FROM changes WHERE json_extract(data,'$.read')=0 GROUP BY s",
      )
      .all())
      counts[Number(r.s)] = Number(r.n);
    return [counts[0] + counts[1], ...counts];
  }
  /** 首页固定大小的统计及分页水位，不向窗口传回全部记录。 */
  summary(): DeskSummary {
    const row = this.db
      .prepare(
        "SELECT (SELECT count(*) FROM changes) c,(SELECT max(rowid) FROM changes) cm,(SELECT count(*) FROM runs) n,(SELECT max(rowid) FROM runs) m",
      )
      .get()!;
    const trend = this.db
      .prepare(
        "SELECT json_extract(data,'$.time') t FROM changes WHERE json_extract(data,'$.read')=0 AND json_extract(data,'$.time')>=?",
      )
      .all(Date.now() - 9600000)
      .map((r) => Number(r.t));
    const busy = this.db
      .prepare(
        "SELECT json_extract(data,'$.task') task FROM runs WHERE json_extract(data,'$.end') IS NULL",
      )
      .all()
      .map((r) => String(r.task));
    return {
      unread: this.unread(),
      changes: Number(row.c),
      logs: Number(row.n),
      changeMax: Number(row.cm),
      logMax: Number(row.m),
      trend,
      busy,
    };
  }
  /** 组合过滤后再分页。表名与表达式仅取内置常量，用户值全部绑定。 */
  history(q: HistoryQuery) {
    const log = q.kind === "logs",
      table = log ? "runs" : "changes",
      args: SQLInputValue[] = [],
      where: string[] = [];
    /** 添加带参数的筛选子句。 */
    function filter(part: string, value: SQLInputValue) {
      where.push(part);
      args.push(value);
    }
    if (q.before != null) filter("rowid<=?", q.before);
    if (q.source) filter("json_extract(data,'$.s')=?", q.source - 1);
    if (q.task) filter("json_extract(data,'$.task')=?", q.task);
    if (q.run) filter("json_extract(data,'$.run')=?", q.run);
    if (q.since) filter("json_extract(data,'$.time')>=?", q.since);
    if (q.unread) where.push("json_extract(data,'$.read')=0");
    if (q.status)
      where.push(
        [
          "",
          "json_extract(data,'$.result')='成功'",
          "json_extract(data,'$.result') IN ('失败','已中断')",
          "json_extract(data,'$.end') IS NULL",
        ][q.status],
      );
    if (q.needle?.trim()) {
      const fields = log
        ? "json_extract(data,'$.name')||CASE json_extract(data,'$.s') WHEN 0 THEN 'GitLab' ELSE '禅道' END"
        : "json_extract(data,'$.title')||json_extract(data,'$.repo')||json_extract(data,'$.code')";
      filter("instr(lower(" + fields + "),?)>0", q.needle.trim().toLowerCase());
    }
    const clause =
      " FROM " + table + (where.length ? " WHERE " + where.join(" AND ") : "");
    const total = q.topOnly ? undefined : Number(
      this.db.prepare("SELECT count(*) n" + clause).get(...args)?.n,
    );
    const rows = this.db
      .prepare(
        "SELECT data" +
          clause +
          " ORDER BY json_extract(data,'$.time') DESC,rowid DESC LIMIT ? OFFSET ?",
      )
      .all(...args, q.limit, q.offset)
      .map((row) => JSON.parse(String(row.data)));
    return {
      total: total ?? rows.length,
      logs: log ? (rows as Run[]) : [],
      items: log ? [] : (rows as Change[]),
    };
  }
  /** 按需生成诊断数字。只检查本机快照和 SQLite，不在健康页自动访问服务。 */
  diagnostics(time: number, queued: number, running: number): DiagnosticFacts {
    const tasks = this.tasks().filter((t) => !t.arch),
      auth = this.auths(),
      prefs = this.settings();
    const valid = new Set(
      this.connections()
        .filter((x) => x.active)
        .map((x) => x.id),
    );
    const failures: DiagnosticFacts["failures"] = {};
    for (const task of tasks) {
      const category = symptom(task.error);
      if (category) failures[category] = (failures[category] ?? 0) + 1;
    }
    const count = (sql: string) => Number(this.db.prepare(sql).get()!.n);
    const notices = this.db
      .prepare(
        `SELECT
      count(*) FILTER (WHERE json_extract(data,'$.delivery') IN ('待投递','待汇总')) pending,
      count(*) FILTER (WHERE json_extract(data,'$.delivery')='投递失败') failed,
      count(*) FILTER (WHERE json_extract(data,'$.delivery')='结果未知') unknown FROM runs`,
      )
      .get()!;
    return {
      time,
      database: Number(
        this.db.prepare("PRAGMA user_version").get()?.user_version,
      ),
      bytes: count(
        "SELECT page_count*page_size n FROM pragma_page_count(),pragma_page_size()",
      ),
      quick:
        this.db.prepare("PRAGMA quick_check(1)").get()?.quick_check === "ok",
      queued,
      running,
      pause: prefs.pause,
      alerts: prefs.alerts,
      tasks: tasks.length,
      enabled: tasks.filter((t) => t.on).length,
      unbound: tasks.filter((t) => !valid.has(t.conn)).length,
      failures,
      services: {
        git: auth.filter((x) => x.s === 0).length,
        zen: auth.filter((x) => x.s === 1).length,
        jenkins: auth.filter((x) => x.s === 3).length,
        dws: count("SELECT count(*) n FROM dws_auths"),
        bot: count("SELECT count(*) n FROM telegram_bots"),
        models: count("SELECT count(*) n FROM chat_providers"),
      },
      notices: {
        pending: Number(notices.pending),
        failed: Number(notices.failed),
        unknown: Number(notices.unknown),
      },
      jobs: count(
        "SELECT count(*) n FROM ci_runs WHERE json_extract(data,'$.status') IN ('提交中','排队中','构建中')",
      ),
      unconfirmed: count(
        "SELECT count(*) n FROM ci_runs WHERE json_extract(data,'$.status')='提交未确认'",
      ),
      flows: count(
        "SELECT count(*) n FROM orbit_records WHERE kind='flowSummary' AND json_extract(data,'$.phase')='运行中'",
      ),
      generating: count(
        "SELECT count(*) n FROM chat_turns WHERE json_extract(data,'$.status')='生成中'",
      ),
    };
  }
  /** 概览打开时按任务取最近 24 次，今日计数与列表长度分开。 */
  monitor() {
    const row = this.db
      .prepare(
        "SELECT count(*) n,sum(json_extract(data,'$.result')='失败') f FROM runs WHERE json_extract(data,'$.time')>=?",
      )
      .get(new Date().setHours(0, 0, 0, 0))!;
    return {
      today: Number(row.n),
      failed: Number(row.f),
      logs: this.tasks()
        .filter((t) => !t.arch)
        .flatMap(
          (t) =>
            this.history({
              op: "history",
              kind: "logs",
              task: t.id,
              offset: 0,
              limit: 24,
            }).logs,
        ),
      deliveries: this.rows<Run>(
        sql`SELECT data FROM runs WHERE json_extract(data,'$.delivery') IS NOT NULL ORDER BY json_extract(data,'$.time') DESC,rowid DESC LIMIT 50`,
      ),
    };
  }
  /** 按实际服务、账号和单号去重，保留匹配的任务及本人关系。 */
  checklist(originalUrl?: string): PendingItem[] {
    const snapshots = this.rows<{
      task: string;
      host: string;
      uid: string;
      account: string;
      entries: Entry[];
    }>(
      sql`SELECT json_object('task',tasks.id,'host',json_extract(connections.data,'$.host'),'uid',json_extract(auths.data,'$.uid'),'account',json_extract(auths.data,'$.user'),'entries',json(snapshots.data)) AS data
          FROM snapshots JOIN tasks ON tasks.id=snapshots.id
          JOIN connections ON connections.id=json_extract(tasks.data,'$.conn')
          JOIN auths ON ${authJoin}
          WHERE json_extract(tasks.data,'$.arch')=0 AND json_extract(connections.data,'$.s')=json_extract(tasks.data,'$.s')
          ORDER BY json_extract(tasks.data,'$.last') DESC,tasks.rowid DESC`,
    );
    const items = new Map<string, PendingItem>();
    for (const { task, host, uid, account, entries } of snapshots)
      for (const { url, ...x } of entries) {
        // 正常读取仍只返回清单字段，粘贴匹配不向页面透出其它记录的地址。
        if (originalUrl !== undefined && url !== originalUrl) continue;
        const identity = JSON.stringify([x.s, host, uid, x.key]),
          old = items.get(identity);
        if (!old)
          items.set(identity, {
            ...x,
            task,
            account,
            identity,
            sources: [task],
          });
        else {
          old.sources.push(task);
          if (!x.s) {
            old.reviewRequested ||= x.reviewRequested;
            old.assigned ||= x.assigned;
            old.reviewSince ??= x.reviewSince;
            old.matches = [
              ...new Set([...(old.matches ?? []), ...(x.matches ?? [])]),
            ];
          }
        }
      }
    const follows = new Map(
      this.records<Follow & { key: string }>("follow").map((f) => [f.key, f]),
    );
    for (const x of items.values()) {
      const f = follows.get(x.identity);
      if (f)
        x.follow =
          f.stamp === eventStamp(x) ? f : { note: f.note, pinned: f.pinned };
    }
    return [...items.values()];
  }
  /** 工作台只取前四项与独立计数，不携带证据、角色和历史执行正文。 */
  flowHome() {
    return this.summaries.home();
  }
  /** 只向管理界面提供脱敏连接和展示字段。 */
  snapshot(compact = false): Snapshot {
    const checklist = this.checklist(),
      builds = this.builds();
    return {
      checklist,
      ...(compact ? { summary: this.summary() } : {}),
      policy: this.record<Policy>("settings", "policy") ?? defaultPolicy,
      builds,
      followedBuilds: this.followedBuilds(builds),
      flowHome: this.flowHome(),
      buildMappings: this.records("ciMapping"),
      buildPresets: this.buildPresets(),
      buildFavorites: this.buildFavorites(),
      telegramBots: [],
      dwsMessages: [],
      dwsStatus: {},
      dwsReadFailures: [],
      tasks: this.tasks(),
      conns: this.connections(),
      auths: this.auths(),
      dwsAuths: this.dwsAuths(),
      prefs: this.settings(),
      items: compact
        ? this.history({ op: "history", kind: "changes", offset: 0, limit: 20 })
            .items
        : this.rows<Change>(
            sql`SELECT data FROM changes ORDER BY json_extract(data,'$.time') DESC,rowid DESC`,
          ),
      pendingItems: checklist.filter((x) => !x.s || x.status === "激活"),
      logs: compact
        ? this.history({ op: "history", kind: "logs", offset: 0, limit: 100 })
            .logs
        : this.rows<Run>(
            sql`SELECT data FROM runs ORDER BY json_extract(data,'$.time') DESC,rowid DESC`,
          ),
    };
  }
  /** 退出时关闭数据库句柄。 */
  close() {
    this.contents.clear();
    this.sessions?.close();
    this.db.close();
  }
}
