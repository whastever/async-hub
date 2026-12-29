import { z } from "zod";
import { Problem } from "@orbit/protocol";
import type {
  NativeMcpCommand,
  NativeMcpResult,
} from "@orbit/protocol/extensions/server-settings";
import { withSettingsClient, type Client } from "../codex/codex";
import { directoryKey } from "../codex/codex-directory";
import type { CodexAccounts } from "../codex/codex-accounts";

/** 授权范围只涉及独立目录当前启用的 HTTPS 服务器，不发现或执行 STDIO 进程。 */
async function registered(c: Client) {
  const data = z
    .object({
      config: z.object({
        mcp_servers: z.record(z.string(), z.unknown()).nullish(),
      }),
    })
    .parse(await c.call("config/read", { includeLayers: false }));
  return Object.entries(data.config.mcp_servers ?? {}).flatMap(
    ([name, value]) => {
      const row = z
        .object({
          enabled: z.boolean().optional(),
          url: z.string(),
          command: z.nullish(z.string()),
        })
        .safeParse(value).data;
      if (
        !row ||
        row.command ||
        row.enabled === false ||
        name === "codex_apps" ||
        !/^[\p{L}\d_.-]{1,100}$/u.test(name)
      )
        return [];
      const url = URL.parse(row.url);
      if (
        !url ||
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hash
      )
        return [];
      return [
        {
          name,
          id: directoryKey(
            "native-login",
            c.account,
            name,
            JSON.stringify(value),
          ),
          origin: url.origin,
        },
      ];
    },
  );
}

type Login = Extract<NativeMcpCommand["action"], { kind: "login" }>;
export type LoginConsent = (detail: string, url?: string) => Promise<boolean>;
/** 登录地址只经过受信进程；完成通知和认证状态须对应同一服务器、本次登录。 */
export async function nativeLogin(
  c: Client,
  a: Login,
  consent: LoginConsent,
  check: () => void,
) {
  const servers = await registered(c),
    target = servers.find((s) => s.id === a.server);
  if (!target) throw new Problem("服务器或配置已变化，请重新读取");
  const detail = [
    target.name,
    target.origin,
    "客户端注册 · " + a.registration,
  ].join("\n");
  check();
  if (!(await consent(detail))) throw new Problem("已取消认证");
  check();
  if (!(await registered(c)).some((s) => s.id === a.server))
    throw new Problem("来源配置已变化，认证已停止");
  const response = z
    .object({
      authorizationUrl: z.string().max(16384),
      loginId: z.string().min(1),
    })
    .parse(
      await c.call("mcpServer/oauth/login", {
        name: target.name,
        clientRegistration: a.registration,
        timeoutSecs: 120,
      }),
    );
  check();
  const page = URL.parse(response.authorizationUrl);
  if (
    !page ||
    page.protocol !== "https:" ||
    page.username ||
    page.password ||
    !(await consent(detail, page.href))
  )
    throw new Problem("未打开登录页或已取消");
  for (;;) {
    const event = await c.next();
    check();
    if (
      event.method !== "mcpServer/oauthLogin/completed" ||
      event.params?.name !== target.name ||
      event.params?.loginId !== response.loginId
    )
      continue;
    if (event.params.success !== true)
      throw new Problem("未完成授权，请检查服务器和客户端注册方式");
    break;
  }
  if (!(await registered(c)).some((s) => s.id === a.server))
    throw new Problem("来源已变化，请重新核对");
  check();
  const result = z
    .object({
      data: z.array(
        z.object({
          name: z.string(),
          authStatus: z.string(),
          toolsError: z.string().nullish(),
        }),
      ),
    })
    .parse(
      await c.call("mcpServerStatus/list", {
        serverName: target.name,
        detail: "toolsAndAuthOnly",
      }),
    );
  check();
  const matches = result.data.filter((s) => s.name === target.name);
  if (
    matches.length !== 1 ||
    matches[0].authStatus !== "oAuth" ||
    matches[0].toolsError
  )
    throw new Problem("授权已返回，重连状态未确认，请重新检查");
  return { servers, connected: a.server };
}

/** 只允许在 Orbit 的独立登录目录办理认证，取消只能终止调用者已持有的尝试。 */
export class NativeMcp {
  private attempts = new Map<string, AbortController>();
  /** 复查目录、总开关与登录身份。错误不携带授权页、票据或原始回执。 */
  async handle(
    accounts: CodexAccounts,
    cmd: NativeMcpCommand,
    allowed: () => boolean,
    consent?: LoginConsent,
  ): Promise<NativeMcpResult> {
    const a = cmd.action;
    if (a.kind === "cancel") {
      this.attempts.get(a.attempt)?.abort();
      return { servers: [] };
    }
    if (!accounts.resolve(cmd.host).root)
      throw new Problem("仅支持已登录的独立目录");
    if (a.kind === "read")
      return withSettingsClient(accounts, cmd.host, async (c) => ({
        servers: await registered(c),
      }));
    if (!consent || this.attempts.size)
      throw new Problem("当前无法开始认证，请先结束其他尝试");
    const active = new AbortController();
    const signal = AbortSignal.any([
      active.signal,
      AbortSignal.timeout(150000),
    ]);
    this.attempts.set(a.attempt, active);
    try {
      const account = accounts.list().find((item) => item.id === cmd.host);
      if (!account) throw new Problem("未找到独立登录目录");
      return await withSettingsClient(
        accounts,
        cmd.host,
        (c) =>
          nativeLogin(
            c,
            a,
            (detail, url) =>
              consent("独立登录目录 · " + account.name + "\n" + detail, url),
            () => {
              if (signal.aborted || !allowed())
                throw new Problem("已取消或插件已停用");
            },
          ),
        false,
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw new Problem("认证已取消或超时");
      if (error instanceof Problem) throw error;
      throw new Problem("未能核对认证状态，请检查独立目录和 Codex 版本");
    } finally {
      this.attempts.delete(a.attempt);
    }
  }
}
