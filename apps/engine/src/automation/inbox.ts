import { createHash, randomUUID } from "node:crypto";
import type { Store } from "../store";
import { Problem, type DwsSelection, type DwsHistory } from "@orbit/protocol";
import { dwsDenied } from "../connections/dws-history";
import type { Recovered } from "../connections/unread";
import { z } from "zod";
import {
  Dws,
  directEvent,
  mentionEvent,
  type ReplyTarget,
} from "../connections/dws";
import type {
  DwsAuth,
  DwsMessage,
  DwsOptions,
  DwsStatus,
} from "@orbit/protocol";

// 只接受 CLI 的扁平个人消息字段，附件、引用和其他事件内容不进入工作台。
const event = z.object({
  type: z.enum([directEvent, mentionEvent]),
  projection_error: z.null().optional(),
  sender_open_dingtalk_id: z.string().trim().min(1),
  sender: z.string().optional(),
  message_id: z.string().trim().optional(),
  conversation_id: z.string().trim().optional(),
  conversation_title: z.string().nullish(),
  create_time: z.string().optional(),
  event_id: z.string().optional(),
  content: z.string().optional(),
  event_time: z.number().int().positive().optional(),
  timestamp: z.number().int().positive().optional(),
});
type Stream = {
  profile: string;
  controller: AbortController;
  options: DwsOptions;
  status: DwsStatus;
  retry?: NodeJS.Timeout;
  poll?: NodeJS.Timeout;
  syncing?: boolean;
  again?: boolean;
  self?: string;
  // 仅缓存本账号仍有未读的会话版本。重连后强制重新核对，即使未读数没有变化。
  versions: Map<string, string>;
  since: Record<Recovered["kind"], number>;
  syncFailed?: boolean;
  history?: DwsHistory;
};

/** 优先对齐消息创建时间，避免把延迟投递的事件时间当成服务端最新消息时间。 */
function createdAt(value: string | undefined, fallback: number) {
  if (!value) return fallback;
  if (/^\d{13}$/.test(value)) return Number(value);
  if (/^\d{10}$/.test(value)) return Number(value) * 1000;
  const time = Date.parse(
    /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
      ? value.replace(" ", "T") + "+08:00"
      : value,
  );
  return Number.isFinite(time) ? time : fallback;
}

/** 统一实时、未读和手动历史的本机身份，不把外部编号保存在快照或摘录里。 */
function sourceKey(authId: string, e: Recovered) {
  return createHash("sha256")
    .update(JSON.stringify([authId, e.conversation, e.message]))
    .digest("hex");
}

/** 仅在引擎内保留有限的近期消息，退出应用或移除账号时丢弃。 */
export class Inbox {
  private streams = new Map<string, Stream>();
  private messages: DwsMessage[] = [];
  // 外部会话标识不进入快照，消息已读、移除或超出预览上限后可随对象释放。
  private origins = new WeakMap<
    DwsMessage,
    { conversation: string; time: number }
  >();
  // 原始会话和消息标识不落库，也不进入桌面快照。
  private digests = new WeakMap<DwsMessage, string>();
  /** 通知参数独立于预览，防止正文被带入系统通知与执行日志。 */
  constructor(
    private dws: Dws,
    private db: Store,
    private now: () => number,
    private refresh: () => void,
    private notify: (id: string, text: string) => void,
    private forward: (
      item: DwsMessage,
      target?: ReplyTarget,
    ) => void = () => {},
    private onRead: (id: string) => void = () => {},
  ) {}
  /** 不暴露外部消息 ID、会话 ID 或订阅详情。 */
  snapshot() {
    return {
      dwsMessages: this.messages,
      dwsHistory: Object.fromEntries(
        [...this.streams]
          .filter(([, s]) => s.history)
          .map(([id, s]) => [id, s.history!]),
      ) as Record<string, DwsHistory>,
      dwsStatus: Object.fromEntries(
        [...this.streams].map(([id, s]) => [id, s.status]),
      ),
      dwsReadFailures: [...this.streams]
        .filter(([, s]) => s.syncFailed)
        .map(([id]) => id),
    };
  }
  /** 转发完成时检查消息是否仍在当前预览范围内。 */
  find(id: string) {
    return this.messages.find((m) => m.id === id);
  }
  /** 当前预览从未读变为已读时才通知中转服务。 */
  private mark(m: DwsMessage) {
    if (m.read) return m;
    const digest = this.digests.get(m);
    if (digest) this.db.acknowledgeMessage(m.authId, digest);
    this.onRead(m.id);
    // 标为已读会替换预览对象，原消息的摘要仍须能用于去重与用户主动选摘。
    const next = { ...m, read: true };
    if (digest) this.digests.set(next, digest);
    return next;
  }
  /** 手动已读不向钉钉回写。 */
  read(id?: string, ids?: string[]) {
    this.messages = this.messages.map((m) =>
      (ids ? ids.includes(m.id) : !id || m.id === id) ? this.mark(m) : m,
    );
    this.refresh();
  }
  /** 仅返回仍在内存中的来源摘要供文稿核对，不反查外部会话。 */
  available(keys: string[]) {
    const active = new Set(this.messages.map((m) => this.digests.get(m)));
    return keys.filter((k) => active.has(k));
  }
  /** 只接受可定位消息的连续原文，逐条重建来源摘要。组织与会话名称仅在确认页展示。 */
  excerpts(choices: DwsSelection) {
    const seen = new Set<string>();
    const labels: string[] = [];
    const refs = choices.map(({ id, text }) => {
      const m = this.find(id),
        key = m && this.digests.get(m);
      if (
        !m ||
        !key ||
        m.nonText ||
        m.unverified ||
        !m.preview.includes(text) ||
        !text.trim() ||
        seen.has(key)
      )
        throw new Problem("原消息不可用、摘录与预览不符或重复，请重新选择");
      const auth = this.db.dwsAuth(m.authId);
      if (
        !auth.inbox?.[m.kind] ||
        this.streams.get(m.authId)?.profile !== auth.profile
      )
        throw new Problem("原账号或接收范围已变化");
      seen.add(key);
      labels.push(
        [
          auth.org,
          auth.user,
          auth.name,
          m.conversationLabel,
          m.sender,
          new Date(m.time).toLocaleString(),
          m.truncated ? "截断预览" : "消息预览",
        ].join(" · "),
      );
      return { key, kind: m.kind, time: m.time, truncated: !!m.truncated };
    });
    const body = choices.map((c) => c.text).join("\n\n");
    if (body.length > 4000)
      throw new Problem("摘录合计超过 4000 字符，请分批确认");
    return { refs, labels, body };
  }
  /** 手动回看只恢复有限预览，不推进未读版本、不转发，撤权或退出时丢弃在途结果。 */
  async history(id: string, until?: number): Promise<DwsHistory> {
    const stream = this.streams.get(id);
    if (!stream) throw new Problem("请先开启该账号的私聊或 @我");
    if (stream.history?.state === "补查中") throw new Problem("该账号正在补查");
    const now = this.now(),
      end = Math.floor((until ?? now) / 1000) * 1000,
      start = end - 1800000;
    if (start < 0 || end > now) throw new Problem("请指定有效的历史时间");
    const { signal } = stream.controller;
    const info: DwsHistory = { start, end, state: "补查中", added: 0 };
    stream.history = info;
    this.refresh();
    try {
      const result = await this.dws.history(
        stream.profile,
        stream.options,
        start,
        end,
        signal,
      );
      signal.throwIfAborted();
      info.state = result.denied
        ? "待授权"
        : result.reason
          ? "存在缺口"
          : "已查完";
      info.reason = result.reason;
      const selected = result.messages
        .filter(
          (m) => m.time >= start && m.time < end && stream.options[m.kind],
        )
        .sort((a, b) => b.time - a.time);
      const windowKeys = new Set(selected.map((m) => sourceKey(id, m)));
      // 手动回看优先保留所有账号的未读和本次已有的预览，不能挤掉未处理消息或改变日常已读回执。
      const spare = this.messages.filter(
        (m) => m.read && !windowKeys.has(this.digests.get(m)!),
      );
      for (const m of selected) {
        const key = sourceKey(id, m);
        if (this.messages.some((row) => this.digests.get(row) === key))
          continue;
        if (this.messages.length >= 100) {
          const old = spare.pop();
          if (!old) {
            if (!result.denied) info.state = "存在缺口";
            info.reason = [info.reason, "预览已满，已保留未读消息"]
              .filter(Boolean)
              .join("、");
            break;
          }
          this.messages = this.messages.filter((row) => row !== old);
        }
        if (this.accept(id, stream, m, true, true, true)) info.added++;
      }
    } catch (e) {
      if (signal.aborted) throw new Problem("账号监听已改变，补查已取消");
      info.state = dwsDenied(e) ? "待授权" : "暂时失败";
      info.reason = dwsDenied(e)
        ? "请核对登录身份及读取权限"
        : "请核对网络和 DWS 版本后再试";
    } finally {
      if (!signal.aborted) this.refresh();
    }
    return { ...info };
  }
  /** 只核对当前账号有会话标识的未读预览。 */
  private pending(id: string) {
    return this.messages.filter(
      (m) => m.authId === id && !m.read && this.origins.has(m),
    );
  }
  /** 系统唤醒后不等待下一个周期，连续唤醒或重连只追加一轮。 */
  resume() {
    for (const [id, stream] of this.streams) this.requestSync(id, stream);
  }
  /** 同一账号的读取串行执行，不让旧连接的查询结果覆盖新状态。 */
  private requestSync(id: string, stream: Stream) {
    if (stream.controller.signal.aborted) return;
    clearTimeout(stream.poll);
    stream.versions.clear();
    if (stream.syncing) stream.again = true;
    else void this.sync(id, stream);
  }
  /** 保留原整段已读规则，单独补查新未读。两类请求各自失败时仍处理另一类成功结果。 */
  private async sync(id: string, stream: Stream) {
    const { signal } = stream.controller;
    if (signal.aborted || stream.syncing) return;
    stream.syncing = true;
    const pending = new Set(this.pending(id));
    let failed = false,
      changed = false;
    try {
      if (pending.size) {
        try {
          const through = await this.dws.readThrough(stream.profile, signal);
          if (signal.aborted) return;
          this.messages = this.messages.map((m) => {
            if (!pending.has(m)) return m;
            const origin = this.origins.get(m)!;
            const latest = through.get(origin.conversation);
            if (latest === undefined || latest < origin.time) return m;
            changed = true;
            return this.mark(m);
          });
        } catch {
          failed = true;
        }
      }
      if (signal.aborted) return;
      const result = await this.dws.unread(
        stream.profile,
        stream.options,
        signal,
        stream.versions,
        stream.self,
      );
      if (signal.aborted) return;
      failed ||= result.failed;
      for (const item of result.messages
        .sort((a, b) => a.time - b.time)
        .slice(-100)) {
        if (this.accept(id, stream, item, true)) changed = true;
      }
      if (!stream.again) stream.versions = result.versions;
    } catch {
      failed = true;
    } finally {
      stream.syncing = false;
      if (!signal.aborted) {
        if (changed || failed !== !!stream.syncFailed) {
          stream.syncFailed = failed;
          this.refresh();
        }
        const delay = stream.again ? 0 : 30000;
        stream.again = false;
        stream.poll = setTimeout(() => void this.sync(id, stream), delay);
        stream.poll.unref();
      }
    }
  }
  /** 单账号切换范围时释放旧消费者，单独调整通知开关不重建连接。 */
  configure(auth: DwsAuth) {
    const { id, inbox } = auth;
    const previous = this.streams.get(id);
    if (
      previous &&
      inbox &&
      previous.status !== "连接失败" &&
      previous.options.direct === inbox.direct &&
      previous.options.mention === inbox.mention
    ) {
      previous.options = inbox;
      return;
    }
    this.stop(id);
    this.messages = this.messages.filter(
      (m) => m.authId !== id || inbox?.[m.kind],
    );
    if (!inbox || (!inbox.direct && !inbox.mention)) return;
    const since = this.now();
    const stream: Stream = {
      versions: new Map(),
      since: {
        direct: previous?.options.direct ? previous.since.direct : since,
        mention: previous?.options.mention ? previous.since.mention : since,
      },
      profile: auth.profile,
      controller: new AbortController(),
      options: inbox,
      status: "连接中",
    };
    this.streams.set(id, stream);
    void this.start(auth, stream, false);
  }
  /** DWS 自行维持长连接，进程意外结束时延迟重试一次，持续失败交由用户检查登录态。 */
  private async start(auth: DwsAuth, stream: Stream, retried: boolean) {
    const signal = stream.controller.signal;
    let ready = false;
    try {
      await this.dws.listen(
        auth.profile,
        stream.options,
        signal,
        (self) => {
          if (signal.aborted) return;
          ready = true;
          stream.self = self;
          this.requestSync(auth.id, stream);
          stream.status = "监听中";
          this.refresh();
        },
        (line, self) => {
          if (signal.aborted) return;
          try {
            this.receive(auth.id, stream, line, self);
          } catch {
            // 存储异常不能让实时回调击穿整个引擎，保留失败提示并在下一轮重查。
            stream.versions.clear();
            stream.syncFailed = true;
            this.refresh();
          }
        },
      );
    } catch {
      // 不记录包含身份或消息内容的 CLI 错误输出。
    }
    if (signal.aborted) return;
    stream.self = undefined;
    // 实时管道未能建立时，独立核验账号后仍可通过只读补查恢复消息。
    if (!stream.poll && !stream.syncing) this.requestSync(auth.id, stream);
    if (!retried || ready) {
      stream.status = "等待重连";
      stream.retry = setTimeout(() => {
        stream.status = "连接中";
        this.refresh();
        void this.start(auth, stream, true);
      }, 30000);
      stream.retry.unref();
    } else stream.status = "连接失败";
    this.refresh();
  }
  /** 只按稳定身份和事件类型过滤，名称仅用于显示。 */
  private receive(authId: string, stream: Stream, line: string, self: string) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = event.safeParse(raw);
    if (!parsed.success) return;
    const e = parsed.data;
    const { options } = stream;
    const kind = e.type === directEvent ? "direct" : "mention";
    if (
      !options[kind] ||
      e.sender_open_dingtalk_id === self ||
      (!e.message_id && !e.event_id)
    )
      return;
    const time = createdAt(
      e.create_time,
      e.event_time ?? e.timestamp ?? this.now(),
    );
    if (
      this.accept(
        authId,
        stream,
        {
          message: e.message_id || e.event_id!,
          conversation: e.conversation_id ?? "",
          title: e.conversation_title ?? undefined,
          senderId: e.sender_open_dingtalk_id,
          sender: e.sender ?? "",
          text: e.content ?? "",
          time,
          kind,
        },
        false,
        !!e.message_id,
      )
    )
      this.refresh();
  }
  /** 实时、补查共用消息身份和通知入口。先持久化不可逆摘要，再决定是否首次提醒。 */
  private accept(
    authId: string,
    stream: Stream,
    e: Recovered,
    recovered: boolean,
    canReply = true,
    historical = false,
  ) {
    const { kind, conversation, time } = e;
    if (!stream.options[kind] || stream.controller.signal.aborted) return false;
    const digest = sourceKey(authId, e);
    if (this.messages.some((m) => this.digests.get(m) === digest)) return false;
    const state = historical ? "seen" : this.db.rememberMessage(authId, digest);
    if ((state === "read" && !historical) || (state === "seen" && !recovered))
      return false;
    const sender =
      e.sender.replace(/\s+/g, " ").trim().slice(0, 40) || "钉钉用户";
    const chars = Array.from(e.text.replace(/\s+/g, " ").trim());
    const fallback =
      kind === "direct"
        ? "私聊 · " + sender
        : conversation
          ? "群内 @我 · " +
            createHash("sha256")
              .update(JSON.stringify([authId, conversation]))
              .digest("hex")
              .slice(0, 8)
          : "未知群聊";
    const item: DwsMessage = {
      conversationLabel:
        e.title?.replace(/\s+/g, " ").trim().slice(0, 80) || fallback,
      ...(!conversation.trim() || !canReply ? { unverified: true } : {}),
      ...(!chars.length && { nonText: true }),
      ...(historical && { historical: true }),
      ...((e.truncated || chars.length > 160) && { truncated: true }),
      id: randomUUID(),
      authId,
      kind,
      sender,
      source: kind === "direct" ? "私聊" : "@我",
      time,
      preview: chars.slice(0, 160).join("") || "非文本消息，请在钉钉查看",
      read: historical,
    };
    this.digests.set(item, digest);
    if (conversation.trim()) this.origins.set(item, { conversation, time });
    this.messages = [item, ...this.messages]
      .sort((a, b) => b.time - a.time)
      .slice(0, 100);
    if (!this.messages.includes(item)) return false;
    // 启动或首次开启前的未读只恢复预览，晚到的实时副本也不能补发历史正文。
    if (!historical && state === "new" && time >= stream.since[kind]) {
      this.forward(
        item,
        canReply && conversation
          ? {
              message: e.message,
              conversation,
              sender: e.senderId,
              profile: stream.profile,
              kind,
            }
          : undefined,
      );
      if (stream.options.notify)
        this.notify(
          item.id,
          kind === "direct"
            ? sender + " 发来一条私聊消息"
            : sender + " 在消息中 @了你",
        );
    }
    return true;
  }
  /** 取消正在请求身份、等待重连或已启动的该账号监听。 */
  private stop(id: string) {
    const s = this.streams.get(id);
    if (!s) return;
    this.streams.delete(id);
    clearTimeout(s.retry);
    clearTimeout(s.poll);
    s.controller.abort();
  }
  /** 解除账号时同步释放该账号的内存预览。 */
  remove(id: string) {
    this.stop(id);
    this.messages = this.messages.filter((m) => m.authId !== id);
  }
  /** 应用显式退出时释放所有监听和预览。 */
  close() {
    for (const id of this.streams.keys()) this.stop(id);
    this.messages = [];
  }
}
