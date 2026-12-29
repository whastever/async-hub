import { z } from "zod";
export const diagnosticRequests = [
  z.strictObject({ op: z.literal("diagnosticFacts") }),
  z.strictObject({ op: z.literal("diagnosticPreview") }),
  z.strictObject({
    op: z.literal("diagnosticExport"),
    ticket: z.string().uuid(),
  }),
] as const;
export const diagnosis = {
  网络或证书: "检查内网、VPN 和服务根地址，再测试连接。",
  认证异常: "更新对应服务的认证，核对登录身份后重新测试。",
  权限不足: "核实项目、群组或产品的读取权限，再试查同一范围。",
  响应格式: "检查服务部署路径、接口版本和分页格式，旧基准会保留。",
  连接未绑定: "在认证管理中选择已验证的同类认证。",
  其他异常: "查看该任务的最近执行记录，再按原条件重试。",
};
export type Symptom = keyof typeof diagnosis;
/** 只返回固定类别，错误详情不进入导出。先识别含“核对权限”提示的响应格式错误。 */
export function symptom(error?: string): Symptom | undefined {
  if (!error) return;
  if (/网络|超时|证书|TLS|VPN|重定向/.test(error)) return "网络或证书";
  if (/响应格式|JSON|分页|返回格式|序号异常/.test(error)) return "响应格式";
  if (/认证失败|令牌|登录身份|401|无法解密|账号不一致/.test(error))
    return "认证异常";
  if (/权限|403/.test(error)) return "权限不足";
  if (/未绑定|绑定认证|重新绑定|未验证|请选择已验证/.test(error))
    return "连接未绑定";
  return "其他异常";
}
export type DiagnosticFacts = {
  time: number;
  database: number;
  bytes: number;
  quick: boolean;
  queued: number;
  running: number;
  pause: boolean;
  services: {
    git: number;
    zen: number;
    jenkins: number;
    dws: number;
    bot: number;
    models: number;
  };
  tasks: number;
  enabled: number;
  unbound: number;
  alerts: boolean;
  failures: Partial<Record<Symptom, number>>;
  notices: { pending: number; failed: number; unknown: number };
  jobs: number;
  unconfirmed: number;
  flows: number;
  generating: number;
};
export type DiagnosticReplies = {
  diagnosticFacts: DiagnosticFacts;
  diagnosticPreview: { ticket: string; report: string };
  diagnosticExport: boolean;
};
