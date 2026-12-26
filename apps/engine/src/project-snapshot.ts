import { createHash } from "node:crypto";
import {
  constants,
  lstatSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  type BigIntStats,
} from "node:fs";
import {
  lstat,
  open,
  opendir,
  realpath,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, isAbsolute, sep } from "node:path";
import {
  Problem,
  snapshotBytes,
  type ChatSnapshot,
} from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";
import { projectRootAvailable } from "./project-folders";
import type { ProjectRoot } from "./store";

export type ReadIdentity = {
  key: string;
  label: string;
  home: string;
  fallback: string[];
  maxBytes: number;
  disabled: string[];
};
type Guide = { file: string; stamp: string; level: number };
export type ReadPlan = {
  root: ProjectRoot;
  account: ReadIdentity;
  guides: Guide[];
  levels: number;
  base: string;
};
export type ProjectSnapshot = {
  // 直接开发仅复用会话身份及生命周期，永远不清理 cwd。
  direct?: {
    source?: string;
    trust: string[];
    approval: import("../../../packages/protocol/src").DirectApproval;
    // 授权后跨连接核验配置来源，避免在续聊时无提示地接纳新项目配置。
    configVersion?: string;
  };
  execution?: {
    trust: string[];
    tools: string;
    scratch: string;
    verification: boolean;
    protectedNames: string[];
    // 仅允许从已复制的只读依赖逐文件提请本轮授权。
    dependency?: { root: string; files: ReadonlyMap<string, string> };
  };
  info: ChatSnapshot;
  key: string;
  cwd: string;
  marker: string;
  sources: string[];
  extra: string[];
  account: ReadIdentity;
  verify: () => Promise<void>;
  close: () => void;
};
// 排除常见凭据与元数据。文件名规则无法识别写在普通源文件中的秘密。
export const sensitive =
  /^(?:id_(?:rsa|ed25519|dsa|ecdsa)|credentials?|secrets?)(?:[._-]|$)|^(?:auth|tokens?)\.json$|(?:^|\.)env(?:\.|$)|\.(?:pem|key|p8|p12|pfx|kdbx|sqlite3?|db|jks|keystore|mobileprovision)$/i;
export const skip =
  /^(?:\.|node_modules$|vendor$|dist$|build$|out$|target$|coverage$|__pycache__$)/i;
const changed = "项目目录、文件或说明已变化，请重新选择目录并授权";
const invalid = "快照已失效，请重新授权项目只读";
const markerName = ".orbit-boundary";
const guideNames = ["AGENTS.override.md", "AGENTS.md"];

/** 仅在本机应用独占的数据目录回收异常退出遗留的私有副本，不跟随链接或处理用户目录。 */
export function recoverSnapshots(base: string) {
  if (
    process.platform !== "darwin" ||
    !isAbsolute(base) ||
    base === dirname(base) ||
    base === homedir()
  )
    return;
  try {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        !/^orbit-(?:read|session)-v1-[a-zA-Z0-9]{6}$/.test(entry.name)
      )
        continue;
      const dir = join(base, entry.name),
        tag = stat(join(dir, markerName));
      if (
        tag?.isFile() &&
        tag.size === 0n &&
        tag.nlink === 1n &&
        stat(dir)?.uid === BigInt(process.getuid!())
      )
        rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    /* 目录被占用时留待下次启动，不阻断普通会话。 */
  }
}

/** 判定整个路径分量，不能把同名前缀误判为子目录。 */
export function contains(parent: string, child: string) {
  const r = relative(parent, child);
  return !isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep);
}
/** 目录和文件均记录纳秒时间，读前、描述符和读后必须一致。 */
export function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.mode, s.nlink, s.size, s.ctimeNs, s.mtimeNs].join(
    "/",
  );
}
/** 缺失与无权访问分开，不能因权限错误跳过更高优先级的说明。 */
function stat(path: string) {
  try {
    return lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    throw new Problem(changed);
  }
}
/** 只检查候选文件的元数据。确认之前不读取说明或枚举源码。 */
function guide(path: string, names: string[], level: number) {
  for (const name of names) {
    if (
      !name ||
      basename(name) !== name ||
      name === ".." ||
      name === "." ||
      /[\p{Cc}\p{Cf}]/u.test(name)
    )
      throw new Problem("项目说明文件名无效");
    const file = join(path, name),
      s = stat(file);
    if (!s) continue;
    if (
      sensitive.test(name) ||
      !s.isFile() ||
      s.nlink !== 1n ||
      realpathSync.native(file) !== file
    )
      throw new Problem(
        "项目说明文件可能含凭据、包含链接或不可读取，已停止授权",
      );
    if (s.size > 0n) return { file, stamp: stamp(s), level };
  }
}
/** 在 Git 检出前和每次授权前共同排除系统、凭据和应用资料目录。 */
export function assertProjectRoot(root: ProjectRoot, base: string, accountHome?: string) {
  const home = realpathSync.native(homedir());
  const no = [
    ...(accountHome ? [accountHome] : []),
    base,
    ...[
      ".ssh",
      ".aws",
      ".gnupg",
      ".codex",
      ".config",
      "Library/Keychains",
      "Library/Accounts",
      "Library/Cookies",
    ].map((k) => join(home, k)),
  ];
  if (
    !projectRootAvailable(root) ||
    !isAbsolute(root.path) ||
    /[\p{Cc}\p{Cf}]/u.test(root.path) ||
    contains(root.path, home) ||
    root.path
      .split(sep)
      .some((part) =>
        /^\.(?:git|aws|ssh|gnupg|codex|agents|kube|docker|azure)$/i.test(part),
      ) ||
    no.some((p) => contains(root.path, p) || contains(p, root.path)) ||
    root.path === dirname(root.path) ||
    dirname(root.path) === "/Volumes"
  )
    throw new Problem(
      "请选择可读取的独立项目目录，不能包含个人主目录、凭据或应用数据",
    );
}
/** 选择现有项目绑定及上级实际生效说明，绝不把父仓库加入执行根。 */
export function readPlan(
  root: ProjectRoot,
  account: ReadIdentity,
  dataDir: string,
): ReadPlan {
  const base = realpathSync.native(dataDir);
  assertProjectRoot(root, base, account.home);
  const ancestors = [root.path];
  for (let p = root.path; !stat(join(p, ".git"));) {
    if (p === dirname(p)) {
      ancestors.splice(1);
      break;
    }
    p = dirname(p);
    ancestors.push(p);
  }
  const guides = [
    guide(account.home, guideNames, -1),
    ...ancestors
      .reverse()
      .map((p, i) => guide(p, [...guideNames, ...account.fallback], i)),
  ].filter((g): g is Guide => !!g);
  if (
    guides.some(
      (g) => g.level >= 0 && stat(g.file)?.dev !== stat(root.path)?.dev,
    )
  )
    throw new Problem("项目说明跨越文件系统，已停止授权");
  if (
    guides.reduce((n, g) => n + Number(stat(g.file)?.size ?? 0n), 0) >
    Math.min(snapshotBytes, account.maxBytes)
  )
    throw new Problem("项目说明超过 Codex 的完整读取上限，请先精简说明");
  return { root, account, guides, levels: ancestors.length, base };
}
/** 每次从原文件描述符限量读取，拒绝中途替换、共享实体、越卷和追加。 */
export async function bytes(
  path: string,
  expected: string,
  remaining: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const h = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = await h.stat({ bigint: true });
    if (
      !s.isFile() ||
      s.nlink !== 1n ||
      stamp(s) !== expected ||
      (await realpath(path)) !== path
    )
      throw new Problem(changed);
    if (s.size > BigInt(remaining))
      throw new Problem("项目快照超过 64 MiB，请绑定更小的源文件夹");
    const buf = Buffer.alloc(Number(s.size));
    let off = 0;
    while (off < buf.length) {
      signal?.throwIfAborted();
      const got = await h.read(buf, off, buf.length - off, off);
      if (!got.bytesRead) throw new Problem(changed);
      off += got.bytesRead;
    }
    if (
      stamp(await h.stat({ bigint: true })) !== expected ||
      stamp(await lstat(path, { bigint: true })) !== expected ||
      (await realpath(path)) !== path
    )
      throw new Problem(changed);
    return buf;
  } finally {
    await h.close();
  }
}
/** 在应用私有目录建立仅当前会话可用的快照。失败、撤权及关窗都会释放。 */
export async function captureProject(
  plan: ReadPlan,
  scope: string,
  signal: AbortSignal,
  guidesOnly = false,
): Promise<ProjectSnapshot> {
  const { base, account, root, guides, levels } = plan;
  const dir = mkdtempSync(join(base, "orbit-read-v1-"));
  const marker = join(dir, markerName),
    extra = [marker],
    sources: string[] = [];
  let closed = false;
  /** 只回收本次独有目录，不跟随链接，不影响原项目。 */
  function close() {
    if (closed) return;
    closed = true;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      /* 先废止许可，未能清理的目录下次启动再回收。 */
    }
  }
  try {
    const dirs = [dir];
    for (let i = 1; i <= levels; i++)
      dirs.push(join(dirs.at(-1)!, i === levels ? "project" : "scope"));
    const cwd = dirs.at(-1)!;
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    await writeFile(marker, "", { mode: 0o600, flag: "wx" });
    const device = stat(root.path)!.dev;
    let remaining = snapshotBytes,
      files = 0,
      excluded = 0;
    const hashes: string[] = [],
      sealed = new Map<string, string>();
    /** 独立创建新文件，只向清单加入实际复制的内容，指纹与随机副本路径无关。 */
    async function copy(path: string, to: string, source: string) {
      const data = await bytes(path, source, remaining, signal);
      remaining -= data.length;
      hashes.push(
        fingerprint([path, createHash("sha256").update(data).digest("hex")]),
      );
      if (path !== to) await writeFile(to, data, { mode: 0o600, flag: "wx" });
      sealed.set(to, stamp(stat(to)!));
    }
    for (const g of guides) {
      const to =
        g.level < 0 ? g.file : join(dirs[g.level + 1], basename(g.file));
      await copy(g.file, to, g.stamp);
      sources.push(to);
      if (g.level >= 0 && g.level < levels - 1) extra.push(to);
      if (g.level === levels - 1) files++;
    }
    const visited = new Set<string>();
    /** 逐级验证目录，排除隐藏资料、依赖、生成物、其它卷和共享文件。 */
    async function visit(from: string, to: string) {
      signal.throwIfAborted();
      const meta = await lstat(from, { bigint: true });
      if (
        !meta.isDirectory() ||
        meta.dev !== device ||
        visited.has(String(meta.ino)) ||
        (await realpath(from)) !== from
      )
        throw new Problem(changed);
      visited.add(String(meta.ino));
      // 空目录的增删也会改变命令可观察的结构，不能在重新授权后沿用旧定位。
      hashes.push(fingerprint(["directory", from]));
      for await (const entry of await opendir(from)) {
        signal.throwIfAborted();
        const name = entry.name,
          path = join(from, name),
          target = join(to, name);
        if (guides.some((g) => g.file === path)) continue;
        if (
          skip.test(name) ||
          sensitive.test(name) ||
          /[\p{Cc}\p{Cf}]/u.test(name) ||
          name !== basename(name) ||
          (from === root.path && guideNames.includes(name))
        ) {
          excluded++;
          continue;
        }
        const s = await lstat(path, { bigint: true });
        if (s.dev !== device || s.isSymbolicLink()) {
          excluded++;
          continue;
        }
        if (s.isDirectory()) {
          await mkdir(target, { mode: 0o700 });
          await visit(path, target);
        } else if (s.isFile() && s.nlink === 1n) {
          await copy(path, target, stamp(s));
          files++;
        } else excluded++;
      }
      if (
        stamp(await lstat(from, { bigint: true })) !== stamp(meta) ||
        (await realpath(from)) !== from
      )
        throw new Problem(changed);
      sealed.set(to, stamp(stat(to)!));
    }
    if (!guidesOnly) await visit(root.path, cwd);
    for (const p of [...dirs, marker]) sealed.set(p, stamp(stat(p)!));
    const key = fingerprint([
      "read-v1",
      scope,
      root.id,
      root.path,
      root.identity,
      account.key,
      account.home,
      levels,
      hashes.sort(),
    ]);
    const snapshot: ProjectSnapshot = {
      info: {
        folderId: root.id,
        name: basename(root.path),
        captured: Date.now(),
        files,
        excluded,
      },
      key,
      cwd,
      marker,
      sources,
      extra,
      account,
      close,
      /** 快照与上级规则的文件身份不能在两次模型请求之间变化。 */
      async verify() {
        if (closed || !projectRootAvailable(root)) throw new Problem(invalid);
        for (const [p, expected] of sealed) {
          const s = await lstat(p, { bigint: true }).catch(() => undefined);
          if (!s || stamp(s) !== expected) throw new Problem(invalid);
        }
        if (
          closed ||
          fingerprint(readPlan(root, account, base)) !== fingerprint(plan)
        )
          throw new Problem(changed);
      },
    };
    await snapshot.verify();
    signal.throwIfAborted();
    return snapshot;
  } catch (e) {
    close();
    throw e instanceof Problem
      ? e
      : new Problem("无法安全创建项目快照，请检查源文件夹和读取权限");
  }
}
