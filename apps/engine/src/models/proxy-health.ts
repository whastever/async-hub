import { ProxyAgent } from "undici";
import {
  Problem,
  proxyTargets,
  proxyConsent,
  type ProxyProbe,
  type ProxyReading,
} from "@orbit/protocol";
import type { Store } from "../store";

/** 探测使用与普通模型相同的 HTTP 转发和 HTTPS 隧道策略，单独建池避免复用业务连接。 */
export function proxyDispatcher(address: string) {
  return new ProxyAgent({ uri: address, proxyTunnel: false });
}

/** 只说明本次匿名目录请求的结果，收到登录挑战不代表业务请求已经可用。 */
function classify(code: number): ProxyReading["state"] {
  if (code === 407) return "代理需要认证";
  if (code === 401) return "目标需要认证";
  if (code === 405 || code === 501) return "接口不支持 HEAD";
  if (code === 429) return "请求受限";
  if (code >= 500) return "服务异常";
  if (code >= 400) return "目标拒绝";
  if (code >= 300) return "跳转已拦截";
  return "收到响应";
}

/** 不向页面透出原始错误、代理响应、DNS 解析结果或 TLS 证书。 */
function failure(error: unknown): ProxyReading["state"] {
  let current = error;
  for (let i = 0; i < 4 && current instanceof Error; i++) {
    const code = String((current as NodeJS.ErrnoException).code ?? "");
    if (/TIMEOUT|ETIMEDOUT/.test(code) || current.name === "TimeoutError")
      return "超时";
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return "证书校验失败";
    if (/\b407\b/.test(current.message)) return "代理需要认证";
    current = current.cause;
  }
  return "连接失败";
}

/** 每个明确选择的出口发起一次无凭据 HEAD，禁止下载正文、跟随跳转、携带模型请求或失败后改走直连。 */
export async function measureProxy(
  address: string,
  endpoint: string,
  stop: AbortSignal,
  timeoutMs = 10000,
): Promise<ProxyReading> {
  const dispatcher = proxyDispatcher(address);
  const started = performance.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([stop, timeout]);
  let state: ProxyReading["state"], code: number | undefined;
  try {
    signal.throwIfAborted();
    const options = {
      method: "HEAD",
      cache: "no-store",
      redirect: "manual",
      credentials: "omit",
      signal,
      dispatcher,
    } as const;
    const response = await fetch(endpoint, options);
    code = response.status;
    state = classify(code);
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    state = timeout.aborted ? "超时" : failure(error);
  } finally {
    await dispatcher.destroy().catch(() => {});
  }
  if (stop.aborted) throw new Problem("检测已取消或模型设置已变化，请重新选择");
  return {
    address,
    at: Date.now(),
    ms: Math.max(0, Math.round(performance.now() - started)),
    code,
    state,
  };
}

/** 同一窗口一次只允许一组检测，退出、删除供应商或修改出口都会撤销，结果不入库。 */
export class ProxyHealth {
  private active?: {
    id: string;
    provider: string;
    controller: AbortController;
  };

  /** 持有本机配置读取入口和实际生效地址，不持有模型凭据。 */
  constructor(
    private db: Store,
    private current: () => string,
  ) {}

  /** 单次取消只对原编号有效，设置变更只清理受影响的检测。 */
  cancel(id?: string, provider?: string) {
    const job = this.active;
    if (
      !job ||
      (id && job.id !== id) ||
      (provider && job.provider !== provider)
    )
      return;
    job.controller.abort();
    this.active = undefined;
  }

  /** 请求前和结果交付前都检查目标，防止在确认框或网络等待期间更换接收方。 */
  private destination(probe: ProxyProbe, proof?: string) {
    const target = proxyTargets(this.db.chatProviders()).find(
      (t) => t.providerId === probe.providerId && t.model === probe.model,
    );
    if (
      !target ||
      probe.current !== this.current() ||
      proof !== proxyConsent(probe, target, this.current())
    )
      throw new Problem("请重新选择已启用代理的模型并确认本次检测目标");
    return target.endpoint;
  }

  /** 两个出口相互独立，任何结果均不能写入有效代理或重试旧请求。 */
  async run(probe: ProxyProbe, proof?: string) {
    if (this.active) throw new Problem("已有检测正在进行，请完成或取消后再试");
    const endpoint = this.destination(probe, proof);
    const job = {
      id: probe.id,
      provider: probe.providerId,
      controller: new AbortController(),
    };
    this.active = job;
    try {
      const rows = await Promise.all(
        probe.addresses.map((address) =>
          measureProxy(address, endpoint, job.controller.signal),
        ),
      );
      if (this.active !== job) throw new Problem("检测已取消");
      this.destination(probe, proof);
      return rows;
    } finally {
      job.controller.abort();
      if (this.active === job) this.active = undefined;
    }
  }
}
