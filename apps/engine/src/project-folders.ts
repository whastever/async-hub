import { randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { open, opendir, realpath, lstat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import {
  Problem,
  snapshotBytes,
  snapshotExceeded,
  type ChatFolder,
  type ChatRequest,
  type FolderHit,
  type FolderProject,
} from "../../../packages/protocol/src";
import type { ProjectRoot, Store, StoredChatProject } from "./store";

type PickFolders = Extract<ChatRequest, { op: "chatFolderPick" }>;
type SaveProject = Extract<ChatRequest, { op: "chatProject" }>;
type Match = { folderId: string; relative: string };
// 与临时目录引用相同，隐藏项和依赖不作为项目材料，跳过常见的生成目录。
const excluded = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
]);
const unavailable = "源文件夹已移动、被替换或不可读，请在资源管理中重新绑定";

/** 同路径重建、替换为链接或挂载其他卷后，不继承上一次选择。 */
export function identity(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || realpathSync.native(path) !== path) throw Error();
  accessSync(path, constants.R_OK | constants.X_OK);
  return [info.dev, info.ino, info.birthtimeNs].join("/");
}

/** 路径只来自主进程。规范化系统路径别名，拒绝选择器返回的链接本身。 */
function selectedRoot(path: string): ProjectRoot {
  try {
    if (!isAbsolute(path) || !lstatSync(path).isDirectory()) throw Error();
    const root = realpathSync.native(path);
    return { id: randomUUID(), path: root, identity: identity(root) };
  } catch {
    throw new Problem("请选择可读取的本机文件夹");
  }
}

/** 只检查目录本身，打开资源管理时不枚举子目录和文件。 */
export function projectRootAvailable(root: ProjectRoot) {
  try {
    return identity(root.path) === root.identity;
  } catch {
    return false;
  }
}

/** 仅向目录管理界面提供路径和可用状态，不返回文件系统身份。 */
function describe(root: ProjectRoot): ChatFolder {
  return {
    id: root.id,
    path: root.path,
    name: basename(root.path) || root.path,
    available: projectRootAvailable(root),
  };
}

/** 旧项目沿用首个绑定，显式未指定则保留空状态。不检查或扩大授权。 */
export function primaryFolderId(project: StoredChatProject) {
  if (project.primaryFolderId === undefined) return project.folders?.[0]?.id ?? null;
  return project.folders?.some(f => f.id === project.primaryFolderId) ? project.primaryFolderId : null;
}

/** 只读普通单链接文件。打开后核对文件描述符和实际路径，读取量不随并发追加增长。 */
async function snapshot(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || (await realpath(path)) !== path)
      throw Error();
    if (info.size > snapshotBytes) throw new Problem(snapshotExceeded);
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      /** 目录或文件在打开、读取期间变化时，整份副本作废。 */
      const check = async () => {
        const current = await handle.stat();
        if (
          current.dev !== info.dev ||
          current.ino !== info.ino ||
          current.ctimeMs !== info.ctimeMs ||
          current.size !== info.size ||
          current.nlink !== 1 ||
          (await realpath(path)) !== path
        )
          throw Error();
      };
      await check();
      const bytes = new Uint8Array(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
        );
        if (!bytesRead) throw Error();
        offset += bytesRead;
      }
      await check();
      return bytes;
    } finally {
      await handle.close();
    }
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw new Problem("文件已变化、不可读取或含链接，请重新选择");
  }
}

/** 仅服务桌面对话，独立于仓库和知识授权。候选路径始终留在引擎内。 */
export class ProjectFolders {
  // 同一主窗口只有一个模态编辑器。取消、保存或开启下一份草稿即释放未保存的路径。
  private draft?: {
    id: string;
    projectId?: string;
    roots: Map<string, ProjectRoot>;
  };
  // 每次查询替换旧候选，页面只能用本次返回的随机编号预览文件。
  private matches = new Map<string, Match>();

  /** 复用对话的本机数据库，不建立文件内容索引。 */
  constructor(private db: Store) {}

  /** 每次从数据库取当前绑定，删除项目或解除绑定后旧候选即失效。 */
  private project(id: string) {
    const project = this.db.chatProjects().find((p) => p.id === id);
    if (!project) throw new Problem("项目已移除");
    return project;
  }

  /** 仅用户打开项目编辑器或资源页时核对目录状态。 */
  list(id?: string): FolderProject[] {
    return (id ? [this.project(id)] : this.db.chatProjects()).map(
      (project) => ({
        id: project.id,
        name: project.name,
        pinned: project.pinned,
        folders: (project.folders ?? []).map(describe),
        primaryFolderId: primaryFolderId(project),
      }),
    );
  }

  /** 目录选择只暂存授权，创建或保存项目后才可检索。 */
  pick(m: PickFolders, paths: string[]) {
    if (!paths.length || (m.single && paths.length !== 1))
      throw new Problem("请通过系统选择器添加文件夹");
    const existing = m.projectId
      ? this.project(m.projectId).folders
      : undefined;
    // 原位置重选同一目录时保留编号，避免无意间撤销仍可使用的对话引用。
    const roots = paths
      .map(selectedRoot)
      .map(
        (root) =>
          existing?.find(
            (f) => f.path === root.path && f.identity === root.identity,
          ) ?? root,
      );
    if (this.draft?.id !== m.draft)
      this.draft = { id: m.draft, projectId: m.projectId, roots: new Map() };
    if (this.draft.projectId !== m.projectId)
      throw new Problem("请重新打开项目");
    for (const root of roots) this.draft.roots.set(root.id, root);
    return roots.map(describe);
  }

  /** 延迟到达的关闭操作不能清掉另一份编辑草稿。 */
  discard(id: string) {
    if (this.draft?.id === id) this.draft = undefined;
  }

  /** 旧绑定只能原样保留或移除，重绑必须经过同一项目的新选择。 */
  private resolve(m: SaveProject, existing: ProjectRoot[]) {
    const change = m.folders;
    if (!change) return existing;
    if (
      existing.length !== change.previous.length ||
      existing.some((root, i) => root.id !== change.previous[i])
    )
      throw new Problem("源文件夹已变化，请重新打开项目");
    const identities = new Set<string>(),
      paths = new Set<string>();
    return change.selected.map((id) => {
      let root = existing.find((x) => x.id === id);
      if (!root) {
        if (this.draft?.id === change.draft && this.draft.projectId === m.id)
          root = this.draft.roots.get(id);
        if (!root || !projectRootAvailable(root))
          throw new Problem("选择已失效，请重新添加文件夹");
      }
      if (identities.has(root.identity) || paths.has(root.path))
        throw new Problem("同一项目不能重复添加文件夹");
      identities.add(root.identity);
      paths.add(root.path);
      return root;
    });
  }

  /** 名称与目录同时生效。校验失败保留草稿，改名和置顶不丢失目录。 */
  save(m: SaveProject) {
    const current = m.id ? this.project(m.id) : undefined;
    if (this.db.chatProjects().some((p) => p.id !== m.id && p.name === m.name))
      throw new Problem("项目名称已存在");
    const folders = this.resolve(m, current?.folders ?? []);
    const previousPrimary = current ? primaryFolderId(current) : null;
    const change = m.folders;
    if (change?.previousPrimary !== undefined && change.previousPrimary !== previousPrimary)
      throw new Problem("主目录已变化，请重新打开项目");
    // 仅用户选择或首次绑定可设为主目录。删除主目录不自动选择其他目录。
    let primary = change?.primary !== undefined
      ? change.primary
      : !current?.folders?.length && folders.length
        ? folders[0].id
        : previousPrimary && folders.some(f => f.id === previousPrimary) ? previousPrimary : null;
    if (primary) {
      const root = folders.find(f => f.id === primary);
      if (!root) throw new Problem("主目录必须属于当前项目");
      if (primary !== previousPrimary && !projectRootAvailable(root))
        throw new Problem("主目录不可用，请重新绑定");
    }
    const project: StoredChatProject = {
      ...current,
      id: m.id ?? randomUUID(),
      name: m.name,
      pinned: m.pinned,
      folders: folders.length ? folders : undefined,
      primaryFolderId: primary,
    };
    this.db.putChatProject(project);
    if (m.folders) this.discard(m.folders.draft);
    return project.id;
  }

  /** 仅在打开「项目文件」后按相对路径检索，沿用其他引用最多展示 40 条的规则。 */
  async search(id: string, query: string) {
    const project = this.project(id);
    const primary = primaryFolderId(project);
    const roots = [...(project.folders ?? [])].sort((a,b) => Number(b.id === primary) - Number(a.id === primary));
    const matches = new Map<string, Match>();
    this.matches = matches;
    const items: FolderHit[] = [];
    if (!roots.length) return { items, note: "请先在项目菜单中添加源文件夹" };
    const word = query.trim().toLowerCase();
    let missing = 0,
      skipped = false,
      more = false;
    for (const [i, root] of roots.entries()) {
      if (!projectRootAvailable(root)) {
        missing++;
        continue;
      }
      const label = basename(root.path) || root.path;
      const pending = [""];
      while (pending.length && !more) {
        const prefix = pending.pop()!;
        const dir = join(root.path, prefix);
        try {
          if ((await realpath(dir)) !== dir || !projectRootAvailable(root)) throw Error();
          for await (const entry of await opendir(dir)) {
            if (matches !== this.matches) return { items: [] };
            if (
              entry.name.startsWith(".") ||
              entry.isSymbolicLink() ||
              /[\\\x00-\x1f]/.test(entry.name)
            )
              continue;
            const relative = prefix ? prefix + "/" + entry.name : entry.name;
            if (entry.isDirectory()) {
              if (!excluded.has(entry.name)) pending.push(relative);
              continue;
            }
            const hint = label + "/" + relative;
            if (!entry.isFile() || !hint.toLowerCase().includes(word)) continue;
            if (items.length === 40) {
              more = true;
              break;
            }
            const ticket = randomUUID();
            matches.set(ticket, { folderId: root.id, relative });
            items.push({
              ticket,
              title: entry.name,
              hint: (roots.length > 1 ? i + 1 + " · " : "") + hint,
            });
          }
        } catch {
          skipped = true;
        }
      }
    }
    const note = [
      missing && missing + " 个源文件夹不可用，请在资源管理中重新绑定",
      skipped && "部分子目录不可读",
      more && "仅显示前 40 项，请补充文件名或路径",
    ]
      .filter(Boolean)
      .join("。");
    return { items, note };
  }

  /** 预览前后都复核项目归属及根目录身份。未选文件不读取，路径不进入副本。 */
  async read(id: string, ticket: string) {
    const match = this.matches.get(ticket);
    if (!match) throw new Problem("候选已失效，请重新搜索");
    /** 每次异步读取完成后，复查期间是否撤权或重新绑定。 */
    const root = () => {
      const folder = this.project(id).folders?.find(
        (x) => x.id === match.folderId,
      );
      if (!folder || !projectRootAvailable(folder)) throw new Problem(unavailable);
      return folder;
    };
    const bytes = await snapshot(join(root().path, match.relative));
    return { bytes, name: basename(match.relative), folderId: root().id };
  }
}
