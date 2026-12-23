import { randomUUID } from "node:crypto";
import { Problem } from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";
import { PlatformGate } from "./isolation";
import {
  manifest,
  resources,
  checkReady,
  checkReceipt,
  type Lease,
  type Manifest,
  type Receipt,
  type RunInput,
} from "./isolation-contract";
import type { Store } from "./store";

export type Cleanup = {
  machine: boolean;
  processes: boolean;
  disk: boolean;
  channel: boolean;
  lock: boolean;
};
/** 由平台监督端实现，代码和路径都不能作为宿主命令。验收只注入合成后端。 */
export interface Supervisor {
  /** 按已核验登记表和真实组件核实脚本及依赖版本。 */
  authorized: (spec: Manifest["spec"]) => boolean;
  /** 先登记独立租约再启动，副本只通过受限通道传入。 */
  prepare: (
    lease: Lease,
    plan: Manifest,
    signal: AbortSignal,
  ) => Promise<unknown>;
  /** 同一动作最多发出一次，只发绑定标识。 */
  run: (lease: Lease, signal: AbortSignal) => Promise<unknown>;
  /** 在监督端核对私有所有权与当前实例。 */
  owns: (lease: Lease) => Promise<boolean>;
  /** 有界停止握手，超时继续强制销毁。 */
  stop: (lease: Lease) => Promise<void>;
  /** 核对整机、临时盘、通道、进程和锁。 */
  destroy: (lease: Lease) => Promise<Cleanup>;
}
export type IsolationRecord = {
  link?: RunInput["link"];
  lease: Lease;
  root: string;
  version: string;
  stamp: number;
  status: "准备" | "可能已发" | "未执行" | "结果待核实" | "已回执";
  clean: "待清理" | "停止中" | "受阻" | "已释放";
  result?: Receipt;
  reason: string;
  remaining?: string[];
};
type Preview = { read: () => RunInput; digest: string; expires: number };
/** 监督端失联不能无限阻塞队列或放任迟到回执写库。 */
async function bounded<T>(op: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let reject!: () => void;
  const stopped = new Promise<never>((_, fail) => {
    reject = () => fail(new Problem("监督端超时或已撤权"));
    signal.addEventListener("abort", reject, { once: true });
  });
  try {
    return await Promise.race([op, stopped]);
  } finally {
    signal.removeEventListener("abort", reject);
  }
}
/** 仅受管监督器可提供执行通道。桌面缺实机证明时不构造任何执行实例。 */
export class IsolationRunner {
  private previews = new Map<string, Preview>();
  private running = new Map<
    string,
    { ctrl: AbortController; spec: Manifest["spec"]; deadline: number }
  >();
  // 等待配额不占用实例。许可只存在内存，重启时不恢复排队项。
  private waiting = new Map<
    string,
    { wake: (deny?: boolean) => void; expires: number }
  >();
  private cleaning = new Set<string>();
  private paused = false;
  private closed = false;
  private unwatch: () => void;
  /** 停止握手时限来自监督端配置，不复用工作负载超时时间。 */
  constructor(
    private db: Store,
    private gate: PlatformGate,
    private backend: Supervisor,
    private grace: number,
    private now = Date.now,
  ) {
    this.unwatch = gate.watch(() => {
      this.previews.clear();
      for (const wait of this.waiting.values()) wait.wake(true);
      for (const { ctrl } of this.running.values()) ctrl.abort();
    });
  }
  /** 只持久化租约参考与受限回执，不保存项目正文或可重放许可。 */
  private save(r: IsolationRecord) {
    r.stamp = this.now();
    this.db.putRecord("labLease", r.lease.action, r);
  }
  /** 入口统一读取本次绑定，无效或过期证明不能排队。 */
  private plan(read: () => RunInput, settle = false) {
    if (
      this.closed ||
      (!settle && this.paused) ||
      this.db
        .records<IsolationRecord>("labLease")
        .some((x) => x.clean !== "已释放" && !this.running.has(x.lease.action))
    )
      throw new Problem("已暂停或有资源待清理");
    const input = read();
    const stamp = this.gate.stamp(input.platform, this.now());
    const plan = manifest(input, stamp);
    if (input.deadline <= this.now() || !this.backend.authorized(plan.spec))
      throw new Problem("入口未登记、已到期或组件变化");
    return plan;
  }
  /** 未批准只展示清单和取回范围，不分配实例。 */
  preview(read: () => RunInput) {
    const p = this.plan(read);
    if (this.db.record("labLease", p.spec.action))
      throw new Problem("该动作已有记录，请勿重放");
    const ticket = randomUUID();
    for (const [key, v] of this.previews)
      if (v.expires <= this.now() || this.previews.size >= 16)
        this.previews.delete(key);
    this.previews.set(ticket, {
      read,
      digest: p.digest,
      expires: Math.min(this.now() + 300000, p.spec.deadline),
    });
    return { ticket, digest: p.digest, spec: p.spec };
  }
  /** 主机和同根任务都按已预留资源计算，实例清理完毕前不释放。 */
  private room(p: Manifest) {
    const m = p.spec;
    if (
      this.db
        .records<IsolationRecord>("labLease")
        .some((r) => r.root === m.root && r.status === "结果待核实")
    )
      throw new Problem("同根任务仍有未知消耗，请先人工核实");
    for (const k of resources) {
      if (k === "wall") continue;
      let total = 0,
        parent = 0;
      for (const { spec } of this.running.values()) {
        const amount = k === "instances" ? 1 : spec.effective[k];
        total += amount;
        if (spec.root === m.root) parent += amount;
      }
      const want = k === "instances" ? 1 : m.effective[k];
      if (total + want > m.hostLimit[k] || parent + want > m.parentLimit[k])
        return false;
    }
    return true;
  }
  /** 配额释放后由队首依次重查实际输入，暂停、撤权与到期直接作废许可。 */
  private waitForRoom(action: string, expires: number) {
    if (this.waiting.has(action)) throw new Problem("动作已排队");
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => wake(true),
        Math.max(1, expires - this.now()),
      );
      /** 唤醒不直接发令，仍须经过完整准入和预算检查。 */
      const wake = (deny = false) => {
        clearTimeout(timer);
        this.waiting.delete(action);
        if (deny) reject(new Problem("排队许可已取消或到期"));
        else resolve();
      };
      this.waiting.set(action, { wake, expires });
    });
  }
  /** 单次许可绑定所有输入。准备、发令和采纳三个边界均重检。 */
  async decide(ticket: string, approve: boolean) {
    const item = this.previews.get(ticket);
    this.previews.delete(ticket);
    if (!item || item.expires <= this.now())
      throw new Problem("许可过期或已使用");
    if (!approve) return;
    let p = this.plan(item.read);
    const m = p.spec;
    if (p.digest !== item.digest || this.db.record("labLease", m.action))
      throw new Problem("许可失效或重复动作");
    if (this.waiting.has(m.action)) throw new Problem("动作已排队");
    while (!this.room(p)) {
      await this.waitForRoom(m.action, item.expires);
      p = this.plan(item.read);
      if (
        this.now() >= item.expires ||
        p.digest !== item.digest ||
        this.db.record("labLease", m.action)
      )
        throw new Problem("排队期间授权或输入变化");
    }
    const deadline = Math.min(m.deadline, this.now() + m.effective.wall);
    const lease: Lease = {
      action: m.action,
      digest: p.digest,
      instance: randomUUID(),
      owner: randomUUID(),
      deadline,
    };
    const row: IsolationRecord = {
      lease,
      link: m.link,
      root: m.root,
      version: fingerprint([
        m.link,
        m.target,
        m.platform,
        m.files,
        m.offline,
        m.entry,
        m.selection,
      ]),
      stamp: this.now(),
      status: "准备",
      reason: "",
      clean: "待清理",
    };
    this.save(row);
    const ctrl = new AbortController();
    this.running.set(m.action, { ctrl, spec: m, deadline });
    const timeout = setTimeout(
      () => ctrl.abort(),
      Math.min(2147483647, Math.max(1, deadline - this.now())),
    );
    try {
      const ready = await bounded(
        this.backend.prepare({ ...lease }, structuredClone(p), ctrl.signal),
        ctrl.signal,
      );
      checkReady(ready, lease, p);
      if (
        !(await bounded(this.backend.owns({ ...lease }), ctrl.signal)) ||
        this.plan(item.read).digest !== item.digest ||
        this.now() >= Math.min(deadline, item.expires)
      )
        throw new Problem("发令前环境或授权变化");
      ctrl.signal.throwIfAborted();
      row.status = "可能已发";
      this.save(row);
      const packet = await bounded(
        this.backend.run({ ...lease }, ctrl.signal),
        ctrl.signal,
      );
      if (
        ctrl.signal.aborted ||
        this.now() >= deadline ||
        this.plan(item.read, true).digest !== item.digest
      )
        throw new Problem("环境变化或已撤权");
      row.result = checkReceipt(packet, lease, p);
      if (row.result.outcome === "超限") this.gate.revoke();
      row.status = "已回执";
      this.save(row);
    } catch {
      row.status = row.status === "准备" ? "未执行" : "结果待核实";
      row.reason = ctrl.signal.aborted
        ? "已中止或超时"
        : "来源、条件或回执未核实";
      if (!ctrl.signal.aborted) this.gate.revoke();
    } finally {
      clearTimeout(timeout);
      try {
        await this.cleanup(row);
      } finally {
        this.running.delete(m.action);
        for (const wait of this.waiting.values()) wait.wake();
      }
    }
    return row;
  }
  /** 清理失败保留已知命令状态。不能确认所有权时不向实例发送任何指令。 */
  private async cleanup(row: IsolationRecord) {
    const l = row.lease;
    if (this.cleaning.has(l.action)) throw new Problem("正在核实清理");
    this.cleaning.add(l.action);
    try {
      row.clean = "停止中";
      this.save(row);
      if (
        !(await bounded(
          this.backend.owns({ ...l }),
          AbortSignal.timeout(this.grace),
        ))
      )
        throw new Problem("归属不明");
      try {
        await bounded(
          this.backend.stop({ ...l }),
          AbortSignal.timeout(this.grace),
        );
      } catch {
        /* 无停止应答时由监督端强制销毁整机。 */
      }
      const gone = await bounded(
        this.backend.destroy({ ...l }),
        AbortSignal.timeout(this.grace),
      );
      row.remaining = (
        ["machine", "processes", "disk", "channel", "lock"] as const
      ).filter((k) => gone[k] !== true);
      if (row.remaining.length) throw new Problem("仍有残留");
      row.clean = "已释放";
    } catch {
      row.clean = "受阻";
      row.remaining ??= ["需核实实例归属及清理结果"];
      this.gate.revoke();
    } finally {
      this.cleaning.delete(l.action);
      this.save(row);
    }
  }
  /** 重启只清理本地登记的实例。未知工作令不重发，已接收报告不重新计算。 */
  async recover() {
    for (const r of this.db.records<IsolationRecord>("labLease")) {
      if (
        r.clean === "已释放" ||
        this.running.has(r.lease.action) ||
        this.cleaning.has(r.lease.action)
      )
        continue;
      if (r.status === "可能已发") r.status = "结果待核实";
      if (r.status === "准备") r.status = "未执行";
      await this.cleanup(r);
    }
  }
  /** 暂停时废弃待用许可，不终止已经发出的动作。 */
  pause(value: boolean) {
    this.paused = value;
    if (value) {
      this.previews.clear();
      for (const wait of this.waiting.values()) wait.wake(true);
    }
  }
  /** 只停止指定动作，不影响其他任务。 */
  cancel(action: string) {
    this.waiting.get(action)?.wake(true);
    this.running.get(action)?.ctrl.abort();
  }
  /** 从休眠恢复时以绝对时钟核对租约。 */
  resume() {
    for (const wait of this.waiting.values())
      if (wait.expires <= this.now()) wait.wake(true);
    for (const r of this.running.values())
      if (this.now() >= r.deadline) r.ctrl.abort();
  }
  /** 显式退出触发停止握手。调用方等待在途 promise 后关闭存储。 */
  close() {
    this.closed = true;
    this.pause(true);
    this.unwatch();
    this.previews.clear();
    for (const r of this.running.values()) r.ctrl.abort();
  }
  /** 只允许完全相同版本、平台、选择和已确认清理的自动结果签收。 */
  valid(action: string, read: () => RunInput, native = false) {
    const r = this.db.record<IsolationRecord>("labLease", action);
    if (
      native ||
      !r ||
      r.clean !== "已释放" ||
      r.status !== "已回执" ||
      r.result?.outcome !== "通过"
    )
      return false;
    try {
      return this.plan(read).digest === r.lease.digest;
    } catch {
      return false;
    }
  }
}
