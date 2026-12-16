import { randomUUID } from "node:crypto";
import { Store, type Secured } from "./store";
import {
  collect,
  Reader,
  original,
  type Context,
  type Executor,
} from "./reader";
import {
  allowed,
  backup,
  connection,
  draft,
  message,
  next,
  planKey,
  Problem,
  rangeKey,
  request,
  scopes,
  type Backup,
  type ImportPlan,
  type Change,
  type Connection,
  type Credentials,
  type Draft,
  type Entry,
  type Origin,
  type Prefs,
  type Request,
  type Run,
  type Task,
} from "../../../packages/protocol/src";

export interface Host {
  // 保护服务密钥的工作由主进程负责，任务引擎仅在请求期间解密。
  seal: (c: Credentials) => Promise<string>;
  unlock: (c: Secured) => Promise<string>;
  refresh: () => void;
  notify: (id: string, text: string) => void;
  open: (url: string) => void;
}
type Work = {
  task: Task;
  run: Run;
  controller: AbortController;
  executor: string;
};
/** 对比完整快照，同一条对象的多种变化合并展示。 */
export function compare(
  previous: Entry[] | undefined,
  rows: Entry[],
  run: Run,
): Change[] {
  if (previous === undefined) return [];
  const before = new Map(previous.map((x) => [x.key, x]));
  const result: Change[] = [];
  for (const x of rows) {
    const old = before.get(x.key);
    before.delete(x.key);
    if (x.draft) continue;
    const reasons: string[] = [];
    if (!old)
      reasons.push(
        x.s
          ? "新进入列表"
          : run.scope === "指定我审核"
            ? "新增审核"
            : "新增关注",
      );
    else if (!x.s) {
      if (old.draft) reasons.push("转为正式");
      if (old.sha && x.sha && old.sha !== x.sha) reasons.push("新提交");
    } else {
      if (
        x.status === "激活" &&
        (old.status === "已解决" ||
          old.status === "已关闭" ||
          (old.activations !== undefined &&
            x.activations !== undefined &&
            x.activations > old.activations))
      )
        reasons.push("重新激活");
      else if (old.status !== x.status)
        reasons.push(x.status === "已解决" ? "待验证" : x.status);
      if (old.priority !== x.priority) reasons.push("优先级变化");
      if (old.who !== x.who) reasons.push("指派变化");
    }
    if (reasons.length)
      result.push({
        ...x,
        id: randomUUID(),
        task: run.task,
        run: run.id,
        time: run.end ?? run.time,
        read: false,
        type: reasons.join(" · "),
      });
  }
  // 离开范围只写入可追溯的历史，不猜测关闭原因，不占用未读提醒。
  for (const x of before.values())
    result.push({
      ...x,
      id: randomUUID(),
      task: run.task,
      run: run.id,
      time: run.end ?? run.time,
      read: true,
      type: "已移出关注范围",
    });
  return result;
}
/** 统一管理手动、计划、补查与未来事件触发的并发和持久化。 */
export class Engine {
  private queue: Work[] = [];
  private running = new Map<string, Work>();
  private executors = new Map<string, Executor>([
    ["gitlab", collect],
    ["zentao", collect],
  ]);
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private trials = new Set<AbortController>();
  /** 时钟可替换以验证休眠与错过的计划。 */
  constructor(
    readonly db: Store,
    private host: Host,
    private now = Date.now,
  ) {}
  /** 注册只在引擎内显式装配的执行器，渲染层无动态载入权限。 */
  register(key: string, executor: Executor) {
    this.executors.set(key, executor);
  }
  /** 开始后台轮询并恢复此前尚未投递的摘要。 */
  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 5000);
    for (const r of this.db.pending()) this.deliver(r);
  }
  /** 每次唤醒根据持久化计划至多补查一次。 */
  tick() {
    if (this.stopped || this.db.settings().pause) return;
    const now = this.now();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    for (const t of this.db.tasks()) {
      if (t.zone !== zone) {
        // 计划以本机时间为准，切换时区时重新计算，避免在旧时区的时刻执行。
        this.db.putTask({ ...t, zone, due: next(t, now) });
        this.host.refresh();
        continue;
      }
      if (!t.on || t.arch || t.due === null || t.due > now) continue;
      const due = t.due;
      this.db.tx(() => {
        this.db.putTask({ ...t, due: next(t, now) });
        if (allowed(t, now))
          this.enqueue(t.id, now - due >= 60000 ? "补查" : "定时", due);
      });
    }
    this.drain();
  }
  /** 为当前查询范围建立新基准，保留旧执行与变化。 */
  private reset(t: Task) {
    this.db.replace(t.id);
    return {
      ...t,
      range: t.range + 1,
      last: undefined,
      count: undefined,
      error: undefined,
      errorRun: undefined,
    };
  }
  /** 保存配置，分开判断计划变更和查询范围变更。 */
  save(input: Draft, id?: string) {
    const d = draft.parse(input);
    if (!d.scope || (!d.s && d.scope === 1)) d.target = "";
    const old = id ? this.db.task(id) : undefined;
    if (old?.arch) throw new Problem("请先恢复归档任务");
    if (this.db.tasks().some((t) => t.name === d.name && t.id !== id))
      throw new Problem("任务名已存在");
    if (d.conn) {
      const c = this.db.conn(d.conn);
      if (c.s !== d.s || !c.active) throw new Problem("请选择已验证的同类服务");
    } else if (d.on) throw new Problem("请先绑定连接");
    let t: Task = {
      ...old,
      ...d,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      id: id ?? randomUUID(),
      arch: false,
      version: (old?.version ?? 0) + 1,
      range: old?.range ?? 1,
      due: old && planKey(old) === planKey(d) ? old.due : next(d, this.now()),
    };
    this.db.tx(() => {
      if (old && rangeKey(old) !== rangeKey(d)) t = this.reset(t);
      this.db.putTask(t);
    });
    this.host.refresh();
    return t.id;
  }
  /** 全局暂停与任务启停独立，恢复时跳过主动暂停期间错过的计划。 */
  private preferences(change: Partial<Prefs>) {
    const old = this.db.settings(),
      value = { ...old, ...change };
    this.db.tx(() => {
      if (old.pause && !value.pause)
        for (const t of this.db.tasks())
          this.db.putTask({ ...t, due: next(t, this.now()) });
      this.db.setPrefs(value);
    });
    this.host.refresh();
  }
  /** 入队过程复用同任务并发请求；唯一的计划时间索引防止重复触发。 */
  private enqueue(
    id: string,
    way: Origin,
    plan?: number,
    retry?: string,
    executor?: string,
  ) {
    if (this.stopped) throw new Problem("应用正在退出");
    const same =
      this.running.get(id) ?? this.queue.find((w) => w.task.id === id);
    if (same) return same.run.id;
    const t = this.db.task(id);
    if (t.arch || !t.conn) throw new Problem("请先绑定有效连接");
    const service = this.db.conn(t.conn);
    if (!service.active || service.s !== t.s)
      throw new Problem("请先绑定同类服务的有效连接");
    if (retry && this.db.run(retry).task !== id)
      throw new Problem("重试任务不匹配");
    const r: Run = {
      id: randomUUID(),
      task: id,
      name: t.name,
      s: t.s,
      scope: scopes[t.s][t.scope] + (t.target ? " · " + t.target : ""),
      range: t.range,
      version: t.version,
      time: this.now(),
      plan,
      way,
      retry,
      result: "排队中",
      note: "等待执行",
      pages: 0,
      tries: 0,
      n: 0,
    };
    this.db.putRun(r);
    this.queue.push({
      task: t,
      run: r,
      controller: new AbortController(),
      executor: executor ?? (t.s ? "zentao" : "gitlab"),
    });
    return r.id;
  }
  /** 所有触发来源复用同一队列。 */
  trigger(id: string, way: Origin = "手动", retry?: string, executor?: string) {
    const run = this.enqueue(id, way, undefined, retry, executor);
    this.drain();
    this.host.refresh();
    return run;
  }
  /** 全局最多三个任务并行，开跑前检查归档、版本和时段。 */
  private drain() {
    while (!this.stopped && this.running.size < 3 && this.queue.length) {
      const job = this.queue.shift()!;
      const t = this.db.task(job.task.id);
      if (
        t.arch ||
        t.version !== job.task.version ||
        !t.conn ||
        (job.run.plan !== undefined &&
          (this.db.settings().pause || !allowed(t, this.now())))
      ) {
        this.db.putRun({
          ...job.run,
          result: "已跳过",
          note: "计划或配置已变更",
          end: this.now(),
        });
        this.host.refresh();
        continue;
      }
      this.running.set(t.id, job);
      void this.execute(job).finally(() => {
        this.running.delete(t.id);
        this.drain();
        if (!this.stopped) this.host.refresh();
      });
    }
  }
  /** 核对令牌后发起只读查询；过期执行只能保留自己的历史。 */
  private async execute(job: Work) {
    const { task: t, run: r, controller } = job;
    r.started = this.now();
    r.result = "执行中";
    r.note = "验证账号";
    this.db.putRun(r);
    this.host.refresh();
    const c = this.db.conn(t.conn);
    const ctx: Context = {
      signal: controller.signal,
      way: r.way,
      run: r.id,
      deadline: (ts) => {
        if (this.stopped) return false;
        const current = this.db.task(t.id);
        return (
          current.range === t.range &&
          // 休眠恢复时调度器可能已经推进 due，旧请求仍受入队时的下一计划限制。
          (!t.due || t.due > ts) &&
          (!current.due || current.due > ts) &&
          (r.plan === undefined ||
            (!this.db.settings().pause && allowed(current, ts)))
        );
      },
      progress: (p) => {
        if (this.stopped) return;
        r.pages = p.pages;
        r.tries = p.tries;
        r.note = p.scope;
        this.db.putRun(r);
        this.host.refresh();
      },
    };
    try {
      const executor = this.executors.get(job.executor);
      if (!executor) throw new Problem("执行器不可用");
      const token = await this.host.unlock(c);
      controller.signal.throwIfAborted();
      const rows = await executor(t, c, token, ctx);
      if (this.stopped) return;
      const current = this.db.task(t.id);
      if (
        current.range !== t.range ||
        current.arch ||
        controller.signal.aborted
      ) {
        this.interrupt(r);
        return;
      }
      const previous = this.db.list(t.id);
      r.result = "成功";
      r.end = this.now();
      r.count = rows.length;
      const events = compare(previous, rows, r);
      const visible = events.filter((e) => !e.read);
      r.n = visible.length;
      r.note =
        previous === undefined
          ? "首次完整检查，已建立基准"
          : "已读取全部分页，移出范围 " + (events.length - r.n) + " 条";
      if (r.n) {
        r.summary =
          (t.s ? "禅道" : "GitLab") +
          " · " +
          [...new Set(visible.map((e) => e.type))].join("、") +
          " · " +
          r.n +
          " 条";
        r.delivery =
          current.notify && this.db.settings().alerts ? "待投递" : "静音";
      }
      this.db.tx(() => {
        this.db.replace(t.id, rows);
        for (const event of events) this.db.add(event);
        this.db.putTask({
          ...current,
          last: r.end,
          count: rows.length,
          error: undefined,
          errorRun: undefined,
        });
        this.db.putRun(r);
      });
    } catch (e) {
      if (this.stopped) return;
      const current = this.db.task(t.id);
      if (
        current.range !== t.range ||
        current.arch ||
        controller.signal.aborted
      ) {
        this.interrupt(r);
        return;
      }
      const reason = message(e);
      r.result = "失败";
      r.end = this.now();
      r.note = r.note + " · " + reason;
      r.n = 0;
      r.count = undefined;
      r.summary = undefined;
      r.delivery = undefined;
      if (current.error !== reason) {
        r.summary = (t.s ? "禅道" : "GitLab") + " · " + reason;
        r.delivery =
          current.notify && this.db.settings().alerts ? "待投递" : "静音";
      }
      this.db.tx(() => {
        this.db.putRun(r);
        this.db.putTask({ ...current, error: reason, errorRun: r.id });
      });
    }
    if (r.delivery === "待投递") this.deliver(r);
  }
  /** 旧任务执行只改历史，不覆盖新查询范围。 */
  private interrupt(r: Run) {
    this.db.putRun({
      ...r,
      result: "已中断",
      end: this.now(),
      note: "配置已变更或引擎退出，未更新快照",
    });
  }
  /** 发送通知前再次应用静音偏好，通知故障不影响检查结果。 */
  private deliver(r: Run) {
    if (!r.summary) return;
    if (!this.db.settings().alerts || !this.db.task(r.task).notify) {
      this.db.putRun({ ...r, delivery: "静音" });
      return;
    }
    this.host.notify(r.id, r.summary);
  }
  /** 回执仅变更通知状态。 */
  receipt(id: string, ok: boolean) {
    if (this.stopped) return;
    const r = this.db.run(id);
    if (r.delivery !== "待投递") return;
    this.db.putRun({ ...r, delivery: ok ? "已提交" : "投递失败" });
    this.host.refresh();
  }
  /** 对于用户主动试查，不写任务快照且允许快速报错。 */
  private async trial<T>(run: (ctx: Context) => Promise<T>) {
    const ctl = new AbortController();
    this.trials.add(ctl);
    try {
      return await run({
        signal: ctl.signal,
        way: "手动",
        run: "preview",
        deadline: () => false,
        progress: () => {},
      });
    } finally {
      this.trials.delete(ctl);
    }
  }
  /** 密钥绑定服务与身份，只有成功校验才能保存或更换。 */
  private async connect(data: Credentials, save: boolean): Promise<Connection> {
    const prior = data.id ? this.db.conn(data.id) : null;
    if (prior && prior.s !== data.s) throw new Problem("连接类型不可修改");
    const who = await this.trial((ctx) =>
      new Reader(data, data.token, ctx).account(true),
    );
    const c: Connection = {
      ...connection.parse(data),
      id: data.id ?? randomUUID(),
      ...who,
      tested: this.now(),
      active: true,
    };
    if (save) {
      const cipher = await this.host.seal(data);
      if (this.stopped) throw new Problem("正在退出");
      if (prior && this.db.conn(prior.id).cipher !== prior.cipher)
        throw new Problem("连接已更改，请重试");
      if (this.db.connections().some((x) => x.id !== c.id && x.name === c.name))
        throw new Problem("连接名称重复");
      this.db.tx(() => {
        this.db.putConn({ ...c, cipher });
        if (prior)
          for (const t of this.db.tasks().filter((t) => t.conn === c.id)) {
            this.running.get(t.id)?.controller.abort();
            const changed =
              prior.host !== c.host ||
              prior.uid !== c.uid ||
              prior.user !== c.user;
            this.db.putTask({
              ...(changed ? this.reset(t) : t),
              version: t.version + 1,
            });
          }
      });
      this.host.refresh();
    }
    return c;
  }
  /** 移除连接前先停用相关任务并隔离在途请求。 */
  private remove(id: string) {
    this.db.tx(() => {
      for (const t of this.db.tasks().filter((t) => t.conn === id)) {
        this.running.get(t.id)?.controller.abort();
        this.db.putTask({
          ...this.reset(t),
          version: t.version + 1,
          on: false,
          conn: "",
          due: null,
        });
      }
      this.db.deleteConn(id);
    });
    this.host.refresh();
  }
  /** 导出白名单字段。迁移时绝不继承密钥或运行状态。 */
  export(): Backup {
    return backup.parse({
      version: 1,
      alerts: this.db.settings().alerts,
      connections: this.db.connections(),
      tasks: this.db.tasks().filter((t) => !t.arch),
    });
  }
  /** 导入使用新编号和未验证连接，重名项跳过，不替换本机已存在的任务。 */
  import(data: Backup, commit: boolean): ImportPlan {
    const tasks = new Set(this.db.tasks().map((t) => t.name));
    const connections = new Set(this.db.connections().map((c) => c.name));
    const empty = tasks.size === 0 && connections.size === 0;
    const plan: ImportPlan = {
      names: [],
      skip: 0,
      connections: [],
      skippedTasks: [],
      skippedConnections: [],
      unbound: [],
    };
    const links = new Map<string, Secured>();
    const added: Task[] = [];
    // 先迁移全部连接，保留尚未关联任务的配置。重名项不映射到本机已授权的账号。
    for (const source of data.connections) {
      if (connections.has(source.name)) {
        plan.skippedConnections.push(source.name);
        continue;
      }
      connections.add(source.name);
      plan.connections.push(source.name);
      links.set(source.id, {
        ...connection.parse(source),
        id: randomUUID(),
        user: "",
        uid: "",
        active: false,
        tested: 0,
        cipher: "",
      });
    }
    for (const source of data.tasks) {
      if (tasks.has(source.name)) {
        plan.skippedTasks.push(source.name);
        continue;
      }
      const conn = links.get(source.conn)?.id ?? "";
      if (!conn) plan.unbound.push(source.name);
      tasks.add(source.name);
      plan.names.push(source.name);
      added.push({
        ...draft.parse(source),
        id: randomUUID(),
        conn,
        on: false,
        arch: false,
        range: 1,
        version: 1,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        due: null,
      });
    }
    plan.skip = plan.skippedTasks.length;
    if (commit && (added.length || links.size)) {
      this.db.tx(() => {
        for (const c of links.values()) this.db.putConn(c);
        for (const t of added) this.db.putTask(t);
        if (empty)
          this.db.setPrefs({ ...this.db.settings(), alerts: data.alerts });
      });
      this.host.refresh();
    }
    return plan;
  }
  /** 只处理约定的业务操作，所有跨进程输入须再次校验。 */
  async handle(input: Request): Promise<unknown> {
    if (this.stopped) throw new Problem("引擎已停止");
    const m = request.parse(input);
    switch (m.op) {
      case "state":
        return this.db.snapshot();
      case "save":
        return this.save(m.data, m.id);
      case "archive": {
        const t = this.db.task(m.id);
        this.db.putTask({
          ...t,
          on: false,
          due: null,
          arch: m.value,
          version: t.version + 1,
        });
        if (m.value) this.running.get(m.id)?.controller.abort();
        this.host.refresh();
        return;
      }
      case "pref":
        return this.preferences(m.data);
      case "list":
        return this.db.list(m.id) ?? [];
      case "run":
        return this.trigger(m.id, m.retry ? "重试" : "手动", m.retry);
      case "all": {
        const tasks = this.db.tasks().filter((t) => t.on && !t.arch && t.conn);
        for (const t of tasks) this.trigger(t.id);
        return tasks.length;
      }
      case "preview": {
        const c = this.db.conn(m.data.conn);
        if (c.s !== m.data.s || !c.active)
          throw new Problem("请选择已绑定的连接");
        const key = await this.host.unlock(c);
        return this.trial((ctx) => collect(m.data, c, key, ctx));
      }
      case "connect":
        return this.connect(m.data, m.save);
      case "test": {
        const c = this.db.conn(m.id);
        if (!c.active) throw new Problem("请重新绑定凭据");
        const key = await this.host.unlock(c);
        const who = await this.trial((ctx) =>
          new Reader(c, key, ctx).account(true),
        );
        if (who.uid !== c.uid || who.user !== c.user)
          throw new Problem("登录身份已变化，请重新验证");
        if (this.db.conn(m.id).cipher !== c.cipher)
          throw new Problem("连接已变化，请重试");
        this.db.putConn({ ...c, tested: this.now() });
        this.host.refresh();
        return who.user;
      }
      case "remove":
        return this.remove(m.id);
      case "read":
        this.db.mark(m.value, m.id);
        this.host.refresh();
        return;
      case "export":
        return this.export();
      case "import":
        return this.import(m.data, m.commit);
      case "retryNotice": {
        const run = this.db.run(m.id);
        if (run.delivery !== "投递失败") throw new Problem("通知无需重试");
        const pending: Run = { ...run, delivery: "待投递" };
        this.db.putRun(pending);
        this.deliver(pending);
        this.host.refresh();
        return;
      }
      case "open": {
        const row = m.change
          ? this.db.change(m.id)
          : this.db.list(m.id)?.find((i) => i.key === m.key);
        if (!row) throw new Problem("找不到该单据");
        const t = this.db.task("task" in row ? String(row.task) : m.id);
        const c = this.db.conn(t.conn);
        if (!c.active || row.s !== c.s) throw new Problem("原连接已改变");
        this.host.open(original(c.host, row.url));
        return;
      }
      default:
        throw new Problem("不支持的操作");
    }
  }
  /** 退出中断未提交的执行并停止所有定时器。 */
  close() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    for (const c of this.trials) c.abort();
    for (const w of [...this.queue, ...this.running.values()]) {
      w.controller.abort();
      this.interrupt(w.run);
    }
    this.db.close();
  }
}
