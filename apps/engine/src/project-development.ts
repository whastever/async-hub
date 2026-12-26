import { ProjectWrite, type PublishRequest } from "./project-write";
import type { WriteStep } from "./project-write-files";
import { ProjectDiff, markFile, type FileMark } from "./project-diff";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  readdirSync,
  mkdtempSync,
  linkSync,
  unlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat, mkdir, opendir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { z } from "zod";
import { Problem, snapshotBytes } from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";
import {
  bytes,
  contains,
  readPlan,
  sensitive,
  skip,
  stamp,
  type ProjectSnapshot,
  type ReadPlan,
} from "./project-snapshot";
import {
  copyRuntimeTree,
  detectTools,
  prepareTools,
} from "./project-toolchain";

import {
  createPrivate,
  privateDirectory,
  readPrivate,
  syncDir,
  witnessPath,
} from "./project-journal";
const saved = z.strictObject({
  token: z.uuid(),
  revision: z.int().nonnegative(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.int().nonnegative(),
  captured: z.int().nonnegative(),
  scope: z.string(),
});
type Version = z.infer<typeof saved>;
const invalid = "开发成果或目录身份已变化，请保留原副本并重新核对";
const excluded = (name: string) =>
  skip.test(name) || sensitive.test(name) || /[\p{Cc}\p{Cf}]/u.test(name);

/** 授权不持久化。相同项目的不同会话、目录和账号互不继承开发成果。 */
export function recordPath(plan: ReadPlan, scope: string, id: string) {
  return developmentDirectory(
    plan.base,
    scope,
    id,
    plan.root.id,
    plan.account.key,
  );
}

/** 兼容旧记录只复算目录名，匹配结果不可用于授予读写权限。 */
export function developmentDirectory(
  base: string,
  scope: string,
  id: string,
  folder: string,
  account: string,
) {
  return join(
    base,
    "orbit-dev-v1-" + fingerprint([scope, id, folder, account]),
  );
}

/** 版本指针绝不接受外部路径，损坏时禁止以空副本覆盖。 */
export function current(
  path: string,
  name: "current.json" | "baseline.json" = "current.json",
) {
  if (!privateDirectory(path)) return;
  try {
    const data = readPrivate(join(path, name), 4096);
    if (data === undefined) return;
    const result = saved.parse(data);
    if (!privateDirectory(join(path, result.token))) throw Error();
    return result;
  } catch {
    throw new Problem("开发版本指针损坏，请保留本地副本并核对");
  }
}

/** 仅接受旧版首次保存留下的唯一初始版本及同作用域的临时指针。 */
function initial(path: string) {
  if (!privateDirectory(path)) return;
  const names = readdirSync(path);
  if (!names.length) return;
  const baseline = current(path, "baseline.json");
  if (!baseline || baseline.revision !== 0 || existsSync(witnessPath(path)))
    throw new Problem(invalid);
  for (const name of names) {
    if (name === "baseline.json" || name === baseline.token) continue;
    if (!/^[0-9a-f-]{36}\.json$/.test(name)) throw new Problem(invalid);
    const pointer = saved.safeParse(readPrivate(join(path, name), 4096));
    if (
      !pointer.success ||
      pointer.data.token + ".json" !== name ||
      pointer.data.revision !== 0 ||
      pointer.data.scope !== baseline.scope ||
      (pointer.data.token === baseline.token &&
        !isDeepStrictEqual(pointer.data, baseline))
    )
      throw new Problem(invalid);
  }
  return baseline;
}

/** 授权前只读取受保护的版本摘要和工具安装位置，不枚举项目源码或依赖。 */
export function developmentPlan(
  plan: ReadPlan,
  scope: string,
  id: string | undefined,
  review: boolean,
  deps: boolean,
) {
  // 回退说明文件名会用作权限表的键，不允许特殊匹配符或覆盖拒绝项。
  if (
    plan.account.fallback.some(
      (name) =>
        !name ||
        name === "." ||
        name === ".." ||
        /[\\/:*?\[\]{}\p{Cc}\p{Cf}]/u.test(name) ||
        sensitive.test(name),
    )
  )
    throw new Problem(
      "请检查 Codex 备用说明文件名，不能包含路径、通配符或敏感项",
    );
  const trust = [plan.root.path];
  while (trust.length < plan.levels) trust.unshift(dirname(trust[0]));
  let prior: Version | undefined;
  if (id) {
    const path = recordPath(plan, scope, id);
    try {
      prior = current(path) ?? initial(path);
    } catch (e) {
      throw e instanceof Problem
        ? e
        : new Problem("无法读取本地开发版本，请检查目录权限及副本完整性");
    }
  }
  if (review && !prior) throw new Problem("该对话在此目录没有已保存的开发版本");
  const tools = review ? {} : detectTools(plan.root.path);
  return { prior, tools, trust, scope, review, deps };
}

/** 逐级复制真实普通文件。开发命令的输出一律重新检查，不能让生成链接进入下一轮。 */
async function freeze(
  from: string,
  to: string | undefined,
  signal: AbortSignal,
  marks?: Map<string, FileMark>,
  durable = false,
) {
  let left = snapshotBytes,
    files = 0,
    entries = 0;
  const hashes: string[] = [];
  const device = (await lstat(from, { bigint: true })).dev;
  /** 数据和目录都通过复查后才允许发布此版本。 */
  async function visit(path: string, target: string | undefined) {
    signal.throwIfAborted();
    const meta = await lstat(path, { bigint: true });
    if (
      !meta.isDirectory() ||
      meta.dev !== device ||
      (await realpath(path)) !== path
    )
      throw new Problem(invalid);
    if (target) await mkdir(target, { mode: 0o700 });
    hashes.push(fingerprint(["dir", relative(from, path)]));
    for await (const e of await opendir(path)) {
      signal.throwIfAborted();
      // 除内容上限外约束大量空文件产生的元数据开销。
      if (++entries > snapshotBytes / 1024)
        throw new Problem("开发副本目录项过多");
      if (excluded(e.name)) continue;
      const p = join(path, e.name),
        dest = target && join(target, e.name),
        s = await lstat(p, { bigint: true });
      if (s.isDirectory()) {
        await visit(p, dest);
        continue;
      }
      if (!s.isFile() || s.nlink !== 1n || s.dev !== device)
        throw new Problem("开发副本出现链接、特殊文件或跨卷内容，本轮未保存");
      const data = await bytes(p, stamp(s), left, signal);
      left -= data.length;
      files++;
      const name = relative(from, p),
        mark = markFile(data, stamp(s));
      marks?.set(name, mark);
      hashes.push(fingerprint([name, mark.hash]));
      if (dest)
        await writeFile(dest, data, {
          flag: "wx",
          mode: 0o600,
          flush: durable,
        });
    }
    if (target && durable) syncDir(target);
    if (
      stamp(await lstat(path, { bigint: true })) !== stamp(meta) ||
      (await realpath(path)) !== path
    )
      throw new Problem(invalid);
  }
  await visit(from, to);
  return { digest: fingerprint(hashes.sort()), files };
}

/** 同一引擎内，重叠目录的开发和验证不并发。只读快照不占写入位置。 */
export const running = new Set<string>();

/** 每轮独立执行；只把重新复制并校验过的源码版本留给下一轮。 */
export class Development {
  private temp: string;
  private pointer?: Version;
  private dependencyKey?: string;
  // 仅本次授权有效，精确核对原生审批所选的依赖副本文件。
  private manifests = new Map<string, string>();
  private closed = false;
  private busy = false;
  // 清单只属于这一份授权。刷新、开发、关窗和撤权都会废弃旧的读取任务。
  private comparison?: {
    baseline: Version;
    files: ProjectDiff;
    write: ProjectWrite;
  };
  private reading?: AbortController;
  private sourceKey: string;
  private originalClose: () => void;
  private originalVerify: () => Promise<void>;
  private originalCwd: string;
  private path?: string;
  private readonly scope: string;
  /** 预览清单参与确认摘要。独立线程定位仅绑定已冻结的版本。 */
  constructor(
    readonly snapshot: ProjectSnapshot,
    private plan: ReadPlan,
    readonly options: ReturnType<typeof developmentPlan>,
    id?: string,
    private writer?: WriteStep,
    private checkAccess?: (dir: string | undefined, batch?: string) => void,
  ) {
    this.scope = fingerprint([
      "dev-v1",
      options.scope,
      plan.root,
      plan.account.key,
      plan.account.home,
      plan.guides,
      plan.levels,
    ]);
    this.pointer = options.prior;
    if (this.pointer && this.pointer.scope !== this.scope)
      throw new Problem(
        "目录身份或生效说明已改变，旧开发成果已保留，不能直接恢复",
      );
    if (id) this.path = recordPath(plan, options.scope, id);
    this.temp = mkdtempSync(join(plan.base, "orbit-session-v1-"));
    writeFileSync(join(this.temp, ".orbit-boundary"), "", {
      flag: "wx",
      mode: 0o600,
    });
    this.originalCwd = snapshot.cwd;
    this.originalVerify = snapshot.verify;
    this.originalClose = snapshot.close;
    snapshot.close = () => {
      this.closed = true;
      this.invalidateDiff();
      if (!this.busy) this.cleanup();
    };
    this.sourceKey = snapshot.key;
    this.refresh();
  }
  /** 重算当前版本对应的原生线程指纹。 */
  private refresh() {
    const p = this.pointer,
      info = this.snapshot.info;
    info.development = {
      kind: this.options.review ? "review" : "edit",
      revision: p?.revision ?? 0,
    };
    if (p) {
      info.files = p.files;
      info.captured = p.captured;
    }
    this.snapshot.key = fingerprint([
      this.scope,
      info.development.kind,
      ...(!this.options.review ? ["approval-v1"] : []),
      p?.digest ?? this.sourceKey,
      this.options.tools,
      this.dependencyKey,
    ]);
  }
  /** 只回收专属运行区。持久目录不随授权和进程销毁。 */
  private cleanup() {
    this.originalClose();
    try {
      rmSync(this.temp, { recursive: true, force: true });
    } catch {
      /* 持有作业时不影响已保存版本。 */
    }
  }
  /** 先建立独立只读工具链。验证用依赖只在额外选择后从已确认目录复制。 */
  async prepare(signal: AbortSignal) {
    if (!this.options.review)
      await prepareTools(this.options.tools, join(this.temp, "tools"), signal);
    if (this.options.deps) {
      await this.originalVerify();
      this.dependencyKey = await copyRuntimeTree(
        join(this.plan.root.path, "node_modules"),
        join(this.temp, "deps"),
        signal,
        true,
        this.manifests,
      );
      await this.originalVerify();
      this.refresh();
    }
  }
  /** 仅在授权后校验旧版副本的完整内容，排他补齐缺失指针。 */
  async repairInitial(signal: AbortSignal) {
    const path = this.path,
      p = this.pointer;
    if (!path || !p || current(path)) return;
    try {
      if (p.revision !== 0 || !isDeepStrictEqual(initial(path), p))
        throw new Problem(invalid);
      const copy = await freeze(join(path, p.token), undefined, signal);
      signal.throwIfAborted();
      if (
        copy.digest !== p.digest ||
        copy.files !== p.files ||
        this.closed ||
        !isDeepStrictEqual(initial(path), p)
      )
        throw new Problem(invalid);
      // 排他硬链接只用于两个私有指针，异常退出时旧 session 会在读版本前回收。
      const tmp = join(this.temp, randomUUID() + ".journal");
      createPrivate(tmp, p);
      try {
        linkSync(tmp, join(path, "current.json"));
      } finally {
        unlinkSync(tmp);
      }
      syncDir(path);
    } catch (e) {
      throw e instanceof Problem
        ? e
        : new Problem("无法补齐本地开发副本，请保留原目录并检查权限和磁盘空间");
    }
  }
  /** 旧版记录需要原开发授权及精确版本匹配后才能补登记。 */
  adopt(id: string, projectId: string) {
    if (
      !this.path ||
      !this.pointer ||
      this.options.review ||
      !isDeepStrictEqual(current(this.path), this.pointer)
    )
      return;
    const write = new ProjectWrite(
      this.path,
      this.plan,
      this.pointer.token,
      this.scope,
      this.writer,
    );
    write.adopt({
      id,
      projectId,
      root: this.plan.root,
      revision: this.pointer.revision,
      fallback: this.plan.account.fallback,
    });
  }
  /** 基准和最新版本分别保存，首次发送后才把草稿绑定真实会话。 */
  private async bind(id: string, signal: AbortSignal) {
    const path = (this.path ??= recordPath(this.plan, this.options.scope, id));
    try {
      await this.repairInitial(signal);
      if (current(path)?.token !== this.pointer?.token)
        throw new Problem(invalid);
      if (!this.pointer) await this.save(this.originalCwd, signal);
    } catch (e) {
      throw e instanceof Problem
        ? e
        : new Problem("本地开发副本初始化失败，请检查磁盘空间和目录权限后重试");
    }
  }
  /** 原子替换小型版本指针，任何失败保留上一个可恢复的完整版本。 */
  private async save(from: string, signal: AbortSignal) {
    const path = this.path!,
      token = randomUUID(),
      prev = this.pointer;
    const staging = prev ? path : mkdtempSync(join(this.temp, "initial-"));
    const target = join(staging, token);
    try {
      const copy = await freeze(from, target, signal, undefined, !prev);
      await this.originalVerify();
      signal.throwIfAborted();
      if (this.closed || current(path)?.token !== prev?.token)
        throw new Problem(invalid);
      if (prev?.digest === copy.digest) return;
      const p = {
        token,
        ...copy,
        captured: Date.now(),
        revision: prev ? prev.revision + 1 : 0,
        scope: this.scope,
      };
      if (!prev) {
        createPrivate(join(staging, "baseline.json"), p);
        createPrivate(join(staging, "current.json"), p);
        syncDir(staging);
        // 同一引擎已持有根目录互斥。仅兼容旧版遗留的空目录，绝不替换已保存版本。
        if (privateDirectory(path) && readdirSync(path).length)
          throw new Problem(invalid);
        signal.throwIfAborted();
        renameSync(staging, path);
        syncDir(dirname(path));
      } else {
        const file = join(path, token + ".json");
        createPrivate(file, p);
        renameSync(file, join(path, "current.json"));
        this.pointer = p;
        syncDir(path);
      }
      this.pointer = p;
      this.refresh();
      if (prev?.revision)
        try {
          rmSync(join(path, prev.token), { recursive: true, force: true });
        } catch {
          /* 已切换成功，旧版本清理失败不能撤销新指针。 */
        }
    } finally {
      if (this.pointer?.token !== token)
        rmSync(prev ? target : staging, { recursive: true, force: true });
    }
  }
  /** 在单独目录重建上级说明顺序。运行时只能触达 W、说明副本、工具和临时区。 */
  private async stage(
    area: string,
    verification: boolean,
    signal: AbortSignal,
  ) {
    const original = this.snapshot;
    const parent = dirname(original.marker);
    const map = (p: string) =>
      contains(parent, p) ? join(area, relative(parent, p)) : p;
    const cwd = map(this.originalCwd),
      marker = map(original.marker),
      scratch = join(dirname(area), "scratch");
    await mkdir(dirname(cwd), { recursive: true, mode: 0o700 });
    await mkdir(scratch, { mode: 0o700 });
    const p = this.pointer;
    const clone = await freeze(
      p ? join(this.path!, p.token) : this.originalCwd,
      cwd,
      signal,
    );
    if (p && p.digest !== clone.digest) throw new Problem(invalid);
    const immutable = new Map<string, string>();
    for (const src of [original.marker, ...original.sources]) {
      const dest = map(src);
      if (src === dest) continue;
      const data = await bytes(
        src,
        stamp(await lstat(src, { bigint: true })),
        snapshotBytes,
        signal,
      );
      if (!existsSync(dest))
        await writeFile(dest, data, { flag: "wx", mode: 0o600 });
      if (
        !data.equals(
          await bytes(
            dest,
            stamp(await lstat(dest, { bigint: true })),
            snapshotBytes,
            signal,
          ),
        )
      )
        throw new Problem(invalid);
      immutable.set(dest, stamp(await lstat(dest, { bigint: true })));
    }
    if (verification && this.options.deps) {
      const actual = await copyRuntimeTree(
        join(this.temp, "deps"),
        join(cwd, "node_modules"),
        signal,
        true,
      );
      if (actual !== this.dependencyKey)
        throw new Problem("验证依赖已变化，请重新授权");
    }
    /** 审阅副本跨轮复用，验证时不继承已结束的授权预检计时器。 */
    const verify = async () => {
      if (this.closed) throw new Problem(invalid);
      await this.originalVerify();
      if (
        this.options.review &&
        p &&
        (await freeze(cwd, undefined, new AbortController().signal)).digest !==
          p.digest
      )
        throw new Problem(invalid);
      for (const [file, expected] of immutable)
        if (stamp(await lstat(file, { bigint: true })) !== expected)
          throw new Problem(invalid);
    };
    await verify();
    const result: ProjectSnapshot = {
      ...original,
      cwd,
      marker,
      extra: original.extra.map(map),
      sources: original.sources.map(map),
      verify,
      execution: this.options.review
        ? undefined
        : {
            trust: this.options.trust,
            tools: join(this.temp, "tools"),
            scratch,
            verification,
            dependency:
              !verification && this.options.deps
                ? { root: join(this.temp, "deps"), files: this.manifests }
                : undefined,
            protectedNames: [
              "AGENTS.md",
              "AGENTS.override.md",
              ...this.plan.account.fallback,
            ],
          },
    };
    return result;
  }
  /** 预检用独立样本，开发阶段不在该目录执行。审阅仅复用冻结只读副本。 */
  async preflight(signal: AbortSignal) {
    const preview = join(this.temp, "preview", "root");
    const sample = await this.stage(preview, false, signal);
    if (this.options.review) Object.assign(this.snapshot, sample);
    return sample;
  }
  /** 作业切换后不再返回旧版本预览，也不长期持有文件正文。 */
  private invalidateDiff() {
    this.reading?.abort();
    this.comparison = undefined;
  }
  /** 只审阅已保存版本。初始目录、运行中副本及一次性验证目录都不能替代基准。 */
  async diff(revision: number, detail?: { scan: string; index: number }) {
    const path = this.path,
      saved = this.pointer;
    if (!path || !saved)
      throw new Problem("还没有已保存的版本，请先完成一轮开发");
    if (this.closed || this.busy || revision !== saved.revision)
      throw new Problem("请在本轮结束后重新打开已保存版本的差异");
    this.reading?.abort();
    const request = new AbortController();
    this.reading = request;
    const signal = request.signal;
    try {
      await this.originalVerify();
      const baseline = current(path, "baseline.json");
      if (
        !baseline ||
        baseline.revision !== 0 ||
        baseline.scope !== this.scope ||
        !isDeepStrictEqual(current(path), saved)
      )
        throw new Problem(invalid);
      let result;
      if (detail) {
        if (
          !this.comparison ||
          !isDeepStrictEqual(baseline, this.comparison.baseline)
        )
          throw new Problem("差异清单已失效，请刷新");
        result = await this.comparison.files.detail(detail, signal);
      } else {
        this.comparison = undefined;
        /** 借用版本冻结校验，避免在未核验的目录上生成视图。 */
        const tree = async (v: Version) => {
          const root = join(path, v.token),
            files = new Map<string, FileMark>();
          const actual = await freeze(root, undefined, signal, files);
          if (actual.digest !== v.digest || actual.files !== v.files)
            throw new Problem(invalid);
          return { root, files };
        };
        const first = await tree(baseline);
        const write = new ProjectWrite(
          path,
          this.plan,
          saved.token,
          this.scope,
          this.writer,
        );
        const compare = new ProjectDiff(
          first,
          saved.token === baseline.token ? first : await tree(saved),
          this.plan.root.path,
          write.anchors(),
          this.plan.account.fallback,
        );
        result = await compare.list(signal);
        write.describe(result, !this.options.review);
        signal.throwIfAborted();
        this.comparison = { baseline, files: compare, write };
      }
      await this.originalVerify();
      signal.throwIfAborted();
      if (
        this.closed ||
        this.pointer !== saved ||
        !isDeepStrictEqual(current(path), saved) ||
        !isDeepStrictEqual(current(path, "baseline.json"), baseline)
      )
        throw new Problem(invalid);
      return result;
    } catch (e) {
      if (this.reading === request) this.comparison = undefined;
      if (signal.aborted) throw new Problem("差异读取已取消，请重新打开");
      throw e instanceof Problem
        ? e
        : new Problem("文件不可读或已变化，请刷新差异");
    } finally {
      if (this.reading === request) this.reading = undefined;
    }
  }
  /** 预览与执行都与开发作业互斥，系统对话框等待期间仅保留本清单的一次性票据。 */
  async publish(m: PublishRequest, decision: string, verify: () => void) {
    const path = this.path,
      saved = this.pointer,
      scan = this.comparison;
    const root = this.plan.root.path;
    if (
      !path ||
      !saved ||
      !scan ||
      !scan.files.accepts(m.scan) ||
      this.options.review ||
      this.closed ||
      this.busy ||
      this.reading ||
      m.revision !== saved.revision ||
      [...running].some((p) => contains(p, root) || contains(root, p))
    )
      throw new Problem("开发授权或清单已失效，或目录仍在使用，请重新核对");
    const batch = m.action.kind === "apply" ? undefined : m.action.batch;
    this.checkAccess?.(path, batch);
    this.busy = true;
    running.add(root);
    /** 每个文件边界都让撤权、目录和版本变化优先。 */
    const guard = () => {
      verify();
      if (
        this.closed ||
        this.comparison !== scan ||
        !isDeepStrictEqual(current(path), saved) ||
        !isDeepStrictEqual(current(path, "baseline.json"), scan.baseline) ||
        !isDeepStrictEqual(
          readPlan(this.plan.root, this.plan.account, this.plan.base),
          this.plan,
        )
      )
        throw new Problem(invalid);
    };
    try {
      await this.originalVerify();
      guard();
      this.checkAccess?.(path, batch);
      return await scan.write.submit(m, scan.files, decision, guard);
    } catch (e) {
      throw e instanceof Problem
        ? e
        : new Problem("回写预检或记录失败，请刷新核对原件和恢复状态");
    } finally {
      if (decision !== "preview") this.invalidateDiff();
      this.busy = false;
      running.delete(root);
      if (this.closed) this.cleanup();
    }
  }
  /** 只有模型完成、专用 CLI 退出、有效授权复查均成功的开发轮次才晋升为最新版本。 */
  async run(
    id: string,
    verification: boolean,
    signal: AbortSignal,
    generate: (copy: ProjectSnapshot) => Promise<unknown>,
  ) {
    if (this.options.review) throw new Problem("只读审阅不允许开发");
    const root = this.plan.root.path;
    if (
      this.closed ||
      this.busy ||
      [...running].some((p) => contains(p, root) || contains(root, p))
    )
      throw new Problem("此目录或重叠目录仍有开发作业，请稍后重试");
    this.checkAccess?.(this.path);
    this.invalidateDiff();
    this.busy = true;
    running.add(root);
    let stage: string | undefined;
    try {
      await this.originalVerify();
      await this.bind(id, signal);
      if (
        new ProjectWrite(
          this.path!,
          this.plan,
          this.pointer!.token,
          this.scope,
        ).pending()
      )
        throw new Problem("上次回写中断，请先在查看差异中核对和处理");
      stage = mkdtempSync(join(this.temp, "turn-"));
      const copy = await this.stage(join(stage, "root"), verification, signal);
      await generate(copy);
      signal.throwIfAborted();
      await copy.verify();
      if (!verification) await this.save(copy.cwd, signal);
    } finally {
      running.delete(root);
      this.busy = false;
      if (stage)
        try {
          rmSync(stage, { recursive: true, force: true });
        } catch {
          /* 不复用已执行目录。 */
        }
      if (this.closed) this.cleanup();
    }
  }
}
