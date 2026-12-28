import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  Problem,
  type ChatRequest,
  type DiskReport,
  type ManagedTree,
  type ChatWorktree,
} from "../../../packages/protocol/src";
import { directoryUsage } from "./directory-usage";
import { fingerprint } from "./agent-access";
import { running } from "./project-development";
import { identity, projectRootAvailable } from "./project-folders";
import type { ProjectRecovery } from "./project-recovery";
import { assertProjectRoot, contains } from "./project-snapshot";
import type { ProjectRoot, Store } from "./store";

type Target = { projectId: string; folderId: string };
type Mutation = Extract<ChatRequest, { op: "chatWorktree" }>;
const record = z.strictObject({
  id: z.uuid(),
  base: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  identity: z.string(),
  common: z.string(),
  admin: z.string(),
});
type RecordV1 = z.infer<typeof record>;
const invalid = "Worktree 或来源仓库已变化，请在本机核对 Git 登记和目录";
const execute = promisify(execFile);

/** 固定系统 Git 和参数，不传递外部索引、工作树、配置及凭据环境变量，不拉取缺失对象。 */
async function git(path: string, ...args: string[]) {
  try {
    const { stdout } = await execute(
      "/usr/bin/git",
      [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "--no-optional-locks",
        ...args,
      ],
      {
        cwd: path,
        timeout: 30000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          HOME: process.env.HOME,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
        },
      },
    );
    return stdout.replace(/\n$/, "");
  } catch {
    throw new Problem("Git 操作未完成，请核对仓库、工作树登记及本机文件后再试");
  }
}

/** 禁止将子目录隐式提升为仓库授权，关联仓库以 Git 公共目录的文件身份为准。 */
async function repository(root: ProjectRoot) {
  if (!projectRootAvailable(root) || /[\p{Cc}\p{Cf}]/u.test(root.path))
    throw new Problem(invalid);
  const top = await git(root.path, "rev-parse", "--show-toplevel");
  if (top !== root.path)
    throw new Problem("请绑定 Git 仓库根目录后创建 Worktree");
  const common = await git(
    top,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  return identity(common);
}

/** 本机工作区的未提交状态包括用户已有改动，使用 NUL 分隔以保留文件名中的空格与换行。 */
export async function gitSummary(root: ProjectRoot) {
  if (!projectRootAvailable(root)) throw new Problem(invalid);
  if (!existsSync(join(root.path, ".git"))) return null;
  await repository(root);
  const raw = await git(root.path, "status", "--porcelain=v2", "-z", "--branch",
    "--no-renames", "--ignore-submodules=all", "--untracked-files=normal");
  const files: { path: string; status: string }[] = [];
  let branch = "", oid = "", total = 0;
  for (const line of raw.split("\0")) {
    if (line.startsWith("# branch.head ")) branch = line.slice(14);
    else if (line.startsWith("# branch.oid ")) oid = line.slice(13);
    else if (line && !line.startsWith("# ")) {
      // 普通条目和冲突条目的固定字段数不同，路径前导空格属于文件名。
      const match = /^(?:1 (?:[^ ]+ ){7}|u (?:[^ ]+ ){9}|\? )([\s\S]+)$/.exec(line);
      if (!match) throw new Problem("无法识别 Git 状态");
      total++;
      if (files.length < 100) {
        const status = line.startsWith("?") ? "?" : line.startsWith("u") ? "U" : line.slice(2, 4).replaceAll(".", "");
        files.push({ status, path: match[1] });
      }
    }
  }
  return { branch: branch === "(detached)" ? oid.slice(0, 8) : branch, total, files };
}

/** 返回完整提交号，避免使用可变引用作为确认后的创建基准。 */
async function head(path: string, branch?: string) {
  if (branch && !(await branches(path)).includes(branch))
    throw new Problem("起始分支不可用，请刷新");
  const value = await git(
    path,
    "rev-parse",
    "--verify",
    "--end-of-options",
    (branch ? "refs/heads/" + branch : "HEAD") + "^{commit}",
  );
  if (!record.shape.base.safeParse(value).success) throw new Problem(invalid);
  return value;
}

/** 只允许选择现有本地分支，不把传入的文字解释成 Git 参数或任意版本表达式。 */
async function branches(path: string) {
  return (
    await git(path, "for-each-ref", "--format=%(refname:strip=2)", "refs/heads")
  )
    .split("\n")
    .filter((b) => b && !/[\p{Cc}\p{Cf}\p{Zp}\p{Zl}]/u.test(b));
}

/** Git 普通移除会丢弃忽略文件和分离提交。即使切走也检查当前树独有的 HEAD 日志。 */
async function safeToRemove(path: string) {
  const status = await git(
    path,
    "status",
    "--porcelain=v1",
    "--ignored",
    "--untracked-files=all",
    "--ignore-submodules=none",
    "-z",
  );
  if (status) {
    const reasons = new Set<string>();
    const entries = status.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const code = entries[i].slice(0, 2);
      if (!code) continue;
      reasons.add(code === "!!" ? "忽略文件" : code === "??" ? "未跟踪文件" : "已修改文件");
      // -z 模式下重命名和复制附带另一个路径，不把文件名解释成状态码。
      if (/[RC]/.test(code)) i++;
    }
    throw new Problem("工作树仍有" + [...reasons].join("、") + "，请先保留或移走后重试");
  }
  const flags = await git(path, "ls-files", "-v", "-z");
  if (flags.split("\0").some((line) => line && !line.startsWith("H ")))
    throw new Problem("存在跳过检查的文件，不能确认安全清理");
  const log = await git(path, "reflog", "show", "--format=%H", "HEAD");
  if (!log) throw new Problem("无法核对工作树提交日志，请手动检查");
  const commits = [...new Set(log.split("\n"))];
  if (commits.some((c) => !record.shape.base.safeParse(c).success))
    throw new Problem(invalid);
  const lost = await git(
    path,
    "rev-list",
    "--max-count=1",
    "HEAD",
    ...commits,
    "--not",
    "--branches",
  );
  if (lost)
    throw new Problem(
      "存在未被本地分支保留的提交，请先为 " +
        lost.slice(0, 12) +
        " 创建保留分支",
    );
}

/** 工作树登记与对话历史分开保存。关闭、撤权、删除对话均不删除真实文件。 */
export class Worktrees {
  private ticket?: { id: string; digest: string; tree: string };
  private base: string;
  private home: string;
  /** 工作目录必须在应用私有资料之外；登记文件留在资料目录内，按来源身份分组。 */
  constructor(
    private db: Store,
    private recovery: ProjectRecovery,
    private occupied: (path: string) => boolean,
  ) {
    this.base = realpathSync.native(dirname(dirname(db.codexRoot())));
    this.home = this.base + " Worktrees";
  }
  /** 主窗口失效时废止尚未确认的操作。 */
  close() {
    this.ticket = undefined;
  }
  /** 只能引用当前项目中已绑定的源目录。 */
  private root(target: Target) {
    const root = this.db
      .chatProjects()
      .find((p) => p.id === target.projectId)
      ?.folders?.find((f) => f.id === target.folderId);
    if (
      process.platform !== "darwin" ||
      !root ||
      !projectRootAvailable(root) ||
      contains(root.path, this.home) ||
      contains(this.home, root.path)
    )
      throw new Problem("请选择独立的本机 Git 项目根目录");
    assertProjectRoot(root, this.base);
    return root;
  }
  /** 同一真实仓库重新绑定后仍可找到此前保留的成果。 */
  private registry(root: ProjectRoot) {
    return join(
      this.base,
      "worktrees-" + fingerprint([root.path, root.identity]),
    );
  }
  /** 不接管外部工作树。检查登记文件、路径身份、公共仓库和 Git 管理目录的双向关联。 */
  async resolve(source: ProjectRoot, id: string) {
    if (!z.uuid().safeParse(id)) throw new Problem(invalid);
    const dir = this.registry(source);
    const file = join(dir, id);
    const path = join(this.home, id);
    try {
      if (
        realpathSync.native(file) !== file ||
        !lstatSync(file).isFile() ||
        lstatSync(file).size > 4096
      )
        throw Error();
      const saved = record.parse(JSON.parse(readFileSync(file, "utf8")));
      const root = { id: source.id, path, identity: saved.identity };
      if (
        saved.id !== id ||
        !projectRootAvailable(root) ||
        !lstatSync(join(path, ".git")).isFile()
      )
        throw Error();
      const admin = await git(path, "rev-parse", "--absolute-git-dir");
      if (
        identity(admin) !== saved.admin ||
        (await repository(source)) !== saved.common ||
        (await repository(root)) !== saved.common
      )
        throw Error();
      const list = await git(
        source.path,
        "worktree",
        "list",
        "--porcelain",
        "-z",
      );
      if (!list.split("\0").includes("worktree " + path)) throw Error();
      return { root, saved };
    } catch {
      throw new Problem(invalid);
    }
  }
  /** 只返回用户主动查看的本机变更摘要，不向模型或历史写入路径列表。 */
  async list(target: Target) {
    const source = this.root(target);
    await repository(source);
    const dir = this.registry(source);
    const ids =
      existsSync(dir) && realpathSync.native(dir) === dir
        ? readdirSync(dir).filter((id) => z.uuid().safeParse(id).success)
        : [];
    const items: ChatWorktree[] = [];
    for (const id of ids) {
      const path = join(this.home, id);
      try {
        const { saved } = await this.resolve(source, id);
        const committed = await git(
          path,
          "diff",
          "--no-ext-diff",
          "--name-status",
          saved.base,
          "HEAD",
          "--",
        );
        const status = await git(path, "status", "--porcelain", "-uall");
        const changes = [
          ...committed
            .split("\n")
            .filter(Boolean)
            .map((x) => "已提交 " + x),
          ...status.split("\n").filter(Boolean),
        ];
        items.push({
          id,
          path,
          base: saved.base,
          head: await head(path),
          changes: changes.slice(0, 100),
        });
      } catch {
        items.push({ id, path, base: "", error: invalid });
      }
    }
    return {
      head: await head(source.path),
      branches: await branches(source.path),
      items,
    };
  }
  /** 存储统计不执行 Git，不扫描已撤权的源目录。仅统计应用登记且文件身份匹配的工作树。 */
  async inventory() {
    const result: Pick<DiskReport, "trees" | "incomplete"> = { trees: [] };
    const budget = { left: 100000, until: Date.now() + 6000 };
    const seen = new Set<string>();
    const threads = this.db.chatThreads();
    const links = this.db.treeThreads();
    const targets = this.db
      .chatProjects()
      .flatMap((project) => (project.folders ?? []).map((folder) => ({ project, folder })));
    /** 工作树可与多个项目共享，只计算一份容量。 */
    const row = (id: string): ManagedTree => {
      const ids = new Set(links.filter((x) => x.tree === id).map((x) => x.thread));
      return {
        id,
        path: join(this.home, id),
        chats: threads
          .filter((t) => ids.has(t.id) || t.snapshot?.worktree === id)
          .map((t) => ({ id: t.id, title: t.title })),
      };
    };
    for (const { project, folder } of targets) {
      const dir = this.registry(folder);
      if (!existsSync(dir)) continue;
      try {
        if (realpathSync.native(dir) !== dir) throw Error();
        for (const id of readdirSync(dir)) {
          if (!z.uuid().safeParse(id).success || seen.has(id)) continue;
          seen.add(id);
          const item = row(id);
          item.target = {
            projectId: project.id,
            folderId: folder.id,
            project: project.name,
            source: folder.path,
          };
          result.trees.push(item);
          try {
            const file = join(dir, id);
            if (
              realpathSync.native(file) !== file ||
              !lstatSync(file).isFile() ||
              lstatSync(file).size > 4096
            )
              throw Error();
            const saved = record.parse(JSON.parse(readFileSync(file, "utf8")));
            if (saved.id !== id || identity(item.path) !== saved.identity) throw Error();
            item.base = saved.base;
            item.usage = await directoryUsage(item.path, saved.identity, budget);
            if (!projectRootAvailable(folder)) item.blocked = "来源目录不可用，需重新绑定";
            else if (this.occupied(item.path))
              item.blocked = "目录仍在使用，请停止任务并撤销对应授权";
          } catch {
            item.blocked = invalid;
          }
        }
      } catch {
        result.incomplete = true;
      }
    }
    // 解绑后的残留成果仅提示手工核对，不遍历其文件、不重新授权。
    if (existsSync(this.home))
      try {
        if (realpathSync.native(this.home) !== this.home) throw Error();
        for (const id of readdirSync(this.home)) {
          if (z.uuid().safeParse(id).success && !seen.has(id))
            result.trees.push({
              ...row(id),
              blocked: "未关联当前项目或登记不完整。请先核对原仓库并重新绑定。",
            });
        }
      } catch {
        result.incomplete = true;
      }
    return result;
  }
  /** 手动检查沿用清理保护，但不占用确认票据、不执行删除。 */
  async check(target: Target & { worktree: string }) {
    const source = this.root(target);
    const { root } = await this.resolve(source, target.worktree);
    const current = await head(root.path);
    try {
      this.checkIdle(source, root.path);
      this.recovery.check(source);
      this.recovery.check(root);
      await safeToRemove(root.path);
      return { head: current };
    } catch (error) {
      return { head: current, blocked: error instanceof Problem ? error.message : invalid };
    }
  }
  /** 系统文件管理器只打开复核过的目录。 */
  async open(target: Target & { worktree: string }) {
    return (await this.resolve(this.root(target), target.worktree)).root.path;
  }
  /** 只读检查和正式清理均保护进行中的目录与授权。 */
  private checkIdle(source: ProjectRoot, path: string) {
    if (
      this.occupied(path) ||
      [...running].some((p) => [source.path, path].some((r) => contains(r, p) || contains(p, r)))
    )
      throw new Problem("目录仍在使用，请先停止任务并撤销对应授权");
  }
  /** 操作和预览共享目录互斥；每次确认都重新检查 Git 状态、目录与回写保护。 */
  async manage(m: Mutation, action: string) {
    const preview = action === "preview";
    const previous = this.ticket;
    this.close();
    if (!preview && !previous) throw new Problem(invalid);
    if (previous && action === "cancel:" + previous.id) return null;
    if (!preview && action !== "accept:" + previous!.id)
      throw new Problem(invalid);
    const source = this.root(m);
    const create = m.action.kind === "create";
    const tree =
      m.action.kind === "remove"
        ? m.action.worktree
        : preview
          ? randomUUID()
          : previous!.tree;
    const path = join(this.home, tree);
    this.checkIdle(source, path);
    this.recovery.check(source);
    running.add(source.path);
    running.add(path);
    try {
      const common = await repository(source);
      const dir = this.registry(source);
      const file = join(dir, tree);
      let saved: RecordV1 | undefined;
      if (create) {
        if (existsSync(path) || existsSync(file)) throw new Problem(invalid);
      } else {
        const resolved = await this.resolve(source, tree);
        this.recovery.check(resolved.root);
        saved = resolved.saved;
        if (preview) await safeToRemove(path);
      }
      const branch = m.action.kind === "create" ? m.action.branch : undefined;
      const base = await head(create ? source.path : path, branch);
      const digest = fingerprint([m, source, common, tree, base, saved]);
      if (preview) {
        const ticket = randomUUID();
        this.ticket = { id: ticket, digest, tree };
        return {
          ticket,
          detail: [
            source.path,
            path,
            branch ? branch + " · " + base : base,
            create
              ? "从上述提交创建分离 HEAD，不带入未提交改动，不建分支。仅对可信仓库操作，检出可能执行 Git 过滤器。"
              : "将删除整个工作树目录，不删除分支。请先停止外部程序并确认无需保留目录。",
          ].join("\n\n"),
        };
      }
      if (
        digest !== previous!.digest ||
        this.root(m).identity !== source.identity ||
        this.occupied(path)
      )
        throw new Problem(invalid);
      this.recovery.check(source);
      if (create) {
        for (const folder of [dir, this.home]) {
          if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
          if (
            realpathSync.native(folder) !== folder ||
            !lstatSync(folder).isDirectory()
          )
            throw new Problem(invalid);
        }
        await git(source.path, "worktree", "add", "--detach", "--", path, base);
        try {
          const saved: RecordV1 = {
            id: tree,
            base,
            common,
            identity: identity(path),
            admin: identity(await git(path, "rev-parse", "--absolute-git-dir")),
          };
          writeFileSync(file, JSON.stringify(saved), {
            flag: "wx",
            mode: 0o600,
          });
          await this.resolve(source, tree);
        } catch {
          throw new Problem("工作树已创建但登记失败，请手动核对 " + path);
        }
      } else {
        // 显式确认后再复查，避免在异步预检期间接纳目录替换、提交或新文件。
        const current = await this.resolve(source, tree);
        if (
          current.root.identity !== saved?.identity ||
          (await head(path)) !== base
        )
          throw new Problem(invalid);
        await safeToRemove(path);
        if (
          !projectRootAvailable(current.root) ||
          !projectRootAvailable(source) ||
          this.occupied(path)
        )
          throw new Problem(invalid);
        await git(source.path, "worktree", "remove", "--", path);
        if (existsSync(path)) throw new Problem(invalid);
        unlinkSync(file);
      }
      return tree;
    } finally {
      running.delete(source.path);
      running.delete(path);
    }
  }
}
