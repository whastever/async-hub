import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  readJournal,
  readPrivate,
  savePrivate,
  syncDir,
  witnessPath,
  type RecordBook,
  type Entry,
  type Binding,
} from "./project-journal";
import { setImmediate } from "node:timers/promises";

import {
  Problem,
  redact,
  type ChatRequest,
  type DevelopmentList,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import { distinct, validateText } from "../patches/patch-files";
import { markFile, type ProjectDiff } from "./project-diff";
import {
  allowed,
  withPair,
  type DiskFile,
  type WriteStep,
} from "./project-write-files";
import { contains, stamp, type ReadPlan } from "./project-snapshot";

export type PublishRequest = Extract<
  ChatRequest,
  { op: "chatDevelopmentPublish" }
>;
type LocalRequest = {
  op: "chatRecoverWrite";
  batch: string;
  action: "restore" | "cleanup";
};
type Submission = (PublishRequest & {operation?:Binding["operation"]}) | LocalRequest;
type Selection=Pick<ProjectDiff,"selection"|"accepts">;
type Recovery = NonNullable<DevelopmentList["recovery"]>;
type State = Recovery["items"][number]["state"];
const invalid = "回写记录或现场无法核实，请保留原件、隐藏临时文件和开发副本";
const stale = "回写清单已变化或过期，请刷新后重新确认";

/** 交换会改变名称和状态时间。仍须同一个文件对象、相同权限、修改时间和全部字节。 */
function same(a?: DiskFile, b?: DiskFile) {
  return a?.object === b?.object && a?.text === b?.text;
}

/** 完成收尾之前旧件不得消失。尚未登记身份的临时位即使内容正确也不能接管。 */
function classify(
  e: Entry,
  a?: DiskFile,
  b?: DiskFile,
  finish?: Recovery["finish"],
): State {
  const original = same(a, e.before),
    written = (e.after === undefined || !!e.prepared) && same(a, e.prepared);
  // 未登记开始的项确定没有进入原生写入器。恢复时跳过外部改动，绝不把它登记成新基线。
  if (
    !e.started &&
    !b &&
    (!original || a?.stamp !== e.before?.stamp) &&
    finish !== "continue"
  )
    return "外部变更";
  if (original && finish !== "continue") {
    if (!b && (!e.prepared || finish === "restore")) return "未写入";
    if (same(b, e.prepared)) return "已准备";
  }
  if (
    written &&
    finish !== "restore" &&
    (same(b, e.before) || (finish === "continue" && !b))
  )
    return "已写入";
  throw new Problem(invalid);
}

/** 尚未获得交换许可的条目仅需要识别隐藏位是否存在，短写的字节也不能接管。 */
function unknownSlot(e: Entry) {
  return !!(e.started && !e.prepared && !e.moved && e.after !== undefined);
}

/** 再次中断后即使隐藏位已消失也必须沿用跳过决定，不能重新进入写入器。 */
function preserve(
  e: Entry,
  a: DiskFile | undefined,
  b: DiskFile | undefined,
  p: RecordBook["pending"],
) {
  const decided = p?.skipping?.includes(e.path);
  if (!decided && (p?.finish || !b || !unknownSlot(e))) return false;
  if (!unknownSlot(e) || !same(a, e.before) || a?.stamp !== e.before?.stamp)
    throw new Problem(invalid);
  return true;
}

/** 会话私有写前记录。持久化的是恢复所需的原件和目标内容，绝不持久化执行许可。 */
export class ProjectWrite {
  private file: string;
  private root: string;
  private book: RecordBook;
  private digest: string;
  // 文件边界仅复查版本戳，避免每项重新读取整份日志正文。
  private savedStamp?: string;
  private approval?: { ticket: string; proof: string; until: number };
  /** 从引擎推导的记录目录载入，损坏时不能以空记录替代。 */
  constructor(
    private dir: string,
    private plan: Pick<ReadPlan, "root"> & {
      account: Pick<ReadPlan["account"], "fallback">;
    },
    private token: string,
    scope: string,
    private writer?: WriteStep,
  ) {
    this.file = join(dir, "write-v1.json");
    this.root = plan.root.path;
    const key = fingerprint([scope, dir]);
    this.book = this.read(key);
    this.savedStamp = this.fileStamp();
    this.digest = fingerprint(this.book);
  }
  /** 拒绝链接、异主、未知结构和与本会话无关的恢复材料。 */
  private read(scope: string): RecordBook {
    try {
      const book = readJournal(this.dir) ?? { scope, anchors: [] };
      if (book.scope !== scope) throw Error();
      const p = book.pending;
      if (p) {
        if (!p.owner && (p.skipping || p.migrating)) throw new Problem(invalid);
        if (
          p.token !== this.token ||
          (p.owner &&
            (p.owner.root.identity !== this.plan.root.identity ||
              p.owner.root.path !== this.root ||
              p.owner.root.id !== this.plan.root.id))
        )
          throw Error();
        if (
          p.skipping &&
          (p.finish === "continue" ||
            p.skipping.some(
              (path) =>
                !p.items.some(
                  (e) =>
                    e.path === path &&
                    e.started &&
                    !e.prepared &&
                    !e.moved &&
                    e.after !== undefined,
                ),
            ))
        )
          throw Error();
        distinct(p.items.map((e) => e.path));
        if (new Set(p.items.map((e) => e.slot)).size !== p.items.length)
          throw Error();
        for (const e of p.items) {
          if (
            !allowed(e.path, this.plan.account.fallback) ||
            e.before?.text === e.after ||
            (e.prepared && e.prepared.text !== e.after)
          )
            throw Error();
          if (e.before) validateText(e.before.text);
          if (e.after !== undefined) validateText(e.after);
        }
      }
      for (const a of book.anchors)
        if (!allowed(a.path, this.plan.account.fallback)) throw Error();
      return book;
    } catch {
      throw new Problem(invalid);
    }
  }
  /** 日志在文件之间被替换或删除时禁止用内存进度重建。 */
  private fileStamp() {
    const s = lstatSync(this.file, { bigint: true, throwIfNoEntry: false });
    return s ? stamp(s) : undefined;
  }
  /** 写全、同步、原子替换、同步父目录后才能进入下一步。 */
  private save() {
    if (this.fileStamp() !== this.savedStamp) throw new Problem(invalid);
    this.digest = fingerprint(this.book);
    savePrivate(this.file, { book: this.book, digest: this.digest });
    this.savedStamp = this.fileStamp();
  }
  /** 同一文件中先落盘批次和绑定，再建立外部占用标记，二者完成前不接触原件。 */
  private register(owner: Binding) {
    const p = this.book.pending!;
    p.owner = owner;
    this.save();
    savePrivate(witnessPath(this.dir), {
      batch: p.batch,
      scope: this.book.scope,
      token: p.token,
      owner,
    });
  }
  /** 只有通过原授权精确定位并验证过的旧记录才能补登记。 */
  adopt(owner: Binding) {
    const p = this.book.pending;
    if (!p || (p.owner && !p.migrating)) return;
    if (p.owner && !isDeepStrictEqual(p.owner, owner))
      throw new Problem(invalid);
    // 先持久化迁移意图。若凭据已存在，必须精确匹配，不能覆盖可疑或损坏的占用记录。
    if (!p.migrating) {
      p.owner = owner;
      p.migrating = true;
      this.save();
    }
    const path = witnessPath(this.dir);
    const expected = {
      batch: p.batch,
      scope: this.book.scope,
      token: p.token,
      owner,
    };
    const prior = readPrivate(path, 1024 * 1024);
    if (prior === undefined) savePrivate(path, expected);
    else if (!isDeepStrictEqual(prior, expected)) throw new Problem(invalid);
    delete p.migrating;
    this.save();
  }
  /** 只认可连续的两次修改。前一批的新对象必须是后一批原件，两个隐藏位和现存对象均须可核实。 */
  private follows(e: Entry, prior: ProjectWrite, old: Entry) {
    if (
      this.book.pending?.finish === "continue" ||
      prior.book.pending?.finish ||
      !old.started ||
      !e.started ||
      !old.before ||
      !old.prepared ||
      !e.before ||
      !e.prepared ||
      !same(e.before, old.prepared) ||
      join(this.root, e.path) !== join(prior.root, old.path)
    )
      return false;
    return withPair(prior.root, old, (current, backup) => {
      if (!same(backup, old.before)) return false;
      return withPair(this.root, e, (a, b) => {
        // 已逆向交换但尚未清理时，当前目标已是前一批的新对象。
        const state = classify(e, a, b, this.book.pending?.finish);
        return (
          same(current, a) &&
          (state === "已写入" ||
            state === "已准备" ||
            (state === "未写入" && this.book.pending?.finish === "restore"))
        );
      });
    });
  }
  /** 原件与隐藏位都参与重叠判定。别名、目录嵌套和不一致的先后顺序均不允许自动推断。 */
  relation(peer: ProjectWrite) {
    const current = this.book.pending,
      prior = peer.book.pending;
    if (!current || !prior) throw new Problem(invalid);
    let order: "独立" | "先恢复本批" | "先恢复另一批" | "冲突" = "独立";
    /** 同时比较父子项目中指向同一原件的相对路径和临时位。 */
    const paths = (root: string, e: Entry) =>
      [join(root, e.path), join(root, dirname(e.path), e.slot)].map((p) =>
        p.normalize("NFC").toLowerCase(),
      );
    for (const e of current.items) {
      const left = paths(this.root, e);
      for (const old of prior.items) {
        const right = paths(peer.root, old);
        for (const [i, a] of left.entries())
          for (const [j, b] of right.entries()) {
            if (!contains(a, b) && !contains(b, a)) continue;
            if (i || j || a !== b) return "冲突";
            const next = this.follows(e, peer, old)
              ? "先恢复本批"
              : peer.follows(old, this, e)
                ? "先恢复另一批"
                : "冲突";
            if (next === "冲突" || (order !== "独立" && order !== next))
              return "冲突";
            order = next;
          }
      }
    }
    return order;
  }
  /** 本地恢复列表仅返回文件名、状态和可用动作，绝不返回正文。 */
  inspect() {
    const p = this.book.pending!;
    return p.items.map((e) => {
      try {
        return withPair(
          this.root,
          e,
          (a, b) => {
            if (preserve(e, a, b, p))
              return {
                path: e.path,
                state: b
                  ? "未登记临时文件 · 仅保留"
                  : "临时位已缺失 · 原件不动",
              };
            return { path: e.path, state: classify(e, a, b, p.finish) };
          },
          unknownSlot(e),
        );
      } catch {
        return { path: e.path, state: "待核实" };
      }
    });
  }
  /** 只更新成功回写过的路径，删除后的缺失也有独立基线。 */
  anchors() {
    return new Map(this.book.anchors.map((a) => [a.path, a]));
  }
  /** 未决批次不能被新版本挤掉。 */
  pending() {
    return !!this.book.pending;
  }
  /** 打开差异仅做核实，不执行清理或重试。 */
  describe(list: DevelopmentList, edit: boolean) {
    list.writable = edit && !!this.writer;
    const p = this.book.pending;
    if (!p) return;
    list.recovery = {
      batch: p.batch,
      finish: p.finish,
      localOnly: !!p.skipping,
      items: p.items.map((e) => {
        try {
          return {
            path: e.path,
            state: withPair(this.root, e, (a, b) =>
              classify(e, a, b, p.finish),
            ),
          };
        } catch {
          return { path: e.path, state: "待核实" as const };
        }
      }),
    };
  }
  /** 两次整批核对都从冻结清单取值，用户确认等待期间不能替换原件或选择集合。 */
  private async preflight(
    m: Submission,
    files: Selection | undefined,
    signal: AbortSignal,
  ) {
    if (
      (m.op === "chatDevelopmentPublish" && !files?.accepts(m.scan)) ||
      !this.writer ||
      this.digest !== fingerprint(this.read(this.book.scope))
    )
      throw new Problem(stale);
    const p = this.book.pending;
    if (p?.migrating) throw new Problem("请在原会话完成旧记录补登记");
    const local = m.op === "chatRecoverWrite";
    if (
      local &&
      (!p?.owner ||
        p.batch !== m.batch ||
        !!p.finish !== (m.action === "cleanup"))
    )
      throw new Problem(stale);
    const action = local
      ? { kind: p?.finish ?? ("restore" as const), batch: m.batch }
      : m.action;
    if (p?.skipping && !local)
      throw new Problem("请从待恢复回写中继续本地处置");
    let items: Entry[];
    if (action.kind === "apply") {
      if (p) throw new Problem("请先处理上次中断的回写");
      if (local || !files) throw new Problem(stale);
      const selection = await files.selection(m.scan, action.indices, signal);
      distinct(selection.map((e) => e.path));
      items = selection.map((s) => {
        const entry = {
          path: s.path,
          parent: s.parent,
          slot: ".orbit-write-" + randomUUID(),
          after: s.after,
        };
        return withPair(this.root, entry, (a, b) => {
          if (b || a?.stamp !== s.stamp || a?.text !== s.before)
            throw new Problem(stale);
          return { ...entry, before: a };
        });
      });
    } else {
      if (
        !p ||
        action.batch !== p.batch ||
        (p.finish && p.finish !== action.kind)
      )
        throw new Problem(stale);
      items = p.items;
    }
    const states = items.map((e) =>
      withPair(
        this.root,
        e,
        (a, b) => ({
          path: e.path,
          parent: e.parent,
          a,
          b,
          after: e.after,
          state:
            local && action.kind === "restore" && preserve(e, a, b, p)
              ? "保留临时位"
              : classify(e, a, b, p?.finish),
        }),
        local && unknownSlot(e),
      ),
    );
    if (action.kind !== "restore" && states.some((s) => s.state === "外部变更"))
      throw new Problem(
        "未写入的文件已有外部改动，只能恢复已发布项并保留外部改动",
      );
    const skipped = states
      .filter((s) => s.state === "保留临时位")
      .map((s) => s.path);
    if (p?.skipping && fingerprint(p.skipping) !== fingerprint(skipped))
      throw new Problem(stale);
    const proof = fingerprint([m, this.digest, states]);
    const reverse = action.kind === "restore";
    const retain = "原件不动，保留未登记临时文件  ";
    const cleanup = "已进入收尾，仅清理确认过的临时位。";
    const resume = "仅处理尚未达到目标状态的文件。";
    const lines = items.map((e, i) => {
      if (states[i].state === "保留临时位")
        return (states[i].b ? retain : "临时位已缺失，原件不动  ") + e.path;
      if (p?.finish) return "仅核对收尾  " + e.path;
      if (states[i].state === "外部变更") return "保留外部改动  " + e.path;
      if (reverse && states[i].state !== "已写入") return "保留原件  " + e.path;
      const create = !e.before,
        remove = e.after === undefined;
      const verb = reverse
        ? create
          ? "移除新增"
          : remove
            ? "还原删除"
            : "还原修改"
        : create
          ? "新增"
          : remove
            ? "删除"
            : "修改";
      return verb + "  " + e.path;
    });
    const operation=local?p!.owner!.operation:m.operation;
    const detail = [
      this.root,
      (operation?(operation.direction==="undo"?"撤销本轮文件修改":"重做本轮文件修改")+" · 轮次 "+operation.turn.slice(0,8):"开发版本 v"+(local?p!.owner!.revision:m.revision)) +
        " · 共 " +
        items.length +
        " 项",
      ...lines,
      p?.finish ? cleanup : p ? resume : "",
      operation?"只处理清单中的文件，保留轮前修改和 Git 暂存区。中断后请在「待恢复回写」核对。":"会改变原项目工作树，删除也可能涉及未跟踪文件。逐件执行，可能部分完成，不修改 Git 暂存区。",
    ]
      .filter(Boolean)
      .join("\n");
    // 新批次逐件串行准备，至多一件未登记。其余各行按最长的外部变更文案留量。
    // 旧批次无法缩小选择，由主进程按完整行分页，仍只确认和预检一次整批。
    const reserve =
      1 +
      Math.max(cleanup.length, resume.length) +
      (retain.length - "修改  ".length) +
      (items.length - 1) * ("保留外部改动  ".length - "修改  ".length);
    if (
      (!p && detail.length + reserve > 1800) ||
      redact(this.root) !== this.root ||
      /[\p{Zl}\p{Zp}]/u.test(this.root)
    )
      throw new Problem("无法完整展示确认信息，请检查目录或减少文件数");
    return {
      items,
      proof,
      detail,
      skipped,
      slots: new Map(
        states
          .filter((s) => s.state === "保留临时位")
          .map((s) => [s.path, s.b?.stamp]),
      ),
      direction: reverse ? ("restore" as const) : ("continue" as const),
    };
  }
  /** 票据仅存活于当前扫描，任何答复均先消费再验证。 */
  async submit(
    m: Submission,
    files: Selection | undefined,
    decision: string,
    guard: () => void,
  ) {
    const approval = this.approval;
    this.approval = undefined;
    if (decision !== "preview") {
      if (
        !approval ||
        approval.until < Date.now() ||
        !["accept:", "cancel:"].some(
          (prefix) => decision === prefix + approval.ticket,
        )
      )
        throw new Problem(stale);
      if (decision.startsWith("cancel:"))
        return { message: "已取消，本次没有写入" };
    }
    const { items, proof, detail, skipped, slots, direction } =
      await this.preflight(m, files, AbortSignal.timeout(30000));
    guard();
    if (decision === "preview") {
      const ticket = randomUUID();
      this.approval = { ticket, proof, until: Date.now() + 120000 };
      return { ticket, detail };
    }
    if (proof !== approval?.proof || approval.until < Date.now())
      throw new Problem(stale);
    if (!this.book.pending) {
      if (m.op !== "chatDevelopmentPublish") throw new Problem(stale);
      this.book.pending = { batch: randomUUID(), token: this.token, items };
      this.register({
        root: this.plan.root,
        projectId: m.projectId,
        id: m.id,
        revision: m.revision,
        ...(m.operation&&{operation:m.operation}),
        fallback: this.plan.account.fallback,
      });
    }
    const p = this.book.pending;
    if (p.owner && !existsSync(witnessPath(this.dir))) {
      if (p.items.some((e) => e.started)) throw new Problem(invalid);
      this.register(p.owner);
    }
    if (skipped.length && !this.book.pending.skipping) {
      this.book.pending.skipping = skipped;
      this.save();
    }
    try {
      const marker = witnessPath(this.dir);
      const markerStamp = p.owner
        ? stamp(lstatSync(marker, { bigint: true }))
        : undefined;
      const retained = await this.execute(direction, slots, () => {
        guard();
        if (
          this.fileStamp() !== this.savedStamp ||
          (markerStamp &&
            stamp(lstatSync(marker, { bigint: true })) !== markerStamp)
        )
          throw new Problem(invalid);
      });
      return {
        message: retained
          ? "已核对可恢复项，保留 " + retained + " 个未登记临时文件，请人工核对"
          : (m.op === "chatRecoverWrite" && m.action === "cleanup"
              ? "已完成回写清理"
              : direction === "restore"
                ? "恢复完成，未写入的外部改动已保留"
                : "已完成回写") +
            " · " +
            items.length +
            " 项",
      };
    } catch {
      throw new Problem(
        "批次中断，可能已部分写入。请重新打开差异核对现场，勿手动清除隐藏临时文件",
      );
    }
  }
  /** 每件先登记新对象再交换。中断后以现场识别交换是否已经完成，不能只相信进度标记。 */
  private advance(e: Entry, reverse: boolean) {
    const writer = this.writer!;
    let state = withPair(this.root, e, (a, b) => {
      const state = classify(e, a, b);
      if (state === "外部变更" && !reverse) throw new Problem(stale);
      return state;
    });
    if (reverse && state !== "已写入") return;
    if (!e.started) {
      e.started = true;
      this.save();
    }
    if (!reverse && state === "未写入" && e.after !== undefined) {
      const created = withPair(this.root, e, (a, b, step) => {
        if (b || a?.stamp !== e.before?.stamp || !same(a, e.before))
          throw new Problem(stale);
        return step(writer, 0, e.after);
      });
      e.prepared = withPair(this.root, e, (a, b) => {
        if (
          !same(a, e.before) ||
          !b ||
          b.text !== e.after ||
          b.stamp.split("/")[1] !== String(created)
        )
          throw new Problem(invalid);
        return b;
      });
      this.save();
      state = "已准备";
    }
    if ((state === "已写入") !== reverse) return;
    withPair(this.root, e, (a, b, step) => {
      if (classify(e, a, b) !== state) throw new Problem(stale);
      step(writer, 1);
    });
    withPair(this.root, e, (a, b) => {
      if ((classify(e, a, b) === "已写入") === reverse)
        throw new Problem(invalid);
    });
    e.moved = true;
    this.save();
  }
  /** 文件间让出事件循环处理撤权。整批核准方向落盘后才允许清理旧对象。 */
  private async execute(
    direction: NonNullable<Recovery["finish"]>,
    slots: Map<string, string | undefined>,
    guard: () => void,
  ) {
    const p = this.book.pending!,
      reverse = direction === "restore";
    const skipped = p.items.filter((e) => p.skipping?.includes(e.path));
    /** 未登记对象永不交给写入器，也不能成为后续基线。 */
    const checkSkipped = () => {
      for (const e of skipped)
        withPair(
          this.root,
          e,
          (a, b) => {
            if (!preserve(e, a, b, p) || b?.stamp !== slots.get(e.path))
              throw new Problem(invalid);
          },
          true,
        );
    };
    checkSkipped();
    const selected = p.items.filter((e) => !skipped.includes(e));
    const order = reverse ? [...selected].reverse() : selected;
    if (!p.finish) {
      for (const e of order) {
        await setImmediate();
        guard();
        this.advance(e, reverse);
      }
      for (const e of order)
        withPair(this.root, e, (a, b) => {
          if ((classify(e, a, b) === "已写入") === reverse)
            throw new Problem(invalid);
        });
      checkSkipped();
      p.finish = direction;
      this.save();
    }
    const anchors = this.anchors();
    for (const e of order) {
      await setImmediate();
      guard();
      withPair(this.root, e, (a, b, step) => {
        classify(e, a, b, direction);
        if (b) step(this.writer!, 2);
      });
      withPair(this.root, e, (a, b) => {
        if (classify(e, a, b, direction) === "外部变更") return;
        if (b) throw new Problem(invalid);
        anchors.set(e.path, {
          path: e.path,
          ...(a && {
            hash: markFile(Buffer.from(a.text), a.stamp).hash,
            stamp: a.stamp,
          }),
        });
      });
    }
    // 不能把前面已清理文件的旧状态当成整批完成时的现状。
    for (const e of order)
      withPair(this.root, e, (a, b) => {
        if (b) throw new Problem(invalid);
        if (
          classify(e, a, b, direction) !== "外部变更" &&
          a?.stamp !== anchors.get(e.path)?.stamp
        )
          throw new Problem(invalid);
      });
    checkSkipped();
    const retained = skipped.filter((e) => slots.get(e.path) !== undefined);
    if (retained.length)
      this.book.kept = [
        ...(this.book.kept ?? []),
        ...retained.map((e) => ({
          batch: p.batch,
          root: this.root,
          path: e.path,
          slot: e.slot,
        })),
      ];
    this.book.anchors = [...anchors.values()];
    this.book.completed = p.batch;
    this.book.pending = undefined;
    this.save();
    if (p.owner) {
      const marker = witnessPath(this.dir);
      try {
        unlinkSync(marker);
        syncDir(dirname(marker));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    return retained.length;
  }
}
