import { isAbsolute, join, dirname } from "node:path";
import { realpathSync, readdirSync, lstatSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  Problem,
  type ChatRequest,
  type RecoveryView,
} from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";
import { current, running } from "./project-development";
import {
  readJournal,
  readPrivate,
  witness,
  witnessPath,
  syncDir,
  type Binding,
} from "./project-journal";
import { projectRootAvailable } from "./project-folders";
import { contains, stamp } from "./project-snapshot";
import { ProjectWrite } from "./project-write";
import { writeStep } from "./project-write-files";
import type { ProjectRoot, Store } from "./store";

type Action = Extract<ChatRequest, { op: "chatRecoverWrite" }>;
type Row = {
  dir: string;
  view: RecoveryView;
  owner?: Binding;
  identity?: string;
  token?: string;
  scope?: string;
  blocked?: boolean;
};
const unavailable = "本地回写材料或目录身份无法核实，请保留原件和隐藏文件";
const occupied = "目录有中断的回写，请先打开「待恢复回写」核对处理";

/** 父子关系按规范路径分段判断，避免前缀同名误锁。 */
function overlaps(a: string, b: string) {
  return contains(a, b) || contains(b, a);
}

/** 首次加载检查日志，之后只对发生变化的记录重读正文。缓存不保留正文和授权。 */
export class ProjectRecovery {
  private rows: Row[] = [];
  private cache = new Map<string, { key: string; rows: Row[] }>();
  private pending?: { batch: string; write: ProjectWrite };
  private generation = 0;
  private active?: string;
  /** 只中止指定批次，不能用陈旧页面撤销另一项操作。 */
  stop(batch: string) {
    if (this.active === batch || this.pending?.batch === batch) this.close();
  }
  private base: string;
  /** 从本机数据库目录发现批次，不能由页面选择日志或数据根。 */
  constructor(
    private db: Store,
    private addon?: string,
  ) {
    const base = dirname(dirname(db.codexRoot()));
    this.base = isAbsolute(base) ? realpathSync.native(base) : base;
    this.refresh();
  }
  /** 缺少映射的旧日志仅按原父目录对象标记占用，不用目录名推断发布权限。 */
  private inspect(dir: string): Row[] {
    const result: Row[] = [];
    let mark: ReturnType<typeof witness.parse> | undefined,
      invalidMark = false;
    try {
      const raw = readPrivate(witnessPath(dir), 1024 * 1024);
      mark = raw === undefined ? undefined : witness.parse(raw);
    } catch {
      invalidMark = true;
    }
    let book;
    try {
      book = readJournal(dir);
    } catch {
      if (!mark) throw new Problem(unavailable);
    }
    const p = book?.pending;
    if (book?.kept)
      for (const e of book.kept) {
        result.push({
          dir,
          view: {
            status: "保留临时文件",
            count: 1,
            batch: e.batch,
            root: e.root,
            note: "未认领或删除，请人工核对 " + join(dirname(e.path), e.slot),
          },
        });
      }
    if (
      mark &&
      !p &&
      book?.completed === mark.batch &&
      book.scope === mark.scope
    ) {
      // 已清空 pending 并持久化完成标记，崩溃只遗留私有占用凭据。
      unlinkSync(witnessPath(dir));
      syncDir(this.base);
      return result;
    }
    if (!p && !mark) {
      if (invalidMark) throw new Problem(unavailable);
      return result;
    }
    const owner = p?.owner ?? mark?.owner;
    const mismatch =
      (!!p?.owner && !mark && p.items.some((e) => e.started)) ||
      (!!mark &&
        (!p ||
          mark.batch !== p.batch ||
          mark.scope !== book?.scope ||
          mark.token !== p.token ||
          !isDeepStrictEqual(mark.owner, p.owner)));
    const identity =
      p?.items[0].parent.split("/").slice(0, 3).join("/") ??
      owner?.root.identity;
    const root =
      owner?.root ??
      this.db
        .chatProjects()
        .flatMap((x) => x.folders ?? [])
        .find((r) => r.identity === identity);
    const blocked =
      invalidMark || mismatch || (!!owner && owner.root.identity !== identity);
    const view: RecoveryView = {
      batch: p?.batch ?? mark!.batch,
      root: root?.path,
      count: p?.items.length ?? 0,
      revision: owner?.revision,
      status: blocked || !owner ? "待核实" : p?.finish ? "待清理" : "待恢复",
      note: blocked
        ? unavailable
        : !owner
          ? "旧记录缺少绑定，请从原会话重新授权原目录后核对。"
          : undefined,
    };
    result.push({
      dir,
      view,
      owner,
      identity,
      blocked,
      token: p?.token,
      scope: book?.scope,
    });
    return result;
  }
  /** 原子改名会改变 inode。扫描目录名和状态戳，损坏的记录独立列出。 */
  refresh() {
    if (!isAbsolute(this.base) || process.platform !== "darwin") return;
    const names = new Set<string>();
    for (const name of readdirSync(this.base)) {
      const hash =
        /^orbit-dev-v1-([0-9a-f]{64})$/.exec(name)?.[1] ??
        /^orbit-pending-([0-9a-f]{64})\.json$/.exec(name)?.[1];
      if (hash) names.add(hash);
    }
    const rows: Row[] = [];
    for (const name of names) {
      const dir = join(this.base, "orbit-dev-v1-" + name);
      try {
        const key = [dir, join(dir, "write-v1.json"), witnessPath(dir)]
          .map((f) => {
            const s = lstatSync(f, { bigint: true, throwIfNoEntry: false });
            return s ? stamp(s) : "";
          })
          .join("|");
        let cached = this.cache.get(dir);
        if (
          !cached ||
          cached.key !== key ||
          cached.rows.some((r) => !r.owner && r.identity)
        ) {
          cached = { key, rows: this.inspect(dir) };
          this.cache.set(dir, cached);
        }
        rows.push(...cached.rows);
      } catch {
        const prior = this.cache.get(dir)?.rows.find((x) => x.owner);
        rows.push({
          ...prior,
          dir,
          blocked: true,
          view: {
            batch: prior?.view.batch ?? name,
            count: 0,
            root: prior?.view.root,
            status: "待核实",
            note: unavailable,
          },
        });
      }
    }
    this.rows = rows;
  }
  /** 列表计数不访问原项目，只有展开后才按已登记路径核对文件。 */
  count() {
    return this.rows.length;
  }
  /** 保存、选择和执行前共用。只给本批次在原位置重新授权和处置的例外。 */
  check(root: ProjectRoot, dir?: string, batch?: string) {
    this.refresh();
    for (const row of this.rows) {
      if (row.view.status === "保留临时文件") continue;
      if (
        row.owner?.root.identity !== root.identity &&
        row.identity !== root.identity &&
        (!row.view.root || !overlaps(row.view.root, root.path))
      )
        continue;
      if (
        !row.blocked &&
        row.dir === dir &&
        row.identity === root.identity &&
        (batch === "authorize" || row.view.batch === batch)
      )
        continue;
      throw new Problem(occupied);
    }
  }
  /** 仅查询是否存在重叠批次，用于只读审阅提示。 */
  interrupted(root: ProjectRoot) {
    try {
      this.check(root);
      return false;
    } catch {
      return true;
    }
  }
  /** 即使没有活跃授权也阻止删除、解绑、替换未决批次所依赖的入口。 */
  protect(projectId?: string, id?: string, remaining?: Set<string>) {
    this.refresh();
    for (const row of this.rows) {
      if (row.view.status === "保留临时文件") continue;
      if (row.owner) {
        if (
          id
            ? row.owner.id === id
            : row.owner.projectId === projectId &&
              !remaining?.has(row.owner.root.id)
        )
          throw new Problem(occupied);
      } else {
        const project = id ? this.db.chatThread(id).projectId : projectId;
        if (
          this.db
            .chatProjects()
            .find((p) => p.id === project)
            ?.folders?.some(
              (f) => f.identity === row.identity && !remaining?.has(f.id),
            )
        )
          throw new Problem(occupied);
      }
    }
  }
  /** 本地入口重新检查同用户私有版本、绑定、作用域和父目录，完全不建立模型连接。 */
  private open(row: Row) {
    const o = row.owner;
    if (row.blocked || !o || !projectRootAvailable(o.root))
      throw new Problem(unavailable);
    const pointer = current(row.dir);
    if (
      !pointer ||
      pointer.token !== row.token ||
      pointer.revision !== o.revision ||
      fingerprint([pointer.scope, row.dir]) !== row.scope
    )
      throw new Problem(unavailable);
    const writer = writeStep(this.addon);
    if (!writer) throw new Problem("本机缺少原生写入器，请检查安装");
    return new ProjectWrite(
      row.dir,
      { root: o.root, account: { fallback: o.fallback } },
      pointer.token,
      pointer.scope,
      writer,
    );
  }
  /** 页面只收取操作所需摘要，不包含原文、新内容或内部路径。 */
  list(): RecoveryView[] {
    this.refresh();
    return this.rows.map((row) => {
      if (!row.owner || row.blocked) return row.view;
      try {
        const items = this.open(row).inspect();
        if (items.some((i) => i.state === "待核实"))
          return { ...row.view, status: "待核实", items, note: unavailable };
        return { ...row.view, items };
      } catch {
        return { ...row.view, status: "待核实", note: unavailable };
      }
    });
  }
  /** 关闭窗口或停止处理时作废旧答复，在下一个文件边界停止。 */
  close() {
    this.pending = undefined;
    this.generation++;
  }
  /** 仅恢复已登记批次或完成既定方向的收尾。票据由主进程私有通道返回。 */
  async submit(m: Action, decision: string) {
    const previous = this.pending,
      epoch = this.generation;
    this.pending = undefined;
    this.refresh();
    const rows = this.rows.filter(
      (r) => r.view.batch === m.batch && r.view.status !== "保留临时文件",
    );
    const row = rows[0],
      root = row?.owner?.root;
    if (rows.length !== 1 || !root || !row.owner)
      throw new Problem(unavailable);
    this.check(root, row.dir, m.batch);
    const fresh = this.open(row);
    const write =
      decision === "preview"
        ? fresh
        : previous?.batch === m.batch
          ? previous.write
          : undefined;
    if (
      !write ||
      this.active ||
      [...running].some((path) => overlaps(path, root.path))
    )
      throw new Problem("回写确认已失效或目录仍在使用");
    running.add(root.path);
    this.active = m.batch;
    try {
      const guard = () => {
        if (
          epoch !== this.generation ||
          !projectRootAvailable(root) ||
          current(row.dir)?.token !== row.token
        )
          throw new Problem(unavailable);
      };
      const result = await write.submit(m, undefined, decision, guard);
      if ("ticket" in result) this.pending = { batch: m.batch, write };
      return result;
    } catch (e) {
      throw e instanceof Problem ? e : new Problem(unavailable);
    } finally {
      this.active = undefined;
      running.delete(root.path);
      this.refresh();
    }
  }
}
