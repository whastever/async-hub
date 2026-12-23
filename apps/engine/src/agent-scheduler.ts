import { Problem } from "../../../packages/protocol/src";
import type { AgentPayload, Priority } from "./agent-access";
import {
  AgentBusy,
  type AgentLedger,
  type Limits,
  type Outcome,
} from "./agent-ledger";

type Result = "settled" | "unknown" | "cancelled" | "released";
type Job = {
  id: string;
  task: string;
  priority: Priority;
  age: number;
  holder?: string;
  execute: (payload: AgentPayload, signal: AbortSignal) => Promise<Outcome>;
  resolve: (state: Result) => void;
  reject: (e: unknown) => void;
  signal: AbortController;
  timer?: NodeJS.Timeout;
};
const rank = { foreground: 0, background: 1, scheduled: 2 };

/** 只接受引擎内已审批的单步动作。监控使用独立保留的三路，新增调度必须显式设定容量。 */
export class AgentScheduler {
  private queue: Job[] = [];
  private running = new Map<string, Job>();
  private closing = false;
  private retry?: NodeJS.Timeout;
  private drained?: () => void;
  private limits?: Limits;
  private planned = false;
  constructor(
    private ledger: AgentLedger,
    private now: () => number,
  ) {}

  /** 按当前运行环境设置容量；在途任务不允许被切换到另一套限制。 */
  configure(limits: Limits) {
    if (
      this.closing ||
      this.queue.length ||
      this.running.size ||
      !Object.values(limits).every((x) => Number.isSafeInteger(x) && x > 0)
    )
      throw new Problem("调度配置无效");
    this.limits = { ...limits };
  }

  /** 查询本机排队及持锁原因，不携带执行参数。 */
  status() {
    return {
      active: [...this.running.keys()],
      queued: this.queue.map(({ id, priority, holder, age }) => ({
        id,
        priority,
        holder,
        age,
      })),
    };
  }

  /** 同一动作一次入队。等审批、等用户、等子任务均通过账本检查点挂起，不在这里占槽。 */
  submit(id: string, execute: Job["execute"]) {
    if (this.closing || !this.limits)
      throw new Problem("引擎正在停止或未配置容量");
    const row = this.ledger.get(id);
    if (
      row.stage !== "queued" ||
      this.queue.some((j) => j.id === id) ||
      this.running.has(id)
    )
      throw new Problem("动作不能重复入队");
    return new Promise<Result>((resolve, reject) => {
      this.queue.push({
        id,
        execute,
        task: row.action.taskId,
        priority: row.priority,
        age: 0,
        signal: new AbortController(),
        resolve,
        reject,
      });
      this.schedule();
    });
  }

  /** 合并同一轮入队；跨进程锁仅在有等待者时轮询，结束或退出即停。 */
  private schedule() {
    if (this.closing || this.planned || !this.queue.length) return;
    this.planned = true;
    queueMicrotask(() => {
      this.planned = false;
      this.drain();
    });
  }

  /** 每成功让行一次提升等待者一级，最高级按原先入队顺序处理。 */
  private drain() {
    if (this.closing || !this.limits) return;
    clearTimeout(this.retry);
    /** 比较让行后的级别，排序相同时保持原入队顺序。 */
    const score = (j: Job) => Math.max(0, rank[j.priority] - j.age);
    while (this.running.size < this.limits.parallel && this.queue.length) {
      let progressed = false;
      for (const job of [...this.queue].sort((a, b) => score(a) - score(b))) {
        const id = job.id;
        try {
          this.ledger.reserve(id, this.limits, this.now());
        } catch (error) {
          if (error instanceof AgentBusy) {
            job.holder = error.holder;
            continue;
          }
          this.queue.splice(this.queue.indexOf(job), 1);
          this.discard(job, error);
          progressed = true;
          continue;
        }
        progressed = true;
        this.queue.splice(this.queue.indexOf(job), 1);
        for (const other of this.queue) other.age++;
        this.running.set(id, job);
        void this.run(job);
        break;
      }
      if (!progressed) {
        this.retry = setTimeout(() => this.drain(), 50);
        break;
      }
    }
  }

  /** 预留失败没有外部副作用；含糊的执行异常按未知处理，不自动重试。 */
  private discard(job: Job, error: unknown) {
    try {
      this.ledger.interrupt(job.id, this.now(), "released");
    } catch (failure) {
      job.reject(failure);
      return;
    }
    job.reject(error);
  }

  /** 执行器只拿到当次批准的投影。取消后一直持有资源，直到收到回执、执行结束或进程退出。 */
  private async run(job: Job) {
    const { id } = job;
    try {
      const deadline = this.ledger.deadline(id);
      /** 长截止时间分段重新检查，避免平台定时器溢出。 */
      const expire = () => {
        const left = deadline - this.now();
        if (left <= 0) {
          this.ledger.revoke(id);
          job.signal.abort();
        } else job.timer = setTimeout(expire, Math.min(left, 2147483647));
      };
      expire();
      if (job.signal.signal.aborted) throw new Problem("动作已超期");
      const payload = this.ledger.start(id, this.now());
      const outcome = await job.execute(payload, job.signal.signal);
      if (!this.running.has(id)) return;
      this.ledger.settle(id, outcome, this.now());
      job.resolve("settled");
    } catch (error) {
      if (!this.running.has(id)) return;
      this.discard(job, error);
    } finally {
      clearTimeout(job.timer);
      this.running.delete(id);
      if (!this.running.size) this.drained?.();
      this.schedule();
    }
  }

  /** 取消子树，等待中的先撤销，运行中的先中止，迟到回执仅核账。 */
  cancel(task: string) {
    const tasks = new Set(this.ledger.descendants(task));
    for (const job of this.queue.filter((j) => tasks.has(j.task))) {
      this.ledger.interrupt(job.id, this.now());
      this.queue.splice(this.queue.indexOf(job), 1);
      job.resolve("cancelled");
    }
    for (const job of this.running.values())
      if (tasks.has(job.task)) {
        this.ledger.revoke(job.id);
        job.signal.abort();
      }
    for (const id of tasks) this.ledger.cancelIdle(id, this.now());
    this.schedule();
  }

  /** 先拒绝所有新派发，等待已开始的回调，超时后按未知保存。 */
  async shutdown(timeoutMs: number) {
    this.stop();
    if (this.running.size)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        this.drained = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    this.finish();
  }

  /** 兼容同步关闭入口，不能把未确认停止记录为成功取消。 */
  close() {
    this.stop();
    this.finish();
  }
  /** 信号先于数据库关闭，所有在途动作可最后提交一次回执。 */
  private stop() {
    this.closing = true;
    clearTimeout(this.retry);
    this.ledger.stop();
    for (const job of this.queue.splice(0)) {
      this.ledger.interrupt(job.id, this.now(), "shutdown");
      job.resolve("released");
    }
    for (const job of this.running.values()) job.signal.abort();
  }
  /** 脱离未应答的异步回调，晚到结果不能访问已关闭的数据库。 */
  private finish() {
    for (const job of this.running.values()) {
      clearTimeout(job.timer);
      this.ledger.interrupt(job.id, this.now(), "shutdown");
      job.resolve("unknown");
    }
    this.running.clear();
    this.ledger.releaseIdle(this.now());
  }
}
