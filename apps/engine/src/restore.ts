import { randomUUID } from "node:crypto";
import {
  assetNames,
  redact,
  type DemandTurn,
  type DemandBoard,
  Problem,
  type RestorePreview,
  type ArchiveGroup,
} from "../../../packages/protocol/src";
import { Store } from "./store";
import { RestoreBatch, digest } from "./restore-batch";
import { restoreLibrary } from "./restore-library";
import { restoreSettings } from "./restore-settings";
import {
  validatePortable,
  type Portable,
  type ArchiveItem,
} from "./portable-data";

export type StoredArchive = {
  id: string;
  category: ArchiveGroup;
  item: ArchiveItem;
};
/** 按内容去重的只读归档不写回任何业务表，不参与调度、重发或签收。 */
function history(db: Store, b: RestoreBatch, data: Portable["data"]) {
  const existing = new Set(db.archiveIds());
  for (const category of [
    "history",
    "evidence",
    "chat",
    "files",
    "drafts",
  ] as const) {
    const rows = category === "drafts" ? data.drafts?.follows : data[category];
    if (!rows?.length) continue;
    const added: StoredArchive[] = [];
    let isolated=0;
    for (const item of rows) {
      // 旧版画布输出缺少可复核的来源分类，只保留缺口。独立的普通聊天与手写轮次不受影响。
      const [prefix,canvas,part,turn]=item.key.split("/");
      if(prefix==="canvas"||prefix==="canvas-safe"){
        const lost=db.discussions.blocked(canvas)||(part==="turn"&&db.demandSources.denied(turn));
        if(lost || item.file || db.record("demandDeleted",canvas)){isolated++;continue}
        if(prefix==="canvas"){
          // 旧包没有来源类别，单凭 turn、mark 或 room 这样的键名不能认定为独立原话。
          const local = category==="chat" && part==="turn" && turn && db.record<DemandTurn>("demandTurn",turn);
          const board = local && db.record<DemandBoard>("demand",canvas);
          if(!local || !board || local.source || local.model || local.archived || local.gap ||
             !board.rooms.some(r=>r.id===local.room && r.turns.includes(local.id)) ||
             item.body!==redact([local.room,"轮次 "+local.id+" · r"+local.revision,local.question,local.answer].join("\n"))){
            isolated++;continue;
          }
          // 只取本机核对过的正文与身份，旧标题可能含有已失效的引用。
          const verified={...item,title:"画布 "+canvas.slice(0,8)+" · 轮次 "+local.id};
          const id=digest([category,verified]);
          if(!existing.has(id)){added.push({id,category,item:verified});existing.add(id)}
          continue;
        }
      }
      const id = digest([category, item]);
      if (existing.has(id)) continue;
      added.push({ id, category, item });
      existing.add(id);
    }
    const label = category === "drafts" ? "跟进备注" : assetNames[category];
    if(isolated)b.add(category,label,"跳过","旧画布来源失效或无法确认正文权限，保留原备份供核对",undefined,isolated);
    b.add(
      category,
      label,
      "只读",
      category === "chat"
        ? "项目和会话仅供查阅；源文件夹、项目指令、记忆、模型权限均不恢复，需本人新建项目和重新绑定"
        : category === "files"
          ? "附件副本仅供查阅，不恢复目录授权，也不自动重新发送"
          : "仅供查阅，不重放任何动作",
      (target) => {
        for (const x of added) target.putRecord("archive", x.id, x);
      },
      added.length,
    );
    b.add(
      category,
      label,
      "跳过",
      "已归档相同内容",
      undefined,
      rows.length - added.length,
    );
  }
}

/** 本机与演练库使用同一批脱离来源身份的写操作，所有冲突在事务开始前决议。 */
function prepare(db: Store, source: Portable, now: number) {
  const batch = new RestoreBatch();
  const map = restoreSettings(db, batch, source.data, now);
  restoreLibrary(db, batch, source.data, map);
  history(db, batch, source.data);
  return batch;
}

type Stage = {
  ticket: string;
  expires: number;
  source: Portable;
  signature: string;
};
/** 同时只保留最后一次已认证的演练，十分钟到期，任何应用尝试都会消费票据。 */
export class RestoreDesk {
  private stage?: Stage;
  private timer?: NodeJS.Timeout;
  /** 不缓存口令和文件路径，关闭时释放解密后的临时资料。 */
  constructor(
    private db: Store,
    private now: () => number = Date.now,
  ) {}
  /** 旧窗口关闭时不撤销更晚的恢复预览。 */
  clear(ticket?: string) {
    if (ticket && ticket !== this.stage?.ticket) return;
    clearTimeout(this.timer);
    this.stage = undefined;
  }
  /** 先在独立临时 SQLite 库履行整份清单，失败时当前库仍未写入。 */
  inspect(value: unknown): RestorePreview {
    this.clear();
    const source = validatePortable(value),
      batch = prepare(this.db, source, this.now());
    const trial = new Store(":memory:");
    try {
      batch.execute(trial);
    } catch {
      throw new Problem("临时库恢复演练失败，请检查备份内容");
    } finally {
      trial.close();
    }
    const ticket = randomUUID(),
      expires = this.now() + 600000;
    this.stage = { ticket, expires, source, signature: batch.signature() };
    this.timer = setTimeout(() => this.clear(ticket), 600000);
    this.timer.unref();
    const { time, app, database, selected } = source,
      lines = batch.lines;
    const skipped = lines
      .filter((x) => x.action === "跳过")
      .reduce((n, x) => n + x.count, 0);
    return {
      ticket,
      expires,
      time,
      app,
      database,
      selected,
      lines,
      imported: lines.reduce((n, x) => n + x.count, 0) - skipped,
      skipped,
    };
  }
  /** 确认时复核同名、依赖和已归档项。复核到正式提交之间不跨异步边界。 */
  apply(ticket: string) {
    const stage = this.stage;
    if (!stage || stage.ticket !== ticket)
      throw new Problem("恢复预览已失效，请重新演练");
    this.clear();
    if (stage.expires <= this.now())
      throw new Problem("恢复预览已过期，请重新演练");
    const batch = prepare(this.db, stage.source, this.now());
    if (batch.signature() !== stage.signature)
      throw new Problem("本机数据已变化，请重新演练");
    if (!batch.lines.some((x) => x.action !== "跳过"))
      throw new Problem("本次没有可新增的内容");
    const protectedAt = this.db.protect();
    try {
      batch.execute(this.db);
    } catch {
      throw new Problem("写入失败，已回滚本次恢复，本机保护副本保留");
    }
    return { protectedAt };
  }
}
