import { randomUUID } from "node:crypto";
import { isAbsolute, join, dirname } from "node:path";
import { realpathSync, readdirSync, lstatSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  Problem,
  type ChatRequest,
  type RecoveryView,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import { current, running, developmentDirectory } from "./project-development";
import {
  readJournal,
  turnJournal,
  savePrivate,
  readPrivate,
  witness,
  witnessPath,
  syncDir,
  type Binding,
} from "./project-journal";
import { projectRootAvailable } from "./project-folders";
import { contains, stamp } from "./project-snapshot";
import { ProjectWrite } from "./project-write";
import { checkTurnIndex } from "./turn-restore";
import { writeStep } from "./project-write-files";
import type { ProjectRoot, Store } from "../store";

type Action = Extract<ChatRequest, { op: "chatRecoverWrite" }>;
type Row = {
  dir: string;
  view: RecoveryView;
  owner?: Binding;
  identity?: string;
  token?: string;
  scope?: string;
  blocked?: boolean;
  migrating?: boolean;
  // 只用于阻止移除最后入口，不参与授权、版本选择和本机恢复。
  origin?: Pick<Binding, "id" | "projectId" | "root">;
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
  private pending?: { batch: string } & (
    | { write: ProjectWrite; peers: string }
    | {
        archive: { ticket: string; proof: string; until: number };
      }
  );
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
  /** 以旧版目录指纹验证唯一归属。路径或同名项目本身不能证明会话身份。 */
  private origin(dir: string, identity: string | undefined) {
    const origins = this.db.developmentOrigins();
    for (const project of this.db.chatProjects()) {
      for (const root of project.folders ?? []) {
        if (root.identity !== identity) continue;
        for (const o of origins) {
          const scope = fingerprint([project.id, o.provider, o.host, o.auth]);
          if (
            developmentDirectory(this.base, scope, o.id, root.id, o.account) ===
            dir
          )
            return { id: o.id, projectId: project.id, root };
        }
      }
    }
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
        if (e.reviewed) continue;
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
      (!!p?.migrating && !p.owner) ||
      (!!p?.owner && !p.migrating && !mark && p.items.some((e) => e.started)) ||
      (!!mark &&
        (!p ||
          mark.batch !== p.batch ||
          mark.scope !== book?.scope ||
          mark.token !== p.token ||
          !isDeepStrictEqual(mark.owner, p.owner)));
    const identity =
      p?.items[0].parent.split("/").slice(0, 3).join("/") ??
      owner?.root.identity;
    const origin = owner ? undefined : this.origin(dir, identity);
    const root =
      owner?.root ??
      origin?.root ??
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
      revision: owner?.operation?undefined:owner?.revision,
      status:
        blocked || !owner || p?.migrating
          ? "待核实"
          : p?.finish
            ? "待清理"
            : "待恢复",
      note: blocked
        ? unavailable
        : !owner || p?.migrating
          ? "旧记录尚未完成登记，请从原会话重新授权原目录后核对。"
          : owner?.operation? (owner.operation.direction==="undo"?"撤销":"重做")+"文件修改中断 · 轮次 "+owner.operation.turn.slice(0,8):undefined,
    };
    result.push({
      dir,
      view,
      owner,
      identity,
      blocked,
      origin,
      migrating: p?.migrating,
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
  /** 单独计数已完成批次的提醒，避免提示用户还有未恢复的原件。 */
  reminders() {
    return this.rows.filter((r) => r.view.status === "保留临时文件").length;
  }
  /** 原根身份和双向路径重叠均形成占用，人工提醒不阻断开发。 */
  private related(root: ProjectRoot) {
    return this.rows.filter(
      (row) =>
        row.view.status !== "保留临时文件" &&
        (row.owner?.root.identity === root.identity ||
          row.identity === root.identity ||
          (row.view.root && overlaps(row.view.root, root.path))),
    );
  }
  /** 旧批次在原作用域补登记不操作原件。开发、继续发布始终受其他目录占用限制。 */
  check(root: ProjectRoot, dir?: string, batch?: string) {
    this.refresh();
    const rows = this.related(root);
    if (!rows.length) return;
    const own = rows.find(
      (row) =>
        row.dir === dir && !row.blocked && row.identity === root.identity,
    );
    if (own && batch === "authorize" && (!own.owner || own.migrating)) return;
    if (
      own &&
      !own.migrating &&
      rows.length === 1 &&
      (batch === "authorize" || own.view.batch === batch)
    )
      return;
    throw new Problem(occupied);
  }
  /** 本机逆向或既定清理可逐批解锁。先核实其他批次的绑定和目标，不猜测相同文件的写入顺序。 */
  private localReview(row: Row, write: ProjectWrite) {
    const peers: string[] = [];
    let note: string | undefined;
    for (const other of this.related(row.owner!.root)) {
      if (other === row) continue;
      if (other.blocked) throw new Problem(unavailable);
      if (!other.owner || other.migrating)
        throw new Problem(
          "重叠目录还有旧回写，请先在各原会话重新授权原目录，完成补登记后重新核对。",
        );
      const peer = this.open(other);
      const relation = write.relation(peer);
      if (relation === "冲突")
        throw new Problem(
          "多笔回写涉及同一文件，无法确认写入顺序。请保留原件、隐藏文件和开发副本，人工核对各批次。",
        );
      if (relation === "先恢复另一批")
        throw new Problem(
          "同一文件存在后续修改。请先在待恢复回写中核对并恢复后写入的批次。",
        );
      if (relation === "先恢复本批")
        note = "已核实同一文件的连续修改。请先处理本批，完成后再核对较早批次。";
      peers.push(
        fingerprint([other.dir, this.cache.get(other.dir)?.key, relation]),
      );
    }
    return { note, proof: fingerprint(peers.sort()) };
  }
  /** 差异预览只展示当前批次，其他批次也占用目录时需从统一清单核对先后关系。 */
  hasPeer(root: ProjectRoot, batch: string) {
    return this.related(root).some((row) => row.view.batch !== batch);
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
  protect(
    projectId?: string,
    id?: string,
    remaining?: Set<string>,
    moving = false,
  ) {
    this.refresh();
    for (const row of this.rows) {
      if (row.view.status === "保留临时文件") continue;
      const binding = row.owner ?? row.origin;
      if (binding) {
        if (
          id
            ? !moving && binding.id === id
            : binding.projectId === projectId &&
              !remaining?.has(binding.root.id)
        )
          throw new Problem(occupied);
      } else {
        const thread = id ? this.db.chatThread(id) : undefined;
        const project = thread?.projectId ?? projectId;
        // 无法反查的旧记录不能随移出丢失。允许从外部移回原项目再次核对。
        if (
          !moving &&
          thread &&
          this.db
            .chatProjects()
            .some((p) =>
              p.folders?.some(
                (f) =>
                  f.identity === row.identity &&
                  f.id === thread.snapshot?.folderId,
              ),
            )
        )
          throw new Problem(occupied);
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
    if (row.blocked || row.migrating || !o || !projectRootAvailable(o.root))
      throw new Problem(unavailable);
    const pointer = o.operation?turnJournal(this.base,o):current(row.dir);
    if(o.operation&&turnJournal(this.base,o).dir!==row.dir)throw new Problem(unavailable);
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
      if (!row.owner || row.blocked || row.migrating) return row.view;
      try {
        const write = this.open(row);
        const items = write.inspect();
        let note: string | undefined;
        try {
          note = this.localReview(row, write).note;
        } catch (e) {
          return {
            ...row.view,
            status: "待核实",
            items,
            note: e instanceof Problem ? e.message : unavailable,
          };
        }
        if (items.some((i) => i.state === "待核实"))
          return { ...row.view, status: "待核实", items, note: unavailable };
        return { ...row.view, items, note: [row.view.note,note].filter(Boolean).join(" · ")||undefined };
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
  /** 仅确认已完结批次的人工提醒。保留审计记录，绝不访问或删除原目录中的文件。 */
  private archive(
    batch: string,
    decision: string,
    previous: typeof this.pending,
  ) {
    const rows = this.rows.filter((r) => r.view.batch === batch);
    const row = rows[0];
    if (rows.length !== 1 || row.view.status !== "保留临时文件" || this.active)
      throw new Problem(unavailable);
    const book = readJournal(row.dir);
    const item = book?.kept?.find((e) => e.batch === batch && !e.reviewed);
    if (!book || !item) throw new Problem(unavailable);
    if (
      book.pending ||
      this.rows.some((r) => r.dir === row.dir && r.blocked) ||
      [...running].some((p) => overlaps(p, item.root))
    )
      throw new Problem("请先结束开发并处理未决回写");
    const proof = fingerprint([row.dir, book]);
    if (decision === "preview") {
      const ticket = randomUUID();
      this.pending = {
        batch,
        archive: { ticket, proof, until: Date.now() + 120000 },
      };
      return {
        ticket,
        detail: [
          item.root,
          row.view.note,
          "仅归档本条提醒，不会读取、修改或删除项目文件。",
        ].join("\n"),
      };
    }
    const prior =
      previous?.batch === batch && "archive" in previous
        ? previous.archive
        : undefined;
    if (!prior || prior.until < Date.now() || prior.proof !== proof)
      throw new Problem(unavailable);
    if (decision === "cancel:" + prior.ticket)
      return { message: "已取消，保留提醒" };
    if (decision !== "accept:" + prior.ticket) throw new Problem(unavailable);
    item.reviewed = true;
    savePrivate(join(row.dir, "write-v1.json"), {
      book,
      digest: fingerprint(book),
    });
    this.refresh();
    return { message: "已归档提醒，未操作项目文件" };
  }
  /** 仅恢复已登记批次或完成既定方向的收尾。票据由主进程私有通道返回。 */
  async submit(m: Action, decision: string) {
    const previous = this.pending,
      epoch = this.generation;
    this.pending = undefined;
    this.refresh();
    if (m.action === "archive") {
      try {
        return this.archive(m.batch, decision, previous);
      } catch (e) {
        throw e instanceof Problem ? e : new Problem(unavailable);
      }
    }
    const rows = this.rows.filter(
      (r) => r.view.batch === m.batch && r.view.status !== "保留临时文件",
    );
    const row = rows[0],
      root = row?.owner?.root;
    if (rows.length !== 1 || !root || !row.owner)
      throw new Problem(unavailable);
    const fresh = this.open(row);
    let review;
    try {
      review = this.localReview(row, fresh);
    } catch (e) {
      throw e instanceof Problem ? e : new Problem(unavailable);
    }
    const write =
      decision === "preview"
        ? fresh
        : previous?.batch === m.batch &&
            "write" in previous &&
            previous.peers === review.proof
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
      const origin=row.owner.operation;
      const verifyIndex=origin&&m.action==="restore"?await checkTurnIndex(root,write.inspect()[0].path,origin.repo,origin.entry):undefined;
      const guard = () => {
        verifyIndex?.();
        if (
          epoch !== this.generation ||
          !projectRootAvailable(root) ||
          (row.owner?.operation?turnJournal(this.base,row.owner):current(row.dir))?.token !== row.token
        )
          throw new Problem(unavailable);
      };
      const result = await write.submit(
        { ...m, action: m.action },
        undefined,
        decision,
        guard,
      );
      if ("ticket" in result) {
        this.pending = { batch: m.batch, write, peers: review.proof };
        if (review.note) result.detail = review.note + "\n" + result.detail;
      }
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
