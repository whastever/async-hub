import type {
  ChatProject,
  ChatThread,
  FolderProject,
} from "../../../../packages/protocol/src";

export type ArchiveOrder = "archived" | "created" | "updated" | "title";

/** 所有筛选均基于本机聊天索引。导出档案按本机摘要隔离，同名文件不能混作同一个任务。 */
export function archiveSources(
  threads: ChatThread[],
  source: string,
  kind: string,
  task: string,
) {
  const archived = threads.filter((t) => t.archived);
  const sources = new Map<string, string>(),
    tasks = new Map<string, number>();
  /** 兼容只有来源文本的旧归档，不把标题、项目名或普通检查任务推断为任务关系。 */
  function sourceId(t: ChatThread) {
    return t.origin ? "archive:" + (t.origin.sourceKey ?? t.origin.source) : "";
  }
  for (const t of archived) {
    const id = sourceId(t);
    if (t.origin && !sources.has(id))
      sources.set(
        id,
        t.origin.source +
          (t.origin.sourceKey ? " · " + t.origin.sourceKey.slice(0, 8) : ""),
      );
  }
  const rows = archived.filter((t) => {
    const id = sourceId(t);
    if (
      source !== "全部来源" &&
      (source === "仅本机"
        ? !!t.origin
        : source === "仅导入"
          ? !t.origin
          : source !== id)
    )
      return false;
    const scheduled = !!(t.origin?.scheduled || t.origin?.taskKey);
    const key = t.origin?.taskKey;
    if (scheduled && key) tasks.set(key, (tasks.get(key) ?? 0) + 1);
    return (
      kind === "全部内容" ||
      (kind === "定时任务" ? scheduled && (!task || key === task) : !scheduled)
    );
  });
  return { rows, sources, tasks };
}

/** 按项目实际绑定情况提示失效目录，保留导入时记录的来源信息。 */
export function archiveDescription(
  t: ChatThread,
  projects: ChatProject[],
  folders?: FolderProject[],
) {
  const origin = t.origin;
  const project = projects.find((p) => p.id === t.projectId);
  const roots = folders?.find((p) => p.id === t.projectId)?.folders;
  const lines = origin
    ? [
        "导入",
        origin.source,
        origin.taskKey
          ? "定时任务 " + origin.taskKey.slice(0, 8)
          : origin.scheduled
            ? "定时任务 · 原标识未知"
            : "聊天",
      ]
    : ["本机", "聊天"];
  if (origin?.project) lines.push("原项目 " + origin.project);
  lines.push(!t.projectId ? "独立对话" : (project?.name ?? "项目已移除"));
  if (project && !roots) lines.push("目录状态未知");
  else if (roots?.some((r) => !r.available))
    lines.push(
      roots.some((r) => r.available) ? "部分目录已失效" : "项目目录已失效",
    );
  return lines.join(" · ");
}

/** 先对全量过滤结果排序分组，分页只裁掉尾部，不改变组内顺序和计数。 */
export function archiveGroups(
  threads: ChatThread[],
  projects: ChatProject[],
  order: ArchiveOrder,
  grouped: boolean,
  limit: number,
  locale?: string,
) {
  const collator = new Intl.Collator(locale, {
    numeric: true,
    sensitivity: "base",
  });
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const sorted = threads.slice().sort((a, b) => {
    const delta =
      order === "title"
        ? collator.compare(a.title, b.title)
        : order === "updated"
          ? b.updated - a.updated
          : order === "created"
            ? (b.createdAt ?? -1) - (a.createdAt ?? -1)
            : (b.archivedAt ?? b.updated) - (a.archivedAt ?? a.updated);
    return delta || a.id.localeCompare(b.id);
  });
  const groups = new Map<string, ChatThread[]>();
  for (const t of sorted) {
    const key = grouped ? (t.projectId ?? "none") : "all";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  const result = [];
  for (const [key, values] of groups) {
    if (limit <= 0) break;
    result.push({
      key,
      name: names.get(key) ?? (key === "none" ? "独立对话" : "项目已移除"),
      count: values.length,
      items: values.slice(0, limit),
    });
    limit -= values.length;
  }
  return result;
}
