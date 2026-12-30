import { existsSync, lstatSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  Problem,
  sourcePath,
  type SourceRequest,
  type SourceDocument,
  type SourceListing,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import { accessFile } from "../patches/patch-files";
import type { Store, ProjectRoot } from "../store";
import type { ProjectAccess } from "./project-access";
import { projectRootAvailable } from "./project-folders";
import { stamp } from "./project-snapshot";
import { turnPath } from "./turn-events";

const revoked = "目录、工作树或授权已变化，请重新打开项目文件";
const unavailable = "文件已变化、不是普通文本、含敏感内容或超过 128 KiB";
const stale = "文件版本已变化，请重新载入后核对";
/** 只允许标准相对名。列表与直接定位共用同一组敏感和隐藏目录规则。 */
function allowed(root: ProjectRoot, file: string) {
  return (
    sourcePath.safeParse(file).success &&
    turnPath(root.path, file)?.replaceAll("\\", "/") === file
  );
}
/** 直接读取与网页标记核对复用同一版本。浏览期间永不执行项目脚本或跟随链接。 */
export function sourceDocument(
  root: ProjectRoot,
  file: string,
  expected?: string,
): SourceDocument {
  if (!projectRootAvailable(root) || !allowed(root, file))
    throw new Problem(revoked);
  let current;
  try {
    current = accessFile(root.path, file);
  } catch {
    throw new Problem(unavailable);
  }
  if (!projectRootAvailable(root)) throw new Problem(revoked);
  const version = fingerprint([
    root.id,
    root.identity,
    file,
    current.parent,
    current.object,
    current.text,
  ]);
  if (expected && expected !== version) throw new Problem(stale);
  return { file, version, text: current.text };
}

/** 每层都必须属于原来的卷与工作树，列举目录前后分别核对目录身份。 */
function directory(root: ProjectRoot, dir?: string) {
  if (!projectRootAvailable(root) || (dir && !allowed(root, dir)))
    throw new Problem(revoked);
  let path = root.path;
  const dev = lstatSync(path, { bigint: true }).dev;
  const chain: string[] = [];
  for (const part of dir?.split("/") ?? []) {
    path = join(path, part);
    const s = lstatSync(path, { bigint: true });
    if (
      !s.isDirectory() ||
      s.dev !== dev ||
      realpathSync.native(path) !== path ||
      existsSync(join(path, ".git"))
    )
      throw new Problem(revoked);
    chain.push(String(s.ino));
  }
  return {
    path,
    key: fingerprint([
      root.identity,
      dir,
      chain,
      stamp(lstatSync(path, { bigint: true })),
    ]),
  };
}
/** 每次只读当前一层。目录变化后过期的页码不能拼接进新列表。 */
async function list(
  root: ProjectRoot,
  m: Extract<SourceRequest, { op: "chatSourceList" }>,
): Promise<SourceListing> {
  try {
    const { path, key } = directory(root, m.dir);
    const entries = await readdir(path, { withFileTypes: true });
    if (directory(root, m.dir).key !== key) throw new Problem(revoked);
    const items = entries
      .filter(
        (e) =>
          (e.isFile() || e.isDirectory()) &&
          allowed(root, m.dir ? m.dir + "/" + e.name : e.name),
      )
      .map((e) => ({ name: e.name, dir: e.isDirectory() }))
      .sort(
        (a, b) =>
          Number(b.dir) - Number(a.dir) ||
          a.name.localeCompare(b.name, "zh-CN") ||
          (a.name < b.name ? -1 : 1),
      );
    const token = fingerprint([key, items]);
    if (m.cursor && m.cursor.stamp !== token)
      throw new Problem("目录已变动，请刷新后继续");
    const page = [],
      start = m.cursor?.offset ?? 0;
    let index = start;
    for (; index < items.length && page.length < 160; index++) {
      const item = items[index];
      if (item.dir && existsSync(join(path, item.name, ".git"))) continue;
      page.push(item);
    }
    return {
      items: page,
      cursor:
        index < items.length ? { offset: index, stamp: token } : undefined,
    };
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw new Problem("目录不可读取，请刷新后重试");
  }
}
/** ID 在读取前后都必须对应同一个项目和授权，不允许从已过期工作树回退到同名原件。 */
export async function projectSource(
  db: Store,
  access: ProjectAccess,
  m: SourceRequest,
) {
  const { projectId, folderId, grant: g } = m.scope;
  const target = { projectId, id: g?.id };
  const grant = g ? access.get(target) : undefined;
  /** 许可来自直接开发或显式绑定，绑定路径不能由前端指定。 */
  function resolve() {
    if (g) {
      if (
        !grant?.view.direct ||
        grant.view.id !== g.id ||
        grant.view.folderId !== folderId ||
        grant.view.worktree !== g.worktree ||
        access.require({
          ...target,
          version: g.version,
          choice: grant.choice,
        }) !== grant
      )
        throw new Problem(revoked);
      return grant.plan.root;
    }
    const root = db
      .chatProjects()
      .find((p) => p.id === projectId)
      ?.folders?.find((f) => f.id === folderId);
    if (!root || !projectRootAvailable(root)) throw new Problem(revoked);
    return root;
  }
  const root = resolve();
  await grant?.snapshot.verify();
  if (fingerprint(resolve()) !== fingerprint(root)) throw new Problem(revoked);
  const items = m.op === "chatSourceList" ? await list(root, m) : undefined;
  await grant?.snapshot.verify();
  if (fingerprint(resolve()) !== fingerprint(root)) throw new Problem(revoked);
  if (m.op === "chatSourceList") return items!;
  const doc = sourceDocument(root, m.file, m.expected);
  if (m.op === "chatSourceIDE") return join(root.path, m.file);
  if (!m.lines) return doc;
  const { from, to } = m.lines;
  const rows = doc.text.split(/\r\n?|\n/);
  if (!m.expected || from > to || to > rows.length)
    throw new Problem("请重新选择有效行号");
  const text = rows.slice(from - 1, to).join("\n");
  if (!text.trim()) throw new Problem("仅选择了空行");
  return { ...doc, text };
}
