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
  treeCommand,
  branchIssue,
  enabledModels,
  type TreeRule,
  type TreeScripts,
  type TreePolicy,
  type ChatChoice,
  type ChatRequest,
  type ChatReplies,
  type DiskReport,
  type ManagedTree,
  type ChatWorktree,
} from "@orbit/protocol";
import { inspect, preview } from "./project-diff";
import { directoryUsage } from "../data/directory-usage";
import { fingerprint } from "../agent/agent-access";
import { running } from "./project-development";
import { identity, projectRootAvailable } from "./project-folders";
import type { ProjectRecovery } from "./project-recovery";
import { assertProjectRoot, contains } from "./project-snapshot";
import type { ProjectRoot, Store } from "../store";

type Target = { projectId: string; folderId: string };
type Mutation = Extract<ChatRequest, { op: "chatWorktree" }>;
const record = z.strictObject({
  id: z.uuid(),
  base: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  identity: z.string(),
  common: z.string(),
  admin: z.string(),
  home: z.string().optional(),
  created: z.number().optional(),
});
type RecordV1 = z.infer<typeof record>;
const invalid = "Worktree 或来源仓库已变化，请在本机核对 Git 登记和目录";
const execute = promisify(execFile);

/** 固定系统 Git 和参数，不传递外部索引、工作树、配置及凭据环境变量，不拉取缺失对象。 */
async function git(path: string, ...args: string[]) {
  try {
    // 公共来源抓取和预检忽略个人设置及主目录凭据，使用相同的 Git 配置视图。
    const network = args.includes("fetch") || args[0] === "config";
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
          HOME: network ? "/var/empty" : process.env.HOME,
          ...(network
            ? { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
            : {}),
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

/** 从已核对的 Git blob 读取小型文本，不运行差异工具、工作树过滤器或缺失对象抓取。 */
async function blob(root: string, hash: string) {
  if (!record.shape.base.safeParse(hash).success) throw new Problem(invalid);
  try {
    const { stdout } = await execute(
      "/usr/bin/git",
      [
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        "protocol.allow=never",
        "cat-file",
        "blob",
        hash,
      ],
      {
        cwd: root,
        encoding: "buffer",
        timeout: 10000,
        maxBuffer: 128 * 1024,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    );
    return preview(stdout);
  } catch {
    throw new Problem("无法读取 Git 对象，可能是对象缺失或文件超过 128 KiB");
  }
}

/** 本机工作区的未提交状态包括用户已有改动，使用 NUL 分隔以保留文件名中的空格与换行。 */
export async function gitSummary(
  root: ProjectRoot,
  review?: { file?: string },
): Promise<ChatReplies["chatGitSummary"]> {
  if (!projectRootAvailable(root)) throw new Problem(invalid);
  if (!existsSync(join(root.path, ".git"))) return null;
  await repository(root);
  const raw = await git(
    root.path,
    "status",
    "--porcelain=v2",
    "-z",
    "--branch",
    "--no-renames",
    "--ignore-submodules=all",
    review ? "--untracked-files=all" : "--untracked-files=normal",
  );
  const files: NonNullable<ChatReplies["chatGitSummary"]>["files"] = [];
  const seen = new Map<string, (typeof files)[number]>();
  let branch = "",
    oid = "",
    total = 0;
  for (const line of raw.split("\0")) {
    if (line.startsWith("# branch.head ")) branch = line.slice(14);
    else if (line.startsWith("# branch.oid ")) oid = line.slice(13);
    else if (line && !line.startsWith("# ")) {
      // 普通条目和冲突条目的固定字段数不同，路径前导空格属于文件名。
      const match = /^(?:1 (?:[^ ]+ ){7}|u (?:[^ ]+ ){9}|\? )([\s\S]+)$/.exec(
        line,
      );
      if (!match) throw new Problem("无法识别 Git 状态");
      total++;
      if (review || files.length < 100) {
        const status = line.startsWith("?")
          ? "?"
          : line.startsWith("u")
            ? "U"
            : line.slice(2, 4).replaceAll(".", "");
        const path = match[1];
        if (!review) {
          files.push({ status, path });
          continue;
        }
        const entry = seen.get(path);
        // 暂存删除后在同路径创建未跟踪文件会出现两行，按原路径合并两侧状态。
        const staged = line.startsWith("?")
          ? ""
          : line.startsWith("u")
            ? "U"
            : line[2].replace(".", "");
        const unstaged = line.startsWith("?")
          ? "?"
          : line.startsWith("u")
            ? "U"
            : line[3].replace(".", "");
        if (entry) {
          entry.staged ||= staged;
          entry.unstaged ||= unstaged;
          entry.status = entry.staged + entry.unstaged;
          total--;
        } else {
          const item = { status, path, staged, unstaged };
          seen.set(path, item);
          files.push(item);
        }
      }
    }
  }
  let comparison;
  if (review?.file) {
    const file = review.file;
    if (!files.some((f) => f.path === file))
      throw new Problem("此文件不再属于当前 Git 变化范围，请刷新");
    const current = await inspect(
      root.path,
      file,
      128 * 1024,
      AbortSignal.timeout(10000),
      true,
    );
    const empty = { text: "", size: 0 };
    /** 暂存区不是工作树最终内容。只读取阶段 0，合并冲突时保留未知并不推断任一版本。 */
    const stage = () =>
      git(
        root.path,
        "--literal-pathspecs",
        "ls-files",
        "--stage",
        "-z",
        "--",
        file,
      );
    const indexEntry = await stage();
    let index: import("@orbit/protocol").DevelopmentFile = empty;
    if (indexEntry) {
      const info = /^100[67]\d\d ([0-9a-f]{40,64}) 0\t([^\0]+)\0$/.exec(
        indexEntry,
      );
      if (info && info[2] === file) index = await blob(root.path, info[1]);
      else
        index = {
          size: 0,
          reason: "暂存区存在冲突、链接或非普通文件，不能作为单一版本展开。",
        };
    }
    let before: import("@orbit/protocol").DevelopmentFile =
      empty;
    if (oid !== "(initial)") {
      if (!record.shape.base.safeParse(oid).success) throw new Problem(invalid);
      const entry = await git(
        root.path,
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        oid,
        "--",
        file,
      );
      if (entry) {
        const info = /^100[67]\d\d blob ([0-9a-f]{40,64})\t([^\0]+)\0$/.exec(
          entry,
        );
        if (!info || info[2] !== file) throw new Problem("仅支持普通文本文件");
        before = await blob(root.path, info[1]);
      }
      if ((await head(root.path)) !== oid)
        throw new Problem("Git 基准已改变，请刷新");
    }
    if ((await stage()) !== indexEntry || !projectRootAvailable(root))
      throw new Problem("暂存区或项目已变化，请刷新");
    comparison = {
      file,
      head: oid,
      before,
      index,
      after: current?.file ?? empty,
    };
  }
  return {
    ...(comparison ? { comparison } : {}),
    branch: branch === "(detached)" ? oid.slice(0, 8) : branch,
    total,
    files,
  };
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
      reasons.add(
        code === "!!"
          ? "忽略文件"
          : code === "??"
            ? "未跟踪文件"
            : "已修改文件",
      );
      // -z 模式下重命名和复制附带另一个路径，不把文件名解释成状态码。
      if (/[RC]/.test(code)) i++;
    }
    throw new Problem(
      "工作树仍有" + [...reasons].join("、") + "，请先保留或移走后重试",
    );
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

type PolicyAction = Extract<ChatRequest, { op: "treePolicy" }>["action"];
type Location = { path: string; identity: string };
type Checkpoint = { id: string; head: string; time: number; ref?: string };

/** 每棵工作树和提交对应唯一的仓库内保留引用，不能接受外部输入的引用名。 */
function snapshotRef(tree: string, base: string) {
  if (
    !record.shape.id.safeParse(tree).success ||
    !record.shape.base.safeParse(base).success
  )
    throw new Problem(invalid);
  return "refs/orbit/worktree-snapshots/" + tree + "/" + base;
}

/** 只创建缺失的直接引用，不跟随符号引用，不覆盖既有目标。失败重试可复用同一提交。 */
async function preserveCommit(
  path: string,
  tree: string,
  base: string,
  create: boolean,
) {
  const ref = snapshotRef(tree, base);
  /** 读取引用、对象类型和符号目标，防止其他引用冒名。 */
  const read = () =>
    git(
      path,
      "--no-replace-objects",
      "for-each-ref",
      "--format=%(refname) %(objectname) %(objecttype) %(symref)",
      ref,
    );
  if (create && !(await read())) {
    await git(
      path,
      "--no-replace-objects",
      "update-ref",
      "--no-deref",
      ref,
      base,
      "0".repeat(base.length),
    );
  }
  if ((await read()) !== ref + " " + base + " commit ")
    throw new Problem("工作树恢复引用冲突或失效，请在原仓库核查 " + ref);
  // 只核对当前快照范围，不触发远端拉取或外部检出过滤器。
  await git(
    path,
    "--no-replace-objects",
    "-c",
    "protocol.allow=never",
    "rev-list",
    "--objects",
    "--quiet",
    "--missing=error",
    base + "^{tree}",
  );
  return ref;
}
/** 应用只使用本机已启用且允许项目访问的 Codex，绝不替换远端账号。 */
function projectModel(db: Store): ChatChoice {
  const allowed = db
    .chatProviders()
    .filter(
      (p) =>
        p.enabled &&
        p.protocol === "codex" &&
        p.allowProjects !== false &&
        enabledModels(p).length,
    );
  const p = allowed.find((a) => a.preferred) ?? allowed[0];
  if (!p) throw new Problem("请先启用允许项目使用的 Codex 模型");
  return {
    protocol: "codex",
    host: p.host,
    model: p.preferred ?? enabledModels(p)[0],
    providerId: p.id,
    mode: "chat",
    effort: "auto",
    codexAuthId: p.codexAuthId,
  };
}
/** 旧版分支名仅为预设，用户重新保存才在新建分支时生效。 */
function branchPrefix(db: Store) {
  const prefs = db.settings();
  return prefs.branchPrefixActive ? (prefs.branchPrefixDraft ?? "") : "";
}
/** 创建前的远程更新只读公共 HTTPS 仓库，不隐式继承重定向或凭据助手。 */
async function remoteTarget(path: string) {
  // URL 重写和站点级认证头可能让 Git 访问另一个域名或带上已有身份。
  const keys = await git(path, "config", "--list", "--name-only");
  if (
    keys
      .split("\n")
      .some((k) => /^(?:url\.|http\.|credential\.|core\.askpass)/i.test(k))
  )
    throw new Problem(
      "Git 配置含 URL 重写、HTTP 或凭据设置，无法确认匿名访问，请手动获取",
    );
  const raw = await git(
    path,
    "config",
    "--local",
    "--no-includes",
    "--get-all",
    "remote.origin.url",
  );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Problem("无法识别 origin 地址，已停止创建");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.port ||
    !/^(github\.com|gitlab\.com|bitbucket\.org)$/.test(url.hostname) ||
    !/^\/[A-Za-z0-9_.\/-]+$/.test(url.pathname)
  )
    throw new Problem(
      "目前仅支持 GitHub、GitLab、Bitbucket 公共 HTTPS 地址。请手动更新后关闭抓取选项。",
    );
  return url.href;
}

/** 工作树登记与对话历史分开保存。关闭、撤权、删除对话均不删除真实文件。 */
export class Worktrees {
  private ticket?: { id: string; digest: string; tree: string };
  // 仅允许创建后由引擎核对出的空闲候选走超限清理，不能由界面自行标记绕过提醒。
  private nominated = new Map<string, { created: string; keep: number }>();
  private base: string;
  private home: string;
  /** 工作目录必须在应用私有资料之外；登记文件留在资料目录内，按来源身份分组。 */
  constructor(
    private db: Store,
    private recovery: ProjectRecovery,
    private occupied: (path: string) => boolean,
    private runScript?: (
      root: ProjectRoot,
      tree: ProjectRoot,
      choice: ChatChoice,
      script: string,
    ) => Promise<void>,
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
  /** 规则和脚本以目录身份为键，改名或替换目录后不沿用旧信任。 */
  private key(root: ProjectRoot) {
    return fingerprint([root.path, root.identity]);
  }
  /** 仓库和项目可按原有目录身份共用规则，环境脚本则限具体项目。 */
  private envKey(projectId: string, root: ProjectRoot) {
    return projectId + ":" + this.key(root);
  }
  /** 独立目录必须经原生选择器确认，重新指定位置不会移动或接管已有工作树。 */
  policy(action: PolicyAction, selected?: string): TreePolicy {
    if (action.kind === "home") {
      if (!selected) throw new Problem("请通过系统选择器设置根目录");
      if (!action.home && selected === "reset")
        this.db.dropRecord("treePolicy", "home");
      else {
        const path = realpathSync.native(selected);
        const root = { path, identity: identity(path) };
        assertProjectRoot({ ...root, id: "" }, this.base);
        this.db.putRecord("treePolicy", "home", root);
      }
    } else if (action.kind === "keep") {
      this.db.putRecord("treePolicy", "keep", action.count);
    } else if (action.kind === "rule" || action.kind === "scripts") {
      const source = this.db
        .chatProjects()
        .find((p) => p.id === action.projectId)
        ?.folders?.find((f) => f.id === action.folderId);
      if (!source || !projectRootAvailable(source)) throw new Problem(invalid);
      const key = this.key(source);
      if (action.kind === "rule") {
        if (action.rule) this.db.putRecord("treeRule", key, action.rule);
        else this.db.dropRecord("treeRule", key);
      } else {
        const raw = action.scripts;
        const commands = [
          ...Object.values(raw.defaults),
          ...Object.values(raw.platforms).flatMap((p) => Object.values(p)),
          ...raw.actions.map((a) => a.command),
        ];
        if (commands.some((s) => s && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)))
          throw new Problem("脚本仅支持单行命令，请移除控制字符");
        this.db.putRecord(
          "treeScripts",
          this.envKey(action.projectId, source),
          raw,
        );
      }
    }
    const out: TreePolicy = {
      ask: this.db.settings().appliedPreferences?.askDelete !== false,
      home: this.db.record<Location>("treePolicy", "home")?.path,
      keep: this.db.record<number>("treePolicy", "keep") ?? 10,
      rules: {},
      scripts: {},
      recover: [],
    };
    for (const project of this.db.chatProjects())
      for (const root of project.folders ?? []) {
        const key = project.id + ":" + root.id,
          id = this.key(root);
        const rule = this.db.record<TreeRule>("treeRule", id);
        const scripts = this.db.record<TreeScripts>(
          "treeScripts",
          this.envKey(project.id, root),
        );
        if (rule) out.rules[key] = rule;
        if (scripts) out.scripts[key] = scripts;
        for (const c of this.db.records<Checkpoint>("treeSnapshot:" + id))
          out.recover.push({ ...c, key });
      }
    return out;
  }
  /** 仅在新创建后提名超限且无关联的旧工作树。真实删除必须另经系统确认与 Git 预查。 */
  async excess(created: string) {
    this.nominated.clear();
    if (!this.db.settings().appliedPreferences?.cleanTree) return [];
    const inventory = await this.inventory();
    if (inventory.incomplete || !inventory.trees.some((t) => t.id === created))
      return [];
    const keep = this.db.record<number>("treePolicy", "keep") ?? 10;
    const count = inventory.trees.length - keep;
    if (count <= 0) return [];
    const candidates = inventory.trees
      .filter(
        (t) =>
          t.id !== created &&
          !t.chats.length &&
          !t.blocked &&
          t.base &&
          t.usage &&
          !t.usage.incomplete &&
          t.target,
      )
      .sort(
        (a, b) => lstatSync(a.path).birthtimeMs - lstatSync(b.path).birthtimeMs,
      );
    const result: Array<Target & { worktree: string }> = [];
    for (const t of candidates) {
      const req = {
        projectId: t.target!.projectId,
        folderId: t.target!.folderId,
        worktree: t.id,
      };
      try {
        if (!(await this.check(req)).blocked) result.push(req);
      } catch {
        continue;
      }
      if (result.length >= count) break;
    }
    for (const t of result) this.nominated.set(t.worktree, { created, keep });
    return result;
  }
  /** 只新建无授权空会话。沿用已有历史的撤权态，必须重新核对目标后才能在该目录发送。 */
  async newChat(target: Target & { worktree: string }) {
    const source = this.root(target);
    const { root } = await this.resolve(source, target.worktree);
    if (!projectRootAvailable(root)) throw new Problem(invalid);
    const now = Date.now(),
      id = randomUUID();
    if (this.root(target).identity !== source.identity)
      throw new Problem(invalid);
    this.db.putChatThread({
      id,
      title: "Worktree · " + target.worktree.slice(0, 8),
      projectId: target.projectId,
      pinned: false,
      archived: false,
      updated: now,
      createdAt: now,
      choice: projectModel(this.db),
      segment: randomUUID(),
      snapshot: {
        folderId: source.id,
        name: "Worktree · " + target.worktree.slice(0, 8),
        captured: now,
        files: 0,
        excluded: 0,
        worktree: target.worktree,
        direct: "user",
      },
    });
    return id;
  }
  /** 只读取已登记的工作树存放位置，旧登记沿用默认位置。 */
  private path(source: ProjectRoot, id: string) {
    const file = join(this.registry(source), id);
    if (
      !z.uuid().safeParse(id).success ||
      realpathSync.native(file) !== file ||
      !lstatSync(file).isFile() ||
      lstatSync(file).size > 4096
    )
      throw new Problem(invalid);
    const saved = record.parse(JSON.parse(readFileSync(file, "utf8")));
    return join(saved.home ?? this.home, id);
  }
  /** 创建前再次核对选择根路径，替换后的同名磁盘不沿用授权。 */
  private destination(source: ProjectRoot) {
    const custom = this.db.record<Location>("treePolicy", "home");
    if (!custom) return this.home;
    if (
      !projectRootAvailable({ ...custom, id: "" }) ||
      contains(custom.path, source.path) ||
      contains(source.path, custom.path)
    )
      throw new Problem("工作树根目录已失效或与来源重叠，请重新选择");
    return custom.path;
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
    if (!z.uuid().safeParse(id).success) throw new Problem(invalid);
    const dir = this.registry(source);
    const file = join(dir, id);
    try {
      const path = this.path(source, id);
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
      let path = join(this.home, id);
      try {
        path = this.path(source, id);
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
      rule:
        this.db.record<TreeRule>("treeRule", this.key(source)) ??
        this.db.settings().appliedPreferences?.createTree ??
        "需要时询问",
      dirty: !!(await gitSummary(source))?.total,
      prefix: branchPrefix(this.db),
      branches: await branches(source.path),
      items,
    };
  }
  /** 存储统计不执行 Git，不扫描已撤权的源目录。仅统计应用登记且文件身份匹配的工作树。 */
  async inventory(linked?: (root: string, key: string, bytes: number) => void) {
    const result: Pick<DiskReport, "trees" | "incomplete"> = { trees: [] };
    const budget = { left: 100000, until: Date.now() + 6000, linked };
    const seen = new Set<string>();
    const threads = this.db.chatThreads();
    const links = this.db.treeThreads();
    const targets = this.db
      .chatProjects()
      .flatMap((project) =>
        (project.folders ?? []).map((folder) => ({ project, folder })),
      );
    /** 工作树可与多个项目共享，只计算一份容量。 */
    const row = (id: string): ManagedTree => {
      const ids = new Set(
        links.filter((x) => x.tree === id).map((x) => x.thread),
      );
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
            item.path = join(saved.home ?? this.home, id);
            if (saved.id !== id || identity(item.path) !== saved.identity)
              throw Error();
            item.base = saved.base;
            item.usage = await directoryUsage(
              item.path,
              saved.identity,
              budget,
            );
            if (!projectRootAvailable(folder))
              item.blocked = "来源目录不可用，需重新绑定";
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
      if (this.linked(target.worktree).some((t) => t.pinned))
        throw new Problem("请先取消关联对话置顶");
      this.recovery.check(source);
      this.recovery.check(root);
      await safeToRemove(root.path);
      return { head: current };
    } catch (error) {
      return {
        head: current,
        blocked: error instanceof Problem ? error.message : invalid,
      };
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
      [...running].some((p) =>
        [source.path, path].some((r) => contains(r, p) || contains(p, r)),
      )
    )
      throw new Problem("目录仍在使用，请先停止任务并撤销对应授权");
  }
  /** 将当前选择的工作树和历史开发关联同时纳入清理保护。 */
  private linked(tree: string) {
    const attached = new Set(
      this.db
        .treeThreads()
        .filter((t) => t.tree === tree)
        .map((t) => t.thread),
    );
    return this.db
      .chatThreads()
      .filter((t) => attached.has(t.id) || t.snapshot?.worktree === tree);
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
      m.action.kind !== "create"
        ? m.action.worktree
        : preview
          ? randomUUID()
          : previous!.tree;
    const operation = m.action,
      remove = operation.kind === "remove",
      run = operation.kind === "run";
    const path = create
      ? join(this.destination(source), tree)
      : this.path(source, tree);
    const key = this.key(source);
    const prefs = this.db.settings(),
      active = prefs.appliedPreferences;
    const preference =
      this.db.record<TreeRule>("treeRule", key) ?? active?.createTree;
    const rule = preference ?? "需要时询问";
    const scripts = this.db.record<TreeScripts>(
      "treeScripts",
      this.envKey(m.projectId, source),
    );
    const named = run
      ? scripts?.actions.find((a) => a.name === operation.action)
      : undefined;
    if (
      run &&
      (!named ||
        !prefs.environmentDetails?.actions.some((a) => a.name === named.name) ||
        !named.command.trim() ||
        !["全部平台", "macOS"].includes(named.platform))
    )
      throw new Problem("当前平台不可执行该操作");
    const command = (
      run
        ? named!.command
        : treeCommand(scripts, create ? "初始化" : "清理", "macOS")
    ).trim();
    const choice = command ? projectModel(this.db) : undefined;
    const restore =
      operation.kind === "create" && operation.restore
        ? this.db.record<Checkpoint>("treeSnapshot:" + key, operation.restore)
        : undefined;
    if (operation.kind === "create" && operation.restore && !restore)
      throw new Problem("快照不存在");
    const suffix = operation.kind === "create" ? operation.suffix : undefined;
    const next = suffix ? branchPrefix(this.db) + suffix : undefined;
    /** 每次清理前复核置顶和关联，超限候选不能绕过人工保护。 */
    const cleanupGuard = () => {
      const linked = this.linked(tree);
      if (linked.some((t) => t.pinned))
        throw new Problem("请先取消关联对话置顶");
      if (
        remove &&
        operation.excess &&
        (linked.length ||
          !this.db.settings().appliedPreferences?.cleanTree ||
          this.nominated.get(tree)?.keep !==
            (this.db.record<number>("treePolicy", "keep") ?? 10))
      )
        throw new Problem("超限清理已停用或工作树已关联聊天");
      return linked.map((t) => t.id).sort();
    };
    if (remove && operation.excess && !preview) {
      const entry = this.nominated.get(tree);
      if (
        !entry ||
        !(await this.excess(entry.created)).some((c) => c.worktree === tree)
      )
        throw new Problem("工作树已不在可清理范围");
    }
    const links = remove ? cleanupGuard() : [];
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
        if (rule === "从不创建") throw new Problem("该仓库已禁止创建工作树");
        if (rule === "仅有本地改动时允许" && !(await gitSummary(source))?.total)
          throw new Problem("未确认存在本地改动，仓库规则不允许创建");
        if (next) {
          if (
            branchIssue(next) ||
            /[\p{Cf}\p{Zp}\p{Zl}]/u.test(next) ||
            next === "HEAD" ||
            (await branches(source.path)).includes(next)
          )
            throw new Problem("分支名非法或已经存在，请修改");
          await git(source.path, "check-ref-format", "--branch", next);
        }
      } else {
        const resolved = await this.resolve(source, tree);
        this.recovery.check(resolved.root);
        saved = resolved.saved;
        if (remove) await safeToRemove(path);
      }
      const branch = m.action.kind === "create" ? m.action.branch : undefined;
      const base =
        restore?.head ?? (await head(create ? source.path : path, branch));
      if (restore) {
        if (!record.shape.base.safeParse(base).success)
          throw new Problem(invalid);
        await git(
          source.path,
          "--no-replace-objects",
          "cat-file",
          "-e",
          base + "^{commit}",
        );
        if (
          restore.ref &&
          (operation.kind !== "create" ||
            restore.id !== operation.restore ||
            restore.ref !==
              (await preserveCommit(source.path, restore.id, base, false)))
        )
          throw new Problem(invalid);
      }
      const remote =
        create && active?.fetchTree
          ? await remoteTarget(source.path)
          : undefined;
      const digest = fingerprint([
        m,
        source,
        common,
        tree,
        base,
        saved,
        path,
        rule,
        next,
        command,
        choice,
        remote,
        links,
      ]);
      if (preview) {
        const ticket = randomUUID();
        this.ticket = { id: ticket, digest, tree };
        return {
          ticket,
          askCreate: create && preference === "需要时询问",
          confirmScript: !!command && !run,
          confirmFetch: !!remote,
          confirmSnapshot: remove,
          detail: [
            source.path,
            path,
            branch ? branch + " · " + base : base,
            create
              ? "创建规则 · " +
                rule +
                "。为隔离修改从上述提交创建" +
                (next ? "本地分支 " + next : "分离 HEAD") +
                "，不带入未提交改动。仅对可信仓库操作，检出可能执行 Git 过滤器。"
              : run
                ? "执行一次已保存的自定义操作 · " + named!.name
                : "将删除整个工作树目录，不删除分支。关联聊天 " +
                  links.length +
                  " 条保留。忽略文件及未提交改动阻止清理。请先停止外部程序。",
            remove
              ? "清理前在原仓库创建永久本地恢复引用 " +
                snapshotRef(tree, base) +
                "。保护该提交及历史，不修改分支，不推送。镜像推送可能包含此引用。清理中断也保留该快照。"
              : "",
            remote
              ? "将先联网从 " +
                remote +
                " 更新 origin 远端跟踪引用，不合并，不改变选定基准。失败停止。"
              : "",
            command
              ? "须授权在该工作树执行一次" +
                (create ? "初始化" : run ? "自定义操作" : "清理") +
                "命令。使用本机 Codex 受限工作区，禁网，90 秒。拒绝此命令请取消并先修改脚本。\n" +
                command
              : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        };
      }
      if (
        digest !== previous!.digest ||
        this.root(m).identity !== source.identity ||
        this.occupied(path)
      )
        throw new Problem(invalid);
      this.recovery.check(source);
      if (remove && cleanupGuard().join() !== links.join())
        throw new Problem("工作树关联已变化");
      /** 仅在获得本次许可之后向受限执行器传递已冻结的命令。 */
      const runCommand = async () => {
        if (!command || !choice) return;
        const resolved = await this.resolve(source, tree);
        if (
          resolved.root.path !== path ||
          this.occupied(path) ||
          !this.runScript
        )
          throw new Problem(invalid);
        // 变量固定为真实路径，作为独立位置参数传入，避免把路径当作 shell 内容。
        const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
        const script =
          "export CODEX_SOURCE_TREE_PATH=" +
          quote(source.path) +
          " CODEX_WORKTREE_PATH=" +
          quote(path) +
          "; " +
          command;
        try {
          await this.runScript(source, resolved.root, choice, script);
        } catch {
          throw new Problem(
            "脚本未完成，工作树已保留。请核对本机 Codex、项目权限和离线命令。",
          );
        }
      };
      if (run) {
        await runCommand();
        return tree;
      }
      if (create) {
        if (remote) {
          if ((await remoteTarget(source.path)) !== remote)
            throw new Problem(invalid);
          await git(
            source.path,
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.https.allow=always",
            "-c",
            "http.followRedirects=false",
            "-c",
            "credential.helper=",
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--no-auto-maintenance",
            "--",
            remote,
            "refs/heads/*:refs/remotes/origin/*",
          );
        }
        if (
          this.destination(source) !== dirname(path) ||
          !projectRootAvailable(source)
        )
          throw new Problem(invalid);
        for (const folder of [dir, dirname(path)]) {
          if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
          if (
            realpathSync.native(folder) !== folder ||
            !lstatSync(folder).isDirectory()
          )
            throw new Problem(invalid);
        }
        await git(
          source.path,
          "worktree",
          "add",
          ...(next ? ["-b", next] : ["--detach"]),
          "--",
          path,
          base,
        );
        try {
          const saved: RecordV1 = {
            id: tree,
            base,
            home: dirname(path),
            created: Date.now(),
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
        await runCommand();
      } else {
        await runCommand();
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
        if ((await head(path)) !== base) throw new Problem(invalid);
        // 授权绑定工作树和完整提交号。先保留快照，后续删除失败也不擅自删引用。
        if ((await repository(source)) !== common) throw new Problem(invalid);
        const ref = await preserveCommit(source.path, tree, base, true);
        this.db.putRecord("treeSnapshot:" + key, tree, {
          id: tree,
          head: base,
          ref,
          time: Date.now(),
        });
        await safeToRemove(path);
        if (
          !projectRootAvailable(current.root) ||
          (await head(path)) !== base ||
          (await repository(source)) !== common
        )
          throw new Problem(invalid);
        if (cleanupGuard().join() !== links.join() || this.occupied(path))
          throw new Problem("工作树关联或占用已变化");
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

/** 按当前执行树读取独立索引与工作区状态。子模块只标记边界，不递归扫描。 */
export async function turnRepository(root:ProjectRoot) {
  const status=await gitSummary(root,{});
  if(!status)return;
  const common=await repository(root);
  const adminPath=await git(root.path,"rev-parse","--path-format=absolute","--git-dir");
  const commonPath=await git(root.path,"rev-parse","--path-format=absolute","--git-common-dir");
  const indexPath=join(adminPath,"index");
  /** 记录异步 Git 查询两端的元数据版本，交换前还要再次校验。 */
  const check=()=>fingerprint([indexPath,join(adminPath,"HEAD"),join(root.path,".git"),join(commonPath,"packed-refs"),
    ...(!status.branch.includes("..")&&!/[\\\p{Cc}\p{Cf}]/u.test(status.branch)?[join(commonPath,"refs","heads",status.branch)]:[])].map(path=>{
      const meta=lstatSync(path,{bigint:true,throwIfNoEntry:false});
      return meta?[meta.dev,meta.ino,meta.ctimeNs,meta.mtimeNs,meta.size].map(String):null;
    }));
  const mark=check();
  const [entries,base,branch,untracked]=await Promise.all([
    git(root.path,"ls-files","--stage","-z"),
    git(root.path,"rev-parse","--verify","HEAD").catch(()=>git(root.path,"symbolic-ref","HEAD")),
    git(root.path,"rev-parse","--path-format=absolute","--git-dir"),
    // 包括忽略路径，只用于判断缺失和阻止读取。不展开未跟踪目录或保存这些名字。
    git(root.path,"ls-files","--others","--directory","-z")
  ]);
  const index=new Map<string,string>();
  const modules=new Set<string>();
  for(const line of entries.split("\0")){
    if(!line)continue;
    const row=/^(\d{6}) ([0-9a-f]{40,64}) (\d)\t([\s\S]+)$/.exec(line);
    if(!row || row[4].includes("\uFFFD"))throw new Problem(invalid);
    if(row[1]==="160000")modules.add(row[4]);
    index.set(row[4],row[3]==="0" ? row[1]+" "+row[2] : "conflict");
  }
  if(!projectRootAvailable(root))throw new Problem(invalid);
  if(check()!==mark||branch!==adminPath)throw new Problem(invalid);
  return {common,admin:identity(branch),base,branch:status.branch,index,modules,
    /** 禁止在确认后悄悄使用另一份暂存区。 */
    assertCurrent(){if(check()!==mark||existsSync(indexPath+".lock"))throw new Problem("Git 暂存区或基准正在变化，请刷新后重试");},
    untracked:new Set(untracked.split("\0")),
    dirty:new Map(status.files.map(f=>[f.path,{staged:f.staged??"",working:f.unstaged??""}]))};
}

/** 缺少独立工作区前像时仅将普通 Git blob 用于审阅，禁止借此推断可写回。 */
export async function turnBlob(root:string, entry:string) {
  const match=/^100(?:644|755) ([a-f0-9]{40,64})$/.exec(entry);
  if(match)return blob(root,match[1]);
}

/** 历史审阅只使用轮前已记录的提交和索引对象，不拿今天的工作树冒充旧版本。 */
export async function turnGitPair(root:ProjectRoot,repoId:string,base:string,name:string,entry?:string,staged=false) {
 const common=await repository(root);
 const admin=identity(await git(root.path,"rev-parse","--path-format=absolute","--git-dir"));
 if(fingerprint([common,admin])!==repoId)throw new Problem("原仓库或工作树已被替换");
 const index=entry?await turnBlob(root.path,entry):undefined;
 if(entry&&!index)throw new Problem("轮前索引有冲突或不是普通文件");
 let headFile;
 if(staged&&record.shape.base.safeParse(base).success) {
    const line=await git(root.path,"--literal-pathspecs","ls-tree","-z",base,"--",name);
    if(line){
     const m=/^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(line);
     if(!m||m[2]!==name)throw new Problem("轮前基准不是普通文件");
     headFile=await blob(root.path,m[1]);
    }
 }
 if(index?.reason||headFile?.reason)throw new Problem(index?.reason??headFile?.reason??"无法比较此文件");
 return {headFile,index};
}

/** 交付清单复用真实执行树的身份与索引。目标分支仅检查本地引用，不把跟踪引用解释为远端证据。 */
export async function deliveryGit(root:ProjectRoot,target:string,base?:string) {
  const repo=await turnRepository(root);
  if(!repo || !record.shape.base.safeParse(repo.base).success) throw new Problem("需要已有本地提交的 Git 工作树");
  if(target.startsWith("-")||target==="HEAD"||target.includes("\uFFFD"))
    throw new Problem("请核对目标分支名");
  await git(root.path,"check-ref-format","refs/heads/"+target).catch(()=>{throw new Problem("目标分支名无效");});
  if(base && (!record.shape.base.safeParse(base).success ||
    await git(root.path,"rev-parse","--verify","--end-of-options",base+"^{commit}").catch(()=>"")!==base))
    throw new Problem("基线须为本仓已存在的完整提交编号");
  const targetLocal = await head(root.path,target).catch(()=>undefined);
  // 父仓已提交的 gitlink 来自指定提交的树。索引另读，覆盖已暂存删除和路径新增。
  const entries=await git(root.path,"ls-tree","-r","-z","--full-tree",repo.base);
  const links=new Map<string,string>();
  for(const line of entries.split("\0")){
    if(!line.startsWith("160000 "))continue;
    const row=/^160000 commit ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(line);
    if(!row||row[2].includes("\uFFFD"))throw new Problem("无法辨认子模块指针");
    links.set(row[2],row[1]);
  }
  repo.assertCurrent();
  if(await head(root.path)!==repo.base||!projectRootAvailable(root))throw new Problem(invalid);
  return {repo,links,targetLocal};
}

/** 仅取当前检出的本地跟踪引用。即使刚有 FETCH_HEAD 也不推断这个具体引用已经刷新。 */
export async function deliveryTracking(root:ProjectRoot){
  if(!projectRootAvailable(root))throw new Problem(invalid);
  const name=await git(root.path,"rev-parse","--symbolic-full-name","--verify","@{upstream}").catch(()=>"");
  if(!name.startsWith("refs/remotes/"))return;
  const cached=await git(root.path,"rev-parse","--verify","--end-of-options",name+"^{commit}").catch(()=>"");
  return {name:name.slice(13),cached:record.shape.base.safeParse(cached).success?cached:undefined};
}
