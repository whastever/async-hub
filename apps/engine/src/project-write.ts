import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import {
  Problem,
  redact,
  type ChatRequest,
  type DevelopmentList,
} from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";
import { distinct, validateText } from "./patch-files";
import { markFile, type ProjectDiff } from "./project-diff";
import {
  allowed,
  withPair,
  type DiskFile,
  type WriteStep,
} from "./project-write-files";
import type { ReadPlan } from "./project-snapshot";

export type PublishRequest = Extract<
  ChatRequest,
  { op: "chatDevelopmentPublish" }
>;
const disk = z.strictObject({
  object: z.string(),
  text: z.string(),
  stamp: z.string(),
});
const item = z.strictObject({
  path: z.string(),
  parent: z.string(),
  slot: z.string().regex(/^\.orbit-write-[0-9a-f-]{36}$/),
  before: disk.optional(),
  after: z.string().optional(),
  prepared: disk.optional(),
  started: z.boolean().optional(),
  moved: z.boolean().optional(),
});
const journal = z.strictObject({
  scope: z.string(),
  anchors: z.array(
    z.strictObject({
      path: z.string(),
      hash: z.string().optional(),
      stamp: z.string().optional(),
    }),
  ),
  pending: z
    .strictObject({
      batch: z.uuid(),
      token: z.uuid(),
      items: z.array(item).min(1).max(24),
      finish: z.enum(["continue", "restore"]).optional(),
    })
    .optional(),
});
type RecordBook = z.infer<typeof journal>;
type Entry = z.infer<typeof item>;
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

/** 会话私有写前记录。持久化的是恢复所需的原件和目标内容，绝不持久化执行许可。 */
export class ProjectWrite {
  private file: string;
  private root: string;
  private book: RecordBook;
  private digest: string;
  private approval?: { ticket: string; proof: string; until: number };
  /** 从引擎推导的记录目录载入，损坏时不能以空记录替代。 */
  constructor(
    private dir: string,
    private plan: ReadPlan,
    private token: string,
    scope: string,
    private writer?: WriteStep,
  ) {
    this.file = join(dir, "write-v1.json");
    this.root = plan.root.path;
    const key = fingerprint([scope, dir]);
    this.book = this.read(key);
    this.digest = fingerprint(this.book);
  }
  /** 拒绝链接、异主、未知结构和与本会话无关的恢复材料。 */
  private read(scope: string): RecordBook {
    try {
      const s = lstatSync(this.file, { throwIfNoEntry: false });
      if (!s) return { scope, anchors: [] };
      if (
        !s.isFile() ||
        s.nlink !== 1 ||
        s.uid !== process.getuid!() ||
        s.mode & 0o077 ||
        s.size > 96 * 1024 * 1024
      )
        throw Error();
      const fd = openSync(
        this.file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let raw;
      try {
        const opened = fstatSync(fd);
        if (
          opened.dev !== s.dev ||
          opened.ino !== s.ino ||
          opened.size !== s.size ||
          opened.nlink !== 1
        )
          throw Error();
        raw = JSON.parse(readFileSync(fd, "utf8"));
      } finally {
        closeSync(fd);
      }
      if (raw.digest !== fingerprint(raw.book)) throw Error();
      const book = journal.parse(raw.book);
      if (book.scope !== scope) throw Error();
      const p = book.pending;
      if (p) {
        if (p.token !== this.token) throw Error();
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
  /** 写全、同步、原子替换、同步父目录后才能进入下一步。 */
  private save() {
    const tmp = join(this.dir, randomUUID() + ".journal");
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(
        fd,
        JSON.stringify({ book: this.book, digest: fingerprint(this.book) }),
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
    const dir = openSync(
      this.dir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
    this.digest = fingerprint(this.book);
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
    m: PublishRequest,
    files: ProjectDiff,
    signal: AbortSignal,
  ) {
    if (
      !files.accepts(m.scan) ||
      !this.writer ||
      this.digest !== fingerprint(this.read(this.book.scope))
    )
      throw new Problem(stale);
    const action = m.action,
      p = this.book.pending;
    let items: Entry[];
    if (action.kind === "apply") {
      if (p) throw new Problem("请先处理上次中断的回写");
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
      withPair(this.root, e, (a, b) => ({
        path: e.path,
        parent: e.parent,
        a,
        b,
        after: e.after,
        state: classify(e, a, b, p?.finish),
      })),
    );
    if (action.kind !== "restore" && states.some((s) => s.state === "外部变更"))
      throw new Problem(
        "未写入的文件已有外部改动，只能恢复已发布项并保留外部改动",
      );
    const proof = fingerprint([m, this.digest, states]);
    const reverse = action.kind === "restore";
    const lines = items.map((e, i) => {
      if (states[i].state === "外部变更") return "保留外部改动  " + e.path;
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
    const detail = [
      this.root,
      "开发版本 v" + m.revision + " · 共 " + items.length + " 项",
      ...lines,
      p?.finish
        ? "已进入收尾，仅清理确认过的临时位。"
        : p
          ? "仅处理尚未达到目标状态的文件。"
          : "",
      "会改变原项目工作树，删除也可能涉及未跟踪文件。逐件执行，可能部分完成，不修改 Git 暂存区。",
    ]
      .filter(Boolean)
      .join("\n");
    if (
      detail.length > 1800 ||
      redact(this.root) !== this.root ||
      /[\p{Zl}\p{Zp}]/u.test(this.root)
    )
      throw new Problem("无法完整展示确认信息，请检查目录或减少文件数");
    return { items, proof, detail };
  }
  /** 票据仅存活于当前扫描，任何答复均先消费再验证。 */
  async submit(
    m: PublishRequest,
    files: ProjectDiff,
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
    const { items, proof, detail } = await this.preflight(
      m,
      files,
      AbortSignal.timeout(30000),
    );
    guard();
    if (decision === "preview") {
      const ticket = randomUUID();
      this.approval = { ticket, proof, until: Date.now() + 120000 };
      return { ticket, detail };
    }
    if (proof !== approval?.proof || approval.until < Date.now())
      throw new Problem(stale);
    if (!this.book.pending) {
      this.book.pending = { batch: randomUUID(), token: this.token, items };
      this.save();
    }
    const direction = m.action.kind === "restore" ? "restore" : "continue";
    try {
      await this.execute(direction, guard);
      return {
        message:
          (direction === "restore"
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
    guard: () => void,
  ) {
    const p = this.book.pending!,
      reverse = direction === "restore";
    const order = reverse ? [...p.items].reverse() : p.items;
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
    this.book.anchors = [...anchors.values()];
    this.book.pending = undefined;
    this.save();
  }
}
