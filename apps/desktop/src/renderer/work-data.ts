import { useEffect, useState } from "react";
import {
  lookupKinds,
  type FlowHit,
  belongs,
  matchesStory,
  mappingKey,
  type Snapshot,
  type WorkIndex,
  type Workspace,
  type ChatThread,
  type ChatProject,
  type BuildTarget,
} from "../../../../packages/protocol/src";
import { reason } from "./auth";
const { call } = window.hub;
export type Catalog = WorkIndex & {
  threads: ChatThread[];
  projects: ChatProject[];
  error?: string;
};
export type DevProps = {
  gitTemplate?: (repo: string) => void;
  state: Snapshot;
  data: Catalog;
  target?: string;
  go: (page: number, view?: number, target?: string) => void;
  act: (action: () => Promise<unknown>, ok?: string) => void;
  follow: (key: string) => void;
};
const empty: Catalog = {
  repos: [],
  spaces: [],
  todos: [],
  actions: [],
  threads: [],
  jobs: [],
  projects: [],
  stories: {},
};
/** 仅在使用研发模块或搜索时拉取本机目录，聊天正文由用户选择后单独查询。 */
export function useCatalog(state: Snapshot, active: boolean) {
  const [data, set] = useState<Catalog>(empty);
  useEffect(() => {
    if (!active) return;
    let current = true;
    void Promise.all([
      call({ op: "workIndex" }),
      call({ op: "chatList" }),
    ]).then(
      ([work, chat]) => {
        if (current)
          set({ ...work, threads: chat.threads, projects: chat.projects });
      },
      (e) => {
        if (current) set((x) => ({ ...x, error: reason(e) }));
      },
    );
    return () => {
      current = false;
    };
  }, [active, state]);
  return data;
}
// 各来源共用十个展示位置，按原分类顺序分配。
export const searchLimit = 10;
export const categories = [
  "全部",
  "动作",
  "清单",
  "检查任务",
  "动态",
  "需求",
  "项目",
  "仓库",
  "分支",
  "Job",
  "构建预设",
  "构建历史",
  "资料",
  ...lookupKinds,
  "对话标题",
  "对话正文",
];
export type SearchHit = {
  kind: string;
  name: string;
  hint: string;
  open: () => void;
};
/** 先匹配本机可见的元数据。仅在单独选中正文时查询历史文本，结果只展示标题。 */
export function useMoreSearch(
  props: DevProps,
  active: boolean,
  q: string,
  category: string,
  check: () => void,
) {
  const { state, data, go, act } = props;
  const [text, set] = useState<{
    query: string;
    ids: string[];
    error?: string;
  }>();
  useEffect(() => {
    if (!active || category !== "对话正文" || !q) return;
    let live = true;
    const timer = setTimeout(
      () =>
        void call({ op: "chatSearch", query: q, limit: searchLimit }).then(
          (ids) => {
            if (live) set({ query: q, ids });
          },
          (e) => {
            if (live) set({ query: q, ids: [], error: reason(e) });
          },
        ),
      200,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, q, category]);
  const hits: SearchHit[] = [];

  /** 只按指定类别和显示内容匹配；不用服务凭据与附件构建检索字符串。 */
  function add(
    kind: string,
    name: string,
    hint: string,
    open: () => void,
    include = false,
  ) {
    if (
      (category === "全部" || category === kind) &&
      (include || (name + " " + hint).toLowerCase().includes(q))
    ) {
      hits.push({ kind, name, hint, open });
    }
    return hits.length === searchLimit;
  }
  /** 按分类顺序收集，前面的分类占满后不再扫描后续来源。 */
  function collectLocal() {
    const instance = (t: BuildTarget) =>
      state.auths.find((a) => a.id === t.authId)?.name || "已移除服务";
    add("动作", "检查所有任务", "只检查已启用的任务", check);
    add("动作", "打开我的审核", "查看待处理 MR", () =>
      go(8, undefined, "@review"),
    );
    add("动作", "查看今日 Bug", "今天首次发现", () =>
      go(8, undefined, "@bugs"),
    );
    add("动作", "新建对话", "保留未发送草稿", () => go(3, 3));
    add("动作", "新建提测检查", "编辑跨仓库编排计划", () =>
      go(12, undefined, "new"),
    );
    add("动作", "运行与验收", "查看智能体编排运行", () => go(14));
    add("动作", "管理自动化", "查看规则与本地服务", () => go(11));
    for (const p of state.buildPresets)
      if (
        add(
          "动作",
          "构建 " + p.name,
          p.group + " · " + instance(p) + " · 仅打开参数核对",
          () => go(5, undefined, p.id),
        )
      )
        return;
    if (!q) return;
    for (const x of data.spaces) {
      const open = () => go(7, undefined, x.id);
      if (
        add(
          "需求",
          x.number + " " + x.name,
          x.product + " · " + x.status + " · " + x.owner,
          open,
        )
      )
        return;
    }
    for (const p of data.projects)
      if (add("项目", p.name, "对话项目", () => go(3, 2, p.id))) return;
    for (const p of new Set((state.checklist ?? []).map((x) => x.repo)))
      if (add("项目", p, "当前清单", () => go(8, undefined, p))) return;
    for (const x of data.repos) {
      const open = () => go(9, undefined, x.id);
      if (add("仓库", x.name, x.path, open)) return;
    }
    for (const x of data.repos) {
      const open = () => go(9, undefined, x.id);
      if (
        add("分支", x.branch, x.name + " · " + (x.upstream || "无上游"), open)
      )
        return;
    }
    for (const x of state.checklist ?? [])
      if (x.from)
        if (
          add("分支", x.from, x.repo + " · " + x.code, () =>
            props.follow(x.identity),
          )
        )
          return;
    const jobs = new Map(
      [
        ...data.jobs,
        ...state.buildFavorites,
        ...state.buildPresets,
        ...state.builds,
      ].map((x) => [mappingKey(x), x]),
    );
    for (const { authId, user, job } of jobs.values())
      if (
        add(
          "Job",
          job.join("/"),
          instance({ authId, user, job }) + " · " + user,
          () => act(() => call({ op: "ciOpen", authId, user, job })),
        )
      )
        return;
    for (const x of state.buildPresets)
      if (
        add(
          "构建预设",
          x.group + " / " + x.name,
          instance(x) + " · " + x.job.join("/"),
          () => go(5, undefined, x.id),
        )
      )
        return;
    for (const x of state.builds)
      if (
        add(
          "构建历史",
          x.job.join("/") + " #" + (x.number ?? "未知"),
          instance(x) + " · " + x.status,
          () => go(6, undefined, x.id),
        )
      )
        return;
    for (const x of data.spaces) {
      for (const doc of x.links)
        if (
          add(
            "资料",
            doc.title,
            doc.kind + " · " + x.number + " " + x.name,
            () => act(() => call({ op: "workOpen", id: x.id, link: doc.id })),
          )
        )
          return;
    }
  }
  if (active) collectLocal();
  const remaining = searchLimit - hits.length;
  const [flows, found] = useState<{
    q: string;
    category: string;
    hits: FlowHit[];
    note?: string;
  }>();
  useEffect(() => {
    const kind = lookupKinds.find((x) => x === category);
    if (!remaining || !active || !q || (!kind && category !== "全部")) return;
    let live = true;
    const timer = setTimeout(() => {
      void call({ op: "flowSearch", query: q, kind, limit: remaining }).then(
        (result) => {
          if (live)
            found({
              q,
              category,
              hits: result.hits,
            });
        },
        (e) => {
          if (live) found({ q, category, hits: [], note: reason(e) });
        },
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, q, category, state, remaining]);
  const matches =
    flows?.q === q && flows.category === category ? flows : undefined;
  if (active && q) {
    for (const x of matches?.hits ?? []) {
      if (hits.length === searchLimit) break;
      const page = {
        编排计划: 12,
        编排运行: 14,
        智能体: 13,
        技能: 16,
        子流程: 15,
      }[x.kind];
      add(
        x.kind,
        x.name,
        x.hint,
        () =>
          go(
            page,
            undefined,
            page === 14 ? x.id : "locate:" + x.id + "/" + x.version,
          ),
        true,
      );
    }
    for (const t of data.threads) {
      if (hits.length === searchLimit) break;
      const open = () => go(3, undefined, t.id);
      if (
        category === "对话正文" &&
        text?.query === q &&
        text.ids.includes(t.id)
      )
        add("对话正文", t.title, "含标题匹配 · 仅本机查找", open, true);
      else add("对话标题", t.title, t.archived ? "已归档" : "本机对话", open);
    }
  }
  return {
    hits,
    pending:
      active &&
      !!q &&
      (category === "对话正文"
        ? text?.query !== q
        : remaining > 0 &&
          (category === "全部" ||
            lookupKinds.some((kind) => kind === category)) &&
          !matches),
    error:
      category === "对话正文" && text?.query === q ? text.error : matches?.note,
  };
}
export const relationNames = {
  members: "MR 与 Bug",
  presets: "构建预设",
  runs: "构建记录",
  roots: "本地仓库",
  threads: "对话",
};
export type Relation = keyof typeof relationNames;
export type Choice = {
  field: Relation;
  id: string;
  name: string;
  hint: string;
  why?: string;
};
/** 建议只基于明确的编号或已选分组，同号禅道记录还要满足服务和产品一致。 */
export function choices(x: Workspace, data: Catalog, state: Snapshot) {
  const rows: Choice[] = [];
  const instance = (id: string) =>
    state.auths.find((a) => a.id === id)?.name || "服务已移除";
  for (const item of state.checklist ?? []) {
    const a = state.conns.find(
      (c) => c.id === state.tasks.find((t) => t.id === item.task)?.conn,
    );
    const why = item.s
      ? a?.authId === x.authId &&
        x.product === item.productId &&
        x.number === item.story
        ? "同服务、产品和需求"
        : undefined
      : matchesStory(item.from, x.number)
        ? "分支含需求号"
        : matchesStory(item.title, x.number)
          ? "标题含需求号"
          : undefined;
    rows.push({
      field: "members",
      id: item.identity,
      name: item.code + " " + item.title,
      hint:
        (a?.name || "?") +
        " · " +
        item.repo +
        " · " +
        (item.from || item.status),
      why,
    });
  }
  for (const p of state.buildPresets)
    rows.push({
      field: "presets",
      id: p.id,
      name: p.group + " / " + p.name,
      hint: instance(p.authId) + " · " + p.job.join("/"),
      why: matchesStory(p.group, x.number)
        ? "分组含需求号"
        : matchesStory(p.name, x.number)
          ? "预设含需求号"
          : undefined,
    });
  for (const b of state.builds)
    rows.push({
      field: "runs",
      id: b.id,
      name: b.job.join("/") + " #" + (b.number ?? "?"),
      hint: instance(b.authId) + " · " + b.status,
      why: belongs(x, b) && !x.runs.includes(b.id) ? "已关联预设" : undefined,
    });
  for (const repo of data.repos)
    rows.push({
      field: "roots",
      id: repo.id,
      name: repo.name + " · " + repo.branch,
      hint: repo.path,
      why: matchesStory(repo.branch, x.number) ? "分支含需求号" : undefined,
    });
  for (const t of data.threads)
    rows.push({
      field: "threads",
      id: t.id,
      name: t.title,
      hint: t.archived ? "已归档" : "本机对话",
      why: matchesStory(t.title, x.number) ? "对话标题含需求号" : undefined,
    });
  for (const field of Object.keys(relationNames) as Relation[])
    for (const id of x[field])
      if (!rows.some((o) => o.id === id && o.field === field))
        rows.push({
          id,
          field,
          name: relationNames[field] + " · 暂不可见",
          hint: "保留本地关联，可取消勾选解绑",
        });
  return rows.sort((a, b) => Number(!!b.why) - Number(!!a.why));
}
