import {
  enabledModels,
  type ChatChoice,
  type ChatSnapshot,
  type ChatThread,
  type CodexModel,
  type ModelProvider,
} from "@orbit/protocol";

// 权限面板、输入框与历史共用名称。工作树只改变直接开发的位置。
export const accessLabels = {
  direct: "直接开发",
  read: "项目只读",
  develop: "副本开发",
  review: "副本只读",
} as const;
export type AccessMode = keyof typeof accessLabels;

/** 将已授权或历史快照映射到工作方式，临时验证属于副本开发。 */
export function accessMode(snapshot: ChatSnapshot): AccessMode {
  if (snapshot.direct) return "direct";
  if (!snapshot.development) return "read";
  return snapshot.development.kind === "review" ? "review" : "develop";
}

/** 既按会话也按当前项目隔离草稿。移动会话时旧项目的未发引用不会带入新归属。 */
export function conversationDraftKey(id: string, project?: string | null) {
  return "thread:" + id + ":" + (project ?? "");
}

/** 当前配置、模型对照和对话共用同一个目录缓存身份，避免不同账号复用推理档位。 */
export function catalogKey(provider?: ModelProvider) {
  return (
    provider &&
    JSON.stringify([
      provider.id,
      provider.codexAuthId,
      provider.codexEffort,
      provider.host,provider.useProxy,provider.allowProjects,
      enabledModels(provider),
    ])
  );
}

/** 目录可用时才解析默认推理档位，缺少目录时保留原有选择。 */
export function resolvedChoice(saved?: ChatChoice, model?: CodexModel) {
  return saved && model && (saved.effort === "auto" || !model.efforts.includes(saved.effort))
    ? { ...saved, effort: model.defaultEffort ?? "auto" }
    : saved;
}

/** 只有未选择其他工作方式的主目录才可能在发送时授权。手动工作树和完全访问不会自动继承。 */
export function suggestedDirect(
  primary: string | undefined,
  thread: ChatThread | undefined,
  choice: ChatChoice | undefined,
  draft: { tool?: unknown; skills?: unknown[]; codexMode?: unknown } | undefined,
  blocked: boolean,
) {
  const previous = thread?.snapshot;
  if (
    blocked ||
    !primary ||
    choice?.protocol !== "codex" ||
    choice.mode !== "chat" ||
    draft?.tool ||
    draft?.skills?.length ||
    draft?.codexMode
  )
    return;
  if (
    (!previous && !thread?.segment) ||
    (previous?.direct &&
      previous.direct !== "full" &&
      !previous.worktree &&
      previous.folderId === primary)
  )
    return primary;
}
