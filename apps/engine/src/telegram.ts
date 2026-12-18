import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  Problem,
  type DwsMessage,
  type Request,
  type TelegramState,
} from "../../../packages/protocol/src";
import {
  BotApi,
  binding,
  type Binding,
  type BotFetch,
  type Update,
} from "./telegram-api";
import type { Dws, ReplyTarget } from "./dws";
import type { Store } from "./store";
import type { Host } from "./engine";

type Route = {
  item: DwsMessage;
  target?: ReplyTarget;
  label: string;
  signal: AbortSignal;
};
type Draft = { key: string; route: Route; text: string; expires: number };
type Session = { api: BotApi; owner: number; controller: AbortController };
type Command = Extract<Request, { op: `telegram${string}` }>;

/** 短时配对只留令牌摘要，不持久化未完成的凭据。 */
function fingerprint(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
/** 网络异常不得带出 Telegram URL、原消息或 CLI 输出。 */
function failure(e: unknown) {
  return e instanceof Problem
    ? e.message
    : "Telegram 响应异常，请检查网络或重新绑定";
}

/** 单个专属 Bot 只接受绑定私聊的操作，引用和待确认正文仅在当前进程有效。 */
export class Telegram {
  private state?: TelegramState;
  private session?: Session;
  private challenge?: {
    hash: string;
    code: string;
    expires: number;
    offset: number;
  };
  private busy = false;
  private lifetime = new AbortController();
  private sources = new Map<string, AbortController>();
  // 补查可能在授权之后找回授权之前的消息，不能借用新权限转发旧正文。
  private enabledAt = new Map<string, Record<"direct" | "mention", number>>();
  private routes = new Map<number, Route>();
  private drafts = new Map<number, Draft>();
  // 同一私聊按到达顺序转发，短暂突发时限制排队占用。
  private tail = Promise.resolve();
  // 批量已读单独顺序更新，不阻塞新消息转发。
  private statusTail = Promise.resolve();
  private queued = 0;
  /** 外部依赖均由引擎注入，不能从渲染页面指定地址或 DWS 命令。 */
  constructor(
    private db: Store,
    private host: Host,
    private dws: Dws,
    private read: (id: string) => void,
    private find: (id: string) => DwsMessage | undefined,
    private now: () => number,
    private fetcher: BotFetch,
  ) {}
  /** 返回显式白名单状态，不含令牌、口令、会话映射和密文。 */
  snapshot() {
    return this.state && { ...this.state };
  }
  /** 仅在可见状态变化时刷新，空轮询不触发界面重绘。 */
  private update(patch: Partial<TelegramState>) {
    if (!this.state || this.lifetime.signal.aborted) return;
    if (
      Object.entries(patch).every(
        ([key, value]) => this.state![key as keyof TelegramState] === value,
      )
    )
      return;
    this.state = { ...this.state, ...patch };
    this.host.refresh();
  }
  /** 使用主进程凭据服务隔离 Telegram 绑定与已有 REST 认证。 */
  private async vault(action: "seal" | "unlock", id: string, value: string) {
    if (!this.host.telegramVault) throw new Problem("系统凭据服务不可用");
    return this.host.telegramVault(action, id, value);
  }
  /** 恢复时重新验证身份，解绑或退出时忽略在途解密结果。 */
  async start() {
    const saved = this.db.telegram();
    if (!saved) return;
    this.state = { id: saved.id, status: "连接中" };
    try {
      const data = binding.parse(
        JSON.parse(await this.vault("unlock", saved.id, saved.cipher)),
      );
      if (this.state?.id === saved.id && !this.lifetime.signal.aborted)
        this.connect(saved.id, data, 0);
    } catch {
      if (this.state?.id === saved.id)
        this.update({
          status: "已停止",
          error: "无法解密 Telegram 绑定，请移除后重新绑定",
        });
    }
  }
  /** 配对、解绑与转发授权只由本机应用发起。 */
  async handle(cmd: Command) {
    if (cmd.op === "telegramRemove") {
      this.db.removeTelegram(cmd.id);
      this.stop();
      this.host.refresh();
      return;
    }
    if (cmd.op === "telegramRoute") {
      if (!this.session || this.state?.id !== cmd.data.bot)
        throw new Problem("请先绑定 Telegram");
      const auth = this.db.dwsAuth(cmd.id);
      const { direct, mention, reply } = cmd.data;
      if (
        (direct && !auth.inbox?.direct) ||
        (mention && !auth.inbox?.mention) ||
        (reply && !direct && !mention)
      )
        throw new Problem("请先开启对应的钉钉接收与转发");
      this.db.putDwsAuth({ ...auth, relay: cmd.data });
      const prior = this.enabledAt.get(auth.id);
      this.enabledAt.set(auth.id, {
        direct: auth.relay?.direct ? (prior?.direct ?? 0) : this.now(),
        mention: auth.relay?.mention ? (prior?.mention ?? 0) : this.now(),
      });
      this.invalidate(cmd.id);
      this.host.refresh();
      return;
    }
    if (cmd.op === "telegramTest") {
      const s = this.session;
      if (!s || this.state?.id !== cmd.id)
        throw new Problem("请先绑定 Telegram");
      await s.api.send(
        s.owner,
        "Async Hub · 测试消息已到达。请引用钉钉转发消息进行回复。",
      );
      if (this.session === s) this.update({ deliveryError: undefined });
      return;
    }
    if (this.state || this.busy)
      throw new Problem("仅支持一个专属机器人，请先完成或移除当前绑定");
    this.busy = true;
    try {
      const api = new BotApi(cmd.token, this.fetcher, this.lifetime.signal);
      if (cmd.op === "telegramPrepare") {
        this.challenge = undefined;
        const bot = await api.verify();
        const code = randomBytes(8).toString("hex");
        this.challenge = {
          hash: fingerprint(cmd.token),
          code,
          expires: this.now() + 600000,
          offset: 0,
        };
        return { username: bot.username, code };
      }
      const c = this.challenge;
      if (
        !c ||
        c.code !== cmd.code ||
        c.hash !== fingerprint(cmd.token) ||
        c.expires <= this.now()
      )
        throw new Problem("口令已失效，请重新生成");
      const bot = await api.verify();
      const list = await api.receive(c.offset, 0);
      const match = list.find((u) => u.message?.text === "/start " + c.code);
      if (!match?.message) {
        if (list.length) c.offset = list.at(-1)!.update_id + 1;
        throw new Problem("尚未收到口令，请在机器人私聊发送完整命令后重试");
      }
      if (c.expires <= this.now()) throw new Problem("口令已过期，请重新生成");
      const data = { bot, owner: match.message.from.id, token: cmd.token };
      const id = randomUUID();
      const cipher = await this.vault("seal", id, JSON.stringify(data));
      this.lifetime.signal.throwIfAborted();
      this.db.putTelegram(id, cipher);
      this.challenge = undefined;
      this.connect(id, data, match.update_id + 1);
    } finally {
      this.busy = false;
    }
  }
  /** 一个实例只持有一次长轮询，显式移除时中断其所有请求。 */
  private connect(id: string, data: Binding, offset: number) {
    const controller = new AbortController();
    const api = new BotApi(data.token, this.fetcher, controller.signal);
    const session = { api, owner: data.owner, controller };
    this.state = {
      id,
      status: "连接中",
      username: data.bot.username,
      owner: data.owner,
    };
    this.session = session;
    this.host.refresh();
    void this.poll(session, offset);
  }
  /** 每条更新处理前推进本地游标，即使回执失败也不重放确认动作。 */
  private async poll(s: Session, offset: number) {
    const { signal } = s.controller;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const bot = await s.api.verify();
        if (signal.aborted) return;
        this.update({
          status: "在线",
          username: bot.username,
          error: undefined,
        });
        while (!signal.aborted) {
          const batch = await s.api.receive(offset);
          if (signal.aborted) return;
          for (const [key, draft] of this.drafts)
            if (draft.expires <= this.now()) this.drafts.delete(key);
          backoff = 1000;
          for (const u of batch) {
            if (signal.aborted) return;
            if (u.update_id < offset) continue;
            offset = u.update_id + 1;
            try {
              await this.process(s, u);
            } catch {
              if (!signal.aborted)
                this.update({
                  deliveryError: "操作反馈失败，请先到钉钉核对结果",
                });
            }
          }
        }
      } catch (e) {
        if (signal.aborted) return;
        this.update({ status: "重连中", error: failure(e) });
        await delay(backoff, undefined, { signal }).catch(() => {});
        backoff = Math.min(backoff * 2, 60000);
      }
    }
  }
  /** 只保留本轮的最近 100 条对应关系，确认草稿另有五分钟有效期。 */
  forward(item: DwsMessage, target?: ReplyTarget) {
    const s = this.session;
    if (!s || !this.state) return;
    const auth = this.db.dwsAuth(item.authId);
    if (
      !auth.relay?.[item.kind] ||
      item.time < (this.enabledAt.get(auth.id)?.[item.kind] ?? 0) ||
      auth.relay.bot !== this.state.id ||
      !auth.inbox?.[item.kind]
    )
      return;
    if (this.state.status !== "在线") {
      this.update({ deliveryError: "连接中断期间有消息未转发，请在钉钉查看" });
      return;
    }
    if (this.queued >= 100) {
      this.update({ deliveryError: "转发队列已满，部分消息请在钉钉查看" });
      return;
    }
    let source = this.sources.get(auth.id);
    if (!source) {
      source = new AbortController();
      this.sources.set(auth.id, source);
    }
    const signal = AbortSignal.any([s.controller.signal, source.signal]);
    const label =
      "钉钉 · " + auth.name + " · " + item.source + " · " + item.sender;
    const route = {
      item,
      target: auth.relay.reply ? target : undefined,
      label,
      signal,
    };
    const hint = route.target ? "引用这条消息可起草回复，确认后发送" : "仅转发";
    this.queued++;
    this.tail = this.tail
      .then(async () => {
        if (signal.aborted) return;
        if (!this.find(item.id)) return;
        const id = await s.api.send(
          s.owner,
          label + "\n" + item.preview + "\n\n" + hint,
          [{ text: "标记 Hub 已读", callback_data: "read" }],
          signal,
        );
        if (signal.aborted) return;
        this.routes.set(id, route);
        if (this.find(item.id)?.read) this.markRead(item.id);
        if (this.routes.size > 100)
          this.routes.delete(this.routes.keys().next().value!);
        await delay(1000, undefined, { signal });
      })
      .catch(() => {
        if (!signal.aborted)
          this.update({
            deliveryError: "转发未确认，请在钉钉查看，未自动重发",
          });
      })
      .finally(() => {
        this.queued--;
      });
  }
  /** Hub 手动已读和 DWS 同步已读都更新当前私聊按钮。取消授权后停止排队的更新。 */
  markRead(localId: string) {
    const s = this.session;
    if (!s) return;
    for (const [id, route] of this.routes) {
      if (route.item.id !== localId) continue;
      const { signal } = route;
      this.statusTail = this.statusTail
        .then(async () => {
          if (signal.aborted || !this.routes.has(id)) return;
          await s.api.markRead(s.owner, id, signal);
          await delay(1000, undefined, { signal });
        })
        .catch(() => {
          if (!signal.aborted)
            this.update({ deliveryError: "部分已读状态未能同步至 Telegram" });
        });
      return;
    }
  }
  /** 私聊引用按机器人消息号查找原始目标，正文不能指定收件人或执行命令。 */
  private async process(s: Session, u: Update) {
    const { api, owner } = s;
    const m = u.message;
    if (m?.from.id === owner) {
      const route = this.routes.get(m.reply_to_message?.message_id ?? 0);
      if (!route?.target || route.signal.aborted || !this.find(route.item.id)) {
        await api.send(owner, "请引用当前运行期间允许回复的钉钉转发消息。");
        return;
      }
      const text = m.text.trim();
      if (!text || text.length > 3000 || text.startsWith("/")) {
        await api.send(owner, "仅支持 1–3000 字符的纯文本回复，不支持命令。");
        return;
      }
      const key = randomUUID();
      const destination =
        route.item.kind === "mention"
          ? "原群（全群可见） · 会话尾号 " + route.target.conversation.slice(-6)
          : "原私聊";
      const id = await api.send(
        owner,
        "确认以本人身份回复？\n" +
          route.label +
          "\n" +
          destination +
          "\n原消息：" +
          route.item.preview +
          "\n\n回复内容：\n" +
          text,
        [
          { text: "确认发送", callback_data: "send:" + key },
          { text: "取消", callback_data: "cancel:" + key },
        ],
        route.signal,
      );
      if (route.signal.aborted) return;
      this.drafts.set(id, { key, route, text, expires: this.now() + 300000 });
      if (this.drafts.size > 100)
        this.drafts.delete(this.drafts.keys().next().value!);
      return;
    }
    const q = u.callback_query;
    if (!q || q.from.id !== owner) return;
    const id = q.message.message_id;
    const route = this.routes.get(id);
    if (
      q.data === "read" &&
      route &&
      !route.signal.aborted &&
      this.find(route.item.id)
    ) {
      this.read(route.item.id);
      await api.answer(q.id, "已在 Hub 标记已读，不改变钉钉状态");
      return;
    }
    const draft = this.drafts.get(id);
    if (
      !draft ||
      !draft.route.target ||
      !this.find(draft.route.item.id) ||
      draft.route.signal.aborted ||
      draft.expires <= this.now() ||
      (q.data !== "send:" + draft.key && q.data !== "cancel:" + draft.key)
    ) {
      await api.answer(q.id, "已失效或已处理，请检查原消息");
      return;
    }
    // 先消费一次性确认，再查询 DWS。即使用户连按或 Telegram 重投也只提交一次。
    this.drafts.delete(id);
    const cancel = q.data.startsWith("cancel:");
    await api
      .answer(q.id, cancel ? "已取消" : "正在核对钉钉账号")
      .catch(() => {});
    if (cancel) {
      await api.finish(owner, id, "已取消，未发送");
      return;
    }
    const { signal, item, target } = draft.route;
    if (!target || signal.aborted) return;
    let result: Awaited<ReturnType<Dws["reply"]>> = "unknown";
    try {
      result = await this.dws.reply(target, draft.text, draft.key, signal);
    } catch {
      // 无法区分写入前失败与回执丢失，绝不自动重试。
    }
    if (signal.aborted) return;
    if (result === "confirmed") this.read(item.id);
    await api.finish(
      owner,
      id,
      result === "confirmed"
        ? "钉钉已确认发送 · " + draft.route.label
        : result === "submitted"
          ? "已提交钉钉私聊，未核实送达 · " + draft.route.label
          : "发送结果未确认，请到钉钉核对，勿重复发送",
    );
  }
  /** 关闭对应来源时清除排队消息、引用和未确认回复，重新开启也不会复活旧授权。 */
  invalidate(id: string) {
    this.sources.get(id)?.abort();
    this.sources.delete(id);
    for (const [key, route] of this.routes)
      if (route.item.authId === id) this.routes.delete(key);
    for (const [key, d] of this.drafts)
      if (d.route.item.authId === id) this.drafts.delete(key);
  }
  /** 解绑或退出释放内存中的消息及令牌引用。 */
  private stop() {
    this.session?.controller.abort();
    this.session = undefined;
    this.state = undefined;
    for (const id of this.sources.keys()) this.invalidate(id);
  }
  /** 引擎关闭同时终止配对检查。 */
  close() {
    this.lifetime.abort();
    this.stop();
  }
}
