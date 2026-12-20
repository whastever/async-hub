import type { RuleRelay } from "../../../packages/protocol/src";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  Problem,
  type ChatChoice,
  type DwsMessage,
  type RelayOptions,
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
import type { Chat } from "./chat";
import { TelegramChat } from "./telegram-chat";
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

type Challenge = {
  hash: string;
  code: string;
  expires: number;
  offset: number;
};

/** 按本机绑定编号分派操作，远端机器人编号供界面核对和防止重复配对。 */
export class Telegram {
  private bots = new Map<string, TelegramBot>();
  private challenges = new Map<string, Challenge>();
  // 同一机器人只允许一次配对请求，避免两个短查抢走彼此的更新。
  private pairing = new Set<string>();
  private lifetime = new AbortController();
  private restoring?: Promise<void[]>;

  /** 外部依赖均由引擎注入，不能从渲染页面指定地址或 DWS 命令。 */
  constructor(
    private db: Store,
    private host: Host,
    private dws: Dws,
    private chat: Chat,
    private read: (id: string) => void,
    private find: (id: string) => DwsMessage | undefined,
    private now: () => number,
    private fetcher: BotFetch,
  ) {}
  /** 对外只返回各绑定的展示状态，不包含令牌、口令和映射。 */
  snapshot() {
    return Array.from(this.bots.values(), (bot) => bot.snapshot());
  }
  /** 使用主进程凭据服务隔离 Telegram 绑定与已有 REST 认证。 */
  private async vault(action: "seal" | "unlock", id: string, value: string) {
    if (!this.host.telegramVault) throw new Problem("系统凭据服务不可用");
    return this.host.telegramVault(action, id, value);
  }
  /** 每个绑定独占轮询、转发队列、消息号映射及确认草稿。 */
  private create(id: string, name?: string) {
    const bot = new TelegramBot(
      id,
      name,
      new TelegramChat(id, this.db, this.chat, this.now),
      this.host,
      this.dws,
      this.read,
      this.find,
      this.now,
      this.fetcher,
    );
    this.bots.set(id, bot);
    return bot;
  }
  /** 各绑定独立解密，先保留展示顺序，移除后忽略迟到的解密结果。 */
  start() {
    this.restoring = Promise.all(
      this.db.telegramBots().map(async ({ id, cipher, name }) => {
        const bot = this.create(id, name ?? undefined);
        try {
          const data = binding.parse(
            JSON.parse(await this.vault("unlock", id, cipher)),
          );
          if (this.bots.get(id) !== bot) return;
          if (String(data.bot.id) !== data.token.split(":")[0])
            throw new Problem("机器人身份不匹配");
          if (this.bound(String(data.bot.id))) {
            bot.unavailable("机器人已由其他绑定接收，请移除重复绑定");
            return;
          }
          bot.connect(data, 0);
        } catch {
          if (this.bots.get(id) === bot)
            bot.unavailable("无法解密 Telegram 绑定，请移除后重新绑定");
        }
      }),
    );
  }
  /** 同一机器人即使更换了令牌，也不能创建第二个接收端。 */
  private bound(identity: string) {
    return Array.from(this.bots.values()).some(
      (bot) => bot.identity === identity,
    );
  }
  /** 拒绝已经移除的绑定，不能把旧界面的操作转到其他机器人。 */
  private get(id: string) {
    const bot = this.bots.get(id);
    if (!bot) throw new Problem("请先绑定 Telegram，原绑定可能已移除");
    return bot;
  }
  /** 管理操作按绑定编号定位，转发授权只修改指定来源与接收端。 */
  async handle(cmd: Command) {
    if (cmd.op === "telegramChatChoice") {
      // 仅在服务详情中按绑定读取，不向全局快照暴露模型、地址或会话编号。
      this.get(cmd.id);
      return this.db.telegramChat(cmd.id)?.choice ?? null;
    }
    if (cmd.op === "telegramChat" || cmd.op === "telegramSwitchModel") {
      this.get(cmd.id).configureChat(
        cmd.choice,
        cmd.op === "telegramSwitchModel",
      );
      return;
    }
    if (cmd.op === "telegramRename") {
      const bot = this.get(cmd.id);
      this.db.renameTelegram(cmd.id, cmd.name);
      bot.rename(cmd.name ?? undefined);
      return;
    }
    if (cmd.op === "telegramRemove") {
      const bot = this.get(cmd.id);
      this.db.removeTelegram(cmd.id);
      this.bots.delete(cmd.id);
      bot.close();
      this.host.refresh();
      return;
    }
    if (cmd.op === "telegramTest") return this.get(cmd.id).test();
    if (cmd.op === "telegramRoute") {
      const bot = this.get(cmd.data.bot);
      if (!bot.identity) throw new Problem("请先绑定 Telegram");
      const auth = this.db.dwsAuth(cmd.id);
      const { direct, mention, reply } = cmd.data;
      if (
        (direct && !auth.inbox?.direct) ||
        (mention && !auth.inbox?.mention) ||
        (reply && !direct && !mention)
      )
        throw new Problem("请先开启对应的钉钉接收与转发");
      const relays = auth.relays ?? [];
      const previous = relays.find((r) => r.bot === cmd.data.bot);
      auth.relays = [...relays.filter((r) => r.bot !== cmd.data.bot), cmd.data];
      this.db.putDwsAuth(auth);
      bot.authorize(auth.id, previous);
      this.host.refresh();
      return;
    }
    return this.pair(cmd);
  }
  /** 口令限同一机器人和同一令牌使用，校验完已有绑定后才可短查更新。 */
  private async pair(
    cmd: Extract<Command, { op: "telegramPrepare" | "telegramBind" }>,
  ) {
    const identity = cmd.token.split(":")[0];
    if (this.pairing.has(identity))
      throw new Problem("正在配对此机器人，请稍后重试");
    this.pairing.add(identity);
    try {
      await this.restoring;
      this.lifetime.signal.throwIfAborted();
      if (this.bound(identity))
        throw new Problem(
          "此机器人已绑定。如需更换令牌或接收账号，请先移除该机器人",
        );
      for (const [key, c] of this.challenges)
        if (c.expires <= this.now()) this.challenges.delete(key);
      const api = new BotApi(cmd.token, this.fetcher, this.lifetime.signal);
      if (cmd.op === "telegramPrepare") {
        this.challenges.delete(identity);
        const bot = await api.verify();
        const code = randomBytes(8).toString("hex");
        this.challenges.set(identity, {
          hash: fingerprint(cmd.token),
          code,
          expires: this.now() + 600000,
          offset: 0,
        });
        return { username: bot.username, code };
      }
      const c = this.challenges.get(identity);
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
      this.db.tx(() => {
        this.db.putTelegram(id, cipher);
        if (cmd.name) this.db.renameTelegram(id, cmd.name);
      });
      this.challenges.delete(identity);
      this.create(id, cmd.name).connect(data, match.update_id + 1);
      return { id };
    } finally {
      this.pairing.delete(identity);
    }
  }
  /** 只分发到该账号明确允许的目标，每次接收只读取一次账号设置。 */
  forward(item: DwsMessage, target?: ReplyTarget) {
    if (!this.bots.size) return;
    const auth = this.db.dwsAuth(item.authId);
    if (!auth.inbox?.[item.kind]) return;
    for (const route of auth.relays ?? []) {
      if (route[item.kind])
        this.bots
          .get(route.bot)
          ?.forward(item, auth.name, route.reply ? target : undefined);
    }
  }
  /** 研发通知单独核对机器人与私聊，不复用钉钉转发规则或开放回复。 */
  async research(target: RuleRelay, text: string, signal: AbortSignal) {
    const bot = this.bots.get(target.bot);
    if (!bot) throw new Problem("机器人已解绑");
    await bot.research(target, text, signal);
  }
  /** 同一条 Orbit 消息在多个私聊出现时，各自更新原卡片。 */
  markRead(localId: string) {
    for (const bot of this.bots.values()) bot.markRead(localId);
  }
  /** 删除来源时撤销所有引用，单独调整权限时只撤销受影响的绑定。 */
  invalidate(auth: string, bot?: string) {
    if (bot) this.bots.get(bot)?.invalidate(auth);
    else for (const receiver of this.bots.values()) receiver.invalidate(auth);
  }
  /** 退出时中止所有配对和接收会话。 */
  close() {
    this.lifetime.abort();
    this.challenges.clear();
    for (const bot of this.bots.values()) bot.close();
    this.bots.clear();
  }
}

/** 每个机器人仅接受自己绑定的私聊，消息号与确认编号不跨机器人查找。 */
class TelegramBot {
  private state: TelegramState;
  private session?: Session;
  identity?: string;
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
  /** 恢复凭据期间只展示本机绑定状态。 */
  constructor(
    id: string,
    name: string | undefined,
    private chat: TelegramChat,
    private host: Host,
    private dws: Dws,
    private read: (id: string) => void,
    private find: (id: string) => DwsMessage | undefined,
    private now: () => number,
    private fetcher: BotFetch,
  ) {
    this.state = { id, name, status: "连接中", chatEnabled: chat.enabled };
  }
  /** 仅复制界面所需的白名单字段。 */
  snapshot() {
    return { ...this.state };
  }
  /** 仅刷新本机名称，保留长轮询和待确认的引用回复。 */
  rename(name?: string) {
    this.update({ name });
  }
  /** 切换不能重新开启已关闭的授权。只有已恢复的绑定才能选择模型，停用始终允许。 */
  configureChat(choice: ChatChoice | null, switching: boolean) {
    if (switching && !this.chat.enabled) throw new Problem("对话模式已关闭");
    if (choice && !this.session) throw new Problem("请先绑定 Telegram");
    this.chat.configure(choice);
    this.update({ chatEnabled: this.chat.enabled });
  }
  /** 单个绑定解密失败不停止其他接收端。 */
  unavailable(error: string) {
    this.update({ status: "已停止", error });
  }
  /** 仅在可见状态变化时刷新，空轮询不触发界面重绘。 */
  private update(patch: Partial<TelegramState>) {
    if (
      Object.entries(patch).every(
        ([key, value]) => this.state[key as keyof TelegramState] === value,
      )
    )
      return;
    this.state = { ...this.state, ...patch };
    this.host.refresh();
  }
  /** 旧授权不能用于另一个私聊或身份发生变化的机器人。 */
  async research(target: RuleRelay, text: string, signal: AbortSignal) {
    const s = this.session;
    if (
      !s ||
      this.state.botId !== target.botId ||
      s.owner !== target.owner ||
      this.state.status !== "在线"
    )
      throw new Problem("机器人或私聊已变化，请重新授权");
    signal.throwIfAborted();
    await s.api.send(s.owner, text, [], signal);
  }
  /** 仅发送至当前绑定的接收私聊。 */
  async test() {
    const s = this.session;
    if (!s) throw new Problem("请先绑定 Telegram");
    await s.api.send(
      s.owner,
      this.chat.enabled
        ? "Orbit · 测试消息已到达。直接发送文字即可提问。"
        : "Orbit · 测试消息已到达。请引用钉钉转发消息进行回复。",
    );
    if (this.session === s) this.update({ deliveryError: undefined });
  }
  /** 按此绑定的原授权计算起点，补查不得借用其他机器人的授权时间。 */
  authorize(auth: string, previous?: RelayOptions) {
    const prior = this.enabledAt.get(auth);
    this.enabledAt.set(auth, {
      direct: previous?.direct ? (prior?.direct ?? 0) : this.now(),
      mention: previous?.mention ? (prior?.mention ?? 0) : this.now(),
    });
    this.invalidate(auth);
  }
  /** 一个实例只持有一次长轮询，显式移除时中断其所有请求。 */
  connect(data: Binding, offset: number) {
    const controller = new AbortController();
    const api = new BotApi(data.token, this.fetcher, controller.signal);
    const session = { api, owner: data.owner, controller };
    this.identity = String(data.bot.id);
    this.state = {
      ...this.state,
      botId: data.bot.id,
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
                  deliveryError:
                    this.chat.enabled &&
                    u.message &&
                    !u.message.reply_to_message
                      ? "对话操作未确认，请在 Orbit「对话」查看"
                      : "操作反馈失败，请先到钉钉核对结果",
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
  forward(item: DwsMessage, name: string, target?: ReplyTarget) {
    const s = this.session;
    if (!s || item.time < (this.enabledAt.get(item.authId)?.[item.kind] ?? 0))
      return;
    if (this.state.status !== "在线") {
      this.update({ deliveryError: "连接中断期间有消息未转发，请在钉钉查看" });
      return;
    }
    if (this.queued >= 100) {
      this.update({ deliveryError: "转发队列已满，部分消息请在钉钉查看" });
      return;
    }
    let source = this.sources.get(item.authId);
    if (!source) {
      source = new AbortController();
      this.sources.set(item.authId, source);
    }
    const signal = AbortSignal.any([s.controller.signal, source.signal]);
    const label = "钉钉 · " + name + " · " + item.source + " · " + item.sender;
    const route = {
      item,
      target,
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
          [{ text: "标记 Orbit 已读", callback_data: "read" }],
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
  /** Orbit 手动已读和 DWS 同步已读都更新当前私聊按钮。取消授权后停止排队的更新。 */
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
      // 所有引用走原有钉钉路径。即使引用已过期，也不能把可能的钉钉回复交给模型。
      if (this.chat.enabled && !m.reply_to_message) {
        await this.chat.receive(
          api,
          owner,
          this.state.name || "@" + this.state.username,
          m,
          u.update_id,
          () =>
            this.update({
              deliveryError: "对话回复未送达，请在 Orbit「对话」查看",
            }),
        );
        return;
      }
      const route = this.routes.get(m.reply_to_message?.message_id ?? 0);
      if (!route?.target || route.signal.aborted || !this.find(route.item.id)) {
        await api.send(
          owner,
          this.chat.enabled
            ? "请直接发文字向模型提问。引用仅用于回复当前有效的钉钉消息。"
            : "请引用当前运行期间允许回复的钉钉转发消息。",
        );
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
      await api.answer(q.id, "已在 Orbit 标记已读，不改变钉钉状态");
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
  /** 解绑或退出只中止当前绑定的会话及在途操作。 */
  close() {
    this.chat.stop();
    this.session?.controller.abort();
    this.session = undefined;
    for (const id of this.sources.keys()) this.invalidate(id);
  }
}
