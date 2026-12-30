import { randomUUID } from "node:crypto";
import {
  Problem,
  redact,
  type KnowledgeRequest,
  type MemoryCandidate,
  type MemoryItem,
  type ReviewSession,
  type TaskFiles,
  type ContextReference,
  type ReadingPlan,
  type ReviewRole,
} from "@orbit/protocol";
import {ChatMentions, chatProjectScope} from "../chat/chat-mentions";
import type { Store } from "../store";
import { KnowledgeFiles } from "./knowledge-files";
import { fingerprint } from "../agent/agent-access";
import { roleId, type MaterialRow } from "../review/review-turn";

type Block = { id: string; revision: number };
type Part = { ref: ContextReference; value: string };
/** 只合并同主题、同范围的相同内容，不推断近义句。 */
function normalized(s: string) {
  return s.normalize("NFC").trim().replace(/\s+/g, " ");
}
/** 拒绝敏感材料和二进制内容，不将其写入记忆与任务附件。 */
function plain(value: unknown) {
  const data = JSON.stringify(value);
  if (redact(data) !== data || data.includes("\\u0000"))
    throw new Problem("材料含敏感字段或非法文本，请先移除");
}
/** 原文只保存在本机记录或授权目录，任务历史只消费版本化引用。 */
export class Knowledge {
  /** 事务完成后再同步任务检查点，不在清理事务内发通知。 */
  readonly retired = new Set<string>();
  readonly files: KnowledgeFiles;
  /** 共享引擎时钟，过期判断不依赖界面是否刷新。 */
  constructor(
    private db: Store,
    private now: () => number,
  ) {
    this.files = new KnowledgeFiles(db, now);
  }
  /** 作用域禁止由显示名派生。项目资料只能写回同一项目。 */
  private checkScope(scope: string) {
    if (scope === "user") return;
    if (scope.startsWith("role:")) {
      const id = scope.slice(5);
      if (
        id !== roleId &&
        !this.db.records<ReviewRole>("reviewRole").some((r) => r.id === id)
      )
        throw new Problem("角色不存在");
    } else this.files.project(scope);
  }
  /** 来源、期限和清理状态独立于确认标记。 */
  reason(item: MemoryItem) {
    if (this.db.record("kbBlocked", item.id)) return "待清理";
    if (item.expires !== null && item.expires <= this.now()) return "已过期";
    try {
      this.checkScope(item.scope);
      if (item.link) this.files.resolve(item.scope, item.link);
    } catch {
      return "来源已失效";
    }
    return item.state === "已确认" ? "" : item.state;
  }
  /** 同一记忆的纠错、删除和确认均核对期望版本。 */
  private item(m: Block) {
    const value = this.db.record<MemoryItem>("kbMemory", m.id);
    if (
      !value ||
      value.revision !== m.revision ||
      this.db.record("kbBlocked", m.id)
    )
      throw new Problem("记忆版本已变化或待清理");
    return value;
  }
  /** 未确认的冲突只进入治理列表，不抢占原有有效事实。 */
  private propose(data: MemoryCandidate) {
    plain(data);
    this.checkScope(data.scope);
    if (data.hard && (data.scope === "user" || data.scope.startsWith("role:")))
      throw new Problem("硬约束只能由项目提供");
    if (data.link) this.files.resolve(data.scope, data.link);
    if (data.expires !== null && data.expires <= this.now())
      throw new Problem("有效期已结束");
    const { origin, ...fields } = data;
    const key = normalized(data.topic);
    const existing = this.db
      .memories(data.scope)
      .find(
        (x) =>
          x.topic === key &&
          x.kind === data.kind &&
          x.hard === data.hard &&
          normalized(x.text) === normalized(data.text) &&
          x.expires === data.expires &&
          fingerprint(x.link ?? null) === fingerprint(data.link ?? null) &&
          ["候选", "已确认"].includes(x.state) &&
          !this.db.record("kbBlocked", x.id),
      );
    if (existing?.origins.includes(origin)) return existing;
    const item: MemoryItem = existing
      ? {
          ...existing,
          revision: existing.revision + 1,
          updated: this.now(),
          origins: [...existing.origins, origin],
        }
      : {
          ...fields,
          topic: key,
          id: randomUUID(),
          revision: 1,
          origins: [origin],
          state: "候选",
          updated: this.now(),
        };
    this.db.putRecord("kbMemory", item.id, item);
    return item;
  }
  /** 已撤销的内容不能经模型派生结果回填，保留版本和动作审计。 */
  private retire(match: (r: ContextReference) => boolean, reason: string) {
    for (const s of this.db.records<ReviewSession>("reviewTask")) {
      if (!s.reading?.refs.some(match)) continue;
      delete s.answer;
      delete s.candidate;
      s.reason = reason;
      if (
        !s.active &&
        !["已取消", "已完成", "已超期", "结果待核实"].includes(s.status)
      )
        s.status = "已阻塞";
      s.revision++;
      this.db.putRecord("reviewTask", s.id, s);
      this.retired.add(s.id);
    }
  }
  /** 持久化禁用标记先于删除事务。故障时继续拒绝检索、审批和再次派发。 */
  private remove(m: Block) {
    const blocked = this.db.record<Block>("kbBlocked", m.id);
    if (!blocked) {
      this.item(m);
      this.db.putRecord("kbBlocked", m.id, { id: m.id, revision: m.revision });
    } else if (blocked.revision !== m.revision)
      throw new Problem("清理版本不符");
    try {
      this.db.tx(() => {
        this.retire(
          (r) => r.kind === "记忆" && r.id === m.id,
          "引用记忆已删除",
        );
        this.db.dropRecord("kbMemory", m.id);
        this.db.dropRecord("kbBlocked", m.id);
      });
    } catch {
      throw new Problem("记忆已禁用，清理失败，请重试删除");
    }
  }
  /** 只在本机进行候选管理、检索和来源授权。 */
  async handle(m: KnowledgeRequest, path?: string) {
    switch (m.op) {
      case "knowledgeIndex": {
        const projects = this.files.projects(),
          valid = new Set([
            "user",
            "role:" + roleId,
            ...projects.map((p) => p.key),
            ...this.db
              .records<ReviewRole>("reviewRole")
              .map((r) => "role:" + r.id),
          ]);
        return {
          projects,
          orphaned: this.db.memoryScopes().filter((k) => !valid.has(k)),
          sources: this.files.list(),
          blocked: this.db.records<Block>("kbBlocked"),
        };
      }
      case "knowledgeBind":
        return this.files.bind(m, path);
      case "knowledgeRevoke": {
        this.files.revoke(m.id, m.revision);
        const linked = new Set(
          this.db
            .records<MemoryItem>("kbMemory")
            .filter((x) => x.link?.source === m.id)
            .map((x) => x.id),
        );
        this.retire(
          (r) => r.id === m.id || linked.has(r.id),
          "引用的知识来源已撤销",
        );
        return;
      }
      case "knowledgeModels":
        return this.files.vectors.client.models();
      case "knowledgeBuild":
        if(path!=="confirm-vector:"+m.id)throw new Problem("建立索引须在本机窗口确认");
        return this.files.build(m);
      case "knowledgeCancel":
        this.files.source(m.id,m.revision);
        return this.files.vectors.cancel(m.id);
      case "knowledgeUnindex":
        this.files.source(m.id,m.revision);
        return this.files.vectors.remove(m.id,m.token);
      case "knowledgeSearch":
        return this.files.find(m);
      case "knowledgeClean": {
        if (!this.db.record("kbFile", m.task))
          throw new Problem("任务附件已清理");
        this.db.tx(() => {
          this.db.dropRecord("kbFile", m.task);
          this.retire(
            (r) => r.kind === "附件" && r.id === m.task,
            "任务附件已删除",
          );
        });
        return;
      }
      case "memoryImpact": {
        const item=this.item(m);
        if(m.scope!==item.scope)throw new Problem("记忆不属于当前范围");
        this.checkScope(item.scope);
        const result=this.db.memoryImpact(item.id);
        const mentions=new ChatMentions(this.db,this);
        const versions=new Map<string|undefined,string|undefined>();
        const chats=result.chats.map(row=>{
          const project=typeof row.project==="string"?row.project:undefined;
          const allowed=item.scope==="user"||item.scope===chatProjectScope(project);
          if(allowed&&!versions.has(project)){
            // 使用发送时的真实来源版本。过期、纠错、关闭资料目录后历史仅作为影响提示。
            let version:string|undefined;
            try{
              version=mentions.read(project,{kind:"记忆",id:item.id}).mention?.version;
            }catch{}
            versions.set(project,version);
          }
          return {
            thread:String(row.thread),queue:!!row.queued,count:Number(row.uses),
            name:allowed?redact(String(row.title??"未命名对话")).slice(0,100):"已移出原项目",
            current:allowed&&!!row.version&&versions.get(project)===row.version
          };
        });
        return {...result,chats};
      }
      case "memoryList": {
        const tasks = this.db.records<ReviewSession>("reviewTask");
        const items = this.db
          .memories(m.scope)
          .filter((x) => !this.db.record("kbBlocked", x.id));
        return items.map((x) => {
          const reason = this.reason(x);
          const conflict = items.some(
            (y) =>
              y.id !== x.id &&
              y.topic === x.topic &&
              normalized(y.text) !== normalized(x.text) &&
              ["", "候选"].includes(this.reason(y)),
          );
          return {
            ...x,
            text: reason === "来源已失效" ? "" : x.text,
            reason:
              reason === "来源已失效"
                ? reason
                : conflict && ["", "候选"].includes(reason)
                  ? "同主题不同内容，请核实"
                  : reason,
            uses: tasks
              .filter((s) =>
                s.reading?.refs.some((r) => r.kind === "记忆" && r.id === x.id),
              )
              .map((s) => s.id),
          };
        });
      }
      case "memoryPropose":
        return this.propose(m.data);
      case "memoryCorrect": {
        const old = this.item(m);
        plain(m);
        if (m.link) this.files.resolve(old.scope, m.link);
        if (m.expires !== null && m.expires <= this.now())
          throw new Problem("有效期已结束");
        const next: MemoryItem = {
          ...old,
          text: m.text,
          origins: [m.origin],
          link: m.link ?? old.link,
          revision: old.revision + 1,
          replaces: old.revision,
          updated: this.now(),
          state: "候选",
          confirmed: undefined,
          owner: undefined,
          expires: m.expires,
        };
        this.db.tx(() => {
          this.db.putRecord("kbMemory", m.id, next);
          this.retire(
            (r) => r.kind === "记忆" && r.id === m.id,
            "引用记忆已纠错，请重新选择",
          );
        });
        return next;
      }
      case "memoryChange": {
        if (m.action === "删除") return this.remove(m);
        const item = this.item(m),
          confirm = m.action === "确认";
        if (confirm) {
          this.checkScope(item.scope);
          if (item.state !== "候选" || this.reason(item) !== "候选")
            throw new Problem("只能确认来源有效且未过期的候选");
          if (
            this.db
              .memories(item.scope)
              .some(
                (y) =>
                  y.id !== item.id && y.topic === item.topic && !this.reason(y),
              )
          )
            throw new Problem("同主题已有确认记录，请先撤销或纠错");
        }
        const state = confirm
          ? "已确认"
          : m.action === "过期"
            ? "已过期"
            : m.action === "拒绝"
              ? "已拒绝"
              : "已撤销";
        this.db.tx(() => {
          this.db.putRecord("kbMemory", m.id, {
            ...item,
            revision: item.revision + 1,
            state,
            updated: this.now(),
            ...(confirm ? { owner: "本人", confirmed: this.now() } : {}),
          });
          if (!confirm)
            this.retire(
              (r) => r.kind === "记忆" && r.id === m.id,
              "引用记忆" + state,
            );
        });
        return;
      }
    }
  }
  /** 附件与草稿在同一事务保存。没有跨任务检索入口。 */
  attach(s: ReviewSession, files: TaskFiles = []) {
    if (
      (s.draft.library && !s.role.knowledge) ||
      (files.length && !s.draft.library)
    )
      throw new Problem("角色未开启知识范围");
    if (files.length) {
      plain(files);
      if (new Set(files.map((f) => f.name)).size !== files.length)
        throw new Problem("附件同名，请区分");
      this.db.putRecord("kbFile", s.id, { files, updated: this.now() });
    }
    if (s.draft.library) s.reading = this.collect(s).plan;
  }
  /** 用当前明确要求覆盖软偏好。硬约束冲突不由模型自行决定。 */
  collect(s: {
    id?: string;
    draft: Pick<ReviewSession["draft"], "library" | "goal" | "input">;
    role?: { id: string };
  }) {
    const scope = s.draft.library!,
      project = scope.project,
      parts: Part[] = [],
      notes: string[] = [];
    if (project) this.files.project(project);
    if (scope.picks.length && !project) throw new Problem("请绑定资料项目");
    plain(scope.directions);
    const directions = new Map<string, string>();
    for (const d of scope.directions) {
      const topic = normalized(d.topic);
      if (directions.has(topic)) throw new Problem("本次要求的主题重复");
      directions.set(topic, d.text);
    }
    // 只把明确的“主题=要求”或“主题：要求”解释成覆盖，不从普通叙述猜测冲突。
    for (const line of [s.draft.goal, s.draft.input].join("\n").split("\n")) {
      const m = line.match(/^([^=：:\n]{1,60})[=：:]\s*(.+)$/);
      if (m && !directions.has(normalized(m[1])))
        directions.set(normalized(m[1]), m[2]);
    }
    /** 文本只在本轮存活，审计引用不带正文。 */
    function add(ref: Omit<ContextReference, "name">, text: string) {
      if (parts.length >= 96) throw new Problem("引用过多，请缩小范围");
      parts.push({ ref: { ...ref, name: "kb" + parts.length }, value: text });
    }
    const attached = s.id
      ? this.db.record<{ files: TaskFiles; updated: number }>("kbFile", s.id)
      : undefined;
    for (const f of attached?.files ?? [])
      add(
        {
          kind: "附件",
          id: s.id!,
          scope: s.id!,
          label: f.name,
          version: fingerprint(f.text),
          updated: attached!.updated,
          required: f.required,
        },
        f.text,
      );
    const seen = new Set<string>();
    for (const p of scope.picks) {
      const key = fingerprint(p.ref);
      if (seen.has(key)) throw new Problem("文档片段重复");
      seen.add(key);
      try {
        const { ref, updated, text } = this.files.resolve(project!, p.ref);
        add(
          {
            kind: "文档",
            scope: project!,
            id: ref.source,
            version: ref.hash,
            label: ref.path,
            line: ref.line,
            end: ref.end,
            updated,
            required: p.required,
          },
          text,
        );
      } catch (e) {
        if (p.required) throw e;
        notes.push("省略失效片段 · " + p.ref.path + " L" + p.ref.line);
      }
    }
    const topics = new Set<string>();
    const scopes = [
      ...(project ? [project] : []),
      ...(s.role ? ["role:" + s.role.id] : []),
      "user",
    ];
    for (const key of scopes) {
      for (const item of this.db.memories(key)) {
        if (!scope.recall && !item.hard) continue;
        const reason = this.reason(item);
        if (reason) {
          if (item.hard && item.state === "已确认" && reason === "待清理")
            throw new Problem("项目硬约束待清理，请先重试删除");
          if (item.hard && item.state === "已确认" && reason === "来源已失效")
            throw new Problem("项目硬约束的来源已失效，请先核实");
          continue;
        }
        const explicit = directions.get(item.topic);
        if (explicit || topics.has(item.topic)) {
          if (
            explicit &&
            item.hard &&
            normalized(item.text) !== normalized(explicit)
          )
            throw new Problem(
              "本次要求与项目硬约束冲突 · " +
                item.topic +
                " · " +
                item.origins.join("、"),
            );
          if (!item.hard) {
            notes.push(
              "省略记忆 " +
                item.id +
                " · " +
                (explicit ? "当前明确要求优先" : "更具体的作用域优先"),
            );
            continue;
          }
        }
        topics.add(item.topic);
        add(
          {
            kind: "记忆",
            scope: key,
            id: item.id,
            version: String(item.revision),
            label:
              (key === "user"
                ? "用户"
                : key.startsWith("role:")
                  ? "角色"
                  : "项目") +
              " · " +
              item.kind,
            updated: item.updated,
            required: item.hard,
          },
          JSON.stringify({
            topic: item.topic,
            text: item.text,
            reference: item.id,
            hard: item.hard,
          }),
        );
      }
    }
    const refs = parts.map((p) => p.ref);
    const plan: ReadingPlan = {
      refs,
      notes,
      stamp: fingerprint([refs, notes, scope.directions]),
    };
    return { parts, plan };
  }
  /** 启动、审批、实际投递及结果采纳都重新校验来源，不能以历史索引代替。 */
  live(s: ReviewSession) {
    if (!s.draft.library) return [];
    const { parts, plan } = this.collect(s);
    if (plan.stamp !== s.reading?.stamp)
      throw new Problem("知识或记忆已变化，请重新选择并分配");
    return parts;
  }
  /** 取消选中后重建材料。禁止依赖旧预览回填，必需项只能重新规划。 */
  rows(s: ReviewSession, omit: string[]): MaterialRow[] {
    const parts = this.live(s);
    if (
      omit.some(
        (name) => !parts.some((p) => p.ref.name === name && !p.ref.required),
      )
    )
      throw new Problem("不能省略必需资料或未知引用");
    return parts.map(({ ref, value }) => ({
      name: ref.name,
      required: ref.required,
      allowed: !omit.includes(ref.name),
      value: JSON.stringify({
        kind: ref.kind,
        source: ref.label,
        version: ref.version,
        line: ref.line,
        end: ref.end,
        content: value,
      }),
    }));
  }
}
