import { createHash } from "node:crypto";
import { fingerprint } from "./agent-access";
import { lstatSync, realpathSync, readdirSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  opendir,
  readlink,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { Problem, snapshotBytes } from "../../../packages/protocol/src";
import { bytes, contains, sensitive, stamp } from "./project-snapshot";

type Source = { path: string; version: string };
export type Toolchain = {
  node?: Source;
  pnpm?: Source;
  config?: Source;
  headers?: Source;
};

/** 只发现已知安装目录下的实际文件。预览不执行工具，不从项目和用户 PATH 取程序。 */
function source(paths: string[], directory = false): Source | undefined {
  for (const candidate of paths) {
    try {
      const path = realpathSync.native(candidate);
      const s = lstatSync(path, { bigint: true });
      if (directory ? s.isDirectory() : s.isFile() && s.nlink === 1n)
        return { path, version: stamp(s) };
    } catch {
      /* 未安装时仍允许基础开发。 */
    }
  }
}

/** 优先采用 M2.0 核过的本机 Node 主版本，展示实际来源让用户决定是否授权。 */
export function detectTools(root: string): Toolchain {
  const nvm = join(homedir(), ".nvm/versions/node");
  let versions: string[] = [];
  try {
    versions = readdirSync(nvm)
      .filter((n) => /^v22\.\d+\.\d+$/.test(n))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  } catch {
    /* 继续检查系统安装。 */
  }
  const node = source([
    ...versions.map((n) => join(nvm, n, "bin/node")),
    "/opt/homebrew/opt/node@22/bin/node",
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  ]);
  const tools = {
    node,
    pnpm: source(["/opt/homebrew/bin/pnpm", "/usr/local/bin/pnpm"]),
    config: source(["/System/Library/OpenSSL/openssl.cnf"]),
    headers:
      node && source([resolve(dirname(node.path), "../include/node")], true),
  };
  for (const item of Object.values(tools))
    if (item && contains(root, item.path))
      throw new Problem("工具链与源目录重叠，请选择独立的项目目录");
  return tools;
}

/** 限制复制规模。M2.0 的独立依赖约 393 MiB，按 512 MiB 预留，源码仍单独限量。 */
const dependencyBudget = 8 * snapshotBytes;

/** 工具和依赖按描述符复制。只保留依赖树内部能解析到同一目录中的相对链接。 */
export async function copyRuntimeTree(
  from: string,
  to: string,
  signal: AbortSignal,
  dependencies: boolean,
  manifests?: Map<string, string>,
) {
  const device = (await lstat(from, { bigint: true })).dev;
  let left = dependencyBudget,
    entries = 0;
  const links: [string, string][] = [];
  // 再授权或重建验证目录时核对依赖实际内容，不使用绝对路径或目录时间当作版本。
  const hashes: string[] = [];
  /** 只遍历真实目录，绝不展开链接来复制外部资料。 */
  async function visit(path: string, target: string) {
    signal.throwIfAborted();
    const before = await lstat(path, { bigint: true });
    if (
      !before.isDirectory() ||
      before.dev !== device ||
      (await realpath(path)) !== path
    )
      throw new Problem("依赖目录无效或跨卷");
    await mkdir(target, { mode: 0o700 });
    hashes.push(fingerprint(["dir", relative(from, path)]));
    for await (const entry of await opendir(path)) {
      signal.throwIfAborted();
      if (++entries > dependencyBudget / 1024)
        throw new Problem("依赖目录项过多");
      const name = entry.name;
      if (
        sensitive.test(name) ||
        /^\.(git|codex|agents|ssh|aws|npmrc|yarnrc.*|pnpmfile.*)$/i.test(
          name,
        ) ||
        /[\p{Cc}\p{Cf}]/u.test(name)
      )
        continue;
      const p = join(path, name),
        out = join(target, name);
      const s = await lstat(p, { bigint: true });
      if (s.dev !== device) throw new Problem("依赖跨越文件系统");
      if (s.isDirectory()) await visit(p, out);
      else if (s.isSymbolicLink() && dependencies) {
        const link = await readlink(p);
        if (
          !isAbsolute(link) &&
          contains(from, resolve(path, link)) &&
          contains(from, await realpath(p).catch(() => "/"))
        )
          links.push([out, link]);
      } else if (s.isFile()) {
        if (s.nlink !== 1n || s.size > BigInt(left))
          throw new Problem(
            "依赖含硬链接或超过 512 MiB，请准备独立安装的依赖或取消复制依赖",
          );
        const data = await bytes(p, stamp(s), left, signal);
        hashes.push(
          fingerprint([
            "file",
            relative(from, p),
            !!(s.mode & 0o111n),
            createHash("sha256").update(data).digest("hex"),
          ]),
        );
        left -= data.length;
        await writeFile(out, data, {
          flag: "wx",
          mode: s.mode & 0o111n ? 0o700 : 0o600,
        });
        // 仅登记实际复制出的普通包清单与类型声明。链接及外部路径不参与审批。
        if (manifests && (name === "package.json" || name.endsWith(".d.ts")))
          manifests.set(out, stamp(await lstat(out, { bigint: true })));
      }
    }
    if (stamp(await lstat(path, { bigint: true })) !== stamp(before))
      throw new Problem("复制期间工具或依赖已变化");
  }
  await visit(from, to);
  for (const [name, link] of links) {
    signal.throwIfAborted();
    hashes.push(fingerprint(["link", relative(to, name), link]));
    await symlink(link, name);
  }
  for (const [name] of links)
    if (!contains(to, await realpath(name)))
      throw new Problem("依赖链接未能在副本内闭合");
  return fingerprint(hashes.sort());
}

/** 仅复制二进制、头文件和系统配置，用户的 npm 配置、登录及缓存均不继承。 */
export async function prepareTools(
  tools: Toolchain,
  path: string,
  signal: AbortSignal,
) {
  await mkdir(join(path, "bin"), { recursive: true, mode: 0o700 });
  for (const [name, item] of [
    ["bin/node", tools.node],
    ["bin/pnpm", tools.pnpm],
    ["openssl.cnf", tools.config],
  ] as const) {
    if (!item) continue;
    const out = join(path, name);
    await writeFile(
      out,
      await bytes(item.path, item.version, dependencyBudget, signal),
      { flag: "wx", mode: 0o600 },
    );
    await chmod(out, name.startsWith("bin/") ? 0o500 : 0o400);
  }
  if (tools.headers) {
    if (
      stamp(await lstat(tools.headers.path, { bigint: true })) !==
      tools.headers.version
    )
      throw new Problem("工具链头文件已变化，请重新授权");
    await mkdir(join(path, "include"), { mode: 0o700 });
    await copyRuntimeTree(
      tools.headers.path,
      join(path, "include/node"),
      signal,
      false,
    );
  }
}
