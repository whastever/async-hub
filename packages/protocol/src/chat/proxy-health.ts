import { z } from "zod";
import {
  catalogPath,
  enabledModels,
  modelHost,
  modelId,
  modelProxyAddress,
  usesModelProxy,
  type ProviderInput,
} from "./chat";

// 一次只比较当前代理和一个候选。不能把空地址解释成默认线路或自动尝试直连。
const probe = z
  .strictObject({
    kind: z.literal("probe"),
    id: z.uuid(),
    providerId: z.uuid(),
    model: modelId,
    current: modelProxyAddress,
    addresses: z.array(modelProxyAddress.refine(Boolean)).min(1).max(2),
  })
  .refine(
    (m) =>
      new Set(m.addresses).size === m.addresses.length &&
      (m.addresses.length === 1 || m.addresses.includes(m.current)),
  );
export const proxyHealthRequest = z.strictObject({
  op: z.literal("modelProxyHealth"),
  action: z.discriminatedUnion("kind", [
    probe,
    z.strictObject({ kind: z.literal("cancel"), id: z.uuid() }),
  ]),
});
export type ProxyProbe = z.infer<typeof probe>;
export type ProxyTarget = {
  providerId: string;
  name: string;
  model: string;
  endpoint: string;
};
export type ProxyReading = {
  address: string;
  at: number;
  ms: number;
  code?: number;
  state:
    | "收到响应"
    | "目标需要认证"
    | "代理需要认证"
    | "目标拒绝"
    | "接口不支持 HEAD"
    | "跳转已拦截"
    | "请求受限"
    | "服务异常"
    | "连接失败"
    | "超时"
    | "证书校验失败";
};

/** 只列出已保存、启用代理的 HTTP 模型。Codex 自选出口不可从本机身份猜测，未使用单独的价格源。 */
export function proxyTargets(
  providers: (Pick<
    ProviderInput,
    | "enabled"
    | "host"
    | "protocol"
    | "name"
    | "modelOptions"
    | "models"
    | "catalogPath"
    | "useProxy"
  > & { id: string })[],
) {
  const choices: ProxyTarget[] = [];
  for (const p of providers) {
    if (!p.enabled || p.protocol === "codex" || p.useProxy === false) continue;
    const host = modelHost.safeParse(p.host);
    const suffix = catalogPath.safeParse(p.catalogPath ?? "/models");
    if (!host.success || !suffix.success || host.data !== p.host) continue;
    for (const model of enabledModels(p)) {
      if (!usesModelProxy(p, model)) continue;
      choices.push({
        providerId: p.id,
        name: p.name,
        model,
        endpoint: host.data + suffix.data,
      });
    }
  }
  return choices;
}

/** 主进程在原生确认后私下传递本次目标和出口，引擎根据最新设置重建并逐项核对。 */
export function proxyConsent(
  probe: ProxyProbe,
  target: ProxyTarget,
  current: string,
) {
  return JSON.stringify([
    probe.id,
    probe.addresses,
    current,
    target.providerId,
    target.name,
    target.model,
    target.endpoint,
  ]);
}
