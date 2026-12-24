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
import {
  label,
  type ChatProject,
  type ChatThread,
  type ChatReplies,
} from "../../../../packages/protocol/src";
import { Field, Icon, NativeSelect, Sheet } from "./components";
import { ProjectEditor } from "./project-folders";

const { call } = window.hub;

/** 历史列表可独立滚动，菜单在顶层显示以避免被滚动区裁剪。 */
function More({ label, children }: { label: string; children: ReactNode }) {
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
          const box = menu.current!;
          const rect = e.currentTarget.getBoundingClientRect();
          box.showPopover();
          box.style.left =
            Math.min(rect.left, window.innerWidth - box.offsetWidth - 10) +
            "px";
          box.style.top =
            Math.min(rect.bottom, window.innerHeight - box.offsetHeight - 10) +
            "px";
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

type Dialog = {
  title: string;
  detail?: string;
  danger?: boolean;
  initial?: string;
  move?: boolean;
  submit: (value: string) => Promise<unknown>;
};

/** 重命名、移动和破坏性操作统一使用带键盘支持的确认框。 */
function Edit({
  dialog,
  projects,
  close,
  done,
}: {
  dialog: Dialog;
  projects: ChatProject[];
  close: () => void;
  done: () => void;
}) {
  const [value, set] = useState(dialog.initial ?? "");
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  /** 操作失败保留输入，重名等错误可直接在原地修正。 */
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
      close={close}
      foot={
        <>
          <button className="btn" onClick={close}>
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

type Props = {
  list: ChatReplies["chatList"];
  active?: string;
  archive: boolean;
  open: (thread: ChatThread) => void;
  start: (project?: string) => void;
  showArchive: (value: boolean) => void;
  refresh: () => void;
  report: (message: string) => void;
};

/** 项目、置顶与最近对话共用一份本机索引。归档视图只显示已归档记录。 */
export function ChatHistory({
  list,
  active,
  archive,
  open,
  start,
  showArchive,
  refresh,
  report,
}: Props) {
  const { threads, projects, running } = list;
  const [dialog, edit] = useState<Dialog>();
  const [editing, editProject] = useState<ChatProject | "new">();
  const [collapsed, collapse] = useState<string[]>([]);
  const [query, search] = useState("");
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
  const pinned = filtered.filter((t) => t.pinned);
  const recent = filtered.filter((t) => !t.pinned && !t.projectId);

  /** 轻量操作成功后统一刷新，失败不改变当前会话。 */
  async function change(work: Promise<unknown>) {
    try {
      await work;
      refresh();
    } catch (e) {
      report((e as Error).message);
    }
  }

  /** 归档移动不删除数据，永久删除始终单独确认。 */
  function row(t: ChatThread) {
    const busy = running.includes(t.id);
    return (
      <div
        key={t.id}
        className={"chat-entry" + (active === t.id ? " current" : "")}
      >
        <button
          className="chat-link"
          aria-current={active === t.id ? "page" : undefined}
          title={t.title}
          onClick={() => open(t)}
        >
          {busy ? (
            <Loading />
          ) : t.parentId ? (
            <GitBranch size={14} />
          ) : null}
          <span>{t.title}</span>
          <time>{label(t.updated)}</time>
        </button>
        <More label={"管理对话 " + t.title}>
          {!t.archived && (
            <button
              onClick={() =>
                change(
                  call({
                    op: "chatUpdate",
                    id: t.id,
                    data: { pinned: !t.pinned },
                  }),
                )
              }
            >
              {t.pinned ? <PinOff size={15} /> : <Pin size={15} />}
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
          <button
            onClick={() =>
              edit({
                title: "移动到项目",
                move: true,
                initial: t.projectId ?? "",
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
          <button
            disabled={busy}
            onClick={() =>
              change(
                call({
                  op: "chatUpdate",
                  id: t.id,
                  data: { archived: !t.archived },
                }),
              )
            }
          >
            {t.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
            {t.archived ? "恢复对话" : "归档对话"}
          </button>
          <button
            className="danger"
            disabled={busy}
            onClick={() =>
              edit({
                title: "删除对话？",
                detail:
                  "将永久删除「" +
                  t.title +
                  "」和其中的消息，已创建的分支会保留。",
                danger: true,
                submit: () => call({ op: "chatDelete", id: t.id }),
              })
            }
          >
            <Trash2 size={15} />
            删除对话
          </button>
        </More>
      </div>
    );
  }

  /** 两个新建入口共用支持本机源文件夹的编辑器。 */
  function createProject() {
    editProject("new");
  }

  /** 折叠不影响检索，搜索时自动展开命中项目。 */
  function project(p: ChatProject) {
    const children = filtered.filter((t) => !t.pinned && t.projectId === p.id);
    if (term && !children.length && !p.name.toLowerCase().includes(term))
      return null;
    const expanded = !!term || !collapsed.includes(p.id);
    return (
      <div key={p.id}>
        <div className="chat-project chat-entry">
          <button
            className="chat-link"
            title={p.name}
            aria-expanded={expanded}
            onClick={() =>
              collapse(
                expanded
                  ? [...collapsed, p.id]
                  : collapsed.filter((id) => id !== p.id),
              )
            }
          >
            <ChevronRight size={13} />
            <Folder size={15} />
            <span>{p.name}</span>
            {p.pinned && <Pin size={12} />}
          </button>
          <Icon
            i={Plus}
            size={15}
            label={"在 " + p.name + " 中新建对话"}
            onClick={() => {
              search("");
              start(p.id);
              collapse(collapsed.filter((id) => id !== p.id));
            }}
          />
          <More label={"管理项目 " + p.name}>
            <button onClick={() => editProject(p)}>
              <FolderInput size={15} />
              管理源文件夹
            </button>
            <button
              onClick={() =>
                change(call({ op: "chatProject", ...p, pinned: !p.pinned }))
              }
            >
              {p.pinned ? <PinOff size={15} /> : <Pin size={15} />}
              {p.pinned ? "取消置顶" : "置顶项目"}
            </button>
            <button
              onClick={() =>
                edit({
                  title: "重命名项目",
                  initial: p.name,
                  submit: (name) => call({ op: "chatProject", ...p, name }),
                })
              }
            >
              <Pencil size={15} />
              重命名
            </button>
            <button
              onClick={() =>
                edit({
                  title: "归档项目中的对话？",
                  detail:
                    "将归档「" +
                    p.name +
                    "」下的全部对话，包括置顶对话。项目会保留。",
                  submit: () => call({ op: "chatArchiveProject", id: p.id }),
                })
              }
            >
              <Archive size={15} />
              归档全部对话
            </button>
            <button
              className="danger"
              onClick={() =>
                edit({
                  title: "删除项目？",
                  danger: true,
                  detail:
                    "将删除分组「" +
                    p.name +
                    "」及其文件夹绑定。保留原文件、对话和归档记录。",
                  submit: () => call({ op: "chatRemoveProject", id: p.id }),
                })
              }
            >
              <Trash2 size={15} />
              删除项目
            </button>
          </More>
        </div>
        {expanded && <div className="chat-children">{children.map(row)}</div>}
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
                onClick={createProject}
              />
            </div>
            {projects.map(project)}
            {!projects.length && !term && (
              <button className="chat-no-project" onClick={createProject}>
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
        <Edit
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
