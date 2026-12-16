import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { existsSync } from "node:fs";
import { sql, type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import {
  prefs,
  Problem,
  type Prefs,
  type Snapshot,
  type Connection,
  type Task,
  type Run,
  type Entry,
  type Change,
  type PendingItem,
} from "../../../packages/protocol/src";

export type Secured = Connection & { cipher: string };
/** 唯一写入点为引擎进程。绑定参数交给 Drizzle，执行使用 Electron 内置 SQLite，避免原生 ABI 重编译。 */
export class Store {
  private db: DatabaseSync;
  private dialect = new SQLiteSyncDialect();
  /** 打开独立数据库，迁移前先备份，在事务中初始化新版本。 */
  constructor(path: string) {
    const prior = existsSync(path);
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA busy_timeout=5000;PRAGMA foreign_keys=ON;PRAGMA journal_mode=WAL;",
    );
    const version = Number(
      this.db.prepare("PRAGMA user_version").get()?.user_version,
    );
    if (version > 1) throw new Problem("数据版本较新，请更新应用");
    if (version === 0) {
      if (prior)
        this.db.prepare("VACUUM INTO ?").run(path + ".backup-" + Date.now());
      this.db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS prefs (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS run_order ON runs(json_extract(data,'$.time') DESC);
 CREATE UNIQUE INDEX IF NOT EXISTS scheduled ON runs(json_extract(data,'$.task'),json_extract(data,'$.plan')) WHERE json_extract(data,'$.plan') IS NOT NULL;
 CREATE TABLE IF NOT EXISTS snapshots(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS changes(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS change_order ON changes(json_extract(data,'$.time') DESC);
 PRAGMA user_version=1;COMMIT;`);
    }
    this.tx(() => {
      for (const r of this.rows<Run>(
        sql`SELECT data FROM runs WHERE json_extract(data,'$.result') IN ('排队中','执行中')`,
      )) {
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
  /** 提交一轮执行时保持日志、快照、变化与通知一致。 */
  tx<T>(work: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  /** 加载全局偏好，首次启动不注册自启。 */
  settings() {
    return (
      this.rows<Prefs>(sql`SELECT data FROM prefs WHERE id=1`)[0] ?? {
        ...prefs,
      }
    );
  }
  /** 保存全局偏好。 */
  setPrefs(v: Prefs) {
    this.write(
      sql`INSERT OR REPLACE INTO prefs VALUES(1,${JSON.stringify(v)})`,
    );
  }
  /** 获取连接，密文仅在引擎与主进程之间流动。 */
  connections() {
    return this.rows<Secured>(sql`SELECT data FROM connections ORDER BY rowid`);
  }
  /** 查找任务绑定的服务。 */
  conn(id: string) {
    const c = this.rows<Secured>(
      sql`SELECT data FROM connections WHERE id=${id}`,
    )[0];
    if (!c) throw new Problem("请重新绑定服务");
    return c;
  }
  /** 持久化连接及密钥引用。 */
  putConn(c: Secured) {
    this.write(
      sql`INSERT INTO connections VALUES(${c.id},${JSON.stringify(c)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
    );
  }
  /** 移除本机凭据，不调用远程变更接口。 */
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
  /** 同一服务单据可能匹配多项检查，取最近一次成功清单中的状态。 */
  private pendingItems(): PendingItem[] {
    const snapshots = this.rows<{
      task: string;
      host: string;
      entries: Entry[];
    }>(
      sql`SELECT json_object('task', tasks.id, 'host', json_extract(connections.data,'$.host'),
                             'entries', json(snapshots.data)) AS data
          FROM snapshots
          JOIN tasks ON tasks.id = snapshots.id
          JOIN connections ON connections.id = json_extract(tasks.data,'$.conn')
          WHERE json_extract(tasks.data,'$.arch') = 0
            AND json_extract(connections.data,'$.active') = 1
            AND json_extract(connections.data,'$.s') = json_extract(tasks.data,'$.s')
          ORDER BY json_extract(tasks.data,'$.last') DESC, tasks.rowid DESC`,
    );
    const items = new Map<string, PendingItem>();
    for (const { task, host, entries } of snapshots)
      for (const { key, s, code, title, repo, status } of entries) {
        const id = JSON.stringify([s, host, key]);
        if (!items.has(id))
          items.set(id, { task, key, s, code, title, repo, status });
      }
    return [...items.values()].filter((x) => x.s === 0 || x.status === "激活");
  }
  /** 只向管理界面提供脱敏连接和展示字段。 */
  snapshot(): Snapshot {
    return {
      tasks: this.tasks(),
      conns: this.connections().map(({ cipher, ...c }) => c),
      prefs: this.settings(),
      items: this.rows<Change>(
        sql`SELECT data FROM changes ORDER BY json_extract(data,'$.time') DESC,rowid DESC`,
      ),
      pendingItems: this.pendingItems(),
      logs: this.rows<Run>(
        sql`SELECT data FROM runs ORDER BY json_extract(data,'$.time') DESC,rowid DESC`,
      ),
    };
  }
  /** 退出时关闭数据库句柄。 */
  close() {
    this.db.close();
  }
}
