import { randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { z } from "zod";
import {
  Problem,
  type ReleaseInfo,
  type UpdateSchedule,
} from "@orbit/protocol";
import type { Releases } from "./updates";

// 这是本机桌面进程的联网选择，不随任务数据或换机包迁移。每天只安排一次匿名清单读取。
const day = 24 * 60 * 60 * 1000;
const recent = z.strictObject({
  at: z.int().nonnegative(),
  automatic: z.boolean(),
  version: z
    .string()
    .max(80)
    .regex(/^[0-9a-z.-]+$/)
    .optional(),
  newer: z.boolean().optional(),
  issue: z.string().max(256).optional(),
});
const saved = z.strictObject({
  schema: z.literal(1),
  enabled: z.boolean(),
  current: z.string().max(80),
  beta: z.boolean(),
  next: z.int().nonnegative().optional(),
  last: recent.optional(),
});
type State = z.infer<typeof saved>;
type Check = {
  automatic: boolean;
  abort: AbortController;
  result: Promise<ReleaseInfo>;
};

/** 只调度版本元数据。此模块没有下载、安装、退出应用和系统通知能力。 */
export class ReleaseWatch {
  private state: State;
  private connected = false;
  private stopped = false;
  private idle = false;
  private running?: Check;
  private timer?: NodeJS.Timeout;
  private waiting?: string;
  private unavailable?: string;
  private generation = 0;
  private probing = false;

  /** 在取得本机应用锁后启动，损坏或未知的配置不能自动授权联网。 */
  constructor(
    private file: string,
    current: string,
    private releases: Releases,
    private idleReason: () => Promise<string | undefined>,
    private changed: () => void,
    isolated: boolean,
    private now = Date.now,
  ) {
    this.state = { schema: 1, current, beta: false, enabled: false };
    if (isolated) {
      this.unavailable = "独立开发实例已停用定期检查";
      return;
    }
    try {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw Error();
      const data = saved.parse(JSON.parse(readFileSync(file, "utf8")));
      if (!data.enabled) return;
      // 新版本不沿用旧版的最新版本判断，持久化检查不保留主进程的操作票据。
      this.state =
        data.current === current
          ? data
          : { ...this.state, beta: data.beta, enabled: true };
      if ((this.state.next ?? 0) > now() + day) this.state.next = now() + day;
    } catch {
      this.unavailable =
        "本机更新检查配置无法验证。请保留原文件，退出并检查数据目录的 release-watch.json";
    }
  }

  /** 整份替换，避免进程被打断后读到半份联网选择。 */
  private persist(state: State) {
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      const stat = lstatSync(this.file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error();
      writeFileSync(temp, JSON.stringify(saved.parse(state)), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      renameSync(temp, this.file);
      this.state = state;
      return true;
    } catch {
      try {
        unlinkSync(temp);
      } catch {
        /* 临时文件不存在时保留原错误。 */
      }
      this.unavailable =
        "更新选择未保存，本次运行暂停定期检查。请检查数据目录写入权限，重启后核对开关";
      clearTimeout(this.timer);
      this.changed();
      return false;
    }
  }

  /** 状态只允许读回摘要，不含可直接复用的票据。 */
  view(): UpdateSchedule {
    const { next, last, enabled } = this.state;
    return {
      enabled: enabled && !this.unavailable,
      running: !!this.running,
      next: enabled ? next : undefined,
      last,
      unavailable: this.unavailable,
      waiting: this.waiting,
    };
  }

  /** 仅在收到引擎已应用的偏好后才按对应通道排期。 */
  connect(beta: boolean, idle: boolean) {
    if (this.stopped) return;
    const channel = this.state.beta !== beta;
    if (this.connected && !channel && this.idle === idle) return;
    this.connected = true;
    if (channel) {
      this.cancel();
      const state = { ...this.state, beta, next: undefined, last: undefined };
      if (state.enabled && !this.unavailable) this.persist(state);
      else this.state = state;
    }
    if (this.idle !== idle) this.invalidateProbe();
    this.idle = idle;
    this.schedule();
    this.changed();
  }

  /** 关闭后取消尚未完成的后台请求。已经加入同一检查的手动请求仍由用户控制。 */
  enable(enabled: boolean) {
    if (this.stopped || this.unavailable)
      throw new Problem(this.unavailable || "应用正在退出");
    if (!this.connected && enabled)
      throw new Problem("引擎未就绪，请稍后再开启");
    if (this.state.enabled === enabled) return this.view();
    if (!enabled) {
      this.invalidateProbe();
      if (this.running?.automatic) this.cancel();
    }
    const next = enabled ? this.now() : undefined;
    if (!this.persist({ ...this.state, enabled, next, last: undefined }))
      throw new Problem(this.unavailable!);
    this.schedule();
    this.changed();
    return this.view();
  }

  /** 唤醒及计划回调共用到期判断，长时间休眠不累计。 */
  async due() {
    if (
      !this.connected ||
      this.stopped ||
      !this.state.enabled ||
      this.unavailable ||
      this.running ||
      this.probing
    )
      return;
    if ((this.state.next ?? 0) > this.now()) {
      this.schedule();
      return;
    }
    if (this.idle) {
      this.probing = true;
      const generation = this.generation;
      const reason = await this.idleReason().catch(
        () => "暂时无法核对本机状态，等待引擎恢复",
      );
      if (generation !== this.generation) return;
      this.probing = false;
      if (this.running) return;
      if (reason) {
        this.waiting = reason;
        this.changed();
        this.schedule(60000);
        return;
      }
    }
    // 启动前先落盘。异常退出后不反复立即联网，仍可手动检查。
    const job = this.begin(true);
    await job?.result.catch(() => {});
  }

  /** 同一通道的并发检查共享一次读取，手动入口才能取得临时票据。 */
  manual() {
    if (!this.connected || this.stopped)
      throw new Problem("引擎未就绪，请稍后重试");
    this.invalidateProbe();
    if (this.running) this.running.automatic = false;
    else this.begin(false);
    return this.running!.result;
  }

  /** 空闲核对迟到时不能跨通道、跨开关继续发起检查。 */
  private invalidateProbe() {
    ++this.generation;
    this.probing = false;
    this.waiting = undefined;
    clearTimeout(this.timer);
  }

  /** 每次联网之前记录最早的下次到期时间。存储故障仅阻止自动检查。 */
  private begin(automatic: boolean) {
    this.invalidateProbe();
    if (this.state.enabled && !this.unavailable) {
      const at = this.now();
      if (
        !this.persist({
          ...this.state,
          next: at + day,
          last: {
            at,
            automatic,
            issue: "上次检查中断，请手动重试或等待下次检查",
          },
        }) &&
        automatic
      )
        return;
    }
    const abort = new AbortController();
    const result = this.releases.check(this.state.beta, abort.signal);
    const job = { automatic, abort, result };
    this.running = job;
    this.changed();
    void result.then(
      (info) => this.settle(job, info),
      (e) => this.settle(job, undefined, e),
    );
    return job;
  }

  /** 只记录当前代际的结果，不保留错误堆栈、远端正文、下载地址或文件路径。 */
  private settle(job: Check, info?: ReleaseInfo, error?: unknown) {
    if (this.running !== job) return;
    this.running = undefined;
    if (this.state.enabled && !this.unavailable) {
      const at = this.now();
      const last = {
        at,
        automatic: job.automatic,
        version: info?.version,
        newer: info?.newer,
        issue: info
          ? info.blocked
          : error instanceof Problem
            ? error.message
            : "无法读取发布信息，请检查网络",
      };
      this.persist({ ...this.state, last, next: at + day });
    }
    this.schedule();
    this.changed();
  }

  /** 仅保留一个不阻止退出的计时器。 */
  private schedule(delay?: number) {
    clearTimeout(this.timer);
    if (
      this.stopped ||
      !this.connected ||
      !this.state.enabled ||
      this.unavailable ||
      this.running ||
      this.probing
    )
      return;
    const ms =
      delay ?? Math.max(0, Math.min(day, (this.state.next ?? 0) - this.now()));
    this.timer = setTimeout(() => void this.due(), ms).unref();
  }

  /** 撤销旧检查，同时清空该通道的下载能力。 */
  private cancel() {
    this.invalidateProbe();
    this.running?.abort.abort();
    this.running = undefined;
    this.releases.clear();
  }

  /** 引擎退出后重新取得当前偏好再决定能否继续。 */
  disconnect() {
    this.connected = false;
    this.cancel();
  }

  /** 应用退出时撤销所有未执行的计时和读取。 */
  stop() {
    this.stopped = true;
    this.disconnect();
  }
}
