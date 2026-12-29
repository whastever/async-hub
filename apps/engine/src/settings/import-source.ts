import { randomUUID } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import {
  Problem,
  importKinds,
  type ImportProfile,
  type ImportKind,
} from "@orbit/protocol";
import { sensitiveImport } from "@orbit/protocol/settings/import-drafts";
import { identity } from "../development/project-folders";
import { assertProjectRoot } from "../development/project-snapshot";

export const importLimit = 4 * 1024 * 1024;
const kinds: [ImportKind, RegExp][] = [
  ["聊天", /^(?:chats?|conversations?|history|rollout[-_].+)\.jsonl?$/i],
  ["指令", /^(?:agents|claude|gemini|instructions)\.md$/i],
  ["设置", /^(settings|preferences|config)\.(json|toml)$/i],
  ["技能", /^skill\.md$/i],
  ["插件", /^(?:plugin|plugins|marketplace|installed_plugins)\.json$/i],
  ["MCP 服务器", /^\.?(?:mcp|mcp_servers|mcp-servers)\.(json|toml)$/i],
  ["智能体", /^agents?\.(?:json|toml)$/i],
  ["钩子", /^hooks?\.(?:json|toml)$/i],
  ["命令", /^commands?\.(?:md|json|toml)$/i],
  ["记忆", /^memory\.(?:md|json)$/i],
];
const subfolders = new Map<string, ImportKind>([
  ["sessions", "聊天"],
  ["archived_sessions", "聊天"],
  ["commands", "命令"],
  ["agents", "智能体"],
  ["skills", "技能"],
  ["plugins", "插件"],
]);
const apps = new Map(
  ["Codex", "ChatGPT", "Claude", "Claude Code", "Gemini", "Cursor", "Windsurf"].map((a) => [
    a.toLowerCase(),
    a,
  ]),
);
export type ImportRoot = { path: string; identity: string };
type Item = ImportProfile["files"][number];
type FileEntry = { view: Item; directory: ImportRoot; stat: Stats; name: string };
export type Source = { root: ImportRoot; files: FileEntry[]; view: ImportProfile };
type Budget = { remaining: number };

/** 仅允许系统选定的独立导出目录和其真实子目录。拒绝链接、系统凭据、Orbit 及在用主机配置。 */
export async function importRoot(selected: string, base: string): Promise<ImportRoot> {
  if (!(await lstat(selected)).isDirectory()) throw new Problem("请选择普通导出目录，不能使用链接");
  const path = await realpath(selected);
  const root = { path, identity: identity(path) };
  assertProjectRoot({ id: "", ...root }, base);
  return root;
}

/** 目录名称和层级仅用于本机来源展示，不读取任何登录档案。 */
function visible(name: string) {
  return name.length <= 180 && !/[\p{Cc}\p{Cf}/\\]/u.test(name) && !sensitiveImport(name);
}

/** 扫描和读取前后都验证目录身份，避免目录被替换后继续沿用选择。 */
export function sameRoot(root: ImportRoot) {
  try {
    if (identity(root.path) === root.identity) return;
  } catch {
    // 隐藏文件系统异常内的本机路径。
  }
  throw new Problem("目录已变更或失权，请重新授权");
}

/** 目录统计也受总量限制，防止遇到超大型导出目录时只给用户看截断的清单。 */
async function listing(root: ImportRoot, budget: Budget) {
  sameRoot(root);
  const items = await readdir(root.path, { withFileTypes: true });
  sameRoot(root);
  budget.remaining -= items.length;
  if (budget.remaining < 0) throw new Problem("目录超过 5,000 项，请选择较小的档案目录");
  return items;
}

/** 只接受白名单目录层级和文件名，不进行任意层级的递归解析。 */
function classify(name: string, parts: string[]): ImportKind | undefined {
  if (/^(?:auth|credentials?|tokens?|secrets?|cookies?|accounts?|env|keys?)(?:[_.-]|$)/i.test(name))
    return;
  if (parts[0] === "commands") return /\.(md|toml|json)$/i.test(name) ? "命令" : undefined;
  if (parts[0] === "agents") return /\.(md|toml|json)$/i.test(name) ? "智能体" : undefined;
  const category = kinds.find(([, pattern]) => pattern.test(name))?.[0];
  return parts.length && subfolders.get(parts[0]) !== category ? undefined : category;
}

/** 旧同步令牌只覆盖第一层。新授权只下钻明确类别的标准导出目录，不跟随子档案和软链接。 */
export async function importFiles(
  root: ImportRoot,
  categories: readonly ImportKind[],
  nested: boolean,
  active: () => void,
  budget: Budget = { remaining: 5000 },
  initial?: Dirent[],
) {
  const result: FileEntry[] = [];
  /** 仅枚举白名单，不打开正文、鉴权资料或可执行内容。 */
  async function visit(directory: ImportRoot, parts: string[], known?: Dirent[]) {
    active();
    const entries = known ?? (await listing(directory, budget));
    for (const item of entries) {
      active();
      const name = item.name;
      if (!visible(name) || (name.startsWith(".") && !/^\.mcp\.(?:json|toml)$/i.test(name)))
        continue;
      const path = join(directory.path, name);
      if (item.isDirectory() && nested && !name.startsWith(".")) {
        const part = name.toLowerCase();
        const allowed = !parts.length
          ? subfolders.has(part) && categories.includes(subfolders.get(part)!)
          : (parts[0] === "skills" && parts.length === 1) ||
            (parts[0] === "sessions" && parts.length <= 3 && /^\d{2,4}$/.test(name));
        if (allowed) await visit({ path, identity: identity(path) }, [...parts, part]);
        continue;
      }
      const category = classify(name, parts);
      if (!category || !categories.includes(category)) continue;
      const stat = await lstat(path);
      const issue =
        !stat.isFile() || stat.nlink !== 1
          ? "非普通文件或链接"
          : !stat.size
            ? "文件为空"
            : stat.size > importLimit
              ? "文件超过 4 MiB"
              : undefined;
      result.push({
        name,
        directory,
        stat,
        view: {
          id: randomUUID(),
          category,
          name: relative(root.path, path).split(sep).join("/"),
          size: stat.size,
          issue,
        },
      });
    }
    sameRoot(directory);
  }
  await visit(root, [], initial);
  sameRoot(root);
  return result;
}

/** 识别目录、相邻应用和 profiles 中的档案，仅读取目录项与文件元信息。 */
export async function scanProfiles(selected: string, base: string) {
  const root = await importRoot(selected, base);
  const budget = { remaining: 5000 };
  const result: Source[] = [];
  /** 对枚举所得子目录保持原始路径，不跟随扫描期间刚被换入的父级链接。 */
  function child(parent: ImportRoot, name: string) {
    sameRoot(parent);
    const path = join(parent.path, name);
    const item = { path, identity: identity(path) };
    assertProjectRoot({ id: "", ...item }, base);
    return item;
  }
  /** 优先使用显式应用名称，缺失时通过导出清单推断来源并明确标示。 */
  async function inspect(current: ImportRoot, hint: string, profiles: boolean, parent: boolean) {
    const entries = await listing(current, budget);
    const app = apps.get(basename(current.path).toLowerCase()) || hint;
    const files = await importFiles(current, importKinds, true, () => {}, budget, entries);
    if (files.length) {
      const titles = entries.map((e) => e.name.toLowerCase());
      const application =
        app ||
        (titles.includes("claude.md")
          ? "Claude（推断）"
          : titles.includes("gemini.md")
            ? "Gemini（推断）"
            : titles.includes("conversations.json")
              ? "ChatGPT（推断）"
              : titles.includes("history.jsonl") ||
                  titles.includes("config.toml") ||
                  titles.includes("sessions")
                ? "Codex（推断）"
                : "通用导出");
      const key =
        relative(root.path, current.path).split(sep).join(" / ") || basename(current.path);
      const label = visible(basename(current.path)) ? key : "档案 " + (result.length + 1);
      result.push({
        root: current,
        files,
        view: { application, label, id: randomUUID(), files: files.map((f) => f.view) },
      });
    }
    if (!profiles) return;
    for (const entry of entries) {
      const name = entry.name;
      if (!entry.isDirectory() || name.startsWith(".") || !visible(name)) continue;
      if (parent && apps.has(name.toLowerCase())) {
        await inspect(child(current, name), name, true, false);
      } else if (/^(profiles|accounts)$/i.test(name)) {
        const container = child(current, name);
        for (const p of await listing(container, budget)) {
          if (p.isDirectory() && !p.name.startsWith(".") && visible(p.name))
            await inspect(child(container, p.name), app, false, false);
        }
        sameRoot(container);
      } else if (/^(?:default|profile \d+)$/i.test(name)) {
        await inspect(child(current, name), app, false, false);
      }
    }
    sameRoot(current);
  }
  await inspect(root, "", true, true);
  return result;
}

/** 读取前、打开后和读取后校验快照与授权，拒绝预览之后被替换、变为链接或变化的文件。 */
export async function readImport(root: ImportRoot, entry: FileEntry, active: () => void) {
  const { name, directory, stat, view } = entry;
  if (view.issue) throw new Problem(view.issue);
  const path = join(directory.path, name);
  /** 文件标识、字节数、修改时间和链接状态同时匹配，才允许继续本次只读操作。 */
  function check(current: Stats) {
    active();
    sameRoot(root);
    sameRoot(directory);
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size ||
      current.ctimeMs !== stat.ctimeMs
    )
      throw new Problem("文件已变化，请重新选择");
  }
  active();
  check(await lstat(path));
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    check(await handle.stat());
    const bytes = Buffer.alloc(stat.size);
    if ((await handle.read(bytes, 0, stat.size, 0)).bytesRead !== stat.size)
      throw new Problem("读取不完整");
    check(await lstat(path));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    await handle.close();
  }
}
