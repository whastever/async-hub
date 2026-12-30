import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { recoverUnread } from "./unread";
import {historyWindow} from "./dws-history";
import {
  dwsProfile,
  Problem,
  type DwsAccount,
  type DwsOptions,
} from "@orbit/protocol";

const execute = promisify(execFile);
// Finder 启动的桌面程序通常不继承终端 PATH，只从明确的安装位置执行 CLI。
const executables =
  process.platform === "win32"
    ? [join(homedir(), ".local", "bin", "dws.exe")]
    : [
        join(homedir(), ".local", "bin", "dws"),
        "/opt/homebrew/bin/dws",
        "/usr/local/bin/dws",
      ];

/** 固定命令及参数，限制执行时间与输出，丢弃可能带身份信息的原始错误。 */
async function readLocal(
  args: string[],
  signal?: AbortSignal,
): Promise<unknown> {
  for (const file of executables) {
    try {
      const { stdout } = await execute(file, [...args, "--format", "json"], {
        signal,
        timeout: 12000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      });
      return JSON.parse(stdout);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      // 只识别明确的授权错误。原始诊断可能含账号或消息，不能带入日志、提示或收件箱。
      if(/access_denied|insufficient_scope|unauthorized|forbidden|token_expired|权限不足|未登录/i.test(String((e as {stderr?:unknown}).stderr??"")))
        throw new Problem("DWS 权限不足或需重新登录");
      throw new Problem("读取本机 DWS 失败，请检查 CLI 版本和本机登录状态");
    }
  }
  throw new Problem("未找到本机 DWS，请安装钉钉 CLI 后重试");
}

/** 消息正文只经 stdin 传递，避免出现在进程参数和 CLI 错误中。 */
async function writeReply(
  args: string[],
  text: string,
  signal: AbortSignal,
): Promise<unknown> {
  const file = executables.find((path) => existsSync(path));
  if (!file) throw new Problem("找不到 DWS");
  const result = execute(file, args, {
    signal,
    timeout: 30000,
    maxBuffer: 512 * 1024,
    windowsHide: true,
  });
  result.child.stdin?.on("error", () => {});
  result.child.stdin?.end(text);
  try {
    return JSON.parse((await result).stdout);
  } catch {
    throw new Problem("发送结果未确认，请到钉钉核对");
  }
}

export type ReplyTarget = {
  profile: string;
  message: string;
  conversation: string;
  sender: string;
  kind: "direct" | "mention";
};

const identity = z.string().trim().min(1).max(256);
// 只有明确返回的会话能说明已读进度。未读列表可能被截断，不能凭缺席推断已读。
const conversations = z.object({
  success: z.literal(true),
  result: z.object({
    conversations: z.array(
      z.object({
        openConversationId: identity,
        unreadPoint: z.number().int().nonnegative(),
        lastMsgCreateAt: z.iso.datetime({ offset: true }),
      }),
    ),
  }),
});
// 只订阅明确选择的个人事件，不接收普通群聊。
export const directEvent = "user_im_message_receive_o2o_all";
export const mentionEvent = "user_im_message_receive_at";
// DWS 默认会在退出时清理按事件名创建的订阅，已有订阅必须用原 ID 显式复用。
const subscriptions = z.object({
  subscriptions: z.array(
    z.object({
      event_key: identity,
      subscribe_id: identity,
      status: identity,
    }),
  ),
});
/** 每种事件独立复用，无法确认已有订阅的归属时禁止回退到盲目创建。 */
export function subscriptionArgs(keys: string[], status: unknown) {
  const list = subscriptions.parse(status).subscriptions;
  return keys.map((key) => {
    const existing = list.find(
      (s) => s.event_key === key && s.status === "active",
    );
    return existing ? [key, "--subscribe-id", existing.subscribe_id] : [key];
  });
}
const self = z.object({
  success: z.literal(true),
  result: z
    .array(
      z.object({
        orgEmployeeModel: z.object({
          corpId: identity,
          userId: identity,
          openDingTalkId: identity,
        }),
      }),
    )
    .length(1),
});

/** 按换行字节拼回分块事件，超长行整条丢弃，不能将尾部误认成下一条消息。 */
export function lineReader(accept: (line: string) => void) {
  let pending = Buffer.alloc(0);
  let skipping = false;
  return (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const piece = chunk.subarray(start, end < 0 ? chunk.length : end);
      if (pending.length + piece.length > 512 * 1024) skipping = true;
      if (!skipping) pending = Buffer.concat([pending, piece]);
      if (end < 0) return;
      if (!skipping) accept(pending.toString("utf8"));
      pending = Buffer.alloc(0);
      skipping = false;
      start = end + 1;
    }
  };
}
const profiles = z.object({
  success: z.literal(true),
  profiles: z.array(
    z.object({
      corpId: identity,
      userId: identity,
      corpName: identity,
      userName: identity,
    }),
  ),
});
const status = z.object({
  success: z.literal(true),
  authenticated: z.boolean(),
  refresh_token_valid: z.boolean(),
  corp_id: identity,
  user_id: identity,
  corp_name: identity,
  user_name: identity,
  expires_at: z.string(),
  refresh_expires_at: z.string().optional(),
});

/** 委托本机 DWS 管理令牌，主动检查和消息监听使用指定组织的登录态。 */
export class Dws {
  // 同一账号切换接收范围时，等待原进程完成退订再查询新的订阅归属。
  private listeners = new Map<string, Promise<void>>();
  /** 测试使用模拟 CLI，线上固定走无 shell 的本地调用。 */
  constructor(
    private read = readLocal,
    private send = writeReply,
  ) {}
  /** 仅在本人确认后，以原账号引用原消息。CLI 再次核对接收方或群会话，不回退为普通发送。 */
  async reply(
    target: ReplyTarget,
    text: string,
    key: string,
    signal: AbortSignal,
  ) {
    const { profile, message, conversation, sender, kind } = target;
    dwsProfile.parse(profile);
    for (const value of [message, conversation, sender]) {
      if (!/^[^-\s\x00-\x1f][^\s\x00-\x1f]{0,511}$/.test(value))
        throw new Problem("引用标识无效");
    }
    const result = self.parse(
      await this.read(
        ["contact", "user", "get-self", "--profile", profile],
        signal,
      ),
    );
    const account = result.result[0].orgEmployeeModel;
    if (
      account.corpId + ":" + account.userId !== profile ||
      account.openDingTalkId === sender
    )
      throw new Problem("原账号已变化");
    signal.throwIfAborted();
    // CLI 非交互模式需要 --yes。调用方已校验本人的一次性确认，私聊指定接收人时不支持 --wait-delivery。
    const raw = await this.send(
      [
        "chat",
        "+messages-reply",
        "--profile",
        profile,
        "--as",
        "user",
        "--message-id",
        message,
        ...(kind === "direct"
          ? ["--open-dingtalk-id", sender]
          : ["--group", conversation, "--ref-sender", sender]),
        "--body-stdin",
        "--content",
        "-",
        "--idempotency-key",
        key,
        "--yes",
        ...(kind === "mention" ? ["--wait-delivery"] : []),
        "--format",
        "json",
      ],
      text,
      signal,
    );
    // CLI 复合命令可能把回执放在顶层或 result 中，缺少消息标识时不推断成功。
    const fields = z.object({
      messageId: identity,
      conversationId: z.literal(conversation),
      deliveryStatus: z.string().optional(),
    });
    const receipt = z
      .union([
        z
          .object({ success: z.literal(true), result: fields })
          .transform((v) => v.result),
        fields.extend({ success: z.literal(true) }),
      ])
      .safeParse(raw);
    if (!receipt.success) return "unknown" as const;
    const status = receipt.data.deliveryStatus;
    if (!status && kind === "direct") return "submitted" as const;
    return /^(delivered|success|sent|confirmed)$/i.test(status ?? "")
      ? ("confirmed" as const)
      : ("unknown" as const);
  }
  /** 按保存的组织及账号验证本人身份，未建立实时连接时补查也必须通过同一检查。 */
  private async identity(profile: string, signal: AbortSignal) {
    dwsProfile.parse(profile);
    const result = self.safeParse(
      await this.read(
        ["contact", "user", "get-self", "--profile", profile],
        signal,
      ),
    );
    if (!result.success) throw new Problem("无法确认本机 DWS 身份");
    const account = result.data.result[0].orgEmployeeModel;
    if (account.corpId + ":" + account.userId !== profile)
      throw new Problem("DWS 账号与绑定不符");
    return account.openDingTalkId;
  }
  /** 手动历史补查独立重验当前登录。沿用已选择的范围，不沿用可能过期的实时连接身份。 */
  async history(profile:string,options:DwsOptions,start:number,end:number,signal:AbortSignal){
    const selfId=await this.identity(profile,signal);
    return historyWindow(this.read,profile,selfId,options,start,end,signal);
  }
  /** 仅在账号身份已核实后读取未读，优先复用本次监听确认的本人标识。 */
  async unread(
    profile: string,
    options: DwsOptions,
    signal: AbortSignal,
    previous: Map<string, string>,
    verified?: string,
  ) {
    dwsProfile.parse(profile);
    const selfId = verified ?? (await this.identity(profile, signal));
    const result = await recoverUnread(
      this.read,
      profile,
      options,
      signal,
      previous,
    );
    return {
      ...result,
      messages: result.messages.filter((m) => m.senderId !== selfId),
    };
  }
  /** 只取最近一页会话的状态元数据，返回整段已读的会话及其最新消息创建时间。 */
  async readThrough(profile: string, signal: AbortSignal) {
    dwsProfile.parse(profile);
    const raw = await this.read(
      [
        "chat",
        "list-all-conversations",
        "--limit",
        "100",
        "--profile",
        profile,
        "--jq",
        "{success, result:{conversations:[.result.conversations[]|{openConversationId,unreadPoint,lastMsgCreateAt}]}}",
      ],
      signal,
    );
    const page = conversations.safeParse(raw);
    if (!page.success) throw new Problem("无法确认钉钉会话已读状态");
    const seen = new Set<string>();
    const through = new Map<string, number>();
    for (const row of page.data.result.conversations) {
      const id = row.openConversationId;
      if (seen.has(id)) throw new Problem("钉钉会话状态重复");
      seen.add(id);
      const time = Date.parse(row.lastMsgCreateAt);
      if (row.unreadPoint === 0 && Number.isFinite(time)) through.set(id, time);
    }
    return through;
  }
  /** 只消费指定账号的个人事件，先核对组织、用户及本人开放标识，退出时仅关闭自己的管道。 */
  async listen(
    profile: string,
    options: DwsOptions,
    signal: AbortSignal,
    ready: (selfId: string) => void,
    receive: (line: string, selfId: string) => void,
  ) {
    const prior = this.listeners.get(profile);
    const running = (async () => {
      if (prior) await prior.catch(() => {});
      if (!signal.aborted)
        await this.open(profile, options, signal, ready, receive);
    })();
    this.listeners.set(profile, running);
    try {
      await running;
    } finally {
      if (this.listeners.get(profile) === running)
        this.listeners.delete(profile);
    }
  }
  /** 核对身份后检查已有个人订阅。每个复用 ID 需要独立的消费命令。 */
  private async open(
    profile: string,
    options: DwsOptions,
    signal: AbortSignal,
    ready: (selfId: string) => void,
    receive: (line: string, selfId: string) => void,
  ) {
    dwsProfile.parse(profile);
    const keys = [
      ...(options.direct ? [directEvent] : []),
      ...(options.mention ? [mentionEvent] : []),
    ];
    if (!keys.length || signal.aborted) return;
    const selfId = await this.identity(profile, signal);
    if (signal.aborted) return;
    const file = executables.find((path) => existsSync(path));
    if (!file) throw new Problem("未找到本机 DWS");
    const args = subscriptionArgs(
      keys,
      await this.read(["event", "status", "--profile", profile]),
    );
    if (signal.aborted) return;
    const group = new AbortController();
    const combined = AbortSignal.any([group.signal, signal]);
    let waiting = args.length;
    const consumers = args.map((params) =>
      this.consume(
        file,
        profile,
        params,
        combined,
        () => {
          if (--waiting === 0 && !combined.aborted) ready(selfId);
        },
        (line) => {
          if (!combined.aborted) receive(line, selfId);
        },
      ),
    );
    // 任一消费者异常退出都不能继续把该账号显示为全部正常。
    try {
      await Promise.race(consumers);
    } finally {
      group.abort();
      await Promise.allSettled(consumers);
    }
  }
  /** 保持 stdin 打开，以 CLI 的就绪标识作为可监听的依据。 */
  private async consume(
    file: string,
    profile: string,
    params: string[],
    signal: AbortSignal,
    ready: () => void,
    receive: (line: string) => void,
  ) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        file,
        [
          "event",
          "consume",
          ...params,
          "--profile",
          profile,
          "--flatten",
          "--ttl",
          "0",
          "-f",
          "ndjson",
        ],
        { windowsHide: true },
      );
      // stdout 与 stderr 是独立管道，就绪前保留背压，避免提前处理无效事件。
      child.stdout.pause();
      let online = false;
      /** 关闭 stdin 让 CLI 释放专属订阅，并请求正常终止。 */
      function stop() {
        child.stdin.end();
        child.kill("SIGTERM");
      }
      const timeout = setTimeout(stop, 30000);
      signal.addEventListener("abort", stop, { once: true });
      child.stdin.on("error", () => {});
      child.stderr.on(
        "data",
        lineReader((line) => {
          if (!online && /^\[event\] ready\b/.test(line)) {
            clearTimeout(timeout);
            online = true;
            ready();
            child.stdout.resume();
          }
        }),
      );
      child.stdout.on("data", lineReader(receive));
      child.once("error", () => reject(new Problem("无法启动 DWS 监听")));
      child.once("close", () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", stop);
        resolve();
      });
    });
  }
  /** 按组织和账号组合列出选择项，不传出完整 profile 或客户端配置。 */
  async accounts(): Promise<DwsAccount[]> {
    const result = profiles.safeParse(await this.read(["profile", "list"]));
    if (!result.success)
      throw new Problem("DWS 账号列表不可用，请检查本机登录状态");
    return result.data.profiles.map((p) => {
      const key = dwsProfile.safeParse(p.corpId + ":" + p.userId);
      if (!key.success) throw new Problem("DWS 账号标识无效");
      return { profile: key.data, org: p.corpName, user: p.userName };
    });
  }
  /** 绑定只读快照，主动检查交由 DWS 为指定账号续期，始终不切换默认组织。 */
  async inspect(profile: string, mode: "readonly" | "renew") {
    if (!dwsProfile.safeParse(profile).success)
      throw new Problem("DWS 账号标识无效");
    const data = await this.read([
      "auth",
      "status",
      ...(mode === "readonly" ? ["--readonly"] : []),
      "--profile",
      profile,
    ]);
    // DWS 无登录态时可能省略账号资料与截止时间，只接受明确的未认证结果。
    const signedOut = z
      .object({
        success: z.literal(true),
        authenticated: z.literal(false),
        corp_id: identity.optional(),
        user_id: identity.optional(),
      })
      .safeParse(data);
    if (mode === "renew" && signedOut.success) {
      const { corp_id, user_id } = signedOut.data;
      const [org, user] = profile.split(":");
      if ((corp_id && corp_id !== org) || (user_id && user_id !== user))
        throw new Problem("DWS 返回的组织或账号与所选身份不符");
      return null;
    }
    const result = status.safeParse(data);
    if (!result.success)
      throw new Problem("无法确认本机 DWS 身份，请检查登录状态");
    const a = result.data;
    if (a.corp_id + ":" + a.user_id !== profile)
      throw new Problem("DWS 返回的组织或账号与所选身份不符");
    const expires = Date.parse(a.expires_at);
    const refreshUntil = a.refresh_expires_at
      ? Date.parse(a.refresh_expires_at)
      : 0;
    if (
      !Number.isFinite(expires) ||
      !Number.isFinite(refreshUntil) ||
      (a.refresh_token_valid && !refreshUntil)
    )
      throw new Problem("无法确认 DWS 令牌的有效期");
    return {
      profile,
      org: a.corp_name,
      user: a.user_name,
      expires,
      refreshUntil,
      authenticated: a.authenticated,
      refreshable: a.refresh_token_valid,
    };
  }
}
