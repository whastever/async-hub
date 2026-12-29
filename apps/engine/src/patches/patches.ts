import { running } from "../development/project-development";
import { contains } from "../development/project-snapshot";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import {
  Problem,
  redact,
  type DevelopmentRequest,
  type PatchLog,type PatchBranch,
  type PatchPreview,
  type PatchBase,
  developmentLink,
  type DevelopmentLink,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import {
  accessFile,
  snapshot,
  validateText,
  publish,
  distinct,
  type Snapshot,
  type Publisher,
} from "./patch-files";
import { repository } from "../workspace/repositories";
import type { Store } from "../store";

type Base = Snapshot & {
  repo: string;
  expires: number;
  source?: DevelopmentLink;
};
type Proposal = {
  base: Base;
  view: PatchPreview;
  changes: Map<string, string>;
};
/** 用完整文件单一 hunk 生成可导出的 unified diff，明确标记末行换行差异。 */
function delta(path: string, before: string, after: string) {
  /** Git 行数按实际行统计，空文件的起始偏移为零。 */
  function lines(s: string, prefix: string) {
    const rows = s ? s.replace(/\n$/, "").split("\n") : [];
    return {
      range: (rows.length ? 1 : 0) + "," + rows.length,
      body:
        rows.map((x) => prefix + x + "\n").join("") +
        (s && !s.endsWith("\n") ? "\\ No newline at end of file\n" : ""),
    };
  }
  const a = lines(before, "-"),
    b = lines(after, "+");
  return (
    "--- a/" +
    path +
    "\t\n+++ b/" +
    path +
    "\t\n@@ -" +
    a.range +
    " +" +
    b.range +
    " @@\n" +
    a.body +
    b.body
  );
}
/** 补丁正文仅驻留在引擎，历史保存选择集和前后指纹。 */
export class Patches {
  private bases = new Map<string, Base>();
  private proposals = new Map<string, Proposal>();
  private writing = false;
  /** 缺失原生写入器时只允许 L1。 */
  constructor(
    private db: Store,
    private now: () => number,
    private apply?: Publisher,
    private resolveLink?: (
      prior: DevelopmentLink,
    ) => DevelopmentLink | undefined,
    private branches?:()=>Array<PatchBranch&{link:DevelopmentLink,automatic:boolean}>,
  ) {}
  /** 正文和一次性授权不跨引擎会话。 */
  close() {
    this.bases.clear();
    this.proposals.clear();
  }
  /** 同时限制未使用的预览数量和留存时间。 */
  private prune() {
    for (const [k, v] of this.bases)
      if (v.expires <= this.now() || this.bases.size > 8) this.bases.delete(k);
    for (const [k, v] of this.proposals)
      if (v.view.expires <= this.now() || this.proposals.size > 8)
        this.proposals.delete(k);
  }
  /** 由接入方查询原任务当前有效成果。独立补丁没有画布身份，不接受页面伪造关联。 */
  private linked(link: DevelopmentLink) {
    if (!link.node) return true;
    if(link.parts){
      const rows=this.branches?.()??[];
      return link.parts.every(p=>rows.some(r=>r.child===p.child&&r.revision===p.revision&&r.canvas===link.node!.canvas&&r.link.attempt===link.attempt&&r.link.revision===link.revision&&fingerprint(r.link.node)===fingerprint(link.node)));
    }
    const current = this.resolveLink?.(structuredClone(link));
    return (
      !!current &&
      fingerprint(developmentLink.parse(current)) === fingerprint(link)
    );
  }
  /** 成果卡片只投影引用和逐项结论，正文、真实目录与人工说明留在本机详情。 */
  card(id: string) {
    const item = this.db.record<PatchLog>("patchLog", id);
    if (!item) throw new Problem("成果记录不存在");
    const log = this.reconcile(item);
    return {
      link: log.link,
      target: log.target,
      baseline: log.git,
      decision: log.decision,
      items: log.files.map((f) => ({ ref: f.after, state: f.state })),
      reference: id,
      automatic: "未执行",
    };
  }
  /** 只暴露显示内容，不把文件系统身份交给页面。 */
  async freeze(
    repo: string,
    paths: string[],
    origin?: DevelopmentLink,
  ): Promise<PatchBase> {
    const source = origin && developmentLink.parse(origin);
    if (source && (!source.node || !this.linked(source)))
      throw new Problem("成果修订已变化");
    const data = await snapshot(repository(this.db, repo).path, paths);
    const base = randomUUID(),
      expires = this.now() + 300000;
    this.bases.set(base, { ...data, repo, expires, source });
    this.prune();
    return {
      base,
      repo,
      expires,
      head: data.head,
      files: data.files.map(({ parent: _, object: __, ...v }) => v),
    };
  }
  /** 每次改选都销毁同一草稿的上次许可，未修改的已选文件仍作为版本依赖。 */
  private preview(m: Extract<DevelopmentRequest, { op: "patchPreview" }>) {
    const base = this.bases.get(m.base);
    if (!base) throw new Problem("基线已过期，请重新冻结");
    for (const [id, p] of this.proposals)
      if (p.base === base) this.proposals.delete(id);
    distinct(m.changes.map((c) => c.path));
    const changes = new Map<string, string>();
    let diff = "";
    for (const c of m.changes) {
      const file = base.files.find((f) => f.path === c.path);
      if (!file || c.text === file.text)
        throw new Problem("变更未在冻结范围内或没有差异");
      validateText(c.text);
      changes.set(c.path, c.text);
      diff += delta(c.path, file.text, c.text);
    }
    const ticket = randomUUID(),
      repo = repository(this.db, base.repo);
    const row=m.branch&&this.branches?.().find(r=>r.child===m.branch!.child&&r.canvas===m.branch!.canvas&&r.revision===m.branch!.revision);
    if(m.branch&&!row)throw new Problem("子项证据或版本已失效");
    let origin=base.source;
    if(row){
      if(base.source)throw new Problem("组合副本不能转成子项");
      origin={...row.link,parts:[{child:row.child,revision:row.revision,target:fingerprint([base.git,[...changes],row.link]),paths:[...changes.keys()]}]};
      if(row.automatic)m={...m,requireTest:true};
    }
    const link = origin ?? {
      attempt: m.base,
      artifact: ticket,
      revision: 1,
    };
    if (!this.linked(link)) throw new Problem("成果已替代");
    const view: PatchPreview = {
      link,
      ticket,
      project: repo.name + " · " + repo.path,
      head: base.head,
      paths: [...changes.keys()],
      diff,
      requireTest: m.requireTest,
      target: fingerprint([
        link,
        base.git,
        base.files.map((f) => [f.path, f.digest, f.object, f.parent]),
        [...changes],
        m.requireTest,
      ]),
      expires: base.expires,
      canWrite: !!this.apply&&!link.parts,
      ...(row?{branch:true}:{}),
    };
    this.proposals.set(ticket, { base, changes, view });
    this.prune();
    return view;
  }
  /** 仅供受信调度器冻结待测副本。目标、选择和依赖来自同一预览，不从页面接收清单。 */
  testing(ticket: string) {
    this.prune();
    const { base, changes, view } = this.proposal(ticket);
    if (!this.linked(view.link)) throw new Problem("成果已替代");
    const root = repository(this.db, base.repo).path;
    const inputs = base.files.map((f) => {
      const actual = accessFile(root, f.path);
      if (
        actual.parent !== f.parent ||
        actual.object !== f.object ||
        actual.text !== f.text
      )
        throw new Problem("待测输入已变化");
      return { path: f.path, text: changes.get(f.path) ?? f.text };
    });
    return {
      link: view.link,
      project: fingerprint([base.repo, root]),
      baseline: base.git,
      target: view.target,
      selection: [...view.paths],
      inputs,
    };
  }
  /** 应用后按实际落盘字节重建测试关联，不能用旧工作副本或人工说明替代。 */
  async applied(id: string) {
    const { log, current } = await this.check(id);
    if (!current) throw new Problem("补丁尚未完整落盘或依赖已变化");
    const root = repository(this.db, log.repo).path;
    const inputs = log.inputs.map((f) => {
      const actual = accessFile(root, f.path);
      if (actual.parent !== f.parent || fingerprint(actual.text) !== f.digest)
        throw new Problem("落盘版本变化");
      return { path: f.path, text: actual.text };
    });
    return {
      link: log.link,
      project: fingerprint([log.repo, root]),
      baseline: log.git,
      target: log.target,
      selection: log.files.map((f) => f.path),
      inputs,
    };
  }
  /** 一次批准、拒绝或过期均结束该预览。 */
  private proposal(id: string) {
    const p = this.proposals.get(id);
    if (!p) throw new Problem("预览已过期、变更或使用");
    return p;
  }
  /** 先记录意图，逐文件确认，不在重启时重写或猜测成功。 */
  private save(log: PatchLog) {
    this.db.putRecord("patchLog", log.id, log);
  }
  /** 重启与中断仅核实磁盘现状，不回滚用户后续的编辑。 */
  private reconcile(log: PatchLog) {
    if (log.decision !== "应用中" || this.writing) return log;
    for (const row of log.files) {
      try {
        const root = repository(this.db, log.repo).path;
        const file = accessFile(root, row.path);
        const value = fingerprint(file.text);
        if (row.state === "冲突") continue;
        row.state =
          value === row.after && row.state !== "未变"
            ? "已写入"
            : value === row.before
              ? "未变"
              : "冲突";
        if (row.residue) {
          const prefix = join(root, dirname(row.path), row.residue);
          if (existsSync(prefix + ".old") || existsSync(prefix + ".new"))
            row.state = "待核实";
          else delete row.residue;
        }
      } catch {
        row.state = "待核实";
      }
    }
    log.decision = "已中断";
    log.reason ??= "上次操作未完成，已重新核对工作树";
    this.save(log);
    return log;
  }
  /** 准入与自动验证分开。应用许可只覆盖这一组本地普通文件。 */
  private async decide(
    ticket: string,
    approve: boolean,
    confirmation?: string,
  ) {
    const { base, changes, view } = this.proposal(ticket);
    if(approve&&view.link.parts&&(!view.canWrite||view.branch||!view.checked||view.requireTest||!this.linked(view.link)))throw new Problem("仅允许重新验证后的有效父级组合，必需自动测试不可跳过");
    if (approve && (!this.apply || confirmation !== view.target))
      throw new Problem("需要原生确认且当前平台支持安全应用");
    if (this.writing) throw new Problem("另一个补丁正在应用");
    const locked = approve ? repository(this.db, base.repo).path : undefined;
    if (locked && [...running].some(p => contains(p, locked) || contains(locked, p)))
      throw new Problem("当前工作区正在开发或恢复，请稍后重新确认");
    this.proposals.delete(ticket);
    const inputs = base.files.map((f) => ({
      path: f.path,
      parent: f.parent,
      digest: changes.has(f.path) ? fingerprint(changes.get(f.path)) : f.digest,
    }));
    const log: PatchLog = {
      id: ticket,
      link: view.link,
      stamp: this.now(),
      repo: base.repo,
      requireTest: view.requireTest,
      head: base.head,
      git: base.git,
      target: view.target,
      inputs,
      decision: approve ? "应用中" : "已拒绝",
      files: view.paths.map((path) => ({
        path,
        before: base.files.find((f) => f.path === path)!.digest,
        after: inputs.find((f) => f.path === path)!.digest,
        state: "未变",
      })),
    };
    this.save(log);
    if (!locked) return log;
    running.add(locked);
    this.writing = true;
    try {
      const root = locked;
      const current = await snapshot(
        root,
        inputs.map((f) => f.path),
      );
      if (
        !this.linked(view.link) ||
        current.git !== base.git ||
        this.now() >= view.expires ||
        ![...this.bases.values()].includes(base) ||
        repository(this.db, base.repo).path !== root
      )
        throw new Problem("授权或 Git 基线已变化");
      for (const [i, f] of current.files.entries()) {
        const prior = base.files[i];
        if (
          f.object !== prior.object ||
          f.parent !== prior.parent ||
          f.text !== prior.text
        ) {
          const changed = log.files.find((x) => x.path === f.path);
          if (changed) changed.state = "冲突";
          throw new Problem("基线变化");
        }
      }
      for (const row of log.files) {
        const f = base.files.find((f) => f.path === row.path)!;
        row.state = "写入中";
        row.residue = ".orbit-" + randomUUID();
        this.save(log);
        const result = publish(
          root,
          f,
          changes.get(row.path)!,
          row.residue,
          this.apply!,
        );
        if (result !== 1) throw new Problem("应用中断");
        const actual = accessFile(root, f.path);
        if (
          actual.parent !== f.parent ||
          fingerprint(actual.text) !== row.after
        )
          throw new Problem("落盘复核失败");
        delete row.residue;
        row.state = "已写入";
        this.save(log);
      }
      log.decision = "已应用";
      this.save(log);
    } catch (e) {
      log.decision = "应用中";
      log.reason =
        e instanceof Problem
          ? e.message
          : "本地对象不可用或写入中断，请逐项核实";
      // 失败后逐项回读，不尝试以旧内容覆盖现状。
    } finally {
      running.delete(locked);
      this.writing = false;
    }
    return this.reconcile(log);
  }
  /** 人工依据只绑定当前实际版本，不替代自动测试，也不能覆盖未核实的部分写入。 */
  private async check(id: string, note?: string) {
    const item = this.db.record<PatchLog>("patchLog", id);
    if (!item) throw new Problem("补丁记录不存在");
    const log = this.reconcile(item);
    let current = false;
    if (log.decision === "已应用")
      try {
        const state = await snapshot(
          repository(this.db, log.repo).path,
          log.inputs.map((f) => f.path),
        );
        current =
          this.linked(log.link) &&
          state.git === log.git &&
          state.files.every(
            (f, i) =>
              f.digest === log.inputs[i].digest &&
              f.parent === log.inputs[i].parent,
          );
      } catch {
        current = false;
      }
    if (note) {
      if (!current || redact(note) !== note)
        throw new Problem("版本不可复用或依据含敏感信息");
      log.manual = { note, time: this.now(), target: log.target };
      this.save(log);
    }
    return {
      log,
      current,
      verdict: !current
        ? "未应用或版本失效，不能复用"
        : log.requireTest
          ? "必需自动测试未执行，禁止签收"
          : log.manual
            ? "仅有人工依据，自动测试未执行"
            : "未验证",
    };
  }
  /** 逐份复核基线与只读工作副本；父级只认实际选择集，子项检查不沿用。 */
  private async combine(tickets:string[]){
    const proposals=tickets.map(ticket=>this.proposal(ticket));
    const first=proposals[0],repo=first.base.repo,source=first.view.link;
    const parts=proposals.flatMap(x=>x.view.link.parts??[]);
    if(new Set(parts.map(p=>p.child)).size!==tickets.length||proposals.some(x=>!x.view.branch||!x.view.checked||x.base.repo!==repo||x.view.link.attempt!==source.attempt||x.view.link.revision!==source.revision))throw new Problem("请先逐份核对同一父成果的不同子项");
    const changes=proposals.flatMap(x=>[...x.changes].map(([path,text])=>({path,text})));
    distinct(changes.map(c=>c.path));
    const paths=[...new Set(proposals.flatMap(x=>x.base.files.map(f=>f.path)))];
    if(paths.length>24)throw new Problem("组合超出单次文件范围");
    const root=repository(this.db,repo).path;
    for(const x of proposals){
      const now=await snapshot(root,x.base.files.map(f=>f.path));
      if(now.git!==x.base.git)throw new Problem("子项 Git 基线已变化");
    }
    const link={...source,artifact:randomUUID(),parts:proposals.map(x=>({...x.view.link.parts![0],target:x.view.target}))};
    const merged=await this.freeze(repo,paths,link);
    for(const x of proposals){
      if(this.proposal(x.view.ticket)!==x||!this.linked(x.view.link)||x.base.head!==merged.head)throw new Problem("子项版本已变化");
      this.testing(x.view.ticket);
      if(x.base.files.some(f=>merged.files.find(y=>y.path===f.path)?.digest!==f.digest))throw new Problem("组合输入有冲突");
    }
    for(const [key,p] of this.proposals)if(p.view.link.attempt===link.attempt&&!p.view.branch)this.proposals.delete(key);
    const view=this.preview({op:"patchPreview",base:merged.base,changes,requireTest:proposals.some(x=>x.view.requireTest)});
    for(const x of proposals)this.proposals.delete(x.view.ticket);
    return view;
  }
  /** 人工核对只作用于本次选择，不能替代隔离测试或原生确认。 */
  private verify(ticket:string,note:string){
    const {view}=this.proposal(ticket);
    if(!view.link.parts||redact(note)!==note)throw new Problem("请核对来源及说明");
    this.testing(ticket);
    view.checked=fingerprint([note,view.target]);
    view.canWrite=!!this.apply&&!view.branch&&!view.requireTest;
    this.db.putRecord("patchVerification",ticket,{link:view.link,target:view.target,note,time:this.now()});
    return view;
  }
  /** 只分派补丁命令，脚本不进入文件写入器。 */
  async handle(m: DevelopmentRequest, confirmation?: string) {
    this.prune();
    switch (m.op) {
      case "patchBranches":return this.branches?.().map(({link,automatic,...rest})=>rest)??[];
      case "patchCombine":return this.combine(m.tickets);
      case "patchVerify":return this.verify(m.ticket,m.note);
      case "patchFreeze":
        return this.freeze(m.repo, m.paths);
      case "patchPreview":
        return this.preview(m);
      case "patchInspect":
        return this.proposal(m.ticket).view;
      case "patchDecide":
        return this.decide(m.ticket, m.approve, confirmation);
      case "patchHistory":
        return this.db
          .recentRecords<PatchLog>("patchLog", 50)
          .map((x) => this.reconcile(x));
      case "patchCheck":
        return this.check(m.id);
      case "patchEvidence":
        return this.check(m.id, m.note);
      default:
        throw new Problem("不支持的补丁操作");
    }
  }
}
