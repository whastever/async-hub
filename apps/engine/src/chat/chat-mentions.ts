import {
  Problem,
  redact,
  attachmentLimit,
  type ChatFile,
  type MentionSource,
  type MentionCategory,
  type MentionHit,
  type DemandBoard,
  type MemoryItem,
  type SpaceRecord,
  type StoryInfo,
  type Passage,
} from "@orbit/protocol";
import type { Store } from "../store";
import type { Knowledge } from "../skills/knowledge";
import { projectRootAvailable } from "../development/project-folders";
import { fingerprint } from "../agent/agent-access";
import { selectText } from "../discussion/discussion-source";

type Material = MentionHit & { body: string; revision?: number };
/** 项目编号与知识目录使用同一身份。独立对话不推断默认目录。 */
export function chatProjectScope(project?: string) {
  return project ? fingerprint(["chat", project]) : undefined;
}
/** 知识片段的文件名和行号与真正发送的正文一起展示。 */
function passage({ ref, name, text }: Passage): Material {
  return {
    source: { kind: "知识", ref },
    title: ref.path + " L" + ref.line + "–" + ref.end,
    hint: name,
    body: text,
  };
}
/** 摘要只取可见的非空字段，拒绝向模型透传底层记录。 */
function fields(data: Record<string, string | number | undefined>) {
  return Object.entries(data)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([key, value]) => key + "：" + value)
    .join("\n");
}
/** 本地搜索、预览与发送共用来源限制。检索不触发远程同步。 */
export class ChatMentions {
  /** 与聊天和知识服务共享同一份本机资料。 */
  constructor(
    private db: Store,
    private knowledge: Knowledge,
  ) {}
  /** 对已选资料按主键读取，避免每次发送都重新扫描项目的其他画布和记忆。 */
  private rows<T>(kind: string, only?: MentionSource): T[] {
    if (!only || !("id" in only)) return this.db.records<T>(kind);
    const row = this.db.record<T>(kind, only.id);
    return row ? [row] : [];
  }
  /** 搜索时按类别列出本机快照，复查时仅访问目标类型。 */
  private *records(
    project: string | undefined,
    category: MentionCategory,
    only?: MentionSource,
  ): Generator<Material> {
    const key = chatProjectScope(project);
    if (category === "项目指令" && project && (!only || (only.kind === "项目指令" && only.id === project))) {
      const p = this.db.chatProjects().find(x => x.id === project);
      if (p?.instructions?.text.trim()) yield {
        source: { kind: "项目指令", id: p.id },
        title: "项目指令",
        hint: "项目 · v" + p.instructions.revision,
        body: p.instructions.text,
        revision: p.instructions.revision,
      };
    }
    if (category === "记忆" && (!only || only.kind === "记忆"))
      for (const m of this.rows<MemoryItem>("kbMemory", only)) {
        if (
          (only && only.id !== m.id) ||
          (m.scope !== "user" && m.scope !== key) ||
          this.knowledge.reason(m)
        )
          continue;
        yield {
          source: { kind: "记忆", id: m.id },
          title: m.topic,
          hint:
            (m.scope === "user" ? "个人" : "项目") +
            " · " +
            m.kind +
            " · v" +
            m.revision,
          body: m.text,
          revision: m.revision,
        };
      }
    if (
      (category === "画布" || category === "任务") &&
      (!only || only.kind === "画布" || only.kind === "子任务")
    )
      for (const b of this.rows<DemandBoard>("demand", only)) {
        if (
          (only && only.id !== b.id) ||
          (b.project && b.project !== key) ||
          this.db.record("demandDeleted", b.id) ||
          this.db.discussions.blocked(b.id)
        )
          continue;
        const root = b.nodes[0];
        if (!root) continue;
        const names = new Map(b.nodes.map((node) => [node.id, node.name]));
        for (const n of b.nodes) {
          if (only && (only.kind === "画布" ? n !== root : only.node !== n.id))
            continue;
          const main = n === root;
          if (main !== (category === "画布")) continue;
          const source: MentionSource = main
            ? { kind: "画布", id: b.id }
            : { kind: "子任务", id: b.id, node: n.id };
          const body = fields({
            目标: n.goal,
            范围: n.scope,
            交付: n.delivery,
            验收: n.check,
            子任务: main
              ? b.nodes
                  .slice(1)
                  .map((x) => x.name)
                  .join("、")
              : undefined,
            依赖: n.deps
              .map((id) => names.get(id))
              .filter(Boolean)
              .join("、"),
          });
          yield {
            source,
            title: n.name,
            hint: (main ? "需求画布" : root.name) + " · v" + b.revision,
            body: body || n.name,
            revision: b.revision,
          };
        }
      }
    if (
      (category === "任务" || category === "需求") &&
      (!only || only.kind === "任务" || only.kind === "需求")
    )
      for (const w of this.rows<SpaceRecord>("workspace", only)) {
        if (only && only.id !== w.id) continue;
        const story = this.db.record<StoryInfo>("story", w.id);
        const title = "REQ-" + w.number + " " + w.name;
        if (category === "需求")
          yield {
            source: { kind: "需求", id: w.id },
            title,
            hint: w.product + " · 需求工作区",
            revision: w.updated,
            body:
              fields({
                负责人: w.owner,
                状态: w.status,
                计划: w.due,
                禅道阶段: story?.stage,
                同步时间: story && new Date(story.time).toISOString(),
              }) || title,
          };
        if (category === "任务" && story && w.authId)
          for (const t of story.tasks) {
            yield {
              source: { kind: "任务", id: w.id, task: t.id },
              title: "TASK-" + t.id + " " + t.name,
              hint: title,
              revision: story.time,
              body: fields({
                需求: title,
                状态: t.status,
                负责人: t.owner,
                截止: t.due,
                工时: t.hours,
                同步时间: new Date(story.time).toISOString(),
              }),
            };
          }
      }
    if (category === "Bug" && (!only || only.kind === "Bug"))
      for (const x of this.db.checklist()) {
        if (x.s !== 1) continue;
        const source = { kind: "Bug" as const, key: fingerprint(x.identity) };
        if (only && only.key !== source.key) continue;
        yield {
          source,
          title: "Bug-" + x.code.replace(/^#/, "") + " " + x.title,
          hint: x.repo + " · 本机快照",
          body:
            fields({
              产品: x.repo,
              状态: x.status,
              优先级: x.priority,
              指派: x.who,
              关联需求: x.story,
              更新时间: x.updated,
            }) || x.title,
        };
      }
  }
  /** 仅返回匹配项的标签和定位信息，避免把整批正文带入渲染进程。 */
  async search(
    project: string | undefined,
    query: string,
    category: MentionCategory,
    hybrid = false,
  ) {
    const q = query.trim().toLowerCase(),
      rows: { hit: MentionHit; score: number }[] = [];
    let note: string | undefined;
    const key = chatProjectScope(project);
    /** 编号和标题优先于正文，同分按类别交错显示。 */
    const add = (m: MentionHit, body = "", matched = false) => {
      const title = redact(m.title).slice(0, 180),
        hint = redact(m.hint).slice(0, 180),
        label = title.toLowerCase();
      const score =
        !q || label === q
          ? 0
          : label.startsWith(q)
            ? 1
            : label.includes(q)
              ? 2
              : matched ||
                  [m.source.kind, hint, body].some((x) =>
                    x.toLowerCase().includes(q),
                  )
                ? 3
                : 4;
      if (score < 4)
        rows.push({ hit: { title, hint, source: m.source }, score });
    };
    // 一级菜单完全在本机界面构造，只有二级选框会读取对应来源。
    if (category === "对话") {
      for (const row of this.db.mentionTurns(project, q)) {
        const title = String(row.title),
          question = String(row.question);
        const time = new Date(Number(row.time)).toLocaleString("zh-CN", {
          hour12: false,
        });
        add(
          {
            source: {
              kind: "对话",
              thread: String(row.thread),
              turn: String(row.id),
            },
            title,
            hint: time + (question.startsWith(title) ? "" : " · " + question),
          },
          "",
          true,
        );
      }
    } else if (category === "知识") {
      if (!key) return { items: [], note: "请进入已绑定知识目录的项目对话" };
      const { matches, issues, total, report } = await this.knowledge.files.find({
        op: "knowledgeSearch",
        project: key,
        query: q,
        mode: hybrid ? "混合" : "全文",
      });
      for (const item of matches) add(passage(item), "", true);
      if (issues.length || total > matches.length)
        note = "部分知识未列出，可缩小搜索范围或检查目录授权";
      if (hybrid) note = [report.mode + "检索", report.note, note].filter(Boolean).join(" · ");
    } else {
      for (const row of this.records(project, category)) add(row, row.body);
    }
    if (rows.length > 40 && !note)
      note = "仅显示前 40 项，请补充标题或编号缩小范围";
    const counts = new Map<string, number>();
    const items = rows
      .sort((a, b) => a.score - b.score)
      .map(({ hit, score }) => {
        const rank = counts.get(hit.source.kind) ?? 0;
        counts.set(hit.source.kind, rank + 1);
        return { hit, rank, score };
      })
      .sort((a, b) => a.score - b.score || a.rank - b.rank)
      .slice(0, 40)
      .map((x) => x.hit);
    return { items, note };
  }
  /** 重新解析具体来源。问答只继承允许单独引用的原文，不递归展开其他材料。 */
  read(project: string | undefined, source: MentionSource): ChatFile {
    let row: Material | undefined;
    if (source.kind === "知识") {
      const key = chatProjectScope(project);
      if (key) row = passage(this.knowledge.files.resolve(key, source.ref));
    } else if (source.kind === "对话") {
      const thread = this.db.chatThread(source.thread);
      const turn = this.db.linkedChatTurn(source.thread, source.turn);
      if (
        !thread.archived &&
        (thread.projectId ?? undefined) === project &&
        turn?.status === "已完成"
      ) {
        const part = selectText(turn);
        row = {
          source,
          title: thread.title,
          hint: new Date(turn.time).toISOString(),
          body: fields({
            提问: part.question,
            回复: part.answer,
            说明: part.gap,
          }),
        };
      }
    } else {
      const id = fingerprint(source);
      for (const item of this.records(
        project,
        source.kind === "子任务" ? "任务" : source.kind,
        source,
      ))
        if (fingerprint(item.source) === id) {
          row = item;
          break;
        }
    }
    if (!row) throw new Problem("引用已失效或不属于当前项目，请重新选择");
    const name = ("@" + source.kind + " · " + redact(row.title))
      .replace(/[/\\\x00-\x1f]/g, " ")
      .slice(0, 245);
    const data = redact(row.hint + "\n" + row.body);
    if (!data.trim() || data.length > attachmentLimit || data.includes("\0"))
      throw new Problem("引用内容为空、格式异常或过大");
    return {
      name,
      type: "text",
      data,
      mention: {
        source,
        version: fingerprint([source, row.revision, name, data]),
        start: 0,
        end: data.length,
      },
    };
  }
  /** 发送和重试均核对实际项目、版本及预览片段，禁止静默替换成新正文。 */
  check(
    project: string | null | undefined,
    files: ChatFile[],
    allowProjects?: boolean,
  ) {
    // 项目文件沿用确认时的副本。只复查绑定，避免发送时重新读取或替换成磁盘上的新内容。
    if (files.some(f => f.folderId)) {
      const roots = this.db.chatProjects().find(p => p.id === project)?.folders;
      if (allowProjects === false || files.some(f => f.folderId && !roots?.some(r => r.id === f.folderId)))
        throw new Problem("项目文件已解绑或不属于当前项目，请移除引用后重新选择");
      if (files.some(f => f.folderId && !roots?.some(r => r.id === f.folderId && projectRootAvailable(r))))
        throw new Problem("项目文件夹已失效，请重新绑定并选择引用");
    }
    for (const file of files) {
      const ref = file.mention;
      if (!ref) continue;
      if (allowProjects === false && ref.source.kind !== "对话")
        throw new Problem("该供应商未允许项目资料，请移除引用或切换模型");
      const current = this.read(project ?? undefined, ref.source);
      if (
        ref.version !== current.mention?.version ||
        file.name !== current.name ||
        ref.end > current.data.length ||
        file.data !== current.data.slice(ref.start, ref.end)
      )
        throw new Problem("引用版本或内容已变化，请移除后重新选择");
    }
  }
}
