import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import {
  Problem,
  jenkins,
  type PendingBuild,
  type MigrationRequest,
  type BackupStatus,
  type BackupReceipt,
  type Category,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
import type { Host } from "./engine";
import { writePortable, readPortable } from "./portable-file";
import { capturePortable } from "./portable-history";
import { RestoreDesk, type StoredArchive } from "./restore";
import { digest } from "./restore-batch";

type Schedule = NonNullable<BackupStatus["schedule"]> & {
  cipher: string;
  id: string;
};
type Save = Extract<MigrationRequest, { op: "portableWrite" }>;
/** 计划绑定到本机用途、周期、分类与随机标识。口令与实际路径一同由系统保护。 */
function context(x: Pick<Schedule, "id" | "period" | "selected">) {
  return digest([x.id, x.period, x.selected]);
}
/** 以首次成功时间为起点。错过多个周期时只补一份。 */
function advance(now: number, period: Schedule["period"]) {
  return now + (period === "每天" ? 1 : 7) * 86400000;
}
/** 路径只能来自主进程原生选择器，渲染层请求中不存在文件路径字段。 */
function chosen(path?: string) {
  if (!path || !isAbsolute(path))
    throw new Problem("请通过系统对话框选择文件或目录");
  return path;
}

/** 手动、定期和恢复共用一个本机操作锁。失败不清除旧记录，不推送原始路径到页面。 */
export class PortableService {
  // 数据库本身不可写时，记住本轮失败，防止每 5 秒重新触发同一计划。
  private failed?: Schedule;
  private running = false;
  private closed = false;
  private desk: RestoreDesk;
  /** 使用引擎时钟，允许在隔离环境模拟关机和唤醒。 */
  constructor(
    private db: Store,
    private host: Host,
    private now: () => number,
  ) {
    this.desk = new RestoreDesk(db, now);
  }
  /** 退出释放临时演练结果。 */
  close() {
    this.closed = true;
    this.desk.clear();
  }
  /** 每次读当前配置，停用、变更和重启后都不会使用过期副本。 */
  private schedule() {
    return this.failed ?? this.db.record<Schedule>("backupMeta", "schedule");
  }
  /** 仅显示最近 30 次成功写入，不根据记录推定外部文件仍然存在。 */
  private receipts() {
    return this.db.record<BackupReceipt[]>("backupMeta", "receipts") ?? [];
  }
  /** 仅在文件回读成功后发布完成记录和新的下次执行时间。 */
  private async produce(
    path: string,
    password: string,
    selected: Category[],
    schedule?: Schedule,
  ) {
    if (this.closed) throw new Problem("引擎已停止");
    const time = this.now(),
      app = this.host.version ?? "1.0.0";
    const pack = capturePortable(this.db, selected, app, time);
    const result = await writePortable(path, password, pack);
    const receipt = { ...result, time, app, categories: selected };
    if (!this.closed)
      this.db.tx(() => {
        this.db.putRecord("backupMeta", "last", receipt);
        this.db.putRecord(
          "backupMeta",
          "receipts",
          [receipt, ...this.receipts()].slice(0, 30),
        );
        if (schedule)
          this.db.putRecord("backupMeta", "schedule", {
            ...schedule,
            error: undefined,
            lastAttempt: time,
            next: advance(time, schedule.period),
          });
      });
    if (schedule) this.failed = undefined;
    return receipt;
  }
  /** 仅周期计划请求系统凭据。首次成功前不替换当前计划。 */
  private async save(m: Save, path: string) {
    const { selected, period, password } = m;
    let next: Schedule | undefined;
    if (period !== "单次") {
      if (!this.host.backupVault)
        throw new Problem("当前系统无法保护周期口令，可使用单次备份");
      const data = { selected, period, id: randomUUID() } as const;
      const cipher = await this.host
        .backupVault("seal", context(data), JSON.stringify({ path, password }))
        .catch(() => {
          throw new Problem("无法保存本机周期口令，原计划不变");
        });
      next = {
        ...data,
        cipher,
        directory: basename(path) || "所选目录",
        next: 0,
      };
    }
    return this.produce(path, password, selected, next);
  }
  /** 已到期才解密，提前记录下次时间以免异常退出后循环重试。 */
  async tick() {
    if (this.closed || this.running) return;
    const x = this.schedule(),
      now = this.now();
    if (!x || x.next > now) return;
    this.running = true;
    const attempt = { ...x, next: advance(now, x.period), lastAttempt: now };
    try {
      this.db.putRecord("backupMeta", "schedule", attempt);
      if (!this.host.backupVault)
        throw new Problem("无法打开周期口令，请重新设置计划");
      const clear = await this.host.backupVault("unlock", context(x), x.cipher);
      const { path, password } = JSON.parse(clear);
      await this.produce(chosen(path), password, x.selected, attempt);
    } catch {
      if (!this.closed) {
        const failure = {
          ...attempt,
          error:
            "本次周期备份失败，旧份保留。检查系统凭据、目录及剩余空间，可重新设置计划或单次备份。",
        };
        try {
          this.db.putRecord("backupMeta", "schedule", failure);
          this.failed = undefined;
        } catch {
          this.failed = {
            ...failure,
            error: "计划状态无法保存，检查本机磁盘空间。本次运行暂缓重试。",
          };
        }
      }
    } finally {
      this.running = false;
      if (!this.closed) this.host.refresh();
    }
  }
  /** 明确选定目标 Jenkins 后才创建本机草稿。没有参数校验前禁止提交，整个绑定不访问远端。 */
  private bind(id: string, authId: string) {
    const job = this.db.record<PendingBuild>("pendingBuild", id);
    const auth = this.db
      .auths()
      .find((x) => x.s === jenkins && x.id === authId);
    if (!job || !auth) throw new Problem("待绑定项目或认证已变化，请刷新");
    const target = { authId, user: auth.user, job: job.job },
      local = this.db.buildPresets();
    if (
      job.presets.some((p) =>
        local.some((x) => x.name === p.name && x.group === p.group),
      )
    )
      throw new Problem("同一分组已有同名预设，请先处理重名");
    this.db.tx(() => {
      if (job.favorite) this.db.setBuildFavorite(target, true);
      for (const p of job.presets)
        this.db.putPreset({
          ...target,
          id: randomUUID(),
          name: p.name,
          group: p.group,
          values: {},
          needsSetup: true,
        });
      this.db.dropRecord("pendingBuild", id);
    });
  }
  /** 状态页无秘密和完整路径。确认恢复只接受此前的演练票据。 */
  async handle(m: MigrationRequest, path?: string) {
    switch (m.op) {
      case "portableStatus": {
        const {
          cipher: _,
          id: __,
          ...safe
        } = this.schedule() ?? ({} as Partial<Schedule>);
        return {
          running: this.running,
          schedule: safe.period ? safe : undefined,
          receipts: this.receipts(),
          pending: this.db.records("pendingBuild").length,
          archived: this.db.archiveIds().length,
        };
      }
      case "portableJobs":
        return this.db.records<PendingBuild>("pendingBuild");
      case "portableHistory":
        return this.db.archivePage(m);
      case "portableRead": {
        const row = this.db.record<StoredArchive>("archive", m.id);
        if (!row) throw new Problem("该资料已移除");
        const { title, time, body, file } = row.item;
        return { id: m.id, category: row.category, title, time, body, file };
      }
      case "portableCancel":
        this.desk.clear(m.ticket);
        return;
    }
    if (this.running) throw new Problem("正在进行备份或恢复，请稍后重试");
    this.running = true;
    try {
      switch (m.op) {
        case "portableBind":
          return this.bind(m.id, m.authId);
        case "portableDiscard":
          return this.db.dropRecord("pendingBuild", m.id);
        case "portableStop":
          this.db.dropRecord("backupMeta", "schedule");
          this.failed = undefined;
          return;
        case "portableWrite":
          return await this.save(m, chosen(path));
        case "portableInspect": {
          this.desk.clear();
          const data = await readPortable(chosen(path), m.password);
          if (this.closed) throw new Problem("引擎已停止");
          return this.desk.inspect(data);
        }
        case "portableApply":
          return this.desk.apply(m.ticket);
      }
    } finally {
      this.running = false;
      if (!this.closed) this.host.refresh();
    }
  }
}
