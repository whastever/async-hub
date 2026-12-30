import { readdir, lstat } from "node:fs/promises";
import { join, sep } from "node:path";
import type { ProjectRoot } from "../store";
import { Problem } from "@orbit/protocol";
import { inspect, markFile } from "./project-diff";
import { projectRootAvailable } from "./project-folders";
import { turnPath } from "./turn-events";
import { turnBlob, turnRepository } from "./project-worktree";
import { skip } from "./project-snapshot";

export type TurnPoint = {
  hash?: string;
  stamp?: string;
  size?: number;
  text?: string;
  issue?: string;
  absent?: true;
  fromIndex?: true;
};
export type TurnRepo = Awaited<ReturnType<typeof turnRepository>>;
export type TurnScan = {
  repo?: TurnRepo;
  files: Map<string, TurnPoint>;
  // 个别敏感路径被排除不影响其他目录的缺失判定，枚举被截断时才全局禁用。
  truncated?: boolean;
  excluded?: Set<string>;
  limited: boolean;
};
const unavailable: TurnPoint = { issue: "未取得完整文件" };
/** 逐级识别子仓库，避免把隐藏的嵌套工作树当作父仓库文件读取。 */
export async function nested(root: string, name: string) {
  let dir = root;
  for (const part of name.split(sep).slice(0, -1)) {
    dir = join(dir, part);
    const stat = await lstat(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (!stat) return false;
    if (!stat.isDirectory()) return true;
    try {
      await lstat(join(dir, ".git"));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}
/** 受控副本和无 Git 目录只枚举常规源码，遇到独立仓库就停在边界。 */
async function list(root: string, scan: TurnScan, signal: AbortSignal) {
  const files: string[] = [];
  let remaining = 3000;
  /** 目录和文件共用遍历上限，符号链接和隐藏产物一律跳过。 */
  async function visit(parent: string) {
    signal.throwIfAborted();
    const entries = await readdir(join(root, parent), { withFileTypes: true });
    if (parent && entries.some((e) => e.name === ".git")) {
      scan.limited = true;
      (scan.excluded ??= new Set()).add(parent);
      return;
    }
    for (const entry of entries) {
      if (--remaining < 0) {
        scan.truncated = true;
        scan.limited = true;
        return;
      }
      if (skip.test(entry.name)) continue;
      const path = join(parent, entry.name);
      if (!turnPath(root, path)) {
        scan.limited = true;
        continue;
      }
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files.push(path);
      else {
        scan.limited = true;
        (scan.excluded ??= new Set()).add(path);
      }
    }
  }
  await visit("");
  return files;
}
/** Git 可能把未跟踪目录折叠成单个路径。目录内未列出的文件不能推断轮前缺失。 */
function possiblyUntracked(repo: NonNullable<TurnRepo>, name: string) {
  const parts = name.split("/");
  return (
    repo.untracked.has(name) ||
    parts.some((_, i) =>
      repo.untracked.has(parts.slice(0, i + 1).join("/") + "/"),
    )
  );
}
/** 预先记录脏文件及小项目真实字节。Git 仅查看状态和阶段零对象，缺失时禁止扩大到忽略目录。 */
export async function scanTurn(
  root: ProjectRoot,
  copy: boolean,
  signal: AbortSignal,
  first: string[] = [],
): Promise<TurnScan> {
  const scan: TurnScan = { files: new Map(), limited: false };
  if (!projectRootAvailable(root)) throw new Problem("执行目录已变化");
  signal.throwIfAborted();
  const repo = (scan.repo = copy ? undefined : await turnRepository(root));
  const paths = repo
    ? [...repo.dirty.keys()]
    : await list(root.path, scan, signal);
  const candidates = new Set([...first, ...paths]);
  // 大仓库用轮前索引补充干净文件基准，不为每轮读取全部已跟踪文件。
  if (repo && first.length === 0 && repo.index.size <= 256)
    for (const path of repo.index.keys()) candidates.add(path);
  let bytes = 8 * 1024 * 1024;
  const batch = [...candidates];
  if (batch.length > 512) scan.limited = scan.truncated = true;
  for (let i = 0; i < Math.min(512, batch.length); i += 8) {
    signal.throwIfAborted();
    if (bytes <= 0) {
      scan.truncated = true;
      scan.limited = true;
      break;
    }
    await Promise.all(
      batch.slice(i, i + 8).map(async (name) => {
        if (turnPath(root.path, name) !== name) {
          scan.limited = true;
          return;
        }
        if (
          repo &&
          [...repo.modules].some((m) => name === m || name.startsWith(m + sep))
        ) {
          scan.files.set(name, { issue: "子模块仅显示边界" });
          return;
        }
        try {
          if (
            repo &&
            !repo.dirty.has(name) &&
            !repo.index.has(name) &&
            possiblyUntracked(repo, name)
          ) {
            scan.files.set(name, { issue: "忽略路径或未核对的目录" });
            return;
          }
          if (await nested(root.path, name)) throw Error();
          const current = await inspect(
            root.path,
            name,
            128 * 1024,
            signal,
            true,
          );
          if (!current) {
            scan.files.set(name, { absent: true });
            return;
          }
          bytes -= current.mark.size;
          scan.files.set(name, {
            ...current.mark,
            text: current.file?.text,
            issue: current.file?.reason,
          });
        } catch (e) {
          signal.throwIfAborted();
          scan.files.set(name, {
            issue:
              e instanceof Problem && e.message.includes("上限")
                ? "超过 128 KiB，仅显示文件信息"
                : "文件不可安全读取",
          });
        }
      }),
    );
  }
  if (!projectRootAvailable(root)) throw new Problem("执行目录已变化");
  return scan;
}

/** 仅当轮前状态和索引均明确时补读原始 Git 对象。未跟踪文件可能被忽略，不推断其原本不存在。 */
export async function originalPoint(
  root: ProjectRoot,
  scan: TurnScan,
  path: string,
): Promise<TurnPoint> {
  const current = scan.files.get(path);
  if (current) return current;
  if (
    scan.truncated ||
    [...(scan.excluded ?? [])].some(
      (name) => path === name || path.startsWith(name + sep),
    )
  )
    return unavailable;
  const repo = scan.repo;
  if (!repo) return { absent: true };
  if (repo.dirty.has(path)) return unavailable;
  const entry = repo.index.get(path);
  if (!entry)
    return possiblyUntracked(repo, path) ? unavailable : { absent: true };
  const f = await turnBlob(root.path, entry).catch(() => undefined);
  if (f?.text === undefined) return { issue: f?.reason ?? "索引版本不可读取" };
  return {
    hash: markFile(Buffer.from(f.text), "").hash,
    text: f.text,
    size: f.size,
    fromIndex: true,
  };
}
