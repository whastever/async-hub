import { AsyncLocalStorage } from "node:async_hooks";
import { Agent, type Dispatcher } from "undici";
import { ProxyHealth, proxyDispatcher } from "./proxy-health";
import { modelProxyAddress, Problem } from "@orbit/protocol";
import type { Store } from "../store";

// 未配置时沿用启动环境，显式关闭时使用直连。每个并发任务独立选择线路。
type Route = { address: string; dispatcher: Dispatcher; users: number };
const network = new AsyncLocalStorage<Route | undefined>();

/** 代理地址属于本机，不随模型配置或换机包导出。 */
export class ModelNetwork {
  private proxy?: Route;
  private direct?: Route;
  private address: string;
  readonly health: ProxyHealth;
  // 已经开始的操作可能还在解密凭据或等上一段响应，等整个操作退出再释放旧池。
  private readonly retiring = new Set<Route>();

  /** 引擎启动时恢复已校验的代理地址。 */
  constructor(private db: Store) {
    this.health = new ProxyHealth(db, () => this.address);
    this.address = modelProxyAddress.parse(
      db.record("modelNetwork", "proxy") ?? "",
    );
  }

  /** 更新后新请求立即生效，旧连接仅在已有请求完成后关闭。 */
  configure(address?: string) {
    if (address !== undefined && address !== this.address) {
      const next = modelProxyAddress.parse(address);
      this.db.putRecord("modelNetwork", "proxy", next);
      this.health.cancel();
      this.address = next;
      if (this.proxy) {
        this.retiring.add(this.proxy);
        this.release(this.proxy);
        this.proxy = undefined;
      }
    }
    return this.address;
  }

  /** 仅模型适配器读取此上下文，不修改全局 fetch、系统代理或进程环境。 */
  async run<T>(enabled: boolean, work: () => Promise<T>): Promise<T> {
    let route: Route | undefined;
    if (!enabled) {
      route = this.direct ??= {
        address: "",
        dispatcher: new Agent(),
        users: 0,
      };
    } else if (this.address) {
      route = this.proxy ??= {
        address: this.address,
        dispatcher: proxyDispatcher(this.address),
        users: 0,
      };
    }
    if (!route) return network.run(undefined, work);
    route.users++;
    try {
      return await network.run(route, work);
    } finally {
      route.users--;
      this.release(route);
    }
  }

  /** 已切换的空闲池不再接收新操作，也不能打断仍在读流的连接。 */
  private release(route: Route) {
    if (!route.users && this.retiring.delete(route))
      void route.dispatcher.close().catch(() => {});
  }

  /** 引擎退出时回收本实例的模型连接池。 */
  close() {
    this.health.cancel();
    for (const route of this.retiring) void route.dispatcher.destroy();
    this.retiring.clear();
    void this.proxy?.dispatcher.destroy();
    void this.direct?.dispatcher.destroy();
  }
}

/** 仅对模型相关请求指定传输方式。失败不绕过代理重发。 */
export async function modelFetch(url: string, init: RequestInit) {
  const route = network.getStore();
  if (!route) return fetch(url, init);
  const options = { ...init, dispatcher: route.dispatcher };
  try {
    return await fetch(url, options);
  } catch (error) {
    if (init.signal?.aborted || !route.address) throw error;
    throw new Problem("模型连接失败，请检查模型代理和供应商地址");
  }
}

/** 常驻 Codex 连接不能在直连与不同代理之间复用。 */
export function modelNetworkKey() {
  return network.getStore()?.address;
}

/** 只调整 Orbit 启动的 Codex 子进程，保留独立账号的目录及认证边界。 */
export function codexNetworkEnv(base?: NodeJS.ProcessEnv) {
  const address = modelNetworkKey();
  if (address === undefined) return base;
  const env = { ...(base ?? process.env) };
  for (const key of Object.keys(env))
    if (/^(?:http|https|all|no|ws|wss)_proxy$/i.test(key)) delete env[key];
  if (address) {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      env[key] = env[key.toLowerCase()] = address;
    }
  } else {
    env.NO_PROXY = env.no_proxy = "*";
  }
  return env;
}
