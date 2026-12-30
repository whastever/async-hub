import {fingerprint} from "../agent/agent-access";
import {triggerTarget,publishSuggestion,verifyTrigger} from "../demand/demand-trigger";
import { randomUUID } from "node:crypto";
import {
  mappingKey,
  type RuleInput,
  Problem,
  asInput,
  defaultPolicy,
  redact,
  type Rule,
  type RuleEvent,
  type RuleLog,
  type AutomationRequest,
  type ServiceSpec,
  type Policy,
  type RuleRelay,
  type BuildRun,
  type Connection,
  type Run,
  type Task,
  type Entry,
  type Change,
} from "@orbit/protocol";
import { dailyDraft } from "../brief/brief";
import { forRule, trace, requested, timeline } from "./notice-trail";
import {noticeExecution, originForRule} from "./notice-execution";
import { available } from "./notices";
import { validDirectory, repository } from "../workspace/repositories";
import type { WorkspaceService } from "../workspace/workspace";
import { failureContext } from "../connections/details";
import {
  acceptanceIssue,
  dailyEvent,
  observed,
  simulate,
  unreviewed,
  failedBuild,
  matchesRule,
  relayText,
  ruleQuiet,
} from "./events";
import type { Host } from "../engine";
import type { Store } from "../store";
type Pending = {
  id: string;
  key: string;
  rule: string;
  revision: string;
  event: RuleEvent;
  deferred?: boolean;
};
/** 已调用获准通道但没有收到确定回执，必须与请求前失败分开表示。 */
class RelayUnknown extends Error {}
type Relay = (
  target: RuleRelay,
  text: string,
  signal: AbortSignal,
) => Promise<void>;
/** 规则只消费已有成功快照、构建跟踪和本机时间，异步外发在持久化去重之后进行。 */
export class Rules {
  private stop = false;
  // 只有外发需要本次预览票据；重启、编辑和超时均使其失效。
  private approvals=new Map<string,{rule:string,hash:string,expires:number}>();
  private active = new Map<
    string,
    { id:string; rule: string; controller: AbortController }
  >();
  /** 恢复时对已从队列领取的外部动作不做猜测性重发。 */
  constructor(
    private db: Store,
    private host: Host,
    private workspace: WorkspaceService,
    private relay: Relay,
    private now = Date.now,
  ) {}
  /** 不暴露去重键和外发参数，只列出本机正在处理的批准记录。 */
  activeIds(){return [...this.active.values()].map(x=>x.id)}
  /** 所有在途扩展查询都有独立撤销信号。 */
  close() {
    this.stop = true;
    this.approvals.clear();
    for (const x of this.active.values()) x.controller.abort();
    this.active.clear();
  }
  /** 只返回已启用的配置。 */
  enabled() {
    if (this.db.development) return [];
    return this.db.records<Rule>("rule").filter((x) => x.enabled);
  }
  /** 日志不写原始响应和外发内容，只记录定位、触发理由与已知结果。 */
  private log(
    rule: Rule,
    result: RuleLog["result"],
    why: string,
    e?: RuleEvent,
    id: string = randomUUID(),
    stage?: string,
    failedRun?:Run,
  ) {
    if (this.stop) return;
    const row: RuleLog = {
      id,
      rule: rule.id,
      origin:originForRule(rule,e,this.now(),failedRun),
      name: redact(rule.name),
      time: this.now(),
      result,
      why: redact(why).slice(0, 500),
      where: e?.where,
      event: e?.id,
      stage,
    };
    this.db.putRecord("ruleLog", id, row);
    // 规则日志保留最新状态。时间线另外保存状态变化，不复制通知标题、日志片段或私聊内容。
    const safe =
      result === "已触发" || result === "已合并"
        ? result === "已合并"
          ? "沿用本机既有提醒"
          : "已执行获准的动作"
        : result === "失败"
          ? "动作失败或送达未确认，未自动重试"
          : result === "已失效"
            ? "队列已撤销或授权、范围、最新状态发生变化"
            : why;
    trace(this.db, {...forRule(rule,e,id),run:row.origin?.run,range:row.origin?.range}, row.time, result,
      result==="未确认"?(why.startsWith("已领取")?"已领取，尚未确认动作结果":"结果未确认，须回到原页面核实"):safe);
  }
  /** 旧队列缺业务键或来源时不参与执行与撤销。保留原记录便于排查，不猜测应当发送的事件。 */
  private validQueue() {
    return this.db
      .records<Pending>("ruleQueue")
      .filter(
        (p) =>
          !!p &&
          typeof p.key === "string" &&
          typeof p.id === "string" &&
          typeof p.rule === "string" &&
          typeof p.revision === "string" &&
          typeof p.event?.tag === "string" &&
          typeof p.event?.where?.id === "string" &&
          p.key === JSON.stringify([p.rule, p.event.tag]),
      );
  }
  /** 编辑、暂停或删除规则后，即使恢复同一配置也不能复用上一次授权。 */
  private revokePreviews(rule:string){
    for(const [id,preview] of this.approvals)if(preview.rule===rule)this.approvals.delete(id);
  }
  /** 停用、改范围或暂停时丢弃旧队列并阻断正在核验的动作。 */
  private invalidate(rule: Rule) {
    this.revokePreviews(rule.id);
    for (const x of this.active.values())
      if (x.rule === rule.id) x.controller.abort();
    for (const p of this.validQueue())
      if (p.rule === rule.id) {
        this.db.dropRecord("ruleQueue", p.key);
        this.log(rule, "已失效", "授权或启用状态变化，未发送", p.event, p.id);
      }
  }
  /** 停用画布时撤销后台许可和队列，不能由再次开启画布隐式恢复。 */
  disableDrafts(){
    this.approvals.clear();
    this.db.tx(()=>{
      for(const rule of this.enabled().filter(r=>r.draft)){
        this.invalidate(rule);
        this.db.dropRecord("demandGrant",rule.id);
        this.db.putRecord("rule",rule.id,{...rule,enabled:false,revision:randomUUID()});
      }
    });
  }
  /** 全局暂停期间不积累事件，恢复后使用新的开始时间。 */
  pause() {
    for (const rule of this.enabled()) {
      this.invalidate(rule);
      this.db.putRecord("rule", rule.id, {
        ...rule,
        since: this.now(),
        revision: randomUUID(),
      });
    }
  }
  /** 固定涉及远端动作的账号、查询版本和工作区成员。范围变化须显式重新启用。 */
  private binding(r: RuleInput, enabling = false) {
    let account = "",
      range = 0;
    if (r.task) {
      const t = this.db.task(r.task);
      range = t.range;
      const conn = this.db.conn(t.conn);
      if (enabling) {
        if (!conn.active || conn.s !== t.s)
          throw new Problem("请先绑定监控任务使用的服务认证，再启用规则");
        if (r.kind === "验收提醒" && r.space) {
          const issue = acceptanceIssue(t, conn, this.workspace.space(r.space));
          if (issue) throw new Problem(issue);
        }
      }
      account = conn.authId;
    }
    if (r.job) {
      const target = [
        ...this.db.buildPresets(),
        ...this.db.buildFavorites(),
        ...this.db.builds(),
      ].find((x) => mappingKey(x) === r.job);
      if (!target) throw new Problem("请选择当前有效的 Job");
      account = target.authId;
    }
    const auth = account ? this.db.auth(account) : undefined,
      x = r.space ? this.workspace.space(r.space) : undefined;
    return JSON.stringify([
      account,
      auth?.host,
      auth?.uid,
      range,
      x?.number,
      x?.product,
      x?.authId,
      ...(r.relay || r.logs ? [x?.members, x?.presets, x?.runs] : []),
    ]);
  }
  /** 绑定许可到精确模板内容及来源，不以同名规则替换已确认的接收方。 */
  private grant(rule:RuleInput){
    return fingerprint([rule,triggerTarget(this.db,rule).stamp,this.binding(rule)]);
  }
  /** 仅允许明确启用后的新事件，任务重新绑定前的授权不可自动扩展。 */
  private take(rule: Rule, event: RuleEvent) {
    if (rule.kind !== event.kind) return;
    const route = forRule(rule, event);
    if (
      !matchesRule(this.db, rule, event) ||
      event.time < rule.since ||
      this.db.settings().pause
    ) {
      if (event.kind !== "日报草稿")
        trace(
          this.db,
          route,
          this.now(),
          "未命中",
          this.db.settings().pause
            ? "全局调度暂停"
            : event.time < rule.since
              ? "早于当前规则启用时间"
              : "任务、需求、Job 范围或审核时长不符",
        );
      return;
    }
    if (
      event.kind === "审核超时" &&
      event.since &&
      event.since + rule.hours * 3600000 < rule.since
    ) {
      trace(
        this.db,
        route,
        this.now(),
        "未命中",
        "审核期限早于当前规则启用时间",
      );
      return;
    }
    const key = JSON.stringify([rule.id, event.tag]);
    if (event.skip) {
      if (event.status === "重新激活") {
        for (const row of this.db.recentRecords<RuleLog>("ruleLog", 500))
          if (
            row.rule === rule.id &&
            row.where?.id === event.space &&
            ["已触发", "待提醒"].includes(row.result)
          ) {
            const why="缺陷重新激活，撤销验收提示";
            this.db.putRecord("ruleLog", row.id, { ...row, result: "已失效", why });
            if (row.origin)
              trace(this.db,{channel:"规则",rule:row.rule,revision:row.origin.revision,
                event:row.event,run:row.origin.run,range:row.origin.range,execution:row.id},this.now(),"已失效",why);
          }
        for (const p of this.validQueue())
          if (p.rule === rule.id) this.db.dropRecord("ruleQueue", p.key);
      }
      this.log(rule, "已跳过", event.skip, event);
      return;
    }
    const seen=this.db.record<number|{execution:string;revision:string}>("ruleSeen",key);
    const queued=this.db.record<Pending>("ruleQueue",key);
    if (seen || queued) {
      // 数字表示旧版仅保存时间的已领取记录。旧数据不按时间或同名规则猜测运行。
      const prior=typeof seen==="object"?seen:undefined;
      if(queued?.revision===rule.revision)route.execution=queued.id;
      else if(prior?.revision===rule.revision)route.execution=prior.execution;
      if (event.kind !== "日报草稿")
        trace(
          this.db,
          route,
          this.now(),
          "已合并",
          "同一业务事件已在排队或已领取，未重复请求",
        );
      return;
    }
    const item: Pending = {
      id: randomUUID(),
      rule: rule.id,
      revision: rule.revision,
      key,
      event,
    };
    this.db.putRecord("ruleQueue", key, item);
    this.log(rule, "待提醒", "等待检查授权与免打扰时段", event, item.id);
  }
  /** 与检查事务一起记录最小事件，不在事务内做网络操作。 */
  observe(
    task: Task,
    conn: Connection,
    run: Run,
    previous: Entry[] | undefined,
    rows: Entry[],
    covered?: Set<string>,
    changes?: Change[],
  ) {
    const rules = this.enabled();
    const events = observed(
      this.db,
      task,
      conn,
      run,
      previous,
      rows,
      rules,
      covered,
      changes,
    );
    if (!previous)
      for (const rule of rules)
        if (rule.task === task.id)
          trace(
            this.db,
            { ...forRule(rule), run: run.id, range: run.range },
            this.now(),
            "未采集",
            "首次完整同步只建立基准，未生成历史变化",
          );
    for (const e of events) {
      this.db.putRecord("sample", e.id, e);
      for (const r of rules) this.take(r, e);
    }
  }
  /** 失败的检查不产生成功类通知，并说明为何无法核对。 */
  unavailable(task: Task,run?:Run) {
    for (const r of this.enabled())
      if (r.task === task.id)
        this.log(r, "已跳过", "数据源检查失败，未使用旧结果触发",undefined,undefined,undefined,run);
  }
  /** 从唯一的构建状态写入点接收终态。 */
  build(old: BuildRun, next: BuildRun, merged: boolean) {
    const event = failedBuild(old, next, this.now(), merged);
    if (!event) return;
    this.db.putRecord("sample", event.id, event);
    for (const r of this.enabled()) this.take(r, event);
  }
  /** 工作时段内再次对照最新需求和权限，拒绝陈旧、范围已变与撤回的提醒。 */
  private valid(rule: Rule, e: RuleEvent) {
    if (!matchesRule(this.db, rule, e)) return false;
    if (
      (rule.relay || rule.logs || rule.task || rule.space) &&
      this.binding(rule) !== this.db.record<string>("ruleScope", rule.id)
    )
      return false;
    if (e.task) {
      const t = this.db.tasks().find((x) => x.id === e.task);
      if (
        !t ||
        t.arch ||
        t.range !== e.range ||
        t.error ||
        this.db.conn(t.conn).authId !== e.authId
      )
        return false;
      if (e.where.kind === "原单") {
        const x = this.db.checklist().find((x) => x.identity === e.where.id);
        if (
          !x ||
          x.follow?.status === "已跟进" ||
          x.follow?.status === "等待他人" ||
          (x.follow?.until ?? 0) > this.now()
        )
          return false;
        if (e.kind === "P1 指派")
          return x.priority === "P1" && x.assigned && x.status === "激活";
        return (
          x.reviewRequested &&
          !x.draft &&
          (e.kind !== "审核超时" ||
            (x.reviewSince === e.since && x.sha === e.version))
        );
      }
      if (e.kind === "验收提醒") {
        const rows = this.db.list(t.id);
        const space = this.workspace.space(e.space!);
        const scoped = rows?.filter(
          (x) => x.productId === space.product && x.story === space.number,
        );
        return (
          !!scoped?.length &&
          scoped.every((x) => ["已解决", "已关闭"].includes(x.status))
        );
      }
    }
    if (e.kind === "构建失败")
      return this.db.build(e.where.id)?.status === "失败";
    return true;
  }
  /** 只在完整的当前清单仍含本人关系时，按需核实审核状态。 */
  private async pending(e: RuleEvent, signal: AbortSignal) {
    const x = this.db.checklist().find((x) => x.identity === e.where.id);
    if (!x || !e.authId) return false;
    try {
      return await this.workspace.read(
        e.authId,
        0,
        (reader, a) => unreviewed(reader, x.key, a.uid, e.version),
        signal,
      );
    } catch {
      return false;
    }
  }
  /** 本机建议与普通提醒共用外发回执。中断后只留下已领取和已请求的证据，不重发。 */
  private async relayOnce(rule:Rule,p:Pending,signal:AbortSignal){
    const target=rule.relay!;
    const body=relayText(target,p.event);
    const route={...forRule(rule,p.event,p.id),channel:"私聊" as const};
    trace(this.db,route,this.now(),"已请求","已提交到授权通道，未确认接收");
    try{
      await this.relay(target,body,signal);
      signal.throwIfAborted();
      trace(this.db,route,this.now(),"服务已确认","未确认本人已读");
    }catch{
      if(!this.stop)trace(this.db,route,this.now(),"结果未知","外发未获确认，未自动重发");
      throw new RelayUnknown("私聊结果未确认");
    }
  }
  /** 先记下不可重发的领取状态，再调用通知和可选的独立私聊。 */
  private async deliver(rule: Rule, p: Pending, controller: AbortController) {
    const e = p.event,
      signal = controller.signal;
    const verify = () => {
      signal.throwIfAborted();
      if (
        this.stop ||
        this.db.settings().pause ||
        this.db.record<Rule>("rule", rule.id)?.revision !== p.revision ||
        !this.valid(rule, e)
      )
        throw new Problem("范围或最新状态变化，授权已失效");
    };
    try {
      verify();
      if (e.kind === "审核超时") {
        const ok = await this.pending(e, signal);
        verify();
        if (!ok) {
          this.log(
            rule,
            "已跳过",
            "本人未审状态不可确认或已经处理，不催办",
            e,
            p.id,
          );
          this.db.dropRecord("ruleSeen", p.key);
          return;
        }
        e.status = "确认未审核";
        this.db.putRecord("sample", e.id, e);
      }
      if(rule.draft){
        this.db.tx(()=>{
          const grant=this.db.record<{hash:string,count:number}>("demandGrant",rule.id);
          if(!grant||grant.hash!==this.grant(asInput(rule))||grant.count>=rule.draft!.limit)throw new Problem("许可失效或额度已用完");
          verifyTrigger(rule,e,this.now());
          this.db.putRecord("demandGrant",rule.id,{...grant,count:grant.count+1});
          publishSuggestion(this.db,rule,e,p.key,p.id,this.now());
          this.log(rule,rule.relay?"未确认":"已触发",rule.relay?"本机建议已建立，私聊结果未确认":"已生成本机建议，待本人复核",e,p.id);
        });
        if(rule.relay){
          verify();
          await this.relayOnce(rule,p,signal);
          this.log(rule,"已触发","已投递建议并发送指定字段，待本人复核",e,p.id);
        }
        return;
      }
      let stage = "";
      if (e.kind === "日报草稿") {
        const draft = await dailyDraft(this.db, e.time, rule.id, rule.space);
        e.where = { kind: "草稿", id: draft.id };
        verify();
      }
      if (e.kind === "构建失败" && rule.logs && e.authId) {
        const run = this.db.build(e.where.id);
        stage = "日志或阶段不可读取，请查看原页面";
        if (run)
          try {
            stage = await this.workspace.read(
              e.authId,
              3,
              async (reader, a) => {
                if (a.user !== run.user) throw new Problem("账号已变化");
                const info = await failureContext(reader, run);
                const match = info.lines.find((x) =>
                  /error|failed|fatal|exception|失败|错误|ERR!|异常/i.test(x),
                );
                const category = match
                  ? (/dependenc|npm|pnpm|yarn/i.test(match)
                      ? "依赖错误"
                      : /type|compile/i.test(match)
                        ? "编译错误"
                        : "匹配关键错误") +
                    " · 行 " +
                    match.split(" ")[0]
                  : "未定位错误行";
                return [
                  info.stages.filter((x) => /fail|abort/i.test(x)).join("、") ||
                    "失败阶段未知",
                  category,
                ]
                  .join(" · ")
                  .slice(0, 250);
              },
              signal,
            );
          } catch {
            /* 用户仍可从本机历史跳到 Jenkins 原页面。 */
          }
        verify();
      }
      const title = [e.project, e.code, e.who, e.status]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 240);
      const notify =
        rule.notify &&
        this.db.settings().alerts &&
        (!e.task || this.db.task(e.task).notify);
      const merged = e.merged || !!this.db.record("ruleNotice", e.tag);
      const route = forRule(rule, e,p.id);
      if (notify && !merged) {
        this.db.tx(() => {
          this.db.putRecord("ruleNotice", e.tag, true);
          requested(
            this.db,
            "desk:rule:" + p.id,
            [{ ...route, channel: "规则通知" }],
            this.now(),
          );
        });
        this.host.notify("desk:rule:" + p.id, redact(title));
      } else if (!notify)
        trace(
          this.db,
          route,
          this.now(),
          "静音",
          !rule.notify ? "规则未选择本机通知" : "全局或来源通知已关闭",
        );
      if (rule.relay) {
        verify();
        await this.relayOnce(rule,p,signal);
      }
      this.log(
        rule,
        notify && merged ? "已合并" : "已触发",
        title +
          " · " +
          (notify ? (merged ? "沿用已有提醒" : "已请求本机提醒") : "仅记录") +
          (rule.relay ? " · 已发送到所选私聊" : ""),
        e,
        p.id,
        stage,
      );
    } catch (err) {
      if(rule.draft&&!this.stop){
        const why=err instanceof Problem?err.message:"送达未确认，不自动重发";
        this.db.putRecord("demandPending",p.key,{rule:rule.id,revision:rule.revision,id:p.id,time:this.now(),why:redact(why)});
        this.log(rule,"未确认","待处理 · "+why,e,p.id);
        return;
      }
      if (!this.stop)
        this.log(
          rule,
          signal.aborted||err instanceof RelayUnknown
            ? "未确认"
            : err instanceof Problem
              ? "已失效"
              : "失败",
          signal.aborted
            ? "已撤销，在途请求结果未确认，不重发"
            : err instanceof Problem
              ? err.message
              : "动作失败或送达未确认，不自动重试",
          e,
          p.id,
        );
    } finally {
      this.active.delete(p.key);
      if (!this.stop) this.host.refresh();
    }
  }
  /** 合并已有调度节拍，重启后只处理未领取且仍有授权的动作。 */
  tick() {
    if (this.stop || this.db.settings().pause) return;
    const rules = this.enabled();
    if (!rules.length) return;
    const now = this.now(),
      policy = this.db.record<Policy>("settings", "policy") ?? defaultPolicy;
    for (const r of rules) {
      const e = dailyEvent(r, now);
      if (e) this.take(r, e);
    }
    for (const p of this.validQueue().reverse()) {
      if (this.active.size >= 3) break;
      const rule = rules.find(
        (r) => r.id === p.rule && r.revision === p.revision,
      );
      if (!rule) {
        this.db.dropRecord("ruleQueue", p.key);
        continue;
      }
      if (
        p.event.kind !== "日报草稿" &&
        (!available(policy, now) || ruleQuiet(rule, now))
      ) {
        if (!p.deferred) {
          this.db.putRecord("ruleQueue", p.key, { ...p, deferred: true });
          trace(
            this.db,
            forRule(rule, p.event,p.id),
            now,
            "免打扰",
            ruleQuiet(rule, now)
              ? "等待离开规则免打扰时段"
              : "等待全局可提醒时段",
          );
        }
        continue;
      }
      const controller = new AbortController();
      this.db.tx(() => {
        this.db.dropRecord("ruleQueue", p.key);
        this.db.putRecord("ruleSeen", p.key, {time:now,execution:p.id,revision:p.revision});
        this.log(rule, "未确认", "已领取，若中断请核对实际结果", p.event, p.id);
      });
      this.active.set(p.key, { id:p.id,rule: rule.id, controller });
      void this.deliver(rule, p, controller);
    }
  }
  /** 仅注册脚本引用，执行命令与本机快捷键保留在主进程。 */
  async handle(m: AutomationRequest) {
    switch (m.op) {
      case "noticeExecution":
        return noticeExecution(this.db,m,this.now(),new Set(this.activeIds()));
      case "noticeTrail":
        return timeline(this.db, m);
      case "ruleIndex":
        return {
          rules: this.db.records<Rule>("rule"),
          logs: this.db.recentRecords<RuleLog>("ruleLog", 300),
          services: this.db.records<ServiceSpec>("service"),
        };
      case "rulePreview":
        if(m.data.draft){
          const target=triggerTarget(this.db,m.data);
          for(const [id,ticket] of this.approvals)if(ticket.expires<=this.now())this.approvals.delete(id);
          const approval=m.data.relay?randomUUID():undefined;
          if(approval)this.approvals.set(approval,{rule:m.data.id,hash:this.grant(m.data),expires:this.now()+300000});
          return simulate(this.db,m.data,m.from,m.to).map(x=>({...x,approval,why:target.label+" · 模拟，不创建或派发"+(x.hit?"":" · "+x.why)}));
        }
        return simulate(this.db, m.data, m.from, m.to);
      case "ruleSave":
      case "ruleDisable":
      case "ruleRemove": {
        const id = m.op === "ruleSave" ? m.data.id : m.id;
        const current = this.db.record<Rule>("rule", id);
        const next = m.op === "ruleSave" ? m.data : current && asInput(current);
        if (!next) throw new Problem("规则不存在");
        if (m.op === "ruleSave") {
          if (next.space) this.workspace.space(next.space);
          if (next.task) this.db.task(next.task);
        }
        const grant=m.op==="ruleSave"&&m.enabled&&next.draft?this.grant(next):undefined;
        if(grant&&m.op==="ruleSave"&&next.relay){
          const card=this.approvals.get(m.approval??"");
          if(!card||card.expires<=this.now()||card.hash!==grant||!next.draft?.until||next.draft.until<=this.now())throw new Problem("请重新预览接收方、字段、期限和额度");
          this.approvals.delete(m.approval!);
        }
        const scope =
          m.op === "ruleSave" && m.enabled
            ? this.binding(next, true)
            : undefined;
        this.db.tx(() => {
          this.db.dropRecord("demandGrant",id);
          if(grant)this.db.putRecord("demandGrant",id,{hash:grant,count:0});
          if (scope) this.db.putRecord("ruleScope", next.id, scope);
          if (current) this.invalidate(current);
          else this.revokePreviews(id);
          if (m.op === "ruleRemove") {
            this.db.dropRecord("rule", id);
            this.db.dropRecord("ruleScope", id);
          } else
            this.db.putRecord("rule", id, {
              ...next,
              enabled: m.op === "ruleSave" && m.enabled,
              since: this.now(),
              revision: randomUUID(),
            });
        });
        break;
      }
      case "shortcutGet":
        return {
          key: this.db.record<string>("settings", "shortcut") ?? "关闭",
        };
      case "shortcutSave":
        this.db.putRecord("settings", "shortcut", m.key);
        break;
      case "serviceInfo": {
        const data = this.db.record<ServiceSpec>("service", m.id);
        if (!data) throw new Problem("服务配置已移除");
        return {
          data,
          path: await validDirectory(repository(this.db, data.repo).path),
        };
      }
      case "serviceSave":
        repository(this.db, m.data.repo);
        this.db.putRecord("service", m.data.id, m.data);
        break;
      case "serviceRemove":
        this.db.dropRecord("service", m.id);
        break;
      default:
        throw new Problem("请在桌面端操作");
    }
    this.host.refresh();
  }
}
