import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Archive,
  Folder,
  GitBranch,
  Plus,
  Pin,
  RefreshCw,
  Trash2,
  Pencil,
  PinOff,
} from "lucide-react";
import {
  label,
  type ChatProject,
  type ChatThread,
  type ChatReplies,
  type ChatProjectDetail,
  type ProjectInstructions,
} from "@orbit/protocol";
import { Badge, NativeSelect } from "../../shared/components";
import { SearchInput } from "../../shared/search-input";
import {
  ChatActionDialog,
  ThreadMenu,
  useProjectActions,
  type ChatDialog,
} from "../chat-history";
import { ProjectEditor } from "../../development/project-folders";
import { Memories } from "../../skills/knowledge";
import { PageLoading } from "../../shared/loading";
import { ManagementTabs } from "../../shared/management-tabs";
import "../../development/project-management.css";

const { call } = window.hub;
const tabs = ["会话", "源文件夹", "项目指令", "项目记忆", "设置"] as const,
  filters = ["未归档", "生成中", "分支", "已归档", "全部"] as const;
type Tab = (typeof tabs)[number];
type Filter = (typeof filters)[number];
export type ProjectViewState = {
  tab: Tab;
  query: string;
  filter: Filter;
  sort: "updated" | "title";
  scroll: number;
};
export const initialProjectView: ProjectViewState = {
  tab: "会话",
  query: "",
  filter: "未归档",
  sort: "updated",
  scroll: 0,
};
type List = ChatReplies["chatList"];
type Shared = {
  project: ChatProject;
  list: List;
  refresh: () => void;
  report: (message: string) => void;
};
type Props = Shared & {
  templates: (section: "git" | "personal") => void;
  initial: ProjectViewState;
  save: (view: ProjectViewState) => void;
  start: () => void;
  open: (thread: ChatThread) => void;
};

/** 项目内全文搜索只向引擎提交当前项目编号。列表查找与全局搜索各自保留。 */
function Sessions({
  project,
  list,
  view,
  change,
  start,
  open,
  refresh,
  report,
  edit,
  restore,
}: Shared & {
  view: ProjectViewState;
  change: (patch: Partial<ProjectViewState>) => void;
  start: () => void;
  open: (t: ChatThread) => void;
  edit: (d: ChatDialog) => void;
  restore: () => void;
}) {
  const term = view.query.trim();
  const [result, setResult] = useState<{
    term: string;
    ids: Set<string>;
    error?: string;
  }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!term) return;
    let live = true;
    const timer = setTimeout(() => {
      void call({ op: "chatSearch", query: term, projectId: project.id }).then(
        (ids) => {
          if (live) setResult({ term, ids: new Set(ids) });
        },
        (e) => {
          if (live) setResult({ term, ids: new Set(), error: e.message });
        },
      );
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [term, project.id, list.threads, attempt]);
  const all = list.threads.filter((t) => t.projectId === project.id);
  const meta = new Map(list.meta.map((t) => [t.id, t]));
  const active = new Set(list.running);
  const rows = all
    .filter((t) => {
      const f = view.filter;
      if (f === "已归档" ? !t.archived : f !== "全部" && t.archived)
        return false;
      if (f === "生成中" && !active.has(t.id)) return false;
      if (f === "分支" && !t.parentId) return false;
      return !term || (result?.term === term && result.ids.has(t.id));
    })
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        (view.sort === "title"
          ? a.title.localeCompare(b.title, "zh-CN") || b.updated - a.updated
          : b.updated - a.updated),
    );
  const done = !term || result?.term === term;
  useLayoutEffect(() => {
    if (done) restore();
  }, [done, restore]);
  const filterCounts: Record<Filter, number> = {
    未归档: all.filter((t) => !t.archived).length,
    生成中: all.filter((t) => !t.archived && active.has(t.id)).length,
    分支: all.filter((t) => !t.archived && t.parentId).length,
    已归档: all.filter((t) => t.archived).length,
    全部: all.length,
  };
  return (
    <>
      <div className="project-session-filters">
        <SearchInput
          type="search"
          aria-label="搜索本项目会话"
          placeholder="搜索本项目的标题、提问和回答"
          value={view.query}
          maxLength={200}
          onChange={(e) => change({ query: e.target.value })}
        />
        <NativeSelect
          aria-label="项目会话筛选"
          value={view.filter}
          onChange={(e) => change({ filter: e.target.value as Filter })}
        >
          {filters.map((x) => (
            <option key={x} value={x}>
              {x} · {filterCounts[x]}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="项目会话排序"
          value={view.sort}
          onChange={(e) =>
            change({ sort: e.target.value as ProjectViewState["sort"] })
          }
        >
          <option value="updated">最近更新</option>
          <option value="title">标题排序</option>
        </NativeSelect>
      </div>
      {!done ? (
        <PageLoading variant="section" label="正在搜索本项目" />
      ) : term && result?.term === term && result.error ? (
        <div className="project-empty" role="alert">
          {result.error}
          <button
            className="btn"
            onClick={() => {
              setResult(undefined);
              retry((n) => n + 1);
            }}
          >
            重新搜索
          </button>
        </div>
      ) : !rows.length ? (
        <div className="project-empty">
          <Folder size={30} />
          <strong>
            {!all.length ? "还没有项目会话" : "没有符合条件的会话"}
          </strong>
          <span>
            {!all.length
              ? "从一个独立对话开始，在需要时通过 @ 主动引用资料。"
              : "试试清除搜索或切换筛选。"}
          </span>
          {!all.length ? (
            <button className="btn primary" onClick={start}>
              <Plus size={15} />
              新建对话
            </button>
          ) : (
            <button
              className="btn"
              onClick={() => change({ query: "", filter: "未归档" })}
            >
              清除筛选
            </button>
          )}
        </div>
      ) : (
        <div className="project-session-list" aria-label="项目完整会话列表">
          {rows.map((t) => {
            const m = meta.get(t.id);
            return (
              <ThreadMenu
                className="project-session-row"
                key={t.id}
                thread={t}
                {...{ list, edit, refresh, report, open }}
              >
                <button
                  className="project-session-title"
                  title={t.title}
                  onClick={() => open(t)}
                >
                  {t.parentId && <GitBranch size={14} />}
                  <span>{t.title}</span>
                </button>
                <div className="project-session-badges">
                  {t.pinned && <Badge tone="blue">置顶</Badge>}
                  {active.has(t.id) && <Badge tone="green">生成中</Badge>}
                  {!!m?.queued && <Badge tone="orange">排队 {m.queued}</Badge>}
                  {t.archived && <Badge>已归档</Badge>}
                  {t.parentId && <Badge>分支</Badge>}
                  {!active.has(t.id) &&
                    ["已停止", "失败"].includes(m?.status ?? "") && (
                      <Badge tone={m?.status === "失败" ? "orange" : ""}>
                        {m?.status}
                      </Badge>
                    )}
                </div>
                <time title={new Date(t.updated).toLocaleString("zh-CN")}>
                  {label(t.updated)}
                </time>
              </ThreadMenu>
            );
          })}
        </div>
      )}
    </>
  );
}

/** 手写规则仅保存本机版本，保存不发送、不修改模型系统提示。 */
function Instructions({
  id,
  instructions,
  refresh,
}: {
  id: string;
  instructions: ProjectInstructions;
  refresh: () => void;
}) {
  const [base, setBase] = useState(instructions),
    [text, setText] = useState(instructions.text);
  const [error, fail] = useState(""),
    [notice, note] = useState(""),
    [busy, wait] = useState(false);
  const dirty = text !== base.text;
  useEffect(() => {
    if (!dirty && base.revision !== instructions.revision) {
      setBase(instructions);
      setText(instructions.text);
    }
  }, [instructions, base.revision, dirty]);
  /** 只提交确切的原始版本；并行编辑时保留当前草稿供本人核对。 */
  async function save() {
    if (busy || !dirty) return;
    wait(true);
    fail("");
    note("");
    try {
      const current = await call({
        op: "chatSaveProjectInstructions",
        id,
        revision: base.revision,
        text,
      });
      setBase(current);
      setText(current.text);
      note("已保存 v" + current.revision + "。旧引用需要重新选择。");
      refresh();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="project-instructions">
      <div className="management-heading">
        <div>
          <h3>项目指令</h3>
          <p>手写项目常用要求，作为可预览的资料，不自动加入模型上下文。</p>
        </div>
        <Badge>版本 {base.revision}</Badge>
      </div>
      <label htmlFor="project-instructions">指令内容</label>
      <textarea
        id="project-instructions"
        aria-label="项目指令内容"
        value={text}
        disabled={busy}
        maxLength={20000}
        placeholder="例如：引用接口时注明来源；涉及数据兼容的改动先列出影响。"
        onChange={(e) => {
          setText(e.target.value);
          note("");
        }}
      />
      <p className="note">
        引用时在项目对话输入
        @，选择「项目指令」，预览确认后发送。修改指令后，未发送的旧版本引用将被拦截。换机包不自动迁移指令。
      </p>
      {base.revision !== instructions.revision && dirty && (
        <p className="warn">
          其他位置已更新指令，复制当前草稿后可载入最新版本。
        </p>
      )}
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="positive">
          {notice}
        </p>
      )}
      <div className="project-inline-actions">
        <button
          className="btn"
          disabled={busy || (!dirty && base.revision === instructions.revision)}
          onClick={() => {
            setBase(instructions);
            setText(instructions.text);
            fail("");
            note("");
          }}
        >
          恢复已保存版本
        </button>
        <button
          className="btn primary"
          disabled={busy || !dirty}
          onClick={() => void save()}
        >
          {busy ? "保存中…" : "保存指令"}
        </button>
      </div>
    </div>
  );
}

/** 只显示当前项目作用域，复用现有候选确认和版本化治理。 */
function ProjectMemory({
  scope,
  refresh,
}: {
  scope: string;
  refresh: () => void;
}) {
  const [error, fail] = useState("");
  /** 失败仍保留编辑输入；项目资料变更后同步数量。 */
  async function run(fn: () => Promise<void>) {
    fail("");
    try {
      await fn();
    } catch (e) {
      fail((e as Error).message);
    }
  }
  return (
    <div className="project-memory review-pane">
      <div className="management-heading">
        <div>
          <h3>项目记忆</h3>
          <p>候选需本人确认；仅当前项目的有效记忆可供明确引用。</p>
        </div>
      </div>
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      <Memories
        scope={scope}
        orphaned={false}
        clear={() => {}}
        run={run}
        refresh={async () => refresh()}
      />
    </div>
  );
}

/** 项目设置明确归档与删除的范围，不将清理原件混入分组操作。 */
function ProjectSettings({
  project,
  list,
  detail,
  edit,
  refresh,
  report,
  folders,
  templates,
}: Shared & {
  templates: Props["templates"];
  detail: ChatProjectDetail;
  edit: (d: ChatDialog) => void;
  folders: () => void;
}) {
  const a = useProjectActions({
    project,
    list,
    edit,
    refresh,
    report,
    folders,
  });
  return (
    <div className="project-settings-list">
      <div className="management-row">
        <div>
          <b>项目名称</b>
          <small>{project.name}</small>
        </div>
        <button className="btn" onClick={a.rename}>
          <Pencil size={14} />
          重命名
        </button>
      </div>
      <div className="management-row">
        <div>
          <b>项目置顶</b>
          <small>仅改变侧栏展示位置，不影响项目内的会话置顶。</small>
        </div>
        <button className="btn" onClick={() => void a.pin()}>
          {project.pinned ? <PinOff size={14} /> : <Pin size={14} />}{" "}
          {project.pinned ? "取消置顶" : "置顶项目"}
        </button>
      </div>
      <div className="management-row">
        <div>
          <b>项目偏好与模板</b>
          <small>为本项目覆盖默认回答方式、分支名、提交信息与合并请求说明。</small>
        </div>
        <div className="line">
          <button className="btn" onClick={() => templates("personal")}>
            个性化
          </button>
          <button className="btn" onClick={() => templates("git")}>
            Git 模板
          </button>
        </div>
      </div>
      {a.blocked && (
        <p role="status" className="warn">
          项目有生成或排队消息，请先处理后再归档或删除。
        </p>
      )}
      <div className="management-row">
        <div>
          <b>归档全部会话</b>
          <small>
            {a.unarchived} 条未归档（含 {a.pinned} 条置顶），保留项目和资料。
          </small>
        </div>
        <button
          className="btn"
          disabled={a.blocked || !a.unarchived}
          onClick={a.archive}
        >
          <Archive size={14} />
          归档全部对话
        </button>
      </div>
      <div className="management-row">
        <div>
          <b>删除项目</b>
          <small>
            解除 {detail.project.folders.length}{" "}
            个目录绑定，移除指令，停用项目知识授权和记忆。保留会话、附件和磁盘原件。
          </small>
        </div>
        <button
          className="btn danger"
          disabled={a.blocked}
          onClick={() => void a.remove()}
        >
          <Trash2 size={14} />
          删除项目
        </button>
      </div>
    </div>
  );
}

/** 点击名称进入完整管理页。筛选、排序、页签和返回位置在本窗口按项目隔离。 */
export function ChatProjectPage({
  project,
  list,
  initial,
  templates,
  save,
  start,
  open,
  refresh,
  report,
}: Props) {
  const [view, setView] = useState(initial);
  const [info, setInfo] = useState<ChatProjectDetail>();
  const [attempt, reload] = useState(0),
    [error, fail] = useState(""),
    [dialog, edit] = useState<ChatDialog>();
  const [folderKey, resetFolders] = useState(0);
  const content = useRef<HTMLDivElement>(null),
    returnScroll = useRef<number | null>(initial.scroll);
  useEffect(() => {
    let active = true;
    fail("");
    void call({ op: "chatProjectDetail", id: project.id }).then(
      (x) => {
        if (active) setInfo(x);
      },
      (e) => {
        if (active) fail(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [project.id, attempt]);
  /** 各页签加载后再恢复滚动，避免异步搜索暂未返回时位置被截为零。 */
  function restore() {
    if (returnScroll.current !== null && content.current) {
      const y = returnScroll.current;
      returnScroll.current = null;
      content.current.scrollTop = y;
    }
  }
  useLayoutEffect(() => {
    if (view.tab !== "会话" && info) restore();
  }, [view.tab, info]);
  /** 主动换页签、搜索或筛选时回到首行。返回同项目则采用上次保存的位置。 */
  function change(patch: Partial<ProjectViewState>) {
    const next = { ...view, ...patch, scroll: 0 };
    returnScroll.current = null;
    setView(next);
    save(next);
    content.current?.scrollTo(0, 0);
  }
  /** 统一刷新详情和会话索引；文件夹编辑器重载当前绑定而不是保留过期草稿。 */
  function sync() {
    reload((n) => n + 1);
    refresh();
  }
  const shared = { project, list, refresh: sync, report };
  return (
    <section
      className="chat-project-page"
      aria-label={"项目详情 " + project.name}
    >
      <header className="project-page-head">
        <div>
          <Folder size={23} />
          <h2>{project.name}</h2>
          {info && <small>{info.project.folders.length} 个源文件夹</small>}
        </div>
        <button className="btn primary" onClick={start}>
          <Plus size={16} />
          新建对话
        </button>
      </header>
      <ManagementTabs
        items={tabs}
        selected={view.tab}
        choose={(tab) => change({ tab })}
        label="项目详情页签"
      />
      <div
        className="project-page-content"
        ref={content}
        role="tabpanel"
        aria-label={view.tab}
        onScroll={(e) => {
          if (returnScroll.current === null)
            save({ ...view, scroll: e.currentTarget.scrollTop });
        }}
      >
        {view.tab === "会话" ? (
          <Sessions
            {...shared}
            {...{ view, change, start, open, edit, restore }}
          />
        ) : error ? (
          <div className="warn" role="alert">
            {error}
            <button className="btn" onClick={sync}>
              <RefreshCw size={14} />
              重新读取
            </button>
          </div>
        ) : !info ? (
          <PageLoading variant="section" label="正在读取项目资料" />
        ) : view.tab === "源文件夹" ? (
          <>
            <div className="management-heading">
              <div>
                <h3>管理源文件夹</h3>
                <p>保存后生效。移除绑定会保留原文件。</p>
              </div>
            </div>
            <ProjectEditor
              key={folderKey}
              projectId={project.id}
              embedded
              close={() => resetFolders((n) => n + 1)}
              done={() => {
                resetFolders((n) => n + 1);
                sync();
              }}
            />
          </>
        ) : view.tab === "项目指令" ? (
          <Instructions
            id={project.id}
            instructions={info.instructions}
            refresh={sync}
          />
        ) : view.tab === "项目记忆" ? (
          <ProjectMemory key={info.scope} scope={info.scope} refresh={sync} />
        ) : (
          <ProjectSettings
            {...shared}
            templates={templates}
            detail={info}
            edit={edit}
            folders={() => change({ tab: "源文件夹" })}
          />
        )}
      </div>
      {dialog && (
        <ChatActionDialog
          dialog={dialog}
          close={() => edit(undefined)}
          done={() => {
            edit(undefined);
            sync();
          }}
        />
      )}
    </section>
  );
}
