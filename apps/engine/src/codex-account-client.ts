import { z } from "zod";
import { Problem } from "../../../packages/protocol/src";
import { version } from "../../../package.json";
import { accountConnection, codexIdentity } from "./codex";

// 只提取显示信息和核对身份所需字段，禁止保存整个账户响应。
const profile = z.object({
  account: z
    .object({
      type: z.literal("chatgpt"),
      email: z.string().nullish(),
      planType: z.string().regex(/^[a-z0-9_]{1,64}$/i),
    })
    .nullable(),
  userId: z.string().trim().min(1).nullish(),
  workspaceRouting: z
    .object({ chatgptAccountId: z.string().trim().min(1) })
    .nullish(),
});
const challenge = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("chatgpt"),
    authUrl: z.string(),
    loginId: z.string().min(1),
  }),
  z.object({
    type: z.literal("chatgptDeviceCode"),
    verificationUrl: z.string(),
    userCode: z.string().regex(/^[A-Za-z0-9-]{4,32}$/),
    loginId: z.string().min(1),
  }),
]);
const unavailable = "无法检查 Codex 账号，请检查登录、网络及客户端版本";

/** 仅允许官方授权页和回环回调，浏览器参数不能指向外部重定向地址。 */
export function authorizationPage(raw: string, device: boolean) {
  const url = URL.parse(raw);
  if (
    url?.origin !== "https://auth.openai.com" ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Problem("Codex 授权地址无效");
  if (device) {
    if (url.pathname !== "/codex/device" || url.search)
      throw new Problem("设备登录地址无效");
  } else {
    const targets = url.searchParams.getAll("redirect_uri");
    const callback = targets.length === 1 ? URL.parse(targets[0]) : null;
    if (
      url.pathname !== "/oauth/authorize" ||
      callback?.protocol !== "http:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname) ||
      !callback.port ||
      callback.username ||
      callback.password ||
      callback.pathname !== "/auth/callback" ||
      callback.search ||
      callback.hash
    )
      throw new Problem("Codex 登录回调地址无效");
  }
  return url.href;
}

/** 单次维护独占一个 App Server。默认本机只读，受管目录才可发起授权和退出。 */
export class AccountClient {
  private readonly connection: ReturnType<typeof accountConnection>;
  private readonly exited: Promise<void>;
  private loginId?: string;
  private readonly completed = new Map<string, boolean>();
  private ended = false;
  // 与现有目录读取共用 15 秒响应预算，人工授权等待单独计时。
  private timer?: NodeJS.Timeout;

  /** 只接收引擎内部定位的目录。 */
  constructor(private root?: string) {
    this.connection = accountConnection(root);
    this.exited = new Promise((resolve) =>
      this.connection.child.once("close", () => resolve()),
    );
    this.deadline(15000);
  }
  /** 避免失联的登录回调长期占用本机监听端口。 */
  private deadline(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(true), ms);
    this.timer.unref();
  }
  /** 中断只作用于本次进程，取消通知尽量在关闭输入管道前送达。 */
  close(cancel = false) {
    if (this.ended) return this.exited;
    this.ended = true;
    clearTimeout(this.timer);
    if (cancel && this.loginId && this.connection.child.stdin.writable)
      this.send("account/login/cancel", { loginId: this.loginId });
    this.connection.close();
    // 回调取消后仍可能收到最后一条通知。继续消费直到管道结束，释放 stdout 的异步迭代器。
    void this.drain();
    return this.exited;
  }
  /** 丢弃关闭期间的回执，不能把正常退出当作业务失败。 */
  private async drain() {
    try {
      while (!(await this.connection.stream.next()).done) {
        /* 仅排空 */
      }
    } catch {
      /* 连接已终止 */
    }
  }
  /** 依次分配 RPC 编号。 */
  private send(method: string, params: object) {
    const id = ++this.connection.sequence;
    this.connection.child.stdin.write(
      JSON.stringify({ method, params, id }) + "\n",
    );
    return id;
  }
  /** 兼容浏览器快速授权先于 start 回执的情况，忽略其他登录的完成事件。 */
  private async next() {
    const event = await this.connection.stream.next();
    if (
      event.done ||
      this.ended ||
      (event.value.method && event.value.id != null)
    )
      throw new Problem(unavailable);
    const { method, params } = event.value;
    if (
      method === "account/login/completed" &&
      typeof params?.loginId === "string"
    )
      this.completed.set(params.loginId, params.success === true);
    return event.value;
  }
  /** 不向界面传播协议错误和原始响应。 */
  private async rpc(method: string, params: object = {}) {
    if (this.ended) throw new Problem(unavailable);
    this.deadline(15000);
    const id = this.send(method, params);
    for (;;) {
      const event = await this.next();
      if (event.id !== id) continue;
      if (event.error || !event.result)
        throw new Problem(
          method === "account/login/start"
            ? "无法发起登录，请检查 Codex 版本或尝试其他登录方式"
            : unavailable,
        );
      return event.result;
    }
  }
  /** 认证前也必须能完成握手，不能走聊天所需的已登录校验。 */
  async initialize() {
    await this.connection.spawned;
    await this.rpc("initialize", {
      clientInfo: { name: "async_hub", title: "Orbit", version },
      capabilities: { experimentalApi: true },
    });
    this.connection.child.stdin.write('{"method":"initialized"}\n');
  }
  /** 只查询当前身份。邮箱及套餐变更不参与稳定身份的比较。 */
  async read() {
    const parsed = profile.safeParse(
      await this.rpc("account/read", { refreshToken: false }),
    );
    if (!parsed.success)
      throw new Problem("请确认使用 ChatGPT 登录，并检查 Codex 版本");
    const { account } = parsed.data;
    if (!account) return;
    const match = /^([^@\s])[^@\s]*@([a-z0-9.-]{1,253})$/iu.exec(
      account.email ?? "",
    );
    return {
      identityKey: codexIdentity(parsed.data),
      displayEmail: match ? match[1] + "***@" + match[2] : "邮箱不可用",
      plan: account.planType,
    };
  }
  /** 授权链接仅交给桌面主进程，设备码只用于本次展示。 */
  async begin(device: boolean) {
    if (!this.root) throw new Problem("本机账号请在 Codex 中登录");
    const type = device ? "chatgptDeviceCode" : "chatgpt";
    const data = challenge.safeParse(
      await this.rpc(
        "account/login/start",
        device ? { type } : { type, useHostedLoginSuccessPage: false },
      ),
    );
    if (!data.success || data.data.type !== type)
      throw new Problem("Codex 登录方式不匹配");
    const result = data.data;
    this.loginId = result.loginId;
    clearTimeout(this.timer);
    return result.type === "chatgpt"
      ? { url: authorizationPage(result.authUrl, false) }
      : {
          url: authorizationPage(result.verificationUrl, true),
          code: result.userCode,
        };
  }
  /** 只认本次授权成功事件，完成后重新读取实际身份。 */
  async finish() {
    const id = this.loginId;
    if (!id) throw new Problem("登录尚未开始");
    while (!this.completed.has(id)) await this.next();
    this.loginId = undefined;
    if (!this.completed.get(id)) throw new Problem("授权未完成，请重新登录");
    const account = await this.read();
    if (!account) throw new Problem("未检测到 ChatGPT 登录");
    return account;
  }
  /** 受管账号退出后回读，避免将调用成功当作已清除登录。 */
  async logout() {
    if (!this.root) throw new Problem("不能从 Orbit 退出本机账号");
    await this.rpc("account/logout");
    if (await this.read()) throw new Problem("账号仍处于登录状态，请重新检查");
  }
}
