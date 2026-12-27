import { Loading, PageLoading } from "./loading";
import { SearchInput } from "./search-input";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderInput,
  FolderPlus,
  GitBranch,
  Pencil,
  Pin,
  PinOff,
  Plus,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import type {
  ChatProject,
  ChatThread,
  ChatReplies,
} from "../../../../packages/protocol/src";
import { chatRelativeTime } from "./chat-time";
import { Field, Icon, NativeSelect, Sheet } from "./components";
import { ProjectEditor } from "./project-folders";

const { call } = window.hub;
type ChatList = ChatReplies["chatList"];

/** 历史列表与项目详情共用菜单，使用顶层弹层避免被滚动容器裁剪。 */
export function More({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  return (
    <>
      <Icon
        i={Ellipsis}
        size={16}
        label={label}
        cls="chat-more"
        aria-haspopup="true"
        onClick={(e) => {
          const box = menu.current!,
            rect = e.currentTarget.getBoundingClientRect();
          box.showPopover();
          box.style.left =
            Math.max(
              8,
              Math.min(rect.left, window.innerWidth - box.offsetWidth - 10),
            ) + "px";
          box.style.top =
            Math.max(
              8,
              Math.min(rect.bottom, window.innerHeight - box.offsetHeight - 10),
            ) + "px";
          box.querySelector("button")?.focus({ preventScroll: true });
        }}
      />
      <div
        className="chat-menu"
        ref={menu}
        popover="auto"
        onClick={() => menu.current?.hidePopover()}
      >
        {children}
      </div>
    </>
  );
}

export type ChatDialog = {
  title: string;
  detail?: string;
  danger?: boolean;
  initial?: string;
  move?: boolean;
  submit: (value: string) => Promise<unknown>;
};

/** 重命名、移动和影响历史的操作统一使用确认框，失败保留输入。 */
export function ChatActionDialog({
  dialog,
  projects,
  close,
  done,
}: {
  dialog: ChatDialog;
  projects: ChatProject[];
  close: () => void;
  done: () => void;
}) {
  const [value, set] = useState(dialog.initial ?? ""),
    [error, fail] = useState(""),
    [busy, setBusy] = useState(false);
  /** 完成后刷新当前清单。不关闭尚未成功的确认。 */
  async function save() {
    if (busy) return;
    setBusy(true);
    try {
      await dialog.submit(value.trim());
      done();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Sheet
      center
      title={dialog.title}
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          <button className="btn" disabled={busy} onClick={close}>
            取消
          </button>
          <button
            className={"btn " + (dialog.danger ? "danger" : "primary")}
            disabled={
              busy ||
              (!dialog.move && dialog.initial !== undefined && !value.trim())
            }
            onClick={save}
          >
            {dialog.danger ? "确认删除" : "确定"}
          </button>
        </>
      }
    >
      {dialog.detail && <p>{dialog.detail}</p>}
      {dialog.move ? (
        <Field title="目标项目">
          <NativeSelect
            aria-label="目标项目"
            value={value}
            onChange={(e) => set(e.target.value)}
          >
            <option value="">无项目</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
      ) : (
        dialog.initial !== undefined && (
          <input
            aria-label={dialog.title}
            maxLength={100}
            value={value}
            autoFocus
            onChange={(e) => set(e.target.value)}
            onKeyDown={(e) => {
              if (
                !e.nativeEvent.isComposing &&
                e.key === "Enter" &&
                value.trim()
              )
                void save();
            }}
          />
        )
      )}
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
    </Sheet>
  );
}

/** 当前有生成或者尚未处理的排队消息时，阻止会话及项目的归档、移动、删除。 */
export function chatBlocked(list: ChatList, id: string) {
  return (
    list.running.includes(id) || !!list.meta.find((m) => m.id === id)?.queued
  );
}
type Actions = {
  list: ChatList;
  edit: (dialog: ChatDialog) => void;
  refresh: () => void;
  report: (message: string) => void;
};
type ThreadActions = Actions & {
  thread: ChatThread;
  open: (thread: ChatThread) => void;
};

/** 侧栏与完整项目列表共享操作和影响提示，避免两套行为。 */
export function ThreadMenu({
  thread: t,
  list,
  edit,
  refresh,
  report,
  open,
}: ThreadActions) {
  const blocked = chatBlocked(list, t.id),
    meta = list.meta.find((m) => m.id === t.id);
  const branches = list.threads.filter((x) => x.parentId === t.id).length;
  /** 所有轻量操作都刷新同一个会话索引。 */
  async function change(work: Promise<unknown>) {
    try {
      await work;
      refresh();
    } catch (e) {
      report((e as Error).message);
    }
  }
  /** 明确复制到最后一个已完成轮次，不把生成中的内容当成可用结果。 */
  async function branch() {
    try {
      const read = await call({ op: "chatRead", id: t.id });
      const turn = read.turns.findLast((x) => x.status === "已完成");
      if (!turn) throw Error("没有可创建分支的已完成回答");
      const id = await call({
        op: "chatFork",
        id: t.id,
        turnId: turn.id,
        before: false,
      });
      open((await call({ op: "chatRead", id })).thread);
      refresh();
    } catch (e) {
      report((e as Error).message);
    }
  }
  /** 阻止在生成和排队期间改变访问边界；归档只读且恢复时不重新置顶。 */
  function archive() {
    if (t.archived)
      return void change(
        call({ op: "chatUpdate", id: t.id, data: { archived: false } }),
      );
    edit({
      title: "归档对话？",
      detail:
        "将归档「" +
        t.title +
        "」" +
        (t.pinned ? "（置顶将取消）" : "") +
        "。1 条会话，正文和附件保留，恢复后可继续。",
      submit: () =>
        call({ op: "chatUpdate", id: t.id, data: { archived: true } }),
    });
  }
  const reason = blocked ? "请先停止生成并处理排队消息" : undefined;
  return (
    <More label={"管理对话 " + t.title}>
      {!t.archived && (
        <button
          onClick={() =>
            void change(
              call({ op: "chatUpdate", id: t.id, data: { pinned: !t.pinned } }),
            )
          }
        >
          {t.pinned ? <PinOff size={15} /> : <Pin size={15} />}{" "}
          {t.pinned ? "取消置顶" : "置顶对话"}
        </button>
      )}
      <button
        onClick={() =>
          edit({
            title: "重命名对话",
            initial: t.title,
            submit: (title) =>
              call({ op: "chatUpdate", id: t.id, data: { title } }),
          })
        }
      >
        <Pencil size={15} />
        重命名
      </button>
      <button onClick={() => void branch()} disabled={!meta?.turns}>
        <GitBranch size={15} />
        从最后完成回答创建分支
      </button>
      <button
        disabled={blocked}
        title={reason}
        onClick={() =>
          edit({
            title: "移动到项目",
            move: true,
            initial: t.projectId ?? "",
            detail:
              "只移动这一条会话，历史随会话保留，已有分支仍在原处。旧项目草稿不会带入，发送及继续原生 Codex 时重新核验引用和目标项目权限。",
            submit: (value) =>
              call({
                op: "chatUpdate",
                id: t.id,
                data: { projectId: value || null },
              }),
          })
        }
      >
        <FolderInput size={15} />
        移动到项目
      </button>
      <button disabled={blocked} title={reason} onClick={archive}>
        {t.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}{" "}
        {t.archived ? "恢复对话" : "归档对话"}
      </button>
      <button
        className="danger"
        disabled={blocked}
        title={reason}
        onClick={() =>
          edit({
            title: "删除对话？",
            danger: true,
            detail:
              "将永久删除「" +
              t.title +
              "」及其中 " +
              (meta?.turns ?? 0) +
              " 轮消息、" +
              (meta?.attachments ?? 0) +
              " 份本机附件副本，" +
              branches +
              " 条独立分支保留。不能撤回已经发给供应商的内容。若有开发副本，本机会保留文件，但删除后无法通过对话恢复。",
            submit: () =>
              call({
                op: "chatDelete",
                id: t.id,
                expected: {
                  title: t.title,
                  turns: meta?.turns ?? 0,
                  attachments: meta?.attachments ?? 0,
                  branches,
                },
              }),
          })
        }
      >
        <Trash2 size={15} />
        删除对话
      </button>
    </More>
  );
}

type ProjectActions = Actions & { project: ChatProject; folders: () => void };
/** 项目详情设置与侧栏菜单使用相同的变更说明和保护逻辑。 */
export function useProjectActions({
  project: p,
  list,
  edit,
  refresh,
  report,
  folders,
}: ProjectActions) {
  const affected = list.threads.filter((t) => t.projectId === p.id),
    unarchived = affected.filter((t) => !t.archived),
    pinned = unarchived.filter((t) => t.pinned).length,
    blocked = affected.some((t) => chatBlocked(list, t.id));
  /** 不以列表名称推断项目身份。仅提交已有编号。 */
  async function pin() {
    try {
      await call({
        op: "chatProject",
        id: p.id,
        name: p.name,
        pinned: !p.pinned,
      });
      refresh();
    } catch (e) {
      report((e as Error).message);
    }
  }
  /** 批量归档必须一并确认所有未归档会话，包含置顶。 */
  async function archive() {
    try {
      const d = await call({ op: "chatProjectDetail", id: p.id });
      edit({
        title: "归档项目中的对话？",
        detail:
          "将归档「" +
          d.project.name +
          "」下 " +
          (d.threadCount - d.archivedCount) +
          " 条会话（包含 " +
          d.pinnedCount +
          " 条置顶会话）。项目、指令、目录和附件均保留，可逐条恢复。",
        submit: () =>
          call({ op: "chatArchiveProject", id: p.id, stamp: d.archiveStamp }),
      });
    } catch (e) {
      report((e as Error).message);
    }
  }
  /** 删除前从同一个项目详情读取准确绑定和资料数量，不读取文件正文。 */
  async function remove() {
    try {
      const d = await call({ op: "chatProjectDetail", id: p.id });
      edit({
        title: "删除项目？",
        danger: true,
        detail:
          "将解除「" +
          p.name +
          "」的 " +
          d.project.folders.length +
          " 个目录绑定，" +
          (d.instructions.text.trim()
            ? "移除已保存的项目指令（可先复制）；"
            : "") +
          "停用 " +
          d.knowledgeCount +
          " 个知识来源，" +
          d.memoryCount +
          " 条项目记忆作为失效记录可在资源管理清理。保留 " +
          d.threadCount +
          " 条对话（含 " +
          d.archivedCount +
          " 条归档）及附件和磁盘原件。会话转为无项目，独立分支不删除；重建同名项目不会继承授权。若有开发副本，文件会保留，但不能通过新项目继续开发。",
        submit: () =>
          call({ op: "chatRemoveProject", id: p.id, stamp: d.removeStamp }),
      });
    } catch (e) {
      report((e as Error).message);
    }
  }
  return {
    blocked,
    unarchived: unarchived.length,
    pinned,
    folders,
    pin,
    archive,
    remove,
    rename: () =>
      edit({
        title: "重命名项目",
        initial: p.name,
        submit: (name) =>
          call({ op: "chatProject", id: p.id, name, pinned: p.pinned }),
      }),
  };
}

/** 展开箭头、新建、项目管理菜单与名称进入详情各自独立。 */
function ProjectMenu(props: ProjectActions) {
  const p = props.project,
    a = useProjectActions(props),
    reason = a.blocked ? "请先处理项目内生成和排队消息" : undefined;
  return (
    <More label={"管理项目 " + p.name}>
      <button onClick={a.folders}>
        <FolderInput size={15} />
        管理源文件夹
      </button>
      <button onClick={() => void a.pin()}>
        {p.pinned ? <PinOff size={15} /> : <Pin size={15} />}{" "}
        {p.pinned ? "取消置顶" : "置顶项目"}
      </button>
      <button onClick={a.rename}>
        <Pencil size={15} />
        重命名
      </button>
      <button
        disabled={a.blocked || !a.unarchived}
        title={reason}
        onClick={a.archive}
      >
        <Archive size={15} />
        归档全部对话
      </button>
      <button
        className="danger"
        disabled={a.blocked}
        title={reason}
        onClick={() => void a.remove()}
      >
        <Trash2 size={15} />
        删除项目
      </button>
    </More>
  );
}

type Props = {
  list: ChatList;
  now: number;
  active?: string;
  activeProject?: string;
  archive: boolean;
  open: (thread: ChatThread) => void;
  openProject: (id: string) => void;
  start: (project?: string) => void;
  showArchive: (value: boolean) => void;
  refresh: () => void;
  report: (message: string) => void;
};

/** 侧栏只展示快捷入口；项目页负责完整列表和项目资料。全局搜索仍跨项目。 */
export function ChatHistory({
  list,
  now,
  active,
  activeProject,
  archive,
  open,
  openProject,
  start,
  showArchive,
  refresh,
  report,
}: Props) {
  const { threads, projects, running } = list;
  const [dialog, edit] = useState<ChatDialog>();
  const [editing, editProject] = useState<ChatProject | "new">();
  const [collapsed, collapse] = useState<string[]>([]);
  const [searchCollapsed, collapseSearch] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  function search(value: string) {
    setQuery(value);
    collapseSearch([]);
  }
  const [result, setResult] = useState<{
    term: string;
    matches: Set<string>;
  }>();
  const term = query.trim().toLowerCase();
  useEffect(() => {
    if (!term) return;
    let active = true;
    const timer = setTimeout(() => {
      void call({ op: "chatSearch", query: term })
        .then((ids) => {
          if (active) setResult({ term, matches: new Set(ids) });
        })
        .catch((e) => {
          if (active) report(e.message);
        });
    }, 120);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [term, threads, report]);
  const filtered = threads.filter(
    (t) =>
      t.archived === archive &&
      (!term ||
        (result?.term === term && result.matches.has(t.id)) ||
        projects.some(
          (p) => p.id === t.projectId && p.name.toLowerCase().includes(term),
        )),
  );
  const pinned = filtered.filter((t) => t.pinned),
    recent = filtered.filter((t) => !t.pinned && !t.projectId);
  const actions = { list, edit, refresh, report };
  /** 单条快捷入口不重复展示已置顶的项目会话。 */
  function row(t: ChatThread) {
    return (
      <div
        key={t.id}
        className={"chat-entry" + (active === t.id ? " current" : "")}
      >
        <button
          className="chat-link"
          title={t.title}
          aria-current={active === t.id ? "page" : undefined}
          onClick={() => open(t)}
        >
          {list.pendingApprovals?.[t.id] ? (
            <strong className="chat-approval-count">待批 {list.pendingApprovals[t.id]}</strong>
          ) : running.includes(t.id) ? (
            <Loading />
          ) : t.parentId ? (
            <GitBranch size={14} />
          ) : null}
          <span>{t.title}</span>
          <time>{chatRelativeTime(t.updated, now)}</time>
        </button>
        <ThreadMenu {...actions} thread={t} open={open} />
      </div>
    );
  }
  /** 展开仅影响侧栏；全局搜索展示全部命中，而默认预览最近三条未置顶会话和所有待批项。 */
  function project(p: ChatProject) {
    const children = filtered.filter((t) => !t.pinned && t.projectId === p.id);
    if (
      term &&
      !children.length &&
      !p.name.toLowerCase().includes(term) &&
      !pinned.some((t) => t.projectId === p.id)
    )
      return null;
    const expanded = !(term ? searchCollapsed : collapsed).includes(p.id);
    const preview = term ? children : children.filter((t, i) => i < 3 || list.pendingApprovals?.[t.id]);
    const pending = children.reduce((n, t) => n + (list.pendingApprovals?.[t.id] ?? 0), 0);
    const count = threads.filter(
      (t) => t.projectId === p.id && !t.archived,
    ).length;
    return (
      <div key={p.id} className="chat-project-group">
        <div
          className={
            "chat-project chat-entry" +
            (activeProject === p.id ? " current" : "")
          }
        >
          <button
            className="icon project-toggle"
            title={expanded ? "折叠项目" : "展开项目"}
            aria-label={(expanded ? "折叠项目 " : "展开项目 ") + p.name}
            aria-expanded={expanded}
            onClick={() =>
              (term ? collapseSearch : collapse)((old) =>
                expanded ? [...old, p.id] : old.filter((id) => id !== p.id),
              )
            }
          >
            <ChevronRight size={13} />
          </button>
          <button
            className="chat-link project-link"
            title={p.name}
            aria-current={activeProject === p.id ? "page" : undefined}
            onClick={() => openProject(p.id)}
          >
            <Folder size={15} />
            <span>{p.name}</span>
            {!expanded && pending > 0 && (
              <strong className="chat-approval-count">待批 {pending}</strong>
            )}
            {p.pinned && <Pin size={12} />}
          </button>
          <Icon
            i={Plus}
            size={15}
            label={"在 " + p.name + " 中新建对话"}
            onClick={() => {
              search("");
              start(p.id);
              collapse((old) => old.filter((id) => id !== p.id));
            }}
          />
          <ProjectMenu
            {...actions}
            project={p}
            folders={() => editProject(p)}
          />
        </div>
        {expanded && (
          <div className="chat-children">
            {preview.map(row)}
            {!!count && !term && (
              <button
                className="chat-project-all"
                aria-label={"查看全部 " + p.name}
                onClick={() => openProject(p.id)}
              >
                查看全部 · {count}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <nav className="chat-history" aria-label="对话列表">
      <button
        className="chat-new"
        aria-label="新建对话"
        onClick={() => {
          search("");
          start();
        }}
      >
        <SquarePen size={16} />
        新建对话
        <kbd>{navigator.platform.includes("Mac") ? "⌘ N" : "Ctrl N"}</kbd>
      </button>
      <div className="chat-search">
        <SearchInput
          type="search"
          aria-label="搜索对话"
          placeholder="搜索对话"
          maxLength={200}
          value={query}
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") search("");
          }}
        />
        {term && (
          <Icon i={X} size={13} label="清除搜索" onClick={() => search("")} />
        )}
      </div>
      <div className="chat-groups">
        {archive ? (
          <>
            <div className="chat-category">已归档</div>
            {filtered.map(row)}
          </>
        ) : (
          <>
            {!!pinned.length && (
              <>
                <div className="chat-category">
                  <Pin size={13} />
                  置顶
                </div>
                {pinned.map(row)}
              </>
            )}
            <div className="chat-category">
              项目
              <Icon
                i={FolderPlus}
                label="新建项目"
                size={15}
                onClick={() => editProject("new")}
              />
            </div>
            {projects.map(project)}
            {!projects.length && !term && (
              <button
                className="chat-no-project"
                onClick={() => editProject("new")}
              >
                将相关对话放在一起
              </button>
            )}
            <div className="chat-category">最近对话</div>
            {recent.map(row)}
          </>
        )}
        {!filtered.length && (
          <p className="chat-no-results">
            {term
              ? result?.term === term
                ? "未找到匹配的对话"
                : <PageLoading variant="section" label="正在搜索对话" />
              : archive
                ? "暂无归档对话"
                : "暂无对话"}
          </p>
        )}
      </div>
      <button
        className="chat-archive"
        aria-label={archive ? "返回全部对话" : "已归档的对话"}
        aria-pressed={archive}
        onClick={() => {
          search("");
          showArchive(!archive);
        }}
      >
        <Archive size={16} />
        {archive ? "返回全部对话" : "已归档的对话"}
        <span>{threads.filter((t) => t.archived).length || ""}</span>
      </button>
      {editing && (
        <ProjectEditor
          projectId={editing === "new" ? undefined : editing.id}
          close={() => editProject(undefined)}
          done={(id) => {
            if (editing === "new") {
              search("");
              start(id);
            }
            editProject(undefined);
            refresh();
          }}
        />
      )}
      {dialog && (
        <ChatActionDialog
          dialog={dialog}
          projects={projects}
          close={() => edit(undefined)}
          done={() => {
            edit(undefined);
            refresh();
          }}
        />
      )}
    </nav>
  );
}
