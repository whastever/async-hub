import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  jenkins,
  Problem,
  detectEnvironment,
  mappingKey,
  watching,
  message,
  type BuildRequest,
  type BuildRun,
  type BuildTarget,
  type BuildInputs,
} from "@orbit/protocol";
import type { Host } from "../engine";
import type { Store } from "../store";
import { buildEvidence, deliveryEdition, receiptId } from "../workspace/delivery-edition";
import { fingerprint } from "../agent/agent-access";
import { Reader } from "../connections/reader";
import {
  jobPath,
  loadDetails,
  loadJobs,
  history,
  progress,
  readBuild,
  submittedInputs,
  submitOnce,
  validateValues,
} from "./jenkins";

/** 独立管理手动构建。查询任务、定时器和恢复路径都没有提交权限。 */
export class Builds {
  private stop = new AbortController();
  private polling = new Set<string>();
  private sending = new Map<string,string>();
  /** 键中含有服务信息，只投影构建执行编号。远端排队不表示本机一直在请求。 */
  work():import("@orbit/protocol").EngineTask[]{
    return [...Array.from(this.sending.values(),id=>({kind:"构建" as const,id,stage:"准备或提交中"})),
      ...Array.from(this.polling,id=>({kind:"构建" as const,id,stage:"正在查回执"}))];
  }
  /** 由引擎共享存储和受保护的凭据服务。 */
  constructor(
    private db: Store,
    private host: Host,
    private now: () => number,
    private onResult?: (
      prior: BuildRun,
      next: BuildRun,
      merged: boolean,
    ) => void,
  ) {}
  /** 异步请求前后检查认证，禁止在移除、换账号后继续使用旧身份。 */
  private async session(target: Pick<BuildTarget, "authId" | "user">) {
    const a = this.db.auth(target.authId);
    if (a.s !== jenkins || a.user !== target.user)
      throw new Problem("Jenkins 账号已变化，请重新选择");
    /** 网络等待后再次确认账号和应用生命周期。 */
    const check = () => {
      if (this.stop.signal.aborted) throw new Problem("正在退出");
      if (this.db.auth(a.id).cipher !== a.cipher)
        throw new Problem("Jenkins 认证已更新，请重试");
    };
    const token = await this.host.unlock(a);
    check();
    const reader = new Reader(a, token, {
      signal: this.stop.signal,
      way: "手动",
      run: "jenkins",
      progress: () => {},
      deadline: () => false,
    });
    await reader.account(false);
    check();
    return { reader, token, check, host: a.host };
  }
  /** 场景跨实例共享分组名，同组显示名唯一。 */
  async handle(m: BuildRequest, confirmation?: string | string[]) {
    switch (m.op) {
      case "ciRunInputs":
        return this.runInfo(m.id, true);
      case "ciRunFeedback":
        await this.runInfo(m.id, false);
        return;
      case "ciStopTracking": {
        const r = this.db.build(m.id);
        if (!r?.warning || !watching(r))
          throw new Problem("跟踪状态已变化，请刷新后核对");
        this.db.putBuild({
          ...r,
          status: "停止跟踪",
          warning: "仅停止本地跟踪，请到 Jenkins 核对实际状态",
        });
        this.host.refresh();
        return;
      }
      case "ciRemove":
        this.db.deletePreset(m.id);
        this.host.refresh();
        return;
      case "ciRename": {
        const all = this.db.buildPresets();
        if (all.some((p) => p.group === m.name))
          throw new Problem("分组已存在");
        this.db.tx(() => {
          for (const p of all)
            if (p.group === m.group) this.db.putPreset({ ...p, group: m.name });
        });
        this.host.refresh();
        return;
      }
      case "ciFavorite":
      case "ciOpen": {
        const a = this.db.auth(m.authId);
        if (a.s !== jenkins || a.user !== m.user)
          throw new Problem("服务已变化");
        if (m.op === "ciFavorite") {
          this.db.setBuildFavorite(m, m.value);
          this.host.refresh();
          return;
        }
        this.host.open(
          a.host + jobPath(m.job) + "/" + (m.number ? m.number + "/" : ""),
        );
        return;
      }
      case "ciMapping": {
        const a = this.db.auth(m.data.authId);
        if (a.s !== jenkins || a.user !== m.data.user)
          throw new Problem("账号已变化");
        const key = mappingKey(m.data);
        if (m.remove) this.db.dropRecord("ciMapping", key);
        else {
          const keys = m.data.params.map((p) =>
            JSON.stringify([p.name, p.value]),
          );
          if (new Set(keys).size !== keys.length)
            throw new Problem("同一参数值只允许一个环境");
          this.db.putRecord("ciMapping", key, m.data);
        }
        this.host.refresh();
        return;
      }
      case "ciSave": {
        const { reader, check } = await this.session(m.data);
        validateValues(await loadDetails(reader, m.data.job), m.data.values);
        check();
        const all = this.db.buildPresets();
        if (
          m.id &&
          !all.some(
            (p) =>
              p.id === m.id &&
              p.authId === m.data.authId &&
              p.user === m.data.user &&
              jobPath(p.job) === jobPath(m.data.job),
          )
        )
          throw new Problem("原预设已变化，请另存");
        if (
          all.some(
            (p) =>
              p.id !== m.id &&
              p.group === m.data.group &&
              p.name === m.data.name,
          )
        )
          throw new Problem("同一分组内预设名称不能重复");
        const saved = { ...m.data, id: m.id ?? randomUUID() };
        this.db.putPreset(saved);
        this.host.refresh();
        return saved;
      }
      case "ciSubmit":
        if (confirmation === "preview") return this.confirmation(m);
        if (confirmation !== undefined && confirmation !== this.confirmation(m).stamp)
          throw new Problem("构建确认期间账号、环境或参数已变化，请重新核对");
        return this.submit(m);
      default: {
        const { reader, check } = await this.session(m);
        const data =
          m.op === "ciCatalog"
            ? await loadJobs(reader, m.folder)
            : m.op === "ciHistory"
              ? await history(reader, m.job)
              : await loadDetails(reader, m.job);
        check();
        return data;
      }
    }
  }
  /** 本机快照优先。旧记录只能按原账号和构建编号补查，不从当前预设反推。 */
  private async runInfo(
    id: string,
    inputs: boolean,
  ): Promise<BuildInputs | null> {
    const run = this.db.build(id);
    if (!run) throw new Problem("构建记录不存在");
    if (inputs) {
      const cipher = this.db.buildInputCipher(id);
      if (cipher) {
        try {
          if (!this.host.buildVault) throw new Error();
          const raw = await this.host.buildVault("unlock", id, cipher);
          return {
            source: "本机提交",
            values: z.record(z.string(), z.string()).parse(JSON.parse(raw)),
          };
        } catch {
          throw new Problem("无法解密本机提交参数，请检查系统凭据服务");
        }
      }
    }
    if (!run.number) return null;
    const { reader, check } = await this.session(run);
    const data = await readBuild(reader, run, inputs);
    check();
    // 旧记录的同编号补查可补齐版本。状态冲突时不使用返回的提交，也不改变原跟踪结论。
    const revision = run.status===data.status ? data.revision : {binding:data.revision.binding,reason:"结果不符" as const};
    const current = this.db.build(id);
    if (
      current &&
      !watching(current) &&
      current.number === run.number &&
      current.queue===run.queue && current.status===run.status &&
      (!isDeepStrictEqual(current.feedback,data.feedback)||!isDeepStrictEqual(current.revision,revision))
    ) {
      this.db.putBuild({ ...current, feedback: data.feedback, revision });
      this.host.refresh();
    }
    return data.values ? { source: "Jenkins 回填", values: data.values } : null;
  }
  /** 只从本机记录生成系统确认，未取得绑定本次请求的确认前不解密或联网。 */
  private confirmation(m: Extract<BuildRequest, {op:"ciSubmit"}>) {
    const a = this.db.auth(m.authId);
    if (a.s !== jenkins || a.user !== m.user) throw new Problem("请重新选择 Jenkins 服务");
    const mapping = this.db.record<import("@orbit/protocol").EnvironmentMapping>("ciMapping", mappingKey(m));
    const environment = detectEnvironment(m.job, m.values, mapping);
    if (environment.prod && !m.production) throw new Problem("请先确认生产环境");
    const context: string[] = [];
    if (m.delivery) {
      receiptId(this.db, m);
      const link = m.delivery;
      const tree = deliveryEdition(this.db, link.space)?.trees.find((t) => t.id === link.repo);
      if (!tree) throw new Problem("交付版本已变化，请重新预检");
      context.push("清单 v" + link.version + " · " + tree.name + " · " + tree.head);
    }
    const detail = [
      a.name + " · " + a.user,
      environment.name + " · " + environment.reason,
      a.host,
      m.job.join(" / "),
      ...context,
      ...Object.entries(m.values).map(([k, v]) => k + " = " + v),
    ].join("\n");
    // 摘要仅经受信任的主进程转交。相同显示名下更换凭据或环境映射也须重新核对。
    return { prod: environment.prod, detail, stamp: fingerprint([m, detail, a.uid, a.cipher, mapping]) };
  }
  /** 按实例和任务防重，先落本地提交标记，避免中途重启造成重复执行。 */
  private async submit(m: Extract<BuildRequest, { op: "ciSubmit" }>) {
    receiptId(this.db, m);
    const key = m.authId + jobPath(m.job);
    const environment = detectEnvironment(
      m.job,
      m.values,
      this.db.record("ciMapping", mappingKey(m)),
    );
    if (environment.prod && !m.production)
      throw new Problem("生产环境需要再次确认");
    if (
      this.sending.has(key) ||
      this.db.build(m.id) ||
      this.db.builds(true).some((r) => r.authId + jobPath(r.job) === key)
    )
      throw new Problem("该构建已提交，请先查看构建历史");
    if (
      m.presetId &&
      this.db.buildPresets().find((p) => p.id === m.presetId)?.needsSetup
    )
      throw new Problem("换机预设请先编辑并保存参数");
    this.sending.set(key,m.id);
    try {
      const { reader, check, host, token } = await this.session(m);
      const spec = await loadDetails(reader, m.job);
      validateValues(spec, m.values);
      check();
      if (!this.host.buildVault)
        throw new Problem("无法保护提交参数，尚未提交构建");
      const cipher = await this.host
        .buildVault("seal", m.id, JSON.stringify(submittedInputs(m.values)))
        .catch(() => {
          throw new Problem("无法保护提交参数，尚未提交构建");
        });
      check();
      if (this.db.build(m.id))
        throw new Problem("该构建已提交，请先查看构建历史");
      // 同一 Job 可用于不同需求，临时改参或从目录发起的构建只进入历史。
      const preset =
        m.presetId && this.db.buildPresets().find((p) => p.id === m.presetId);
      if (
        m.presetId &&
        (!preset ||
          preset.needsSetup ||
          preset.authId !== m.authId ||
          preset.user !== m.user ||
          jobPath(preset.job) !== jobPath(m.job))
      )
        throw new Problem("构建预设已变化，请重新选择");
      if (
        detectEnvironment(
          m.job,
          m.values,
          this.db.record("ciMapping", mappingKey(m)),
        ).reason !== environment.reason
      )
        throw new Problem("环境映射已变化，请重新核对");
      const run: BuildRun = {
        environment: environment.name,
        environmentReason: environment.reason,
        id: m.id,
        presetId:
          preset && isDeepStrictEqual(preset.values, m.values)
            ? preset.id
            : undefined,
        authId: m.authId,
        user: m.user,
        job: m.job,
        time: this.now(),
        status: "提交中",
      };
      const id = receiptId(this.db, m);
      this.db.beginBuild(run, cipher, id ? { id, build: buildEvidence(this.db, run) } : undefined);
      const next = await submitOnce(
        host,
        token,
        run,
        spec,
        m.values,
        this.stop.signal,
      );
      if (!this.stop.signal.aborted) {
        this.db.putBuild(next);
        this.host.refresh();
      }
      return next;
    } finally {
      this.sending.delete(key);
    }
  }
  /** 关闭窗口后仍跟踪已提交任务，不受定时查询暂停影响。 */
  tick() {
    for (const r of this.db.builds(true)) {
      if (!watching(r) || this.polling.has(r.id)) continue;
      this.polling.add(r.id);
      void this.update(r).finally(() => this.polling.delete(r.id));
    }
  }
  /** 只轮询已知队列和构建，临时查询失败不视为构建失败。 */
  private async update(r: BuildRun) {
    let next: BuildRun;
    try {
      const { reader, check } = await this.session(r);
      next = await progress(reader, { ...r, warning: undefined });
      check();
    } catch (e) {
      if (this.stop.signal.aborted) return;
      next = { ...r, warning: message(e) };
    }
    // 等待远端期间用户可能已停止本地跟踪，迟到的响应不能重新激活记录。
    if (
      this.stop.signal.aborted ||
      JSON.stringify(r) === JSON.stringify(next) ||
      !watching(this.db.build(r.id))
    )
      return;
    this.db.putBuild(next);
    // 基础通知关闭时，自动化规则仍能独立决定是否提醒，不能误标成已合并。
    const prefs = this.db.settings();
    const notify = !watching(next) && prefs.alerts && prefs.buildAlerts !== false;
    this.onResult?.(r, next, notify);
    this.host.refresh();
    if (notify) this.host.notify("ci:" + r.id, r.job.join(" / ") + " · " + next.status);
  }
  /** 引擎退出时终止网络等待，不撤销已受理的构建。 */
  close() {
    this.stop.abort();
  }
}
