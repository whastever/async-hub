import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { accessFile } from "../patches/patch-files";
import { stamp } from "./project-snapshot";
import {
  Problem,
  type ChatTurn,
  type TurnChangeSummary,
  type ChatRequest,
  type TurnDifference,
} from "@orbit/protocol";
import { turnGitPair } from "./project-worktree";
import { markFile, preview } from "./project-diff";
import { fingerprint } from "../agent/agent-access";
import { allowed, parentKey } from "./project-write-files";
import type { ProjectRoot } from "../store";
import type { Grant } from "./project-access";
import { identity, projectRootAvailable } from "./project-folders";
import { matchesEvents, TurnEvents, turnPath } from "./turn-events";
import {
  originalPoint,
  scanTurn,
  type TurnPoint,
  type TurnRepo,
  type TurnScan,
} from "./turn-scan";

export type ChangeScope = {
  project: string;
  folder: string;
  source: string;
  tree: string;
  worktree?: string;
  copy: boolean;
  account: string;
};
export type TurnRecord = {
  thread: string;
  turn: string;
  attempt: string;
  scope: ChangeScope;
  base?: string;
  repoId?: string;
  kept?: boolean;
  beforeRepo?: string;
  afterRepo?: string;
  files: ChangeFile[];
  summary: TurnChangeSummary;
};
export type ChangeFile = {
  path: string;
  to?: string;
  kind: "修改" | "新增" | "删除" | "改名" | "待核实";
  evidence: "本轮改动" | "期间观察到" | "不完整";
  source: "文件事件" | "轮次摘要" | "前后对比";
  issue?: string;
  before: TurnPoint;
  after: TurnPoint;
  staged?: string;
  working?: string;
  index?: string;
  endIndex?: string;
  parent?: string;
};

/** 项目、来源和真正执行的工作树分别绑定。受控副本按同一授权来源回看，绝不使用已清理的临时目录。 */
export function changeScope(grant: Grant): ChangeScope {
  const { projectId, folderId, worktree, account } = grant.view;
  return {
    project: projectId,
    folder: folderId,
    source: fingerprint(grant.source),
    tree: fingerprint(grant.plan.root),
    worktree,
    copy: !grant.view.direct,
    account: fingerprint([
      grant.view.providerId,
      grant.plan.account.key,
      account,
    ]),
  };
}
/** 记录仓库管理目录身份和 HEAD，切换分支或替换同名仓库后无法沿用原始操作。 */
export function repoKey(repo: TurnRepo) {
  return repo
    ? fingerprint([repo.common, repo.admin, repo.base, repo.branch])
    : undefined;
}

/** 只从终态和实际证据计数，不把未记录的条目估算为受确认的修改。 */
function summary(files: ChangeFile[], limited: boolean): TurnChangeSummary {
  return {
    confirmed: files.filter((f) => f.evidence === "本轮改动").length,
    observed: files.filter((f) => f.evidence === "期间观察到").length,
    incomplete: files.filter((f) => f.evidence === "不完整").length,
    limited,
  };
}

/** 单轮采集仅活在持锁期间。清单隐藏目录、正文与原生事件参数。 */
export class TurnCapture {
  readonly events: TurnEvents;
  private before?: TurnScan;
  /** 实际目录身份在任务开始时重新取得，防止副本路径复用。 */
  constructor(
    private root: ProjectRoot,
    readonly record: TurnRecord,
  ) {
    this.events = new TurnEvents(root.path, (name) => this.sampleClean(name));
  }
  // 大仓库仅在文件事件到达时额外读取最多 16 份受限原件，不让整个仓库阻塞发送。
  private sampled = new Set<string>();
  /** 真实字节、模式和轮前索引对象都一致才补记前像。写入后才到的事件不能凭补丁反推。 */
  private sampleClean(name: string) {
    const scan = this.before,
      repo = scan?.repo;
    if (
      !scan ||
      !repo ||
      scan.files.has(name) ||
      repo.dirty.has(name) ||
      this.sampled.has(name) ||
      this.sampled.size >= 16
    )
      return;
    const entry = repo.index.get(name);
    if (!entry || !/^100(644|755) /.test(entry)) return;
    this.sampled.add(name);
    try {
      if (!projectRootAvailable(this.root)) return;
      const { text, object } = accessFile(this.root.path, name);
      const stat = lstatSync(join(this.root.path, name), { bigint: true });
      if (
        object !==
        fingerprint([stat.dev, stat.ino, stat.ctimeNs, stat.mode].map(String))
      )
        return;
      const bytes = Buffer.from(text);
      if (preview(bytes).reason) return;
      const [mode, oid] = entry.split(" ");
      const actual = createHash(oid.length === 64 ? "sha256" : "sha1")
        .update("blob " + bytes.length + "\0")
        .update(bytes)
        .digest("hex");
      if (actual === oid && mode === (stat.mode & 0o100n ? "100755" : "100644"))
        scan.files.set(name, { ...markFile(bytes, stamp(stat)), text });
    } catch {
      // 交给只读索引降级。不能把文件采集失败传播为模型调用失败。
    }
  }
  /** 先于 turn/start 建立工作区基准，避免“开始”事件在文件写入之后才到达。 */
  async begin(signal: AbortSignal) {
    this.before = await scanTurn(this.root, this.record.scope.copy, signal);
    this.record.beforeRepo = repoKey(this.before.repo);
    const repo = this.before.repo;
    if (repo) {
      this.record.repoId = fingerprint([repo.common, repo.admin]);
      this.record.base = repo.base;
    }
  }
  /** 独立区分损坏、无变动和缺少事件。没有完整前后像时不把状态重合当成可撤销证据。 */
  async seal(signal: AbortSignal) {
    const before = this.before;
    if (!before) return;
    const { root, events, record } = this;
    const edits = events.files();
    const paths = new Set([...edits.keys(), ...events.hints]);
    for (const { edits: list } of edits.values())
      for (const e of list) paths.add(e.to);
    const first = [
      ...paths,
      ...(before.repo?.dirty.keys() ?? before.files.keys()),
    ];
    const after = await scanTurn(root, record.scope.copy, signal, first);
    record.afterRepo = repoKey(after.repo);
    for (const name of after.files.keys()) paths.add(name);
    let limited =
      before.limited ||
      after.limited ||
      events.limited ||
      record.beforeRepo !== record.afterRepo;
    const files: ChangeFile[] = [];
    const consumed = new Set<string>();
    for (const path of paths) {
      signal.throwIfAborted();
      if (consumed.has(path) || turnPath(root.path, path) !== path) continue;
      if (files.length >= 128) {
        limited = true;
        break;
      }
      const event = edits.get(path);
      const to = event?.edits.at(-1)?.to ?? path;
      const old = await originalPoint(root, before, path);
      const current = after.files.get(to) ?? { issue: "未取得轮后文件" };
      const index = before.repo?.index.get(path),
        endIndex = after.repo?.index.get(to);
      if (
        !event &&
        !events.hints.has(path) &&
        index === endIndex &&
        ((old.hash && old.hash === current.hash) ||
          (old.absent && current.absent) ||
          (old.issue &&
            old.issue === current.issue &&
            !old.hash &&
            !current.hash))
      ) {
        if (old.issue) limited = true;
        continue;
      }
      let issue = current.issue ?? old.issue;
      if (to !== path) {
        const dest = await originalPoint(root, before, to);
        if (
          !dest.absent ||
          !after.files.get(path)?.absent ||
          edits.has(to) ||
          event!.edits.length !== 1
        )
          issue = "改名前后路径证据不足";
        else consumed.add(to);
      }
      if (
        !issue &&
        event &&
        (event.failed || !matchesEvents(event.edits, old.text, current.text))
      )
        issue = event.failed
          ? "未取得成功完成事件"
          : "文件事件与前后内容不一致";
      if (
        !issue &&
        old.hash === current.hash &&
        to === path &&
        index === endIndex
      ) {
        if (!event || !event.failed) continue;
      }
      const confirmed = !issue && event && !old.fromIndex;
      const status = before.repo?.dirty.get(path);
      files.push({
        path,
        ...(to !== path && { to }),
        before: old,
        after: current,
        index,
        endIndex,
        ...status,
        kind: issue
          ? "待核实"
          : to !== path
            ? "改名"
            : old.absent
              ? "新增"
              : current.absent
                ? "删除"
                : "修改",
        evidence: issue ? "不完整" : confirmed ? "本轮改动" : "期间观察到",
        issue: issue ?? (old.fromIndex ? "轮前仅有索引版本" : undefined),
        source: event
          ? "文件事件"
          : events.hints.has(path)
            ? "轮次摘要"
            : "前后对比",
      });
    }
    record.files = files;
    record.summary = summary(files, limited);
  }
}

type Pair = { before?: string; after?: string };
type Target = Extract<ChatRequest, { op: "chatTurnDiff" }>;
const stale = "原轮次或工作树授权已变化，请核对后重新打开";
const missing =
  "未保留完整文本或临时缓存已释放。需在发送前勾选保留本轮变更快照。";

/** 从本机受限快照还原单侧正文，旧版或被替换的内容不能当成空文件。 */
function checkedFile(point: TurnPoint, text?: string) {
  if (point.absent && text === undefined) return;
  if (point.issue || typeof text !== "string")
    throw new Problem(point.issue ?? missing);
  const data = Buffer.from(text);
  const file = preview(data);
  if (file.reason || markFile(data, "").hash !== point.hash)
    throw new Problem("快照校验失败，无法展示");
  return file;
}

export const snapshotTable = "chat_change_texts";
export const changeSchema =
  "CREATE TABLE IF NOT EXISTS chat_turn_changes(thread TEXT NOT NULL,turn TEXT NOT NULL,attempt TEXT NOT NULL UNIQUE,summary TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(thread,turn),FOREIGN KEY(thread,turn) REFERENCES chat_turns(thread,id) ON DELETE CASCADE);" +
  "CREATE TABLE IF NOT EXISTS chat_change_texts(attempt TEXT NOT NULL REFERENCES chat_turn_changes(attempt) ON DELETE CASCADE,slot INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(attempt,slot))";

/** 独立本机证据表，分支、备份导出和模型重放均不从聊天正文继承文件权限。 */
export class TurnChanges {
  // 未选择保留时仅驻留当前授权对象，撤权后无法再索引它。每份授权限定最近 4 MiB。
  private memory = new WeakMap<Grant, Map<string, string>>();
  /** 与聊天记录复用同一 SQLite 连接和事务。 */
  constructor(private db: DatabaseSync) {}
  /** 交付只引用本人选中会话在该 Git 管理目录的最近一次真实开发。排除副本、未完成轮次与其他工作树，不读补丁。 */
  delivery(thread:string,project:string,folder:string,repo:string,tree:string,worktree?:string) {
    const row=this.db.prepare(`SELECT c.turn,c.summary,json_extract(c.data,'$.base') AS base
      FROM chat_turn_changes c JOIN chat_turn_index i ON i.thread=c.thread AND i.turn=c.turn
      WHERE c.thread=? AND i.status='已完成' AND json_extract(c.data,'$.scope.copy')=0
      AND json_extract(c.data,'$.scope.project')=? AND json_extract(c.data,'$.scope.folder')=?
      AND json_extract(c.data,'$.scope.worktree') IS ? AND json_extract(c.data,'$.repoId')=? AND json_extract(c.data,'$.scope.tree')=?
      ORDER BY i.position DESC LIMIT 1`).get(thread,project,folder,worktree??null,repo,tree);
    if(!row||typeof row.base!=="string"||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.base))return;
    const summary=JSON.parse(String(row.summary)) as TurnChangeSummary;
    if(summary.interrupted)return;
    return {thread,worktree,turn:String(row.turn),base:row.base,confirmed:summary.confirmed};
  }
  /** 先留中断标记。停止或进程退出不能伪装成没有任何文件变更。 */
  start(
    grant: Grant,
    cwd: string,
    thread: string,
    turn: string,
    attempt: string,
  ) {
    const scope = changeScope(grant);
    const root = scope.copy
      ? { ...grant.plan.root, path: cwd, identity: identity(cwd) }
      : grant.plan.root;
    if (root.path !== cwd) return;
    const record: TurnRecord = {
      scope,
      thread,
      turn,
      attempt,
      kept: grant.view.keepChanges,
      summary: { ...summary([], false), interrupted: true },
      files: [],
    };
    this.db
      .prepare("INSERT INTO chat_turn_changes VALUES(?,?,?,?,?)")
      .run(
        thread,
        turn,
        attempt,
        JSON.stringify(record.summary),
        JSON.stringify(record),
      );
    return new TurnCapture(root, record);
  }
  /** 默认只持久化指纹，不把文件正文或原始补丁带入对话备份。 */
  finish(record: TurnRecord, grant: Grant) {
    const memory = this.memory.get(grant) ?? new Map<string, string>();
    const save = this.db.prepare("INSERT INTO chat_change_texts VALUES(?,?,?)");
    let remaining = 4 * 1024 * 1024;
    for (const [index, row] of record.files.entries()) {
      if (row.before.issue || row.after.issue || row.evidence === "不完整")
        continue;
      const pair = JSON.stringify({
        before: row.before.text,
        after: row.after.text,
      });
      const size = Buffer.byteLength(pair);
      if (size > remaining) {
        record.summary.limited = true;
        continue;
      }
      remaining -= size;
      if (record.kept) {
        save.run(record.attempt, index, pair);
        if (
          !record.scope.copy &&
          row.evidence === "本轮改动" &&
          row.kind === "修改" &&
          allowed(row.path, grant.plan.account.fallback)
        ) {
          try {
            row.parent = parentKey(grant.plan.root.path, row.path);
          } catch {
            /* 仍可审阅，缺少可写父目录身份不能进入撤销。 */
          }
        }
      } else memory.set(record.attempt + ":" + index, pair);
    }
    if (!record.kept) {
      let total = 0;
      for (const [key, text] of [...memory].reverse()) {
        total += Buffer.byteLength(text);
        if (total > 4 * 1024 * 1024) memory.delete(key);
      }
      this.memory.set(grant, memory);
    }
    const data = JSON.stringify(record, (key, v) =>
      key === "text" ? undefined : v,
    );
    this.db
      .prepare(
        "UPDATE chat_turn_changes SET summary=?,data=? WHERE thread=? AND turn=? AND attempt=?",
      )
      .run(
        JSON.stringify(record.summary),
        data,
        record.thread,
        record.turn,
        record.attempt,
      );
  }
  /** 只读取本机原会话与原轮次，旧记录缺少证据时不从当前 Git 反推。 */
  record(thread: string, turn: string): TurnRecord | undefined {
    const row = this.db
      .prepare("SELECT data FROM chat_turn_changes WHERE thread=? AND turn=?")
      .get(thread, turn);
    if (row) return JSON.parse(String(row.data));
  }
  /** 保证清单、详情与后续操作都绑定原来的项目目录和尝试，不能跨会话借用序号。 */
  bound(
    grant: Grant,
    target: Pick<Target, "id" | "turn" | "projectId" | "version">,
  ) {
    const r = this.record(target.id, target.turn);
    if (
      !r ||
      r.summary.interrupted ||
      r.turn !== target.turn ||
      r.thread !== target.id ||
      grant.view.id !== target.id ||
      grant.view.version !== target.version ||
      target.projectId !== grant.view.projectId ||
      fingerprint(r.scope) !== fingerprint(changeScope(grant))
    )
      throw new Problem(stale);
    return r;
  }

  /** 仅在读取当前文件时加载受限正文，拒绝缺少任一侧的内容和超出原目录的路径。 */
  pair(grant: Grant, r: TurnRecord, index: number) {
    const file = r.files[index];
    if (
      !file ||
      file.evidence === "不完整" ||
      [file.path, file.to].some(
        (name) =>
          name !== undefined && turnPath(grant.plan.root.path, name) !== name,
      )
    )
      throw new Problem(file?.issue ?? stale);
    const raw = r.kept
      ? this.db
          .prepare(
            "SELECT data FROM chat_change_texts WHERE attempt=? AND slot=?",
          )
          .get(r.attempt, index)?.data
      : this.memory.get(grant)?.get(r.attempt + ":" + index);
    if (typeof raw !== "string") throw new Problem(missing);
    const pair: Pair = JSON.parse(raw);
    return {
      before: checkedFile(file.before, pair.before),
      after: checkedFile(file.after, pair.after),
    };
  }

  /** 默认清单无正文，细节只读所选历史版本。轮前两组 Git 比较另受现有审查设置约束。 */
  async review(grant: Grant, m: Target, git: boolean): Promise<TurnDifference> {
    const r = this.bound(grant, m);
    if (!m.detail)
      return {
        kind: "list",
        attempt: r.attempt,
        copy: r.scope.copy,
        kept: !!r.kept,
        git: !!r.repoId && git,
        files: r.files.map(
          ({
            path,
            to,
            kind,
            evidence,
            source,
            issue,
            staged,
            working,
            index,
            endIndex,
          }) => {
            if (
              [path, to].some(
                (name) =>
                  name !== undefined &&
                  turnPath(grant.plan.root.path, name) !== name,
              )
            )
              throw new Problem(stale);
            return {
              path,
              to,
              kind,
              evidence,
              source,
              issue,
              staged,
              working,
              indexChanged: index !== endIndex,
            };
          },
        ),
      };
    const { index, attempt, pair } = m.detail;
    if (attempt !== r.attempt || !r.files[index]) throw new Problem(stale);
    const file = r.files[index];
    const content = this.pair(grant, r, index);
    if (pair === "turn") return { kind: "detail", ...content };
    if (!r.repoId || !r.base || !git || r.scope.copy)
      throw new Problem("需要原仓库和已启用的 Git 审查");
    const prior = await turnGitPair(
      grant.plan.root,
      r.repoId,
      r.base,
      file.path,
      file.index,
      pair === "staged",
    );
    return pair === "staged"
      ? { kind: "detail", before: prior.headFile, after: prior.index }
      : { kind: "detail", before: prior.index, after: content.before };
  }

  /** 只附加当前可见轮次数量，不读取文件清单或正文。 */
  annotate(thread: string, turns: ChatTurn[]) {
    const select = this.db.prepare(
      "SELECT summary FROM chat_turn_changes WHERE thread=? AND turn=?",
    );
    for (const turn of turns) {
      if (turn.status === "生成中" || !turn.snapshot) continue;
      const row = select.get(thread, turn.id);
      if (row) turn.changes = JSON.parse(String(row.summary));
    }
  }
}
