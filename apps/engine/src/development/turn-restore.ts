import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { Problem, type ChatRequest } from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import type { Grant } from "./project-access";
import {
  turnJournal,
  privateDirectory,
  syncDir,
  type Binding,
} from "./project-journal";
import { allowed, parentKey, writeStep } from "./project-write-files";
import { ProjectWrite } from "./project-write";
import { repoKey, type TurnRecord, type TurnChanges } from "./turn-changes";
import { turnRepository } from "./project-worktree";
import type { ProjectRoot } from "../store";

type Action = Extract<ChatRequest, { op: "chatTurnApply" }>;
type Direction = Action["direction"];
const conflict = "文件、身份、权限或暂存区与本轮记录不符，已阻止覆盖";
const blocked = "仅支持已保留快照且有完整文件事件的普通文本修改";
const stale = "确认已失效，请重新核对该文件";

/** 不支持隐式提升到上级 Git 仓库。撤销、本地恢复都要核实所选文件的暂存版本。 */
export async function checkTurnIndex(
  root: ProjectRoot,
  name: string,
  repo?: string,
  entry?: string,
) {
  const status = await turnRepository(root);
  if (repoKey(status) !== repo || status?.index.get(name) !== entry)
    throw new Problem(conflict);
  if (status && status.index.get(name) === "conflict")
    throw new Problem(conflict);
  /** 从异步预检结束至每个原生交换点，防止中途变为子模块或更换索引。 */
  function guard() {
    status?.assertCurrent();
    if (!status) {
      for (let p = root.path; ; p = dirname(p)) {
        if (existsSync(join(p, ".git")))
          throw new Problem("请选择完整 Git 仓库根目录后操作");
        if (p === dirname(p)) break;
      }
    }
    let parent = root.path;
    for (const component of name.split("/").slice(0, -1)) {
      parent = join(parent, component);
      if (existsSync(join(parent, ".git")))
        throw new Problem("不能操作子模块内的文件");
    }
  }
  guard();
  return guard;
}

/** 轮次只提供经过核验的单个文本替换，实际写入和故障恢复使用现有受控回写器。 */
export class TurnRestore {
  private pending = new WeakMap<Grant, { write: ProjectWrite; key: string }>();
  /** 原生写入能力由桌面进程给出，缺少时不降级为覆盖。 */
  constructor(
    private changes: TurnChanges,
    private addon?: string,
  ) {}

  /** 目录只由受信参数推导，方向由最后成功交换的文件指纹决定，不接受渲染层的原文。 */
  private prepare(grant: Grant, r: TurnRecord, index: number) {
    const file = r.files[index],
      { plan, view } = grant;
    if (
      !view.direct ||
      !r.kept ||
      r.scope.copy ||
      !file ||
      file.kind !== "修改" ||
      file.evidence !== "本轮改动" ||
      !file.before.stamp ||
      !file.after.stamp ||
      !file.before.hash ||
      !file.after.hash ||
      file.before.hash === file.after.hash ||
      file.before.stamp.split("/")[2] !== file.after.stamp.split("/")[2] ||
      file.to ||
      file.index !== file.endIndex ||
      file.index === "conflict" ||
      r.beforeRepo !== r.afterRepo ||
      !file.parent ||
      !allowed(file.path, plan.account.fallback)
    )
      throw new Problem(blocked);
    const normalized = file.path.normalize("NFC").toLowerCase();
    if (
      r.files.some(
        (f, i) =>
          i !== index &&
          [f.path, f.to].some(
            (name) => name?.normalize("NFC").toLowerCase() === normalized,
          ),
      )
    )
      throw new Problem(conflict);
    const writer = writeStep(this.addon);
    if (!writer) throw new Problem("此平台缺少原生安全写入能力，仅支持审阅");
    const operation: NonNullable<Binding["operation"]> = {
      turn: r.turn,
      attempt: r.attempt,
      direction: "undo",
      repo: r.afterRepo,
      entry: file.endIndex,
    };
    const location = turnJournal(plan.base, {
      root: plan.root,
      projectId: r.scope.project,
      id: r.thread,
      operation,
    });
    const write = new ProjectWrite(
      location.dir,
      plan,
      location.token,
      location.scope,
      writer,
    );
    if (write.pending())
      throw new Problem("有中断的操作，请打开「待恢复回写」核对");
    const anchor = write.anchors().get(file.path);
    if (
      anchor &&
      anchor.hash !== file.before.hash &&
      anchor.hash !== file.after.hash
    )
      throw new Problem(conflict);
    operation.direction = anchor?.hash === file.before.hash ? "redo" : "undo";
    return {
      file,
      operation,
      write,
      location,
      stamp: anchor?.stamp ?? file.after.stamp,
    };
  }
  /** 详情只给出下一项可能操作，真正执行前仍需两次现场预检和系统确认。 */
  availability(
    grant: Grant,
    r: TurnRecord,
    index: number,
  ): { restore?: Direction; blocked?: string } {
    if (
      !grant.view.direct ||
      !r.kept ||
      r.files[index]?.evidence !== "本轮改动"
    )
      return {};
    try {
      return { restore: this.prepare(grant, r, index).operation.direction };
    } catch (e) {
      return { blocked: e instanceof Problem ? e.message : blocked };
    }
  }
  /** 每个答复只消费原授权的一张票据，核对中改动磁盘或替换会话都不再写入。 */
  async submit(grant: Grant, m: Action, decision: string, verify: () => void) {
    const previous = this.pending.get(grant);
    this.pending.delete(grant);
    const key = fingerprint(m);
    if (decision !== "preview" && previous?.key !== key)
      throw new Problem(stale);
    const record = this.changes.bound(grant, m);
    if (record.attempt !== m.attempt) throw new Problem(stale);
    const prepared = this.prepare(grant, record, m.index);
    const { file, stamp, operation, location } = prepared;
    if (operation.direction !== m.direction) throw new Problem(stale);
    const write = decision === "preview" ? prepared.write : previous!.write;
    const pair = this.changes.pair(grant, record, m.index);
    const before =
      m.direction === "undo" ? pair.after?.text : pair.before?.text;
    const after = m.direction === "undo" ? pair.before?.text : pair.after?.text;
    if (before === undefined || after === undefined) throw new Problem(blocked);
    const { root } = grant.plan;
    const parent = file.parent!;
    const check = await checkTurnIndex(
      root,
      file.path,
      operation.repo,
      operation.entry,
    );
    /** 持锁期间撤权、断线或目录替换在每次原生写入前中止。 */
    const guard = () => {
      verify();
      check();
      if (parentKey(root.path, file.path) !== parent)
        throw new Problem(conflict);
    };
    guard();
    if (decision.startsWith("accept:") && !privateDirectory(location.dir)) {
      mkdirSync(location.dir, { mode: 0o700 });
      syncDir(grant.plan.base);
    }
    const result = await write.submit(
      {
        op: "chatDevelopmentPublish",
        id: m.id,
        version: m.version,
        projectId: m.projectId,
        revision: 0,
        operation,
        scan: key,
        action: { kind: "apply", indices: [m.index] },
      },
      {
        accepts: (scan) => scan === key,
        selection: async () => [
          { path: file.path, parent, stamp, before, after },
        ],
      },
      decision,
      guard,
    );
    if ("ticket" in result) {
      this.pending.set(grant, { key, write });
      return result;
    }
    return {
      message: decision.startsWith("cancel:")
        ? result.message
        : m.direction === "undo"
          ? "已撤销此文件的本轮修改"
          : "已重做此文件的本轮修改",
    };
  }
}
