import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  Problem,
  activeTemplate,
  renderGit,
  endpoint,
  redact,
  type GitPreparation,
  type GitPreparationView,
  type RequestPolicy,
  type RequestDraft,
  type LocalTemplate,
} from "@orbit/protocol";
import type { Store, ProjectRoot } from "../store";
import type { WorkspaceService } from "../workspace/workspace";
import { assertProjectRoot } from "./project-snapshot";
import { fingerprint } from "../agent/agent-access";

type Action = GitPreparation["action"];
const run = promisify(execFile);
const changed = "目标目录、分支、引用或偏好已变化，请重新核对";
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** 只接受下方固定的只读参数。关闭钩子、外部配置和懒抓取，不访问上游服务器。 */
async function git(root: ProjectRoot, ...args: string[]) {
  try {
    const { stdout } = await run(
      process.platform === "win32"
        ? join(
            process.env.ProgramFiles ?? "C:\\Program Files",
            "Git",
            "cmd",
            "git.exe",
          )
        : "/usr/bin/git",
      [
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        "protocol.allow=never",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd: root.path,
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: {
          PATH:
            process.platform === "win32" ? process.env.PATH : "/bin:/usr/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    return stdout.replace(/\r?\n$/, "");
  } catch {
    throw new Problem(
      "无法核对本机 Git 引用，请检查仓库、当前分支、origin 及共同基准",
    );
  }
}

/** 在本机识别托管平台，只接受 github.com 或已知 GitLab 根路径，拒绝凭据、查询及多地址。 */
function hosting(db: Store, remote: string) {
  const match =
    /^(?:(?:https|ssh):\/\/(?:git@)?([^/:]+)\/|git@([^:]+):)([a-z0-9_./-]+)$/i.exec(
      remote,
    );
  if (!match || remote.includes("..") || /^https:\/\/git@/i.test(remote))
    throw new Problem("仅支持无凭据的 GitHub 或 GitLab 来源");
  const host = (match[1] ?? match[2]).toLowerCase(),
    path = match[3].replace(/\.git$/i, "");
  if (
    !/^[a-z0-9.-]+$/i.test(host) ||
    path.split("/").some((s) => !s || s === ".")
  )
    throw new Problem("来源地址无效");
  const site = "https://" + host;
  if (host === "github.com" && path.split("/").length === 2)
    return {
      provider: "GitHub" as const,
      origin: site,
      repository: path,
      accounts: [],
    };
  const all = db
    .auths()
    .filter(
      (a) =>
        a.s === 0 &&
        a.host.startsWith("https://") &&
        (site + "/" + path).startsWith(endpoint(a.host) + "/"),
    );
  const base =
    all.map((a) => endpoint(a.host)).sort((a, b) => b.length - a.length)[0] ??
    (host === "gitlab.com" ? site : "");
  if (!base)
    throw new Problem(
      "未识别该托管平台。自建 GitLab 需要已验证的 HTTPS 连接。",
    );
  const repository = (site + "/" + path).slice(base.length + 1);
  if (!repository.includes("/")) throw new Problem("无法确认 GitLab 项目");
  return {
    provider: "GitLab" as const,
    origin: base,
    repository,
    accounts: all
      .filter((a) => endpoint(a.host) === base)
      .map((a) => ({ id: a.id, name: a.user })),
  };
}

/** 能力查询永不提交请求或改变仓库，GitHub 仅访问公开项目，GitLab 沿用现有只读身份。 */
async function policy(
  workspace: WorkspaceService,
  v: GitPreparationView,
  account?: string,
): Promise<RequestPolicy> {
  if (v.provider === "GitHub") {
    const response = await fetch(
      "https://api.github.com/repos/" + v.repository,
      {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Problem("公开项目不可用或无权限，未取得 GitHub 能力");
    }
    const data = z
      .object({
        full_name: z.string(),
        archived: z.boolean(),
        allow_merge_commit: z.boolean(),
        allow_squash_merge: z.boolean(),
      })
      .safeParse(await response.json());
    if (
      !data.success ||
      data.data.full_name.toLowerCase() !== v.repository.toLowerCase()
    )
      throw new Problem("GitHub 未公开此仓库的合并策略");
    return {
      source: "GitHub 公开项目",
      merge: !data.data.archived && data.data.allow_merge_commit,
      squash: !data.data.archived && data.data.allow_squash_merge,
      draft: data.data.archived ? false : undefined,
    };
  }
  if (!account || !v.accounts.some((a) => a.id === account))
    throw new Problem("请选择与该实例一致的 GitLab 账号");
  return workspace.read(account, 0, async (reader, a) => {
    if (endpoint(a.host) !== v.origin) throw new Problem(changed);
    const raw = await reader.detail(
      "/projects/" + encodeURIComponent(v.repository),
    );
    const info = z
      .object({
        path_with_namespace: z.string(),
        archived: z.boolean(),
        merge_requests_enabled: z.boolean(),
        squash_option: z.enum(["always", "never", "default_on", "default_off"]),
        merge_method: z.enum(["merge", "rebase_merge", "ff"]),
      })
      .safeParse(raw.data);
    if (!info.success || info.data.path_with_namespace !== v.repository)
      throw new Problem("GitLab 项目身份或合并方式无法核实");
    const p = info.data,
      enabled = !p.archived && p.merge_requests_enabled;
    return {
      source: "GitLab · " + p.merge_method,
      merge: enabled && p.squash_option !== "always" && p.merge_method !== "ff",
      squash: enabled && p.squash_option !== "never",
      draft: enabled,
    };
  });
}

/** 本机请求工作流只读取分支关系及平台公开能力，不提供创建、合并或推送远端数据的通道。 */
export class GitPreparationService {
  private ticket?: { token: string; key: string };
  private current?: GitPreparationView;
  /** 使用 Orbit 用户资料内的独立草稿，门户认证仅供显式能力查询。 */
  constructor(
    private db: Store,
    private workspace: WorkspaceService,
    private read = git,
  ) {}
  /** 仅支持已绑定的独立仓库根目录，拒绝借链接或 gitdir 文件访问仓库外的 Git 元数据。 */
  private root(action: Action) {
    const root = this.db
      .chatProjects()
      .find((p) => p.id === action.project)
      ?.folders?.find((f) => f.id === action.folder);
    if (!root) throw new Problem(changed);
    assertProjectRoot(root, join(this.db.codexRoot(), "../.."));
    return root;
  }
  /** 分支、租约和偏好来自当前状态，不能由窗口传入对象号、平台地址或动作参数。 */
  private async inspect(root: ProjectRoot, action: Action) {
    const git = this.read;
    const metadata = join(root.path, ".git");
    if (
      !lstatSync(metadata, { throwIfNoEntry: false })?.isDirectory() ||
      realpathSync.native(metadata) !== metadata
    )
      throw new Problem("请选择带独立 .git 目录的仓库");
    const remote = await git(
      root,
      "config",
      "--no-includes",
      "--local",
      "--get-all",
      "remote.origin.url",
    );
    const meta = hosting(this.db, remote);
    const branch = await git(root, "symbolic-ref", "--short", "HEAD");
    const refs = new Map<string, string>();
    for (const row of (
      await git(
        root,
        "for-each-ref",
        "--format=%(refname)%09%(objectname)",
        "refs/heads",
        "refs/remotes/origin",
      )
    ).split("\n")) {
      const [name, hash] = row.split("\t");
      if (
        !name ||
        !sha.test(hash) ||
        /[\p{Cc}\p{Cf}]/u.test(name) ||
        redact(name) !== name
      )
        continue;
      refs.set(name, hash);
    }
    const head = refs.get("refs/heads/" + branch);
    if (!head) throw new Problem("请先选择已有提交的本地分支");
    const upstream = refs.get("refs/remotes/origin/" + branch);
    const branches = [...refs.keys()].filter(
      (r) =>
        r !== "refs/remotes/origin/HEAD" &&
        r !== "refs/heads/" + branch &&
        r !== "refs/remotes/origin/" + branch,
    );
    const base = action.base;
    if (base && !branches.includes(base)) throw new Problem(changed);
    const revision = base ? refs.get(base) : undefined;
    const result: GitPreparationView = {
      ...meta,
      head,
      upstream,
      branch,
      branches,
      base,
      revision,
    };
    if (upstream) {
      const counts = (
        await git(
          root,
          "rev-list",
          "--count",
          "--left-right",
          head + "..." + upstream,
        )
      )
        .split(/\s+/)
        .map(Number);
      if (counts.length !== 2 || !counts.every(Number.isSafeInteger))
        throw new Problem(changed);
      [result.ahead, result.behind] = counts;
    }
    if (revision) {
      const common = await git(root, "merge-base", revision, head);
      if (!sha.test(common)) throw new Problem(changed);
      const paths = await git(
        root,
        "diff-tree",
        "-r",
        "--no-ext-diff",
        "--no-textconv",
        "--no-commit-id",
        "--name-only",
        "-z",
        common,
        head,
      );
      result.changes = paths.split("\0").filter(Boolean).length;
      const template = activeTemplate(
        this.db.records<LocalTemplate>("template:git"),
        action.project,
      );
      const prefs = this.db.settings(),
        active = prefs.appliedPreferences;
      const title =
        redact((await git(root, "log", "-1", "--format=%s", head)).trim())
          .replace(/[\p{Cc}\p{Cf}]/gu, "")
          .slice(0, 220) || branch;
      const body =
        template?.value.kind === "git"
          ? renderGit(template.value.description, {
              title,
              project: meta.repository,
              id: "",
              slug: branch,
              type: "",
              scope: branch,
              tests: "请补充验证结果",
            })
          : branch + " → " + base + "\n" + result.changes + " 个文件发生变化";
      const lease = active?.lease ? upstream : undefined;
      result.instruction = prefs.prInstructions;
      result.draft = {
        status: active?.draftPr ? "草稿" : "待提交",
        title,
        body,
        merge: active?.merge === "压缩合并" ? "压缩合并" : "普通合并",
        push: active?.lease
          ? lease
            ? "带租约保护"
            : "无租约，禁止改写"
          : "常规推送",
        lease,
        version: fingerprint([
          root.identity,
          result,
          active?.draftPr,
          active?.merge,
          active?.lease,
          template?.revision,
        ]),
      };
      const key = fingerprint([
        root.identity,
        action.project,
        meta.origin,
        meta.repository,
        branch,
        base,
      ]);
      result.previous = this.db.record<RequestDraft>("gitPreparation", key);
    }
    if (this.root(action).identity !== root.identity)
      throw new Problem(changed);
    return result;
  }
  /** 每次生成、保存或联网授权都绑定仓库身份、具体目的和本次请求。读取失败不沿用旧引用。 */
  async handle(action: Action, mode?: string) {
    const root = this.root(action);
    const previous = this.current;
    if (
      action.kind !== "inspect" &&
      previous?.draft?.version !== action.version
    )
      throw new Problem(changed);
    const detail = [
      root.path,
      action.base || "本地分支、origin 和跟踪引用",
      action.kind === "policy"
        ? "向 " +
          (previous?.provider === "GitHub"
            ? "api.github.com（公开读取，无凭据）"
            : previous?.origin +
              " · " +
              previous?.accounts.find((a) => a.id === action.account)?.name) +
          " 查询 " +
          previous?.repository +
          " 的创建及合并配置。会发送仓库名称，不提交变更。"
        : action.kind === "save"
          ? "重新核对引用后仅在 Orbit 本机保存或更新这组分支的请求草稿。"
          : "仅在本机核对 Git 分支关系、最新提交标题及文件变化数量，不读取文件正文，不获取远端更新。",
    ].join("\n");
    const key = fingerprint([root, action, detail]);
    if (mode === "preview") {
      const token = randomUUID();
      this.ticket = { key, token };
      return { confirmation: { detail, token } };
    }
    const ticket = this.ticket;
    this.ticket = undefined;
    if (!ticket || ticket.token !== mode || ticket.key !== key)
      throw new Problem("请在桌面窗口重新确认");
    const data = await this.inspect(root, action);
    if (action.kind !== "inspect") {
      const draft = data.draft;
      if (!draft || draft.version !== action.version)
        throw new Problem(changed);
      if (action.kind === "policy")
        data.policy = await policy(this.workspace, data, action.account);
      else {
        if (
          redact(action.title) !== action.title ||
          redact(action.body) !== action.body
        )
          throw new Problem("请先移除疑似凭据");
        const id = fingerprint([
          root.identity,
          action.project,
          data.origin,
          data.repository,
          data.branch,
          data.base,
        ]);
        data.policy = previous?.policy;
        const strategy = data.policy;
        if (
          strategy &&
          !(draft.merge === "普通合并" ? strategy.merge : strategy.squash)
        )
          throw new Problem("平台未开放此合并方法，请切换偏好并重新核对");
        data.previous = {
          ...draft,
          title: action.title,
          body: action.body,
          saved: Date.now(),
        };
        this.db.putRecord("gitPreparation", id, data.previous);
      }
    }
    this.current = data;
    return data;
  }
}
