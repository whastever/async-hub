import {
  autoDecision,
  directPrompt,
  type DirectPrompt,
} from "./direct-approval";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { z } from "zod";
import {
  Problem,
  type NativeDecision,
  type NativeReview,
} from "@orbit/protocol";
import { ReadScopeError } from "../development/project-codex";
import { contains, stamp, type ProjectSnapshot } from "../development/project-snapshot";

type Workspace = Pick<ProjectSnapshot, "execution" | "cwd" | "direct">;
type Id = string | number;
type Frame = {
  id?: Id | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};
export type ApprovalHost = {
  turnId: string;
  deadline: number;
  connect: (session: NativeApprovals) => void;
  update: (decision?: NativeDecision) => void;
  recheck: () => void;
  stop: () => void;
  dismiss: (nonce: string) => void;
};
type Channel = {
  send: (id: Id, result: object) => void;
  request: (method: "config/read" | "account/read", params: object) => number;
  config: (response: unknown) => Promise<void>;
  identity: (response: unknown) => boolean;
};
const command = "item/commandExecution/requestApproval";
const patch = "item/fileChange/requestApproval";
const permissions = "item/permissions/requestApproval";
const expired = "审批已失效，请核对当前轮次";
const invalid = "原生审批来源或状态异常，已停止本轮";
const key = z.string().min(1);
const envelope = z.object({
  threadId: key,
  turnId: key,
  itemId: key,
  approvalId: key.nullish(),
  startedAtMs: z.int().nonnegative(),
});
// 新旧两种路径表示只接受精确的 read。不能忽略同一请求中的额外字段。
const requested = z.strictObject({
  network: z.null().optional(),
  fileSystem: z.strictObject({
    read: z.array(key).nullish(),
    write: z.array(z.never()).nullish(),
    globScanMaxDepth: z.null().optional(),
    entries: z
      .array(
        z.strictObject({
          access: z.literal("read"),
          path: z.strictObject({ type: z.literal("path"), path: key }),
        }),
      )
      .nullish(),
  }),
});
const permissionParams = z.strictObject({
  ...envelope.shape,
  cwd: key,
  environmentId: z.literal("local").nullish(),
  reason: z.string().nullish(),
  permissions: requested,
});
type Entry = {
  id: Id;
  item: string;
  approvalId?: string | null;
  kind: NativeDecision["kind"];
  review?: NativeReview;
  paths?: string[];
  direct?: DirectPrompt;
  ticket?: string;
  file?: number;
  log?: NativeDecision;
};

/** 判断可提请审批的三种反向请求，附件调用仍由原动态工具通道处理。 */
export function approvalMethod(method?: string) {
  return method === command || method === patch || method === permissions;
}

/** 只信任引擎复制时登记的实体，拒绝链接、替换、路径别名与不可完整显示的名称。 */
function offered(copy: Workspace, params: unknown) {
  const depot = copy.execution?.dependency;
  const parsed = permissionParams.safeParse(params);
  if (
    !depot ||
    copy.execution?.verification ||
    !parsed.success ||
    parsed.data.cwd !== copy.cwd
  )
    return;
  const f = parsed.data.permissions.fileSystem;
  const paths = f.read?.length ? f.read : f.entries?.map((e) => e.path.path);
  if (
    !paths?.length ||
    paths.length > 32 ||
    new Set(paths).size !== paths.length ||
    (f.read?.length &&
      f.entries?.length &&
      (f.read.length !== f.entries.length ||
        new Set(f.entries.map((e) => e.path.path)).size !== f.read.length ||
        f.entries.some((e) => !f.read!.includes(e.path.path))))
  )
    return;
  for (const path of paths) {
    const name = relative(depot.root, path);
    if (
      !depot.files.has(path) ||
      !contains(depot.root, path) ||
      !name ||
      name.length > 320 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
    )
      return;
    if (!intact(copy, path)) return;
  }
  return { paths, files: paths.map((path) => relative(depot.root, path)) };
}

/** 系统确认和最终答复都必须匹配最初的副本文件。 */
function intact(copy: Workspace, path: string) {
  try {
    const s = lstatSync(path, { bigint: true });
    return (
      s.isFile() &&
      s.nlink === 1n &&
      realpathSync.native(path) === path &&
      stamp(s) === copy.execution?.dependency?.files.get(path)
    );
  } catch {
    return false;
  }
}

/** 一个对象只服务一个 CLI 连接的一轮。服务端 RPC 和客户端校验回执使用独立编号空间。 */
export class NativeApprovals {
  // 每条专用连接独立管理，保留已答复条目直到 CLI 确认关闭。
  private entries = new Map<Id, Entry>();
  private changes = new Map<string, string[]>();
  private reviewed = new Set<string>();
  private seen = new Set<Id>();
  private finished = new Set<string>();
  private checks = new Map<
    number,
    { entry: Entry; kind: "account" | "config" }
  >();
  private closed = false;
  private cancelled = false;
  /** 连接到发起本轮的桌面作业，停止时先废止票据。 */
  constructor(
    private thread: string,
    private turn: string,
    private copy: Workspace,
    private host: ApprovalHost,
    private channel: Channel,
    private signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    signal.addEventListener("abort", this.close, { once: true });
    host.connect(this);
  }
  /** 仅公开请求类型或副本相对文件名，具体命令由系统窗口展示。 */
  views() {
    return [...this.entries.values()].flatMap((e) =>
      e.review ? [e.review] : [],
    );
  }
  /** 轮次、窗口与目录撤权均不能被迟到的系统弹窗重新激活。 */
  private live() {
    if (
      this.closed ||
      this.cancelled ||
      this.signal.aborted ||
      Date.now() >= this.host.deadline ||
      this.views().some(view => Date.now() >= view.deadline)
    )
      throw new Problem(expired);
    this.host.recheck();
  }
  /** 审批历史不记录请求内容、原生编号或绝对路径。 */
  private log(e: Entry, decision: NativeDecision["decision"]) {
    if (e.review) this.host.dismiss(e.review.nonce);
    e.review = undefined;
    e.ticket = undefined;
    e.log = { kind: e.kind, decision, time: Date.now(), resolved: false };
    this.host.update(e.log);
  }
  /** 一笔请求只能消费一次，授予的权限绝不从页面参数反序列化。 */
  private answer(e: Entry, file?: string, automatic = false) {
    this.live();
    if (e.log || this.entries.get(e.id) !== e)
      throw new ReadScopeError(invalid);
    const result =
      e.direct && file
        ? e.direct.result
        : e.direct?.cancel
          ? { decision: "cancel" }
          : e.kind === "附加权限"
            ? {
                permissions: file ? { fileSystem: { read: [file] } } : {},
                scope: "turn",
              }
            : { decision: "decline" };
    this.channel.send(e.id, result);
    this.log(
      e,
      file && e.direct
        ? e.kind === "附加权限"
          ? "已允许本轮"
          : "已允许本次"
        : file
          ? "已允许本轮只读"
          : automatic
            ? "已拦截"
            : "已拒绝",
    );
  }
  /** 主进程私有确认通道。页面只能选序号，预览票据绑定该文件和当前请求。 */
  decide(nonce: string, file: number | undefined, action?: string) {
    this.live();
    const e = [...this.entries.values()].find((v) => v.review?.nonce === nonce);
    if (!e?.review || !e.paths || e.review.checking) throw new Problem(expired);
    if (file === undefined && action === "deny") {
      this.answer(e);
      return;
    }
    if (file === undefined || !e.paths[file]) throw new Problem(expired);
    if (action === "preview") {
      if (e.ticket || (!e.direct && !intact(this.copy, e.paths[file])))
        throw new Problem(expired);
      e.ticket = randomUUID();
      e.file = file;
      if (e.direct)
        return {
          ticket: e.ticket,
          detail:
            e.direct.detail +
            (e.direct.cancel ? "\n当前请求拒绝后会中断本轮。" : ""),
          direct: true,
        };
      return { ticket: e.ticket, detail: "依赖副本 / " + e.review.files[file] };
    }
    if (!e.ticket || e.file !== file) throw new Problem(expired);
    if (action === "stop:" + e.ticket) {
      this.host.stop();
      return;
    }
    if (action === "reject:" + e.ticket) {
      this.answer(e);
      return;
    }
    if (action !== "accept:" + e.ticket) throw new Problem(expired);
    e.ticket = undefined;
    e.review.checking = true;
    this.host.update();
    // 只发起校验，不在 UI 调用里消费 stdout。统一由生成循环继续处理其他消息。
    const id = this.channel.request("config/read", {
      cwd: this.copy.cwd,
      includeLayers: true,
    });
    this.checks.set(id, { entry: e, kind: "config" });
  }
  /** 由唯一读循环按客户端编号复核配置和账号，终态或撤权后的回执无效。 */
  private async check(id: number, message: Frame) {
    const c = this.checks.get(id);
    if (!c) return false;
    this.checks.delete(id);
    const e = c.entry;
    if (!e.review || this.entries.get(e.id) !== e) return true;
    this.live();
    if (message.error || !message.result) throw new ReadScopeError(invalid);
    if (c.kind === "config") {
      await this.channel.config(message.result);
      this.live();
      this.checks.set(
        this.channel.request("account/read", { refreshToken: false }),
        { entry: e, kind: "account" },
      );
    } else {
      const path = e.paths![e.file!];
      if (
        !this.channel.identity(message.result) ||
        (!e.direct && !intact(this.copy, path))
      )
        throw new ReadScopeError(invalid);
      this.answer(e, path);
    }
    return true;
  }
  /** 反向请求、resolved 通知和工具执行结果分开处理，绝不以 resolved 作为执行成功。 */
  async receive(message: Frame) {
    const { method, id, params: p } = message;
    if (!method && typeof id === "number") return this.check(id, message);
    if (
      this.copy.direct &&
      id == null &&
      p?.threadId === this.thread &&
      p.turnId === this.turn
    ) {
      if (
        method === "item/autoApprovalReview/completed" &&
        typeof p.reviewId === "string"
      ) {
        this.live();
        if (!this.reviewed.has(p.reviewId)) {
          const decision = autoDecision(p);
          if (decision) {
            this.reviewed.add(p.reviewId);
            this.host.update(decision);
          }
        }
        return true;
      }
      if (method === "item/started") {
        const patchItem = z
          .object({
            type: z.literal("fileChange"),
            id: key,
            changes: z
              .array(
                z.object({
                  path: key,
                  kind: z.object({
                    type: z.enum(["add", "delete", "update"]),
                    move_path: key.nullish(),
                    movePath: key.nullish(),
                  }),
                }),
              )
              .min(1),
          })
          .safeParse(p.item);
        if (patchItem.success)
          this.changes.set(
            patchItem.data.id,
            patchItem.data.changes.map((c) =>
              [c.kind.type, c.path, c.kind.move_path ?? c.kind.movePath]
                .filter(Boolean)
                .join(" "),
            ),
          );
      }
    }
    if (method === "serverRequest/resolved") {
      if (p?.threadId !== this.thread) return true;
      if (typeof p.requestId !== "string" && typeof p.requestId !== "number")
        throw new ReadScopeError(invalid);
      this.seen.add(p.requestId);
      const e = this.entries.get(p.requestId);
      if (e) {
        if (!e.log) this.log(e, "已失效");
        e.log!.resolved = true;
        this.entries.delete(e.id);
        this.host.update();
      }
      return true;
    }
    if (
      method === "item/completed" &&
      p?.threadId === this.thread &&
      p.turnId === this.turn
    ) {
      const item = z.object({ id: key }).safeParse(p.item);
      if (item.success) {
        this.finished.add(item.data.id);
        for (const e of this.entries.values())
          if (e.item === item.data.id && e.review) this.log(e, "已失效");
      }
    }
    if (!approvalMethod(method)) return false;
    this.live();
    const parsed = envelope.safeParse(p);
    if (
      !parsed.success ||
      parsed.data.threadId !== this.thread ||
      parsed.data.turnId !== this.turn ||
      id == null ||
      (typeof id === "number"
        ? !Number.isSafeInteger(id)
        : typeof id !== "string" || !id) ||
      this.seen.has(id) ||
      this.finished.has(parsed.data.itemId)
    )
      throw new ReadScopeError(invalid);
    this.seen.add(id);
    const e: Entry = {
      id,
      item: parsed.data.itemId,
      approvalId: parsed.data.approvalId,
      kind:
        method === permissions
          ? "附加权限"
          : method === patch
            ? "文件写入"
            : p?.networkApprovalContext
              ? "网络访问"
              : "命令提权",
    };
    this.entries.set(id, e);
    if (this.copy.direct?.approval === "user" && p) {
      const prompt = directPrompt(e.kind, p, this.changes.get(e.item));
      if (prompt) {
        e.direct = prompt;
        e.paths = ["once"];
        e.review = {
          direct: true,
          nonce: randomUUID(),
          turnId: this.host.turnId,
          deadline: this.host.deadline,
          files: [e.kind + " · 在系统窗口核对范围"],
          checking: false,
        };
        this.host.update();
        return true;
      }
    }
    const choices = p?.availableDecisions;
    // 本机 CLI 的整条命令提权有时只提供 accept、规则修改和 cancel。
    if (
      method === command &&
      choices != null &&
      (!Array.isArray(choices) || !choices.includes("decline"))
    ) {
      if (!Array.isArray(choices) || !choices.includes("cancel"))
        throw new ReadScopeError(invalid);
      this.cancelled = true;
      this.channel.send(id, { decision: "cancel" });
      this.log(e, "已拦截");
      for (const item of this.entries.values())
        if (item.review) this.log(item, "已失效");
      return true;
    }
    const target = method === permissions && offered(this.copy, p);
    if (!target) this.answer(e, undefined, true);
    else {
      e.paths = target.paths;
      e.review = {
        nonce: randomUUID(),
        turnId: this.host.turnId,
        files: target.files,
        deadline: this.host.deadline,
        checking: false,
      };
      this.host.update();
    }
    return true;
  }
  /** 未完成答复时不能把异常终态提交为成功。 */
  complete() {
    if (this.cancelled)
      throw new Problem(
        this.copy.direct
          ? "已取消本轮，请核对工作区中已生效的修改"
          : "已阻止命令提权或联网。Codex 未提供单次拒绝，本轮已取消，修改未保存",
      );
    if (this.views().length) throw new ReadScopeError(invalid);
    this.close();
  }
  /** 连接中断或生成流程提前返回时同步注销票据。 */
  [Symbol.dispose]() {
    this.close();
  }
  /** 清空所有可执行状态，保留已脱敏的决定摘要。 */
  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener("abort", this.close);
    for (const e of this.entries.values()) if (e.review) this.log(e, "已失效");
    this.entries.clear();
    this.checks.clear();
  };
}
