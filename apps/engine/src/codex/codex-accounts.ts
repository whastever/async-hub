import { ModelNetwork } from "../models/model-network";
import { checkDevelopmentAccount } from "@orbit/protocol/data/development-profile";
import { usesModelProxy, type ModelOption } from "@orbit/protocol";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  Problem,
  type CodexAccount,
  type CodexAccountRequest,
} from "@orbit/protocol";
import { AccountClient } from "./codex-account-client";
import { codexLoginScope, CodexRuntime } from "./codex";
import type { Store } from "../store";

export type StoredCodexAccount = CodexAccount & {
  identityKey?: string;
  homeKey?: string;
  // 换过运行目录后，无目录标记的旧绑定不能在新目录中恢复。
  changedHome?: true;
  createdAt: number;
};
type Identity = NonNullable<Awaited<ReturnType<AccountClient["read"]>>>;
type Attempt = {
  ticket: string;
  client: AccountClient;
  key: string;
  old?: StoredCodexAccount;
  name: string;
  phase: "starting" | "ready" | "waiting";
  timer: NodeJS.Timeout;
};
const expired = "登录已取消或过期，请重新开始";

/** 只向页面投影展示字段，目录编号、身份指纹和授权参数不参与列表返回。 */
function summary({
  id,
  name,
  status,
  source,
  displayEmail,
  plan,
  checkedAt,
}: StoredCodexAccount): CodexAccount {
  return { id, name, status, source, displayEmail, plan, checkedAt };
}

/** 账号维护与聊天运行时分离。一次只允许一项变更，列表不启动外部进程。 */
export class CodexAccounts {
  // 每个认证独占一组对话进程，旧版未绑定配置使用单独的默认组。
  private runtimes = new Map<string | undefined, CodexRuntime>();

  /** 仅供桌面对话和模型目录复用，维护、项目和后台任务不借用。 */
  runtime(id?: string) {
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      runtime = new CodexRuntime();
      this.runtimes.set(id, runtime);
    }
    return runtime;
  }

  /** 停用或改绑最后一个引用后，关闭该认证的目录与对话进程。 */
  releaseUnused() {
    const enabled = new Set(this.db.chatProviders()
      .filter(p => p.enabled && p.protocol === "codex").map(p => p.codexAuthId));
    for (const [id, runtime] of this.runtimes) {
      if (enabled.has(id)) continue;
      runtime.close();
      this.runtimes.delete(id);
    }
  }

  /** 更换模型代理时旧进程不得继续接收新请求。 */
  configureProxy(address?: string) {
    const previous = this.network.configure();
    const next = this.network.configure(address);
    if (previous !== next)
      for (const runtime of this.runtimes.values()) runtime.invalidate();
    return next;
  }
  // 认证正在发送或读取模型时，不能同时注销、替换或删除其目录。
  private uses = new Map<string, number>();
  private changing?: string;
  private active?: AccountClient;
  private attempt?: Attempt;
  private stopped = false;
  readonly network: ModelNetwork;
  /** 存储、时钟与现有引擎共用。 */
  constructor(
    private db: Store,
    private now: () => number = Date.now,
  ) {
    this.network = new ModelNetwork(db);
  }
  /** 只展示公开认证和供应商引用，不在设置快照中携带登录文件或指纹。 */
  list() {
    const accounts = this.db.codexAccounts();
    if (!accounts.length) return [];
    const providers = this.db.chatProviders();
    return accounts.map((row) => ({
      ...summary(row),
      providers: providers
        .filter((p) => p.codexAuthId === row.id)
        .map((p) => p.name),
    }));
  }

  /** 失效、移除、身份不完整均阻断，绝不回退到默认登录。 */
  resolve(id: string) {
    const row = this.db.codexAccounts().find((a) => a.id === id);
    if (!row?.identityKey || row.status !== "已登录")
      throw new Problem("Codex 认证不可用，请在认证管理中检查");
    if (this.changing === id || this.attempt?.old?.id === id)
      throw new Problem("Codex 认证正在更新");
    return {
      identityKey: row.identityKey,
      homeKey: row.homeKey,
      changedHome: row.changedHome,
      root: row.source === "managed" ? this.directory(row.homeKey!) : undefined,
    };
  }

  /** 仅供本机核对材料和交接摘要。区分启动环境与强制直连，不向界面或日志返回代理地址。 */
  reviewRoute(provider: { useProxy?: boolean; modelOptions?: ModelOption[] }, model: string) {
    return usesModelProxy(provider, model) ? this.network.configure() : null;
  }

  /** 目录查询按供应商选择线路，模型请求还要应用单项开关。 */
  useModel<T>(
    provider: { codexAuthId?: string; useProxy?: boolean; modelOptions?: ModelOption[] },
    model: string | undefined,
    work: () => Promise<T>,
  ) {
    return this.network.run(usesModelProxy(provider, model), () =>
      this.use(provider.codexAuthId, work),
    );
  }

  /** 将一个供应商请求内的所有 Codex 子进程绑定到同一认证。 */
  async use<T>(id: string | undefined, work: () => Promise<T>): Promise<T> {
    if (!id) return codexLoginScope.run(undefined, work);
    const scope = this.resolve(id);
    this.uses.set(id, (this.uses.get(id) ?? 0) + 1);
    try {
      return await codexLoginScope.run(scope, work);
    } finally {
      const n = this.uses.get(id)! - 1;
      if (n) this.uses.set(id, n);
      else this.uses.delete(id);
    }
  }
  /** 仅接受随机目录名，拒绝软链接把受管登录映射到本机或其他账号。 */
  private directory(key: string, fresh = false) {
    const base = this.db.codexRoot();
    const path = join(base, z.uuid().parse(key));
    for (const dir of [dirname(base), base, path]) {
      if (fresh && dir === path) mkdirSync(dir, { mode: 0o700 });
      else if (fresh && !lstatSync(dir, { throwIfNoEntry: false }))
        mkdirSync(dir, { mode: 0o700 });
      if (!lstatSync(dir).isDirectory())
        throw new Problem("账号目录异常，请检查本地数据");
    }
    // 即便用户后来手动把 CODEX_HOME 指向受管目录或它的别名，也不得退出或清理现用登录。
    const local = statSync(
      process.env.CODEX_HOME || join(homedir(), ".codex"),
      { throwIfNoEntry: false },
    );
    const target = statSync(path);
    if (local && local.dev === target.dev && local.ino === target.ino)
      throw new Problem("此目录正在用作本机 Codex 登录，已停止操作");
    for (const name of ["sessions", "archived_sessions", "generated_images"]) {
      const info = lstatSync(join(path, name), { throwIfNoEntry: false });
      if (info && !info.isDirectory()) throw new Problem("独立登录的会话目录异常");
    }
    for (const name of ["auth.json", "config.toml"]) {
      const stat = lstatSync(join(path, name), { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1))
        throw new Problem("账号目录中存在异常文件");
    }
    if (this.db.development) {
      try { checkDevelopmentAccount(this.db.development, path); }
      catch { throw new Problem("独立登录目录中存在异常链接，请检查本地数据"); }
    }
    return path;
  }
  /** 移除独立登录文件，保留配置、历史和本机其他账号。 */
  private clearCredentials(row: StoredCodexAccount) {
    if (row.source !== "managed" || !row.homeKey) return;
    try {
      rmSync(join(this.directory(row.homeKey), "auth.json"), { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  /** 中断维护并等待取消后的子进程退出，避免最后一次凭据写入晚于目录清理。 */
  async close() {
    this.stopped = true;
    for (const runtime of this.runtimes.values()) runtime.close();
    this.runtimes.clear();
    this.network.close();
    if (this.attempt) await this.abort(this.attempt);
    await this.active?.close(true);
  }

  /** 先使票据失效再等待管道关闭，迟到的完成事件不能提交身份。 */
  private async abort(item: Attempt) {
    if (this.attempt !== item) return;
    clearTimeout(item.timer);
    this.attempt = undefined;
    await item.client.close(true);
    try {
      rmSync(this.directory(item.key), { recursive: true, force: true });
    } catch {
      throw new Problem("未能清理本次临时登录目录，请检查应用数据目录权限");
    }
  }

  /** 新账号和成功重登都需核对稳定身份，不能把其他用户关联到原记录。 */
  private save(
    name: string,
    profile: Identity,
    homeKey?: string,
    old?: StoredCodexAccount,
  ) {
    const { identityKey } = profile;
    if (old && (!identityKey || old.identityKey !== identityKey))
      throw new Problem("无法确认原用户及工作区，请检查登录账号或新增独立关联");
    if (
      identityKey &&
      this.db
        .codexAccounts()
        .some((a) => a.id !== old?.id && a.identityKey === identityKey)
    )
      throw new Problem("这个用户和工作区已经添加");
    const time = this.now();
    this.db.putCodexAccount({
      id: old?.id ?? randomUUID(),
      source: homeKey ? "managed" : "local",
      name,
      ...profile,
      homeKey,
      ...(old && { changedHome: true }),
      status: identityKey ? "已登录" : "身份待核实",
      checkedAt: time,
      createdAt: old?.createdAt ?? time,
    });
  }

  /** 先登记票据再握手，用户在设备码返回前关闭弹窗也能取消。 */
  private async begin(
    cmd: Extract<CodexAccountRequest, { op: "codexLogin" }>,
    old?: StoredCodexAccount,
  ) {
    // 原本机关联可以原位转为独立登录，成功核对原身份前不替换或清理原认证。
    if (old && !old.identityKey)
      throw new Problem("原身份不完整，请移除后重新添加");
    const key = randomUUID();
    const dir = this.directory(key, true);
    let client: AccountClient;
    try {
      client = new AccountClient(dir);
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    // 人工授权限制为五分钟，本机回调不能无限期占用端口。
    const timer = setTimeout(() => {
      void this.abort(item).catch(() => {});
    }, 5 * 60_000);
    timer.unref();
    const item: Attempt = {
      ticket: cmd.ticket,
      key,
      old,
      name: "name" in cmd.target ? cmd.target.name : old!.name,
      client,
      phase: "starting",
      timer,
    };
    this.attempt = item;
    try {
      await client.initialize();
      const result = await client.begin(cmd.method === "device");
      if (this.attempt !== item) throw new Problem(expired);
      item.phase = "ready";
      return result;
    } catch (e) {
      await this.abort(item);
      throw e;
    }
  }

  /** 一张票据只允许一个等待者，重新授权失败时旧目录仍可用。 */
  private async finish(ticket: string) {
    const item = this.attempt;
    if (!item || item.ticket !== ticket || item.phase !== "ready")
      throw new Problem(expired);
    item.phase = "waiting";
    try {
      const profile = await item.client.finish();
      await item.client.close();
      if (this.attempt !== item) throw new Problem(expired);
      this.save(item.name, profile, item.key, item.old);
    } catch (e) {
      if (this.attempt !== item) throw new Problem(expired);
      await this.abort(item);
      throw e;
    }
    clearTimeout(item.timer);
    this.attempt = undefined;
    if (item.old) {
      try {
        this.clearCredentials(item.old);
      } catch {
        throw new Problem(
          "新登录已生效，旧登录文件清理失败，请检查应用数据目录权限",
        );
      }
    }
  }

  /** 本机仅执行身份读取，管理动作不能要求本机刷新令牌。 */
  private async link(name: string) {
    if (this.db.codexAccounts().some((a) => a.source === "local"))
      throw new Problem("本机账号已关联，请刷新或移除原关联");
    const client = (this.active = new AccountClient());
    try {
      await client.initialize();
      const profile = await client.read();
      if (!profile) throw new Problem("请先在本机 Codex 中使用 ChatGPT 登录");
      if (this.stopped) throw new Problem("引擎已停止");
      this.save(name, profile);
    } finally {
      await client.close();
      this.active = undefined;
    }
  }

  /** 不将网络失败当作登出，身份改变时也不替换原账号的显示信息。 */
  private async inspect(old: StoredCodexAccount, logout: boolean) {
    if (logout && old.source !== "managed")
      throw new Problem("不能从 Orbit 退出本机账号");
    try {
      const client = (this.active = new AccountClient(
        old.source === "managed" ? this.directory(old.homeKey!) : undefined,
      ));
      await client.initialize();
      const profile = await client.read();
      if (this.stopped) throw new Problem("引擎已停止");
      let status: CodexAccount["status"] = !profile
        ? "未登录"
        : !profile.identityKey || !old.identityKey
          ? "身份待核实"
          : profile.identityKey !== old.identityKey
            ? "身份变化"
            : "已登录";
      if (logout && profile && status === "已登录") {
        await client.logout();
        status = "未登录";
      }
      if (this.stopped) throw new Problem("引擎已停止");
      this.db.putCodexAccount({
        ...old,
        ...(status === "已登录" ? profile : {}),
        status,
        checkedAt: this.now(),
      });
      if (logout && status !== "未登录") return false;
      return true;
    } catch (e) {
      if (!this.stopped)
        this.db.putCodexAccount({
          ...old,
          status: "检查失败",
          checkedAt: this.now(),
        });
      throw e;
    } finally {
      await this.active?.close();
      this.active = undefined;
    }
  }

  /** 同一时刻只有一项维护，读取列表和取消不受锁限制。 */
  async handle(cmd: CodexAccountRequest) {
    if (this.stopped) throw new Problem("引擎已停止");
    /** 仅用于当前命令回执，不缓存跨请求身份。 */
    const list = () => this.list();
    if (cmd.op === "codexAccounts") {
      const action = cmd.action;
      if (action.kind === "list") return list();
      if (action.kind === "cancel") {
        if (this.attempt?.ticket === action.ticket)
          await this.abort(this.attempt);
        return list();
      }
      if (action.kind === "wait") {
        await this.finish(action.ticket);
        return list();
      }
    }
    if (this.active || this.attempt)
      throw new Problem("请先完成或取消当前账号操作");
    const all = this.db.codexAccounts();
    const input = cmd.op === "codexLogin" ? cmd.target : cmd.action;
    const old = "id" in input ? all.find((a) => a.id === input.id) : undefined;
    if ("id" in input && !old) throw new Problem("账号已移除，请刷新");
    if (
      old &&
      this.uses.has(old.id) &&
      (cmd.op === "codexLogin" ||
        cmd.action.kind === "logout" ||
        cmd.action.kind === "remove")
    )
      throw new Problem("该认证正在使用，请等待当前请求结束");
    if (
      "name" in input &&
      all.some((a) => a.id !== old?.id && a.name === input.name)
    )
      throw new Problem("账号备注已存在");
    // 登录维护前释放旧凭据对应的空闲进程，重登或退出后不继承其内存状态。
    if (old && (cmd.op === "codexLogin" || cmd.action.kind !== "rename"))
      this.runtimes.get(old.id)?.invalidate();
    if (cmd.op === "codexLogin") return this.begin(cmd, old);
    const action = cmd.action;
    if (action.kind === "link") await this.link(action.name);
    else if (old) {
      switch (action.kind) {
        case "rename":
          this.db.putCodexAccount({ ...old, name: action.name });
          break;
        case "remove":
          if (this.db.chatProviders().some((p) => p.codexAuthId === old.id))
            throw new Problem("请先更换或移除引用此认证的模型供应商");
          this.clearCredentials(old);
          this.db.removeCodexAccount(old.id);
          break;
        case "refresh":
        case "logout":
          if (action.kind === "logout") this.changing = old.id;
          try {
            if (!(await this.inspect(old, action.kind === "logout")))
              throw new Problem("无法确认账号身份，已停止退出");
          } finally {
            this.changing = undefined;
          }
      }
    }
    return list();
  }
}
