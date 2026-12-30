import { randomUUID } from "node:crypto";
import {
  engineBeatMs,
  type EngineBeat,
  type EngineStatus,
  type EngineOwner,
  type EngineTask,
} from "@orbit/protocol";

// 不根据墙上时间判定延迟。校时或调整系统时区都不应触发失联提醒。
const warningAfter = 3 * engineBeatMs;

/** 状态由主进程保存，窗口重载或阻塞的引擎均不会清空最后一次有效采样。此类没有重启或派发能力。 */
export class EngineMonitor {
  private readonly main = randomUUID();
  private current?: EngineOwner;
  private previous?: EngineStatus["previous"];
  private recovered: EngineTask[] = [];
  private sequence = 0;
  private received = 0;
  private closing = false;

  /** 单调时钟仅判断本机接收间隔，显示给用户的时间来自真实的采样和退出事件。 */
  constructor(private elapsed = () => performance.now()) {}

  /** 每次真正创建子进程产生新代际，绝不借用可能复用的进程号。 */
  start() {
    if (this.current || this.closing) throw Error("任务引擎尚未退出");
    this.current = { instance: randomUUID(), started: Date.now(), work: [] };
    this.received = this.elapsed();
    this.sequence = 0;
    return this.current.instance;
  }

  /** 旧进程或乱序心跳不能刷新时效，也不能替换当前任务。 */
  accept(beat: EngineBeat, recovered?: EngineTask[]) {
    const owner = this.current;
    if (
      this.closing ||
      !owner ||
      owner.instance !== beat.instance ||
      !Number.isSafeInteger(beat.sequence) ||
      beat.sequence <= this.sequence ||
      (owner.pid !== undefined && owner.pid !== beat.pid)
    )
      return false;
    this.received = this.elapsed();
    this.sequence = beat.sequence;
    this.current = { ...owner, pid: beat.pid, beat: beat.at, work: beat.work };
    if (recovered) this.recovered = recovered;
    return true;
  }

  /** 必须见到这一代的退出事件才释放身份。启动失败没有采样时保留较早的失联现场。 */
  exit(instance: string, code: number) {
    if (this.current?.instance !== instance) return;
    if (!this.closing && (this.current.beat !== undefined || !this.previous))
      this.previous = { ...this.current, exit: Date.now(), code };
    this.current = undefined;
  }

  /** 退出是单向的，迟到的消息不能将状态重新变为正常。 */
  stop() {
    this.closing = true;
  }

  /** 离线也可读取本地最后一份快照，不转发到失联的任务进程。 */
  status(): EngineStatus {
    const state = this.closing
      ? "退出中"
      : !this.current
        ? "失联"
        : this.elapsed() - this.received >= warningAfter
          ? "心跳延迟"
          : this.current.beat === undefined
            ? "启动中"
            : "正常";
    return {
      main: this.main,
      pid: process.pid,
      state,
      current: this.current,
      previous: this.previous,
      recovered: this.recovered,
    };
  }
}
