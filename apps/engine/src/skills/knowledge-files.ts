import { randomUUID } from "node:crypto";
import {
  constants,
  openSync,
  readSync,
  closeSync,
  lstatSync,
  realpathSync,
  fstatSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  Problem,
  redact,
  relativeFile,
  type KnowledgeRequest,
  type RetrievalReport,
  type KnowledgeSource,
  type ProjectOption,
  type FileRef,
  type Passage,
  type Repository,
  type SpaceRecord,
} from "@orbit/protocol";
import type { Store } from "../store";
import { fingerprint } from "../agent/agent-access";
import { utf8 } from "./skill-package";
import { KnowledgeVectors, vectorScope } from "./knowledge-vectors";
import type { LocalEmbeddings } from "./ollama";

type Binding = { root: string; identity: string; revision: number };
type Search = Extract<KnowledgeRequest, { op: "knowledgeSearch" }>;
const excluded = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
]);
/** 来源授权只允许常规 Markdown 和纯文本，不能通过手写引用扩大扫描范围。 */
function permitted(path: string) {
  const parts = path.split("/");
  return (
    relativeFile.safeParse(path).success &&
    parts.length <= 9 &&
    !parts.some((k) => excluded.has(k)) &&
    /\.(md|txt)$/i.test(path) &&
    redact(path) === path
  );
}
/** 记录目录本体，拒绝原路径被替换成链接或另一个目录。 */
function identity(root: string) {
  try {
    const info = lstatSync(root);
    if (
      isAbsolute(root) &&
      realpathSync.native(root) === root &&
      info.isDirectory()
    )
      return fingerprint([root, info.dev, info.ino, info.birthtimeMs]);
  } catch {}
  throw new Problem("知识目录已移动或不可用，请重新绑定");
}
/** 授权、派发与结算均为同步检查。只读取有界的常规文件，避免等待异步操作时错用旧版本。 */
function document(root: string, path: string) {
  if (!permitted(path)) throw new Problem("文档路径越界或类型不支持");
  const full = join(root, path);
  try {
    const info = lstatSync(full);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 262144 ||
      realpathSync.native(full) !== full
    )
      throw Error();
    const fd = openSync(
      full,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const current = fstatSync(fd);
      if (
        current.dev !== info.dev ||
        current.ino !== info.ino ||
        current.ctimeMs !== info.ctimeMs ||
        realpathSync.native(full) !== full
      )
        throw Error();
      const data = Buffer.alloc(info.size + 1);
      let n = 0;
      while (n < data.length) {
        const read = readSync(fd, data, n, data.length - n, null);
        if (!read) break;
        n += read;
      }
      if (
        n !== info.size ||
        fstatSync(fd).ctimeMs !== info.ctimeMs ||
        realpathSync.native(full) !== full
      )
        throw Error();
      const text = utf8(data.subarray(0, n));
      return {
        hash: fingerprint([info.dev, info.ino, info.mtimeMs, text]),
        updated: Math.floor(info.mtimeMs),
        lines: redact(text).split(/\r\n?|\n/),
        size: n,
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Problem(
      "文档已移动、不可读、含链接或超过 256 KiB，请重新检索或修复来源",
    );
  }
}
/** 标题和段落按原始行号定位，单行过长时拒绝整段而不裁掉条件。 */
function fragments(
  file: ReturnType<typeof document>,
  source: KnowledgeSource,
  path: string,
) {
  const results: Passage[] = [];
  let from = 0,
    size = 0;
  /** 空白段不生成无效引用。 */
  function push(end: number) {
    const text = file.lines.slice(from, end).join("\n");
    if (text.trim())
      results.push({
        name: source.name,
        text,
        updated: file.updated,
        ref: {
          source: source.id,
          revision: source.revision,
          path,
          hash: file.hash,
          line: from + 1,
          end,
        },
      });
    size = 0;
    from = end;
  }
  for (const [i, line] of file.lines.entries()) {
    if (line.length > 8192) throw new Problem("单行超限，请拆分文档");
    if (
      i > from &&
      (i - from >= 40 || size + line.length > 4096 || /^#{1,6} /.test(line))
    )
      push(i);
    size += line.length + 1;
  }
  push(file.lines.length);
  return results;
}
/** 每次查询先过滤作用域，再在内存建立临时全文索引。短中文词由包含匹配补足。 */
function search(rows: Passage[], query: string) {
  if (!query) return rows;
  /** 短词和不提供 FTS 的本地运行时使用相同的字面量匹配。 */
  const contains = () =>
    rows.filter((r) =>
      (r.ref.path + "\n" + r.text).toLowerCase().includes(query.toLowerCase()),
    );
  if ([...query].length < 3) return contains();
  const index = new DatabaseSync(":memory:");
  try {
    try {
      index.exec(
        "CREATE VIRTUAL TABLE parts USING fts5(path,body,tokenize='trigram')",
      );
    } catch {
      return contains();
    }
    const insert = index.prepare(
      "INSERT INTO parts(rowid,path,body) VALUES(?,?,?)",
    );
    rows.forEach((r, i) => insert.run(i + 1, r.ref.path, r.text));
    return index
      .prepare(
        "SELECT rowid FROM parts WHERE parts MATCH ? ORDER BY rank,rowid",
      )
      .all('"' + query.replaceAll('"', '""') + '"')
      .map((r) => rows[Number(r.rowid) - 1]);
  } finally {
    index.close();
  }
}
/** 只持有当前引擎的原生目录授权。快照、迁移和重启都没有可直接复用的路径。 */
export class KnowledgeFiles {
  private roots = new Map<string, Binding>();
  readonly vectors: KnowledgeVectors;
  /** 复用项目登记和引擎时钟。 */
  constructor(
    private db: Store,
    private now: () => number,
    client?: LocalEmbeddings,
  ) {
    this.vectors = new KnowledgeVectors(db, now, client);
  }
  /** 显示名和需求编号仅用于展示，服务、产品和资源身份分别参与绑定。 */
  projects(): ProjectOption[] {
    const auths = new Map(this.db.auths().map((a) => [a.id, a]));
    return [
      ...this.db.records<SpaceRecord>("workspace").map((w) => {
        const auth = w.authId ? auths.get(w.authId) : undefined;
        return {
          kind: "需求" as const,
          space: w.id,
          key: fingerprint([
            "workspace",
            w.id,
            w.authId,
            w.product,
            w.number,
            auth?.host,
            auth?.uid,
          ]),
          name: w.name + " · " + w.product + " #" + w.number,
        };
      }),
      ...this.db.chatProjects().map((p) => ({
        kind: "对话" as const,
        key: fingerprint(["chat", p.id]),
        name: p.name,
      })),
      ...this.db.records<Repository>("repo").map((r) => ({
        kind: "仓库" as const,
        key: fingerprint(["repo", r.id, r.path]),
        name: r.name,
      })),
    ];
  }
  /** 原项目删除或变更归属后禁止复用。 */
  project(key: string) {
    const found = this.projects().find((p) => p.key === key);
    if (!found) throw new Problem("项目绑定失效，请重新选择");
    return found;
  }
  /** 旧预览不得操作已修复的来源。 */
  source(id: string, revision: number) {
    const s = this.db.record<KnowledgeSource>("kbSource", id);
    if (!s || s.revision !== revision)
      throw new Problem("来源已撤销或修订已变化");
    return s;
  }
  /** 只接受主进程传来的原生目录，修复时原项目不可变。 */
  bind(m: Extract<KnowledgeRequest, { op: "knowledgeBind" }>, root?: string) {
    this.project(m.project);
    if (!root) throw new Problem("请在本机选择知识目录");
    const old = m.replace && this.source(m.replace.id, m.replace.revision);
    if (old && old.project !== m.project) throw new Problem("不可跨项目修复");
    const id = old?.id ?? randomUUID(),
      revision = (old?.revision ?? 0) + 1;
    const value = { root, revision, identity: identity(root) };
    const source = {
      id,
      revision,
      project: m.project,
      updated: this.now(),
      name: redact(basename(root)),
      active: false,
    };
    this.db.tx(() => {
      if (old)
        this.vectors.reset(id, vectorScope(m.project, id, value.identity));
      this.db.putRecord("kbSource", id, source);
    });
    this.roots.set(id, value);
    return { ...source, active: true };
  }
  /** 先移除内存授权，即便后续清理失败也不再访问目录。 */
  revoke(id: string, revision: number) {
    this.source(id, revision);
    this.roots.delete(id);
    this.db.tx(() => {
      this.vectors.reset(id);
      this.db.dropRecord("kbSource", id);
    });
  }
  /** 项目被移除时立即释放该作用域内的本机授权，保留失效元数据供用户清理。 */
  invalidateProject(project: string) {
    for (const source of this.db.records<KnowledgeSource>("kbSource"))
      if (source.project === project) {
        this.roots.delete(source.id);
        this.vectors.reset(source.id);
      }
  }
  /** 不在非当前项目的目录里搜索正文。 */
  private root(s: KnowledgeSource) {
    const b = this.roots.get(s.id);
    if (!b || b.revision !== s.revision || identity(b.root) !== b.identity)
      throw new Problem("来源缺少当前授权，请修复目录");
    return b.root;
  }
  /** 管理列表只含元数据。 */
  list() {
    return this.db.records<KnowledgeSource>("kbSource").map((s) => {
      const status = this.vectors.status(s.id);
      try {
        this.root(s);
        this.project(s.project);
        return { ...s, ...status, active: true };
      } catch {
        return { ...s, ...status, active: false };
      }
    });
  }
  /** 重新读取指定版本的确切片段，拒绝任意行号或跨项目引用。 */
  resolve(project: string, ref: FileRef) {
    this.project(project);
    const source = this.source(ref.source, ref.revision);
    if (source.project !== project) throw new Problem("禁止跨项目读取");
    const file = document(this.root(source), ref.path);
    if (file.hash !== ref.hash) throw new Problem("文档版本已变化，请重新检索");
    const part = fragments(file, source, ref.path).find(
      (x) => x.ref.line === ref.line && x.ref.end === ref.end,
    );
    if (!part) throw new Problem("文档片段已失效");
    return part;
  }
  /** 限定本次扫描规模。异步遍历后再次确认授权，遗漏和无效目录单列。 */
  private async scan(m: Search) {
    this.project(m.project);
    const sources = this.db
      .records<KnowledgeSource>("kbSource")
      .filter(
        (s) => s.project === m.project && (!m.source || m.source === s.id),
      );
    const rows: Passage[] = [],
      issues: string[] = [];
    let left = 4194304,
      entries = 0;
    for (const s of sources) {
      try {
        const root = this.root(s),
          pending = [""];
        while (pending.length) {
          const folder = pending.pop()!,
            base = join(root, folder);
          if (realpathSync.native(base) !== base)
            throw new Problem("目录链接不可读");
          const items = await readdir(base, { withFileTypes: true });
          this.root(this.source(s.id, s.revision));
          for (const item of items) {
            if (++entries > 1500 || left <= 0 || rows.length > 4000)
              throw new Problem("检索达到上限，请缩小目录");
            if (item.name.startsWith(".") || excluded.has(item.name)) continue;
            const path = folder ? folder + "/" + item.name : item.name;
            if (item.isSymbolicLink()) {
              issues.push("已跳过链接 · " + redact(path));
              continue;
            }
            if (item.isDirectory() && path.split("/").length <= 8) {
              pending.push(path);
              continue;
            }
            if (!permitted(path) || !path.includes(m.path ?? "")) continue;
            try {
              const file = document(root, path);
              left -= file.size;
              if (left < 0) throw new Problem("检索达到上限");
              const parts = fragments(file, s, path);
              if (parts.length + rows.length > 4000) {
                left = 0;
                throw new Problem("片段数达到上限，请缩小目录");
              }
              rows.push(...parts);
            } catch (e) {
              issues.push(
                path + " · " + (e instanceof Problem ? e.message : "不可用"),
              );
            }
          }
        }
      } catch (e) {
        issues.push(
          s.name + " · " + (e instanceof Problem ? e.message : "目录读取失败"),
        );
      }
    }
    this.project(m.project);
    for (const s of sources)
      if (rows.some((r) => r.ref.source === s.id))
        this.root(this.source(s.id, s.revision));
    return { rows, issues: issues.slice(0, 20) };
  }

  /** 每次建索引、重绑后读取、模型返回时都核对当前目录实体和所属项目。 */
  private scope(project: string, id: string, revision: number) {
    this.project(project);
    const s = this.source(id, revision);
    if (s.project !== project) throw new Problem("禁止跨项目读取");
    this.root(s);
    return vectorScope(project, id, this.roots.get(id)!.identity);
  }
  /** 构建只使用已获授权的资料目录，不接受页面提供的文本、路径或模型 URL。 */
  build(m: Extract<KnowledgeRequest, { op: "knowledgeBuild" }>) {
    return this.vectors.build(
      m,
      () => this.scope(m.project, m.id, m.revision),
      () =>
        this.scan({
          op: "knowledgeSearch",
          project: m.project,
          source: m.id,
          query: "",
        }),
      (p) => this.resolve(m.project, p.ref),
    );
  }
  /** 模型等待完成后才读取原始版本片段。未选中语义模式时完全不调用本机模型。 */
  async find(m: Search): Promise<{
    matches: Passage[];
    total: number;
    issues: string[];
    report: RetrievalReport;
  }> {
    const start = performance.now();
    this.project(m.project);
    const scopes = new Map<string, string>(),
      authorized = new Map<string, number>();
    const requested = m.mode && m.mode !== "全文" ? m.mode : undefined;
    if (requested) {
      for (const s of this.list()) {
        if (
          s.project === m.project &&
          s.active &&
          s.vector &&
          (!m.source || m.source === s.id)
        ) {
          scopes.set(s.id, this.scope(m.project, s.id, s.revision));
          authorized.set(s.id, s.revision);
        }
      }
    }
    const prepared = requested
      ? await this.vectors.prepare(m.query, scopes, (id) =>
          this.scope(m.project, id, authorized.get(id)!),
        )
      : undefined;
    const { rows, issues } = await this.scan(m);
    const lexical = search(rows, m.query);
    const versions = new Map(rows.map((p) => [p.ref.source, p.ref.revision]));
    const { hits, report } =
      requested && prepared
        ? this.vectors.rank(prepared, rows, lexical, requested, (id) =>
            this.scope(m.project, id, versions.get(id)!),
          )
        : {
            hits: lexical,
            report: {
              mode: "全文" as const,
              lexical: lexical.length,
              indexed: 0,
              semantic: 0,
            },
          };
    const offset = m.offset ?? 0;
    const page = hits.slice(offset, offset + 40);
    // 目录遍历也有异步间隙，最终返回时不能凭缓存替代原件校验。
    const matches = prepared
      ? page.map((p) => this.resolve(m.project, p.ref))
      : page;
    return {
      matches,
      total: hits.length,
      issues,
      report: { ...report, ms: Math.round(performance.now() - start) },
    };
  }
}
