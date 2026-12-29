import { PageLoading } from "../shared/loading";
import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  RefreshCw,
  X,
} from "lucide-react";
import type {
  ChatFolder,
  FolderProject,
} from "@orbit/protocol";
import { Icon, NativeSelect, Sheet } from "../shared/components";
import { usePagination } from "../shared/pagination";
import { SearchInput } from "../shared/search-input";
import "./project-folders.css";

const { call } = window.hub;

/** 项目菜单和资源页共用编辑器。选择、替换、移除都暂存在这一次编辑中。 */
export function ProjectEditor({
  projectId,
  close,
  done,
  embedded = false,
}: {
  projectId?: string;
  close: () => void;
  done: (id: string) => void;
  embedded?: boolean;
}) {
  const [draft] = useState(() => crypto.randomUUID());
  const [project, setProject] = useState<FolderProject>();
  const [name, rename] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const [folders, setFolders] = useState<ChatFolder[]>([]);
  const [primary, setPrimary] = useState<string | null>(null);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const ready = !projectId || !!project;
  const changed =
    name !== (project?.name ?? "") ||
    folders.length !== (project?.folders.length ?? 0) ||
    folders.some((f, i) => f.id !== project?.folders[i]?.id) ||
    primary !== (project?.primaryFolderId ?? null);
  const canSave = ready && !busy && !!name.trim() && changed;

  useEffect(() => {
    let active = true;
    // 等 Sheet 打开原生对话框后再聚焦，否则浏览器会将焦点交给关闭按钮。
    if (!projectId) nameInput.current?.focus();
    if (projectId)
      void call({ op: "chatFolders", projectId }).then(
        ([current]) => {
          if (!active) return;
          setProject(current);
          rename(current.name);
          setFolders(current.folders);
          setPrimary(current.primaryFolderId);
        },
        (e) => {
          if (active) fail(e.message);
        },
      );
    return () => {
      active = false;
      // 引擎若已重启，暂存授权随原进程一起销毁。
      void call({ op: "chatFolderDiscard", draft }).catch(() => {});
    };
  }, [projectId, draft]);

  /** 只接受系统选择器返回的目录。重绑保留原位置，取消或重复选择不丢失其他编辑。 */
  async function pick(replace?: string) {
    if (busy) return;
    wait(true);
    fail("");
    try {
      const picked = await call({
        op: "chatFolderPick",
        draft,
        projectId,
        single: !!replace,
      });
      if (!picked.length) return;
      const paths = new Set(
        folders.filter((f) => f.id !== replace).map((f) => f.path),
      );
      const additions = picked.filter((f) => {
        if (paths.has(f.path)) return false;
        paths.add(f.path);
        return true;
      });
      if (additions.length !== picked.length) fail("已跳过重复的文件夹");
      if (!additions.length) return;
      setFolders(
        replace
          ? folders.map((f) => (f.id === replace ? additions[0] : f))
          : [...folders, ...additions],
      );
      if (replace && primary === replace) setPrimary(additions[0].id);
      else if (!folders.length && !primary) setPrimary(additions[0].id);
      if (!projectId && !name.trim()) rename(additions[0].name.slice(0, 100));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }

  /** 只提交目录编号。失败时保留项目名、未保存的新增项及原始绑定。 */
  async function save() {
    if (!canSave) return;
    wait(true);
    fail("");
    try {
      const id = await call({
        op: "chatProject",
        id: projectId,
        name: name.trim(),
        pinned: project?.pinned ?? false,
        folders: {
          draft,
          previous: project?.folders.map((f) => f.id) ?? [],
          selected: folders.map((f) => f.id),
          primary,
          previousPrimary: project?.primaryFolderId ?? null,
        },
      });
      done(id);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const foot = (
    <>
      <button className="btn" disabled={busy} onClick={close}>
        {embedded ? "取消更改" : "取消"}
      </button>
      <button className="btn primary" disabled={!canSave} onClick={save}>
        {projectId ? "保存更改" : "创建项目"}
      </button>
    </>
  );
  const body = (
    <div className="project-editor">
      {ready ? (
        <>
          {!embedded && (
            <label>
              项目名称
              <span className="project-name-input">
                <Folder size={16} aria-hidden="true" />
                <input
                  ref={nameInput}
                  placeholder="输入名称，或添加文件夹自动命名"
                  maxLength={100}
                  disabled={busy}
                  value={name}
                  onChange={(e) => rename(e.target.value)}
                  onKeyDown={(e) => {
                    if (!e.nativeEvent.isComposing && e.key === "Enter")
                      void save();
                  }}
                />
              </span>
            </label>
          )}
          <div>
            <div className="project-source-label">
              源文件夹
              {folders.length ? (
                <button className="link" onClick={() => pick()} disabled={busy}>
                  <FolderPlus size={15} /> 添加文件夹
                </button>
              ) : (
                <small>可选</small>
              )}
            </div>
            {folders.length ? (
              <ul className="project-roots">
                {folders.map((f) => (
                  <li key={f.id}>
                    {f.available ? (
                      <FolderOpen size={17} />
                    ) : (
                      <AlertCircle size={17} className="root-alert" />
                    )}
                    <span>
                      <b>{f.name}</b>
                      {primary === f.id && (
                        <small className="root-primary">主目录</small>
                      )}
                      {!f.available && (
                        <small className="root-alert">不可用</small>
                      )}
                      <small title={f.path}>{f.path}</small>
                    </span>
                    {primary !== f.id && f.available && (
                      <button
                        className="link"
                        disabled={busy}
                        aria-label={"设为主目录 " + f.name}
                        onClick={() => setPrimary(f.id)}
                      >
                        设为主目录
                      </button>
                    )}
                    <button
                      className="link"
                      disabled={busy}
                      aria-label={"重新绑定 " + f.name}
                      onClick={() => pick(f.id)}
                    >
                      重新绑定
                    </button>
                    <Icon
                      i={X}
                      size={15}
                      label={"移除 " + f.name}
                      disabled={busy}
                      onClick={() => {
                        setFolders(folders.filter((x) => x.id !== f.id));
                        if (primary === f.id) setPrimary(null);
                        fail("");
                      }}
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <div className="project-add">
                在此电脑上添加文件夹
                <button className="btn" disabled={busy} onClick={() => pick()}>
                  <FolderPlus size={16} /> 添加
                </button>
              </div>
            )}
          </div>
          {!!folders.length && (
            <p className="project-primary-note">
              {primary
                ? "本地 Codex 默认在主目录直接开发，可执行命令并修改原文件。信任仅在当前进程生效。"
                : "当前未指定主目录。可以另选，也可以保持未指定。"}
              {primary && (
                <button
                  className="link"
                  disabled={busy}
                  onClick={() => setPrimary(null)}
                >
                  暂不指定主目录
                </button>
              )}
            </p>
          )}
          <p>
            {projectId
              ? "移除或重新绑定后，旧引用需要重新选择。原文件和已发送的副本会保留。"
              : "可在对话中用 @ 选择文件并预览。"}
          </p>
        </>
      ) : (
        !error && <PageLoading variant="section" label="正在检查文件夹" />
      )}
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
    </div>
  );
  return embedded ? (
    <div className="project-editor-inline">
      {body}
      {changed && <div className="project-inline-actions">{foot}</div>}
    </div>
  ) : (
    <Sheet
      center
      title={projectId ? "管理源文件夹" : "创建项目"}
      close={() => {
        if (!busy) close();
      }}
      dirty={changed && !busy}
      foot={foot}
    >
      {body}
    </Sheet>
  );
}

/** 按项目展示目录可用性。只在资源页加载，搜索与分页不重复访问磁盘。 */
export function ProjectResources() {
  const [projects, setProjects] = useState<FolderProject[]>();
  const [error, fail] = useState("");
  const [refresh, reload] = useState(0);
  const [query, search] = useState("");
  const [status, setStatus] = useState("all");
  const [editing, edit] = useState<string>();
  useEffect(() => {
    let active = true;
    fail("");
    setProjects(undefined);
    void call({ op: "chatFolders" }).then(
      (data) => {
        if (active) setProjects(data);
      },
      (e) => {
        if (active) fail(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [refresh]);
  const term = query.trim().toLowerCase();
  const rows =
    projects
      ?.filter(
        (p) =>
          (status === "all" ||
            (status === "missing" && p.folders.some((f) => !f.available)) ||
            (status === "available" &&
              !!p.folders.length &&
              p.folders.every((f) => f.available)) ||
            (status === "empty" && !p.folders.length)) &&
          (p.name.toLowerCase().includes(term) ||
            p.folders.some(
              (f) =>
                f.name.toLowerCase().includes(term) ||
                f.path.toLowerCase().includes(term) ||
                (!f.available && "不可用".includes(term)),
            )),
      )
      .sort((a, b) => {
        /** 先处理失效绑定，其次正常绑定，最后仅分组项目。 */
        const rank = (p: FolderProject) =>
          p.folders.some((f) => !f.available) ? 0 : p.folders.length ? 1 : 2;
        return rank(a) - rank(b);
      }) ?? [];
  const pages = usePagination(rows.length, term + status);
  const folders = projects?.flatMap((p) => p.folders) ?? [];
  const missing = folders.filter((f) => !f.available).length;
  return (
    <div className="project-resources">
      <div className="project-resource-head">
        <strong>
          {projects ? projects.length + " 个项目" : "项目源文件夹"}
        </strong>
        {projects && <span>{folders.length} 个绑定</span>}
        {!!missing && <span className="root-alert">{missing} 个不可用</span>}
        <Icon
          i={RefreshCw}
          label="重新检查文件夹"
          onClick={() => reload((n) => n + 1)}
        />
      </div>
      <p>
        目录绑定保存在本机。用 @
        选择项目文件，发送前可预览。移除绑定不会删除原文件。
      </p>
      <div className="project-resource-actions">
        <SearchInput
          type="search"
          value={query}
          aria-label="搜索项目或文件夹"
          placeholder="搜索项目、路径或不可用的文件夹"
          onChange={(e) => search(e.target.value)}
        />
        <NativeSelect
          aria-label="源文件夹状态"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="all">全部状态</option>
          <option value="missing">不可用</option>
          <option value="available">全部可用</option>
          <option value="empty">未绑定</option>
        </NativeSelect>
        <button className="btn" onClick={() => edit("")}>
          <FolderPlus size={16} /> 新建项目
        </button>
      </div>
      {error ? (
        <p role="alert" className="danger">
          {error}
        </p>
      ) : !projects ? (
        <PageLoading variant="section" label="正在检查文件夹" />
      ) : !rows.length ? (
        <p>
          {term || status !== "all"
            ? "未找到匹配的项目"
            : "还没有项目。新建项目后可在这里管理源文件夹。"}
        </p>
      ) : (
        pages.slice(rows).map((p) => (
          <button
            className="project-resource-row"
            key={p.id}
            aria-label={"管理源文件夹 " + p.name}
            onClick={() => edit(p.id)}
          >
            <Folder size={17} />
            <span>
              <b>{p.name}</b>
              {p.folders.length ? (
                p.folders.map((f) => (
                  <small key={f.id} title={f.path}>
                    {!f.available && (
                      <strong className="root-alert">不可用 · </strong>
                    )}
                    {f.path}
                    {p.primaryFolderId === f.id && " · 主目录"}
                  </small>
                ))
              ) : (
                <small>未绑定文件夹</small>
              )}
            </span>
            <span
              className={
                "project-root-state " +
                (p.folders.some((f) => !f.available)
                  ? "root-alert"
                  : p.folders.length
                    ? "root-available"
                    : "")
              }
            >
              {p.folders.some((f) => !f.available)
                ? p.folders.filter((f) => !f.available).length + " 个不可用"
                : p.folders.length
                  ? p.folders.length + " 个可用"
                  : "未绑定"}
            </span>
            {p.folders.length ? "管理" : "添加"}
            <ChevronRight size={15} />
          </button>
        ))
      )}
      {pages.bar}
      {editing !== undefined && (
        <ProjectEditor
          projectId={editing || undefined}
          close={() => edit(undefined)}
          done={() => {
            edit(undefined);
            search("");
            reload((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
