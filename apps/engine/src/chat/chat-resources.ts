import {
  enabledModels,
  redact,
  type ChatResources,
  type ChatResourceReference,
  type MentionSource,
  type MemoryItem,
  type KnowledgeSource,
} from "@orbit/protocol";
import type { Store, StoredChatProject } from "../store";
import type { Knowledge } from "../skills/knowledge";
import { ChatMentions, chatProjectScope } from "./chat-mentions";
import { projectRootAvailable } from "../development/project-folders";

type Status = Pick<ChatResourceReference, "status" | "reason">;
/** 已发送副本一律保留，只有再次引用和发送受当前授权约束。 */
function stale(reason: string): Status {
  return { status: "需重新选择", reason };
}
/** 资源页不读取知识正文，只显示现有元数据和需要在发送前核验的边界。 */
function verify(reason: string): Status {
  return { status: "发送前校验", reason };
}
/** 确认当前的本机版本一致，不代表模型可以主动访问。 */
function ready(reason: string): Status {
  return { status: "可重新选择", reason };
}

/** 检查知识来源的项目、修订和本次授权，不读取实际文件。 */
function knowledgeStatus(
  sources: Map<string, KnowledgeSource>,
  scope: string | undefined,
  ref: { source: string; revision: number },
): Status {
  const s = sources.get(ref.source);
  if (!scope || !s || s.project !== scope)
    return stale("知识目录已撤销或不属于当前项目");
  if (s.revision !== ref.revision) return stale("知识来源修订已变化");
  if (!s.active) return stale("知识目录待重新授权");
  return verify("目录授权有效；文件内容和版本须在预览及发送时核验");
}

/** 统一展示已知对话引用关系与模型项目权限，绝不将正文、绝对路径或凭据作为清单。 */
export function chatResources(
  db: Store,
  knowledge: Knowledge,
  mentions: ChatMentions,
  now: number,
): ChatResources {
  const projects = new Map(db.chatProjects().map((p) => [p.id, p]));
  const threads = new Map(db.chatThreads().map((t) => [t.id, t]));
  const sources = new Map(knowledge.files.list().map((s) => [s.id, s]));
  const memories = new Map(
    db.records<MemoryItem>("kbMemory").map((m) => [m.id, m]),
  );
  // 同一目录只核对一次身份，不枚举文件。
  const folders = new Map(
    [...projects.values()].flatMap((p) =>
      (p.folders ?? []).map((r) => [r.id, projectRootAvailable(r)] as const),
    ),
  );
  /** 依元数据解释引用失效，知识文件和其他业务资料仍在用户明确预览时校验。 */
  function status(
    project: StoredChatProject | undefined,
    folderId: string | undefined,
    source: MentionSource | undefined,
    version: string,
  ): Status {
    const scope = chatProjectScope(project?.id);
    if (folderId) {
      if (!project?.folders?.some((r) => r.id === folderId))
        return stale("源文件夹已解绑或不属于当前项目");
      return folders.get(folderId)
        ? verify("绑定仍在；仅保留已发送副本")
        : stale("源文件夹已失效，请重新绑定");
    }
    if (!source) return stale("来源信息已缺失");
    if (source.kind === "知识")
      return knowledgeStatus(sources, scope, source.ref);
    if (source.kind === "项目指令") {
      if (
        !project ||
        project.id !== source.id ||
        !project.instructions?.text.trim()
      )
        return stale("原项目指令已移除或项目已变化");
    } else if (source.kind === "记忆") {
      const m = memories.get(source.id);
      if (!m || (m.scope !== "user" && m.scope !== scope))
        return stale("记忆已删除或不属于当前项目");
      if (
        db.record("kbBlocked", m.id) ||
        m.state !== "已确认" ||
        (m.expires !== null && m.expires <= now)
      )
        return stale("记忆未确认、已撤销或已过期");
      if (m.link) return knowledgeStatus(sources, m.scope, m.link);
    } else if (source.kind === "对话") {
      const origin = threads.get(source.thread);
      if (
        !origin ||
        origin.archived ||
        (origin.projectId ?? undefined) !== project?.id
      )
        return stale("原对话已归档、删除或移出项目");
      return verify("须按选中问答重新核对版本");
    } else return verify("业务资料须在预览与发送时核验");
    // 手写指令和无目录依赖的记忆是本机记录，可核对版本而不读取任何磁盘资料。
    try {
      return mentions.read(project?.id, source).mention?.version === version
        ? ready("当前版本一致；仍需主动预览并发送")
        : stale("当前版本已变化，请重新选择");
    } catch {
      return stale("来源已失效，请重新选择");
    }
  }

  const references: ChatResourceReference[] = [];
  for (const row of db.chatReferenceRows()) {
    const thread = threads.get(String(row.thread));
    if (!thread) continue;
    const project = thread.projectId
      ? projects.get(thread.projectId)
      : undefined;
    const folderId =
      typeof row.folderId === "string" ? row.folderId : undefined;
    let source: MentionSource | undefined;
    if (typeof row.source === "string")
      try {
        source = JSON.parse(row.source);
      } catch {}
    references.push({
      thread: thread.id,
      title: redact(thread.title),
      project: project?.name,
      kind: folderId ? "项目文件" : (source?.kind ?? "未知引用"),
      name: redact(String(row.name ?? "未知引用")),
      uses: Number(row.uses),
      ...status(project, folderId, source, String(row.version ?? "")),
    });
  }
  const providers = db.chatProviders().map((p) => ({
    id: p.id,
    name: p.name,
    allowed:
      p.enabled && p.allowProjects !== false && enabledModels(p).length > 0,
    reason: !p.enabled
      ? "供应商已停用"
      : p.allowProjects === false
        ? "未允许项目资料"
        : !enabledModels(p).length
          ? "没有启用的模型"
          : "允许项目资料，发送前仍由用户确认",
  }));
  return { references, providers };
}
