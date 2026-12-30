import type { DatabaseSync } from "node:sqlite";
import { Problem, type DemandTurn, type DemandBoard } from "@orbit/protocol";

/** 固定前缀隔离同号来源。普通轮次 ID 在分叉后可能重复，必须连同会话识别。 */
export type SourceRefKey =
  | `chat:${string}:${string}`
  | `turn:${string}`
  | `kbMemory:${string}`
  | `kbSource:${string}`;
type StoredTurn = DemandTurn & {
  proof?: {
    sources: string[];
    resources?: SourceRefKey[];
  };
};
export const demandSourceTables = [
  "demand_links",
  "demand_gaps",
  "demand_holds",
];

/** 触发器只记录失效范围，与删除同事务。递归去重避免重复引用造成重复处置。 */
function invalidation(source: string) {
  return `INSERT OR IGNORE INTO demand_gaps(turn)
 WITH RECURSIVE lost(id) AS (
 SELECT turn FROM demand_links WHERE source=${source}
 UNION SELECT d.turn FROM demand_links d JOIN lost ON d.source='turn:'||lost.id
 ) SELECT id FROM lost WHERE id NOT IN (SELECT turn FROM demand_gaps);`;
}
const triggers = {
  demand_revise_chat: `AFTER UPDATE OF data ON chat_turns WHEN old.data<>new.data BEGIN ${invalidation("'chat:'||old.thread||':'||old.id")} END`,
  demand_remove_chat: `AFTER DELETE ON chat_turns BEGIN ${invalidation("'chat:'||old.thread||':'||old.id")} END`,
  demand_remove_kb: `AFTER DELETE ON orbit_records WHEN old.kind IN ('kbSource','kbMemory') BEGIN ${invalidation("old.kind||':'||old.id")} END`,
  demand_revise_kb: `AFTER UPDATE OF data ON orbit_records WHEN old.kind IN ('kbSource','kbMemory') AND old.data<>new.data BEGIN ${invalidation("old.kind||':'||old.id")} END`,
  demand_block_memory: `AFTER INSERT ON orbit_records WHEN new.kind='kbBlocked' BEGIN ${invalidation("'kbMemory:'||new.id")} END`,
};
export const sourceTriggers = Object.keys(triggers);

/** 引擎独占反向关系，引用、禁止读取标记与保护原件的操作均不保存正文。 */
export class DemandSources {
  /** 复用 Store 提供的数据库与事务，不开第二个写入连接。 */
  constructor(
    private db: DatabaseSync,
    private tx: <T>(work: () => T) => T,
  ) {}
  /** 在数据库升级的保护事务内建表并补齐旧消息。无法证明来源的旧模型回复隔离。 */
  migrate() {
    this.db.exec(`
 CREATE TABLE IF NOT EXISTS demand_links(source TEXT NOT NULL, turn TEXT NOT NULL,PRIMARY KEY(source,turn));
 CREATE TABLE IF NOT EXISTS demand_gaps(turn TEXT PRIMARY KEY,clean INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS demand_holds(turn TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(turn,owner));
 `);
    for (const [name, sql] of Object.entries(triggers))
      this.db.exec("CREATE TRIGGER IF NOT EXISTS " + name + " " + sql);
    const missing: string[] = [];
    for (const row of this.db
      .prepare("SELECT data FROM orbit_records WHERE kind='demandTurn'")
      .all()) {
      const turn: StoredTurn = JSON.parse(String(row.data));
      this.index(turn);
      if (
        (turn.proof && !turn.proof.resources) ||
        (turn.source &&
          !this.db
            .prepare("SELECT 1 FROM chat_turns WHERE thread=? AND id=?")
            .get(turn.source.thread, turn.source.turn))
      )
        missing.push(turn.id);
    }
    for (const id of missing) this.invalidate(id);
  }
  /** 同一批消息的新建请求即使跨窗口换了顺序，也不会建立第二份草稿。只看仍存在的根节点。 */
  hasMessageDraft(keys:string[]){
    return !!this.db.prepare(`
      SELECT 1 FROM orbit_records r,json_each(r.data,'$.annotations') n
      WHERE r.kind='demand' AND json_extract(n.value,'$.revision')=1
      AND json_extract(n.value,'$.node')=r.id AND json_array_length(n.value,'$.dws')=?
      AND NOT EXISTS (SELECT 1 FROM json_each(n.value,'$.dws') s
        WHERE json_extract(s.value,'$.key') NOT IN (SELECT value FROM json_each(?)))
      LIMIT 1`).get(keys.length,JSON.stringify(keys));
  }
  /** 交接只查本段明确关联的主线来源，不扫描同名项目、私人分支或其他画布。 */
  linkedChat(thread:string,turns:string[]){
    return this.db.prepare(`
      SELECT l.turn,json_extract(r.data,'$.room') AS canvas
      FROM json_each(?) i JOIN demand_links l ON l.source='chat:'||?||':'||i.value
      JOIN orbit_records r ON r.kind='demandTurn' AND r.id=l.turn
      WHERE NOT EXISTS(SELECT 1 FROM demand_gaps g WHERE g.turn=l.turn)
      ORDER BY canvas,l.turn`).all(JSON.stringify(turns),thread).map(r=>({canvas:String(r.canvas),turn:String(r.turn)}));
  }
  /** 与消息写入同事务登记实际输入，保留原始资料独立身份。 */
  index(t: StoredTurn) {
    const refs = new Set<SourceRefKey>(t.proof?.resources);
    if (t.source) refs.add(`chat:${t.source.thread}:${t.source.turn}`);
    for (const id of t.proof?.sources ?? []) refs.add(`turn:${id}`);
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO demand_links(source,turn) VALUES (?,?)",
    );
    for (const ref of refs) {
      if (ref.startsWith("turn:") && this.denied(ref.slice(5)))
        this.invalidate(t.id);
      stmt.run(ref, t.id);
    }
  }
  /** 协作回执独立保存，随实际消费的引用递归失效。 */
  indexChild(action:string,sources:string[]){
    for(const source of sources){
      if(this.denied(source))throw new Problem("委派来源已撤销");
      this.db.prepare("INSERT OR IGNORE INTO demand_links(source,turn) VALUES (?,?)").run("turn:"+source,action);
    }
  }
  /** 仅查询失效标识，即使清理被中断也不允许重新加入上下文。 */
  denied(id: string) {
    return !!this.db.prepare("SELECT 1 FROM demand_gaps WHERE turn=?").get(id);
  }
  /** 同一原话可被不同需求独立引用。预览只计数，绝不返回另一份需求的正文。 */
  sharedOriginals(ids:string[]) {
    return Number(this.db.prepare(`WITH own(id) AS (SELECT value FROM json_each(?))
      SELECT count(DISTINCT a.source) AS n FROM demand_links a
      JOIN demand_links b ON a.source=b.source
      WHERE a.source LIKE 'chat:%' AND a.turn IN own AND b.turn NOT IN own
      AND b.turn NOT IN (SELECT turn FROM demand_gaps)`).get(JSON.stringify(ids))?.n);
  }
  /** 计算从一条关联消息出发的实际消费者，分支仅引用原消息，无需复制。 */
  impact(id: string) {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE affected(turn) AS (
 VALUES(?) UNION SELECT d.turn FROM demand_links d JOIN affected a ON d.source='turn:'||a.turn
 ) SELECT a.turn,h.owner FROM affected a LEFT JOIN demand_holds h ON h.turn=a.turn`,
      )
      .all(id);
    return {
      turns: [...new Set(rows.map((r) => String(r.turn)))],
      protectedBy: rows
        .filter((r) => r.owner !== null)
        .map((r) => String(r.owner)),
    };
  }
  /** 活跃尝试、待核实动作和有效报告可阻止主动删除，不能维持已被撤销的访问权。 */
  protect(turn: string, owner: string, active: boolean) {
    this.db
      .prepare(
        active
          ? "INSERT OR IGNORE INTO demand_holds VALUES (?,?)"
          : "DELETE FROM demand_holds WHERE turn=? AND owner=?",
      )
      .run(turn, owner);
  }
  /** 仅注销画布内的这条引用，不修改原始会话，也不牵连其他独立引用。 */
  detach(id: string) {
    this.tx(() => this.detachWithin(id));
    this.clean();
  }
  /** 由画布提交事务调用，让解除标记、修订和操作回执共同生效。 */
  detachWithin(id: string) {
    if (
      !this.db
        .prepare("SELECT 1 FROM orbit_records WHERE kind='demandTurn' AND id=?")
        .get(id)
    )
      throw new Problem("来源不存在");
    const impact = this.impact(id);
    if (impact.protectedBy.length)
      throw new Problem(
        "请先核实受保护的执行或报告 · " + impact.protectedBy.join("、"),
      );
    this.invalidate(id);
    // 主动解除只隔离该次确认的草稿，保留同一原话生成的其他独立需求。
    this.db.prepare(`UPDATE discussion_drafts SET data=NULL WHERE id IN (
      SELECT b.id FROM orbit_records b,json_each(b.data,'$.items') i,json_each(i.value,'$.refs') r
      WHERE b.kind='discussionBinding' AND r.value=?)`).run(id);
  }
  /** 调用方已经开启事务。保留最少身份用于拦截旧版本及迟到记录。 */
  private invalidate(id: string) {
    const block = this.db.prepare(
      "INSERT OR IGNORE INTO demand_gaps(turn) VALUES(?)",
    );
    for (const key of this.impact(id).turns) block.run(key);
  }
  /** 先在读取副本上隔离引用及其转交。清理失败重启后，再对所有历史修订执行相同处理。 */
  mask(b:DemandBoard, denied?:Set<string>){
    if(!b.marks?.length && !b.work?.checks?.length)return false;
    const lost=(id:string)=>denied?denied.has(id):this.denied(id);
    const marks=new Set<string>();
    const gap="来源失效，正文已隔离";
    for(const mark of b.marks){
      if(!lost(mark.turn) && !(mark.question && lost(mark.question)))continue;
      marks.add(mark.id);
      if(mark.name)mark.name=gap;
      if(mark.reason)mark.reason=gap;
    }
    const w=b.work;
    if(!w)return !!marks.size;
    const attempts=new Set(w.attempts.filter(a=>a.inputs?.some(x=>x.field.startsWith("标记") && marks.has(x.field.slice(2)))).map(a=>a.id));
    const outputs=new Set<string>();
    for(const o of w.outputs){
      if(!(o.origin && marks.has(o.origin)) && !attempts.has(o.attempt) &&
        !(o.handoff && outputs.has(o.handoff.id+":"+o.handoff.version)))continue;
      o.body=gap;o.name=gap;o.fields=[];
      outputs.add(o.node+":"+o.version);
    }
    let changed=false;
    for(const c of w.checks){
      if(!(c.proof && lost(c.proof.turn)) && !outputs.has(c.node+":"+c.version))continue;
      c.reason=gap;
      changed=true;
    }
    return changed || !!(marks.size || outputs.size);
  }
  /** 主动删除只清理该画布私有的派生数据。计量、原聊天和外部运行保留。调用者负责事务。 */
  eraseCanvas(canvas:string,turns:string[],children:string[]){
    const ids=JSON.stringify(turns);
    this.db.prepare("DELETE FROM orbit_records WHERE kind='demandTurn' AND id IN (SELECT value FROM json_each(?))").run(ids);
    this.db.prepare("DELETE FROM demand_links WHERE turn IN (SELECT value FROM json_each(?))").run(ids);
    this.db.prepare("UPDATE orbit_records SET data=json_remove(data,'$.answer') WHERE kind='demandChild' AND id IN (SELECT value FROM json_each(?))").run(JSON.stringify(children));
    this.db.prepare("DELETE FROM discussion_refs WHERE draft IN (SELECT id FROM orbit_records WHERE kind='discussionBinding' AND json_extract(data,'$.canvas')=?)").run(canvas);
    this.db.prepare("DELETE FROM discussion_drafts WHERE id IN (SELECT id FROM orbit_records WHERE kind='discussionBinding' AND json_extract(data,'$.canvas')=?)").run(canvas);
    this.db.prepare("DELETE FROM orbit_records WHERE kind IN ('discussionBinding','demandInputPreview','demandReservation') AND json_extract(data,'$.canvas')=?").run(canvas);
    this.db.prepare("DELETE FROM orbit_records WHERE kind IN ('demandVersion','demandEvent','demandCapture') AND id LIKE ?").run(canvas+":%");
    this.db.prepare("DELETE FROM orbit_records WHERE kind IN ('demandPosition','demand') AND id=?").run(canvas);
    this.db.prepare("DELETE FROM orbit_records WHERE kind='archive' AND (json_extract(data,'$.item.key') IN (?,?) OR json_extract(data,'$.item.key') LIKE ? OR json_extract(data,'$.item.key') LIKE ?)").run("canvas/"+canvas,"canvas-safe/"+canvas,"canvas/"+canvas+"/%","canvas-safe/"+canvas+"/%");
  }
  /** 清理故障只阻塞被撤销的材料，独立对话仍可用。事务回滚后保留待处理标识。 */
  resumeCleanup() {
    try {
      this.clean();
      return true;
    } catch {
      return false;
    }
  }
  /** 清理失败会回滚本批，禁止标记仍然保留。下次启动或清理时从未完成项继续。 */
  clean() {
    if (
      !this.db.prepare("SELECT 1 FROM demand_gaps WHERE clean=0 LIMIT 1").get()
    )
      return;
    this.tx(() => {
      const denied=new Set(this.db.prepare("SELECT turn FROM demand_gaps WHERE clean=0").all().map(x=>String(x.turn)));
      const update=this.db.prepare("UPDATE orbit_records SET data=? WHERE kind=? AND id=?");
      for(const row of this.db.prepare("SELECT kind,id,data FROM orbit_records WHERE kind IN ('demand','demandVersion') AND (json_array_length(data,'$.marks')>0 OR json_array_length(data,'$.work.checks')>0)").iterate()){
        const board=JSON.parse(String(row.data)) as DemandBoard;
        if(this.mask(board,denied))update.run(JSON.stringify(board),row.kind,row.id);
      }
      const erase = this.db.prepare(`UPDATE orbit_records SET data=json_remove(
 json_set(data,'$.question','','$.answer','','$.gap','来源已删除、变更或撤权'),
 '$.source','$.proof','$.canvas') WHERE kind='demandTurn' AND id=?`);
      for (const row of this.db
        .prepare("SELECT turn FROM demand_gaps WHERE clean=0")
        .all()) {
        const id = String(row.turn);
        erase.run(id);
        this.db.prepare("UPDATE orbit_records SET data=json_remove(json_set(data,'$.state','来源已撤权'),'$.answer') WHERE kind='demandChild' AND id=?").run(id);
        this.db.prepare("UPDATE demand_gaps SET clean=1 WHERE turn=?").run(id);
      }
    });
  }
}
