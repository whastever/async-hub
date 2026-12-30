import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  ChevronRight,
  ChevronDown,
  FileCode2,
  Folder,
  FolderOpen,
  FolderTree,
  RotateCw,
  X,
} from "lucide-react";
import {
  sourcePath,
  type ChatReadAccess,
  type ChatFile,
  type SourceScope,
  type SourceListing,
  type SourceDocument,
  type ChatFolder,
} from "@orbit/protocol";
import { Icon, Sheet } from "../shared/components";
import { DesktopPrefs } from "../settings/desktop-preferences";
import { reason } from "../connections/auth";
import "./source-browser.css";

type Origin = {
  projectId: string;
  thread?: string;
  access?: ChatReadAccess;
  add?: (file: ChatFile) => void;
};
type Point = { file: string; line: number; expected?: string };
export const SourceContext = createContext<Origin | undefined>(undefined);

/** 只在已绑定项目的当前会话开放。链接只作定位提示，不能选取任意根或代替授权。 */
export function SourceLauncher({
  file,
  line = 1,
  version,
  compact = false,
}: {
  file?: string;
  line?: number;
  version?: string;
  compact?: boolean;
}) {
  const origin = useContext(SourceContext);
  const [open, show] = useState("");
  // 即使随后切回原目录，也绝不恢复上次的页签或挂起读取。
  useEffect(()=>show(""),[origin?.projectId,origin?.thread,origin?.access?.version]);
  if (!origin || (version && origin.access?.version !== version)) return null;
  const key = [origin.projectId, origin.thread, origin.access?.version].join(
    ":",
  );
  const label = file ? "在项目文件中查看" : "项目文件树";
  return (
    <>
      {compact || !file ? (
        <Icon
          i={file ? FileCode2 : FolderTree}
          label={label}
          onClick={() => show(key)}
        />
      ) : (
        <button className="link" onClick={() => show(key)}>
          {label}
        </button>
      )}
      {open === key && (
        <SourceBrowser
          key={key}
          origin={origin}
          point={file ? { file, line } : undefined}
          close={() => show("")}
        />
      )}
    </>
  );
}

/** 只把根内相对路径传给引擎，同名文件在其他源目录下必须重新选择。 */
function within(root: string, point?: Point) {
  if (!point) return;
  let path = point.file;
  try {
    path = decodeURIComponent(path);
  } catch {
    return;
  }
  const prefix = root.replaceAll("\\", "/").replace(/\/$/, "") + "/";
  path = path.replaceAll("\\", "/");
  if (path.startsWith(prefix)) path = path.slice(prefix.length);
  path = path.replace(/^\.\//, "");
  return sourcePath.safeParse(path).success
    ? { ...point, file: path }
    : undefined;
}

/** 绑定列表只在打开时获取，直接开发严格使用当前授权树；网页调用固定在本人选定的原目录。 */
export function SourceBrowser({
  origin,
  point,
  fixed,
  close,
}: {
  origin: Origin;
  point?: Point;
  fixed?: string;
  close: () => void;
}) {
  const { projectId, access, add } = origin;
  const [folders, load] = useState<ChatFolder[]>(),
    [selected, choose] = useState(fixed ?? "");
  const [error, fail] = useState("");
  const direct = access?.direct ? access : undefined;
  useEffect(() => {
    let live = true,
      n = 0;
    /** 设置被修改后使旧结果立即失效，防止晚到的目录列表恢复过期绑定。 */
    async function check() {
      const seq = ++n;
      try {
        const [p] = await window.hub.call({ op: "chatFolders", projectId });
        if (!live || seq !== n) return;
        const available = p.folders.filter((x) => x.available);
        if (!available.length)
          throw new Error("没有可用目录，请先在项目中管理源文件夹。");
        load(available);
        fail("");
        choose(
          (old) =>
            old ||
            direct?.folderId ||
            (available.length === 1 ? available[0].id : ""),
        );
      } catch (e) {
        if (live && seq === n) {
          fail(reason(e));
          load(undefined);
        }
      }
    }
    void check();
    const stop = window.hub.listen((e) => {
      if (e.kind === "chat" && e.id === projectId) {
        load(undefined);
        void check();
      }
      if (e.kind === "offline") {
        n++;
        load(undefined);
        fail("与引擎断开，请恢复后重新打开");
      }
    });
    return () => {
      live = false;
      stop();
    };
  }, [projectId, direct?.folderId]);
  const folder = folders?.find((f) => f.id === (direct?.folderId ?? selected));
  const root = direct?.path ?? folder?.path;
  const scope = useMemo(
    () =>
      folder
        ? {
            projectId,
            folderId: folder.id,
            grant: direct
              ? {
                  id: direct.id,
                  version: direct.version,
                  worktree: direct.worktree,
                }
              : undefined,
          }
        : undefined,
    [projectId, folder?.id, direct?.id, direct?.version, direct?.worktree],
  );
  const first = root ? within(root, point) : undefined;
  return createPortal(
    <Sheet title="项目文件 · 只读" wide close={close}>
      <div className="source-browser">
        {error ? (
          <p role="alert">{error}</p>
        ) : !folders ? (
          <p role="status">正在核对源文件夹…</p>
        ) : (
          <>
            <div className="source-root">
              <FolderOpen size={16} />
              {direct || fixed ? (
                <span title={root}>
                  {direct?.worktree
                    ? "独立工作树"
                    : direct
                      ? "当前工作区"
                      : "绑定原目录"}{" "}
                  · {root}
                </span>
              ) : (
                <select
                  value={selected}
                  aria-label="项目源目录"
                  onChange={(e) => choose(e.target.value)}
                >
                  <option value="">选择项目源目录</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.path}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {point && !first && root && (
              <p role="alert">路径不在该目录内或不受支持，请在树中手动查找。</p>
            )}
            {!folder && selected && (
              <p role="alert">原目录已失效，请重新选择。</p>
            )}
            {scope && (
              <SourcePanel
                key={JSON.stringify(scope)}
                scope={scope}
                initial={first}
                add={add}
              />
            )}
          </>
        )}
      </div>
    </Sheet>,
    document.body,
  );
}

type BranchProps = {
  scope: SourceScope;
  dir?: string;
  current?: string;
  initial?: string;
  choose: (point: Point) => void;
};
/** 只有展开才请求下一层，折叠立即丢弃页码和迟到列表。 */
function Branch({ scope, dir, current, initial, choose }: BranchProps) {
  const [items, set] = useState<SourceListing>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [expanded, expand] = useState<Set<string>>(
    () =>
      new Set(
        initial
          ?.split("/")
          .slice(0, -1)
          .map((_, i, a) => a.slice(0, i + 1).join("/")),
      ),
  );
  const seq = useRef(0);
  /** 加载同一目录的下一页，刷新或收起后不得把旧页追加到新树。 */
  async function load(before?: SourceListing) {
    const id = ++seq.current;
    wait(true);
    fail("");
    try {
      const data = await window.hub.call({
        op: "chatSourceList",
        scope,
        dir,
        cursor: before?.cursor,
      });
      if (seq.current === id)
        set({ ...data, items: [...(before?.items ?? []), ...data.items] });
    } catch (e) {
      if (seq.current === id) fail(reason(e));
    } finally {
      if (seq.current === id) wait(false);
    }
  }
  useEffect(() => {
    void load();
    return () => {
      seq.current++;
    };
  }, [scope, dir]);
  return (
    <ul>
      {items?.items.map((item) => {
        const path = dir ? dir + "/" + item.name : item.name;
        const open = expanded.has(path),
          Icon = item.dir ? Folder : FileCode2;
        return (
          <li key={path}>
            <button
              title={path}
              aria-expanded={item.dir ? open : undefined}
              aria-current={current === path}
              onClick={() => {
                if (!item.dir) return choose({ file: path, line: 1 });
                const next = new Set(expanded);
                if (open) next.delete(path);
                else next.add(path);
                expand(next);
              }}
            >
              {item.dir ? (
                open ? (
                  <ChevronDown size={12} />
                ) : (
                  <ChevronRight size={12} />
                )
              ) : (
                <span />
              )}
              <Icon size={14} />
              <bdi>{item.name}</bdi>
            </button>
            {open && item.dir && (
              <Branch
                scope={scope}
                dir={path}
                current={current}
                initial={initial}
                choose={choose}
              />
            )}
          </li>
        );
      })}
      {error ? (
        <li role="alert">
          {error}
          <button onClick={() => void load()}>重新加载</button>
        </li>
      ) : busy ? (
        <li role="status">正在载入…</li>
      ) : items?.cursor ? (
        <li>
          <button onClick={() => void load(items)}>加载更多</button>
        </li>
      ) : !items?.items.length ? (
        <li>无可见文件</li>
      ) : null}
    </ul>
  );
}
/** 页签只记位置。重新选中时从引擎取现状，不共用历史文本或旧工作树数据。 */
function SourcePanel({
  scope,
  initial,
  add,
}: {
  scope: SourceScope;
  initial?: Point;
  add?: Origin["add"];
}) {
  const [current, pick] = useState(initial),
    [tabs, set] = useState<Point[]>(initial ? [initial] : []);
  const [epoch, refresh] = useState(0);
  /** 同路径只开一个页签，重复定位跳转到选中的新行。 */
  function visit(point: Point) {
    set((old) =>
      old.some((p) => p.file === point.file)
        ? old.map((p) => (p.file === point.file ? point : p))
        : [...old, point],
    );
    pick(point);
  }
  return (
    <div className="source-panel">
      <nav aria-label="项目目录">
        <div className="source-heading">
          <strong>文件树</strong>
          <Icon
            i={RotateCw}
            size={15}
            label="刷新文件树"
            onClick={() => refresh((n) => n + 1)}
          />
        </div>
        <Branch
          key={epoch}
          scope={scope}
          current={current?.file}
          initial={current?.file}
          choose={visit}
        />
      </nav>
      <section>
        <div className="source-tabs">
          {tabs.map((p) => (
            <div data-active={current?.file === p.file} key={p.file}>
              <button
                title={p.file}
                aria-pressed={current?.file === p.file}
                onClick={() => pick(p)}
              >
                <bdi>{p.file.split("/").at(-1)}</bdi>
              </button>
              <Icon
                i={X}
                size={13}
                label={"关闭 " + p.file}
                onClick={() => {
                  const left = tabs.filter((x) => x.file !== p.file);
                  set(left);
                  if (p.file === current?.file) pick(left.at(-1));
                }}
              />
            </div>
          ))}
        </div>
        {current ? (
          <SourceText
            key={current.file + ":" + current.line}
            point={current}
            scope={scope}
            add={add}
          />
        ) : (
          <p>
            选择文件查看当前磁盘内容。只在本机读取，选中行后可另行引用。
            <br />
            隐藏、敏感、链接和非文本文件不支持预览。
          </p>
        )}
      </section>
    </div>
  );
}

type Editor = "VS Code" | "WebStorm" | "Cursor";
// 仅渲染当前分页，防止大量短行的文本文件同时挂载数万个 DOM 节点。
const rowsPerPage = 160;
/** 只读代码页。行选择再次按版本读取，外部程序另经原生确认；没有写文件或自动发送路径。 */
function SourceText({
  scope,
  point,
  add,
}: {
  scope: SourceScope;
  point: Point;
  add?: Origin["add"];
}) {
  const preference = useContext(DesktopPrefs).appliedPreferences?.openFile;
  const [editor, edit] = useState<Editor>(
    preference === "WebStorm" || preference === "Cursor"
      ? preference
      : "VS Code",
  );
  const [doc, show] = useState<SourceDocument>(),
    [error, fail] = useState(""),
    [message, report] = useState("");
  const [from, begin] = useState(point.line),
    [to, finish] = useState(point.line),
    [value, input] = useState(String(point.line)),
    [page, move] = useState(0);
  const [busy, wait] = useState(false),
    [epoch, reload] = useState(0);
  const area = useRef<HTMLDivElement>(null);
  const alive = useRef(0);
  const rows = useMemo(() => doc?.text.split(/\r\n?|\n/) ?? [], [doc]);
  const first = Math.min(from, to),
    last = Math.max(from, to);
  const file = point.file;
  useEffect(() => {
    const id = ++alive.current;
    show(undefined);
    fail("");
    report("");
    wait(false);
    void window.hub
      .call({
        op: "chatSourceRead",
        scope,
        file,
        expected: epoch ? undefined : point.expected,
      })
      .then(
        (data) => {
          if (id !== alive.current) return;
          const valid =
            Number.isSafeInteger(point.line) &&
            point.line > 0 &&
            point.line <= data.text.split(/\r\n?|\n/).length;
          jump(valid ? point.line : 1);
          show(data);
          if (!valid) fail("目标行已超出文件，已回到首行");
        },
        (e) => {
          if (id === alive.current) fail(reason(e));
        },
      );
    return () => {
      alive.current++;
    };
  }, [scope, file, epoch, point.expected, point.line]);
  useEffect(() => {
    const node = area.current;
    if (!node) return;
    const active = node.querySelector<HTMLElement>(
      '[data-number="' + to + '"]',
    );
    node.scrollTop = active ? active.offsetTop - node.clientHeight / 2 : 0;
  }, [doc, page, to]);
  /** 点击行号选中一行，按住 Shift 选择连续的多行。 */
  function jump(line: number, extend = false) {
    if (!extend) begin(line);
    finish(line);
    input(String(line));
    move(Math.floor((line - 1) / rowsPerPage));
    fail("");
    report("");
  }
  /** 打开 IDE 和添加片段使用当前版本，未决请求不能写入切换后的草稿。 */
  async function act(reference: boolean) {
    if (!doc || busy) return;
    const id = alive.current;
    wait(true);
    report("");
    fail("");
    try {
      const target = { scope, file, expected: doc.version };
      if (!reference) {
        await window.hub.call({ ...target, op: "chatSourceIDE", editor });
        return;
      }
      const data = await window.hub.call({
        ...target,
        op: "chatSourceRead",
        lines: { from: first, to: last },
      });
      if (id !== alive.current || !add) return;
      const name =
        file.split("/").at(-1)!.slice(0, 192) +
        " · L" +
        first +
        (last === first ? "" : "–" + last);
      add({
        name,
        type: "text",
        folderId: scope.folderId,
        data:
          "项目文件引用 · " +
          file +
          " · 第 " +
          first +
          "–" +
          last +
          " 行\n" +
          data.text,
      });
      report("已加入当前对话草稿，尚未发送");
    } catch (e) {
      if (id === alive.current) fail(reason(e));
    } finally {
      if (id === alive.current) wait(false);
    }
  }
  return (
    <>
      <div className="source-file">
        <bdi title={file}>{file}</bdi>
        <Icon
          i={RotateCw}
          size={15}
          label="重新载入文件"
          disabled={busy}
          onClick={() => reload((n) => n + 1)}
        />
      </div>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {!doc ? (
        !error && <p>正在读取…</p>
      ) : (
        <>
          <form
            className="source-controls"
            onSubmit={(e) => {
              e.preventDefault();
              const line = Number(value);
              if (
                Number.isSafeInteger(line) &&
                line >= 1 &&
                line <= rows.length
              )
                jump(line);
              else fail("请输入文件内的行号");
            }}
          >
            <input
              aria-label="行号"
              inputMode="numeric"
              value={value}
              onChange={(e) => input(e.target.value)}
            />
            <button className="link" type="submit">
              定位
            </button>
            <span>共 {rows.length} 行</span>
            {rows.length > rowsPerPage && (
              <>
                <button
                  type="button"
                  disabled={!page}
                  onClick={() => move(page - 1)}
                >
                  上页
                </button>
                <span>
                  {page + 1}/{Math.ceil(rows.length / rowsPerPage)}
                </span>
                <button
                  type="button"
                  disabled={(page + 1) * rowsPerPage >= rows.length}
                  onClick={() => move(page + 1)}
                >
                  下页
                </button>
              </>
            )}
          </form>
          <div
            className="source-code"
            ref={area}
            aria-label="只读代码"
            tabIndex={0}
          >
            {rows
              .slice(page * rowsPerPage, (page + 1) * rowsPerPage)
              .map((row, i) => {
                const n = page * rowsPerPage + i + 1;
                return (
                  <div
                    data-number={n}
                    data-selected={n >= first && n <= last}
                    key={n}
                  >
                    <button
                      aria-label={"选择第 " + n + " 行"}
                      aria-pressed={n >= first && n <= last}
                      onClick={(e) => jump(n, e.shiftKey)}
                    >
                      {n}
                    </button>
                    <code>{row}</code>
                  </div>
                );
              })}
          </div>
          <div className="source-controls">
            {add && (
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => void act(true)}
              >
                引用第 {first}
                {first !== last ? "–" + last : ""} 行
              </button>
            )}
            <select
              value={editor}
              aria-label="外部编辑器"
              onChange={(e) => edit(e.target.value as Editor)}
            >
              <option>VS Code</option>
              <option>Cursor</option>
              <option>WebStorm</option>
            </select>
            <button
              className="link"
              disabled={busy}
              onClick={() => void act(false)}
            >
              在编辑器打开
            </button>
          </div>
          {add && (
            <small>
              点击行号，再按住 Shift 点结束行可多选。引用只加入草稿。
            </small>
          )}
        </>
      )}
    </>
  );
}
