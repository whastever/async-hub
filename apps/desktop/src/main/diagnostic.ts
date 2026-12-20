import { randomUUID } from "node:crypto";
import {
  assetSize,
  diagnosis,
  Problem,
  type DiagnosticFacts,
  type Symptom,
} from "../../../../packages/protocol/src";

type Local = {
  version: string;
  packaged: boolean;
  system: string;
  runtime: string;
  permission: string;
  encrypted: boolean;
  boot: boolean;
  services: number;
};
/** 所有导出字段逐个列出。不展开环境对象、业务记录、来源地址、路径或错误原文。 */
export function formatDiagnostic(f: DiagnosticFacts, local: Local) {
  const s = f.services;
  return [
    "Orbit · 本机诊断报告",
    "采集时间　" + new Date(f.time).toISOString(),
    "应用版本　" +
      local.version +
      (local.packaged ? " · 安装包" : " · 开发环境"),
    "系统　" + local.system + " · Electron " + local.runtime,
    "引擎　已应答 · 调度" +
      (f.pause ? "已暂停" : "已开启") +
      " · 检查中 " +
      f.running +
      " · 排队 " +
      f.queued,
    "数据库　v" +
      f.database +
      " · 页面占用 " +
      assetSize(f.bytes) +
      " · 快速检查" +
      (f.quick ? "通过" : "异常"),
    "本机凭据保护　" +
      (local.encrypted ? "可用" : "不可用") +
      " · 登录自启" +
      (local.boot ? "已开启" : "未开启"),
    "已配置　GitLab " +
      s.git +
      " · 禅道 " +
      s.zen +
      " · Jenkins " +
      s.jenkins +
      " · DWS " +
      s.dws +
      " · Telegram " +
      s.bot +
      " · 模型供应商 " +
      s.models,
    "监控　未归档 " +
      f.tasks +
      " · 启用 " +
      f.enabled +
      " · 未绑定 " +
      f.unbound,
    "任务当前异常分类（按已记录的错误，不主动访问服务）",
    ...(Object.keys(diagnosis) as Symptom[]).map(
      (x) => "  " + x + "　" + (f.failures[x] ?? 0),
    ),
    "通知　系统" +
      local.permission +
      " · 应用" +
      (f.alerts ? "已开启" : "已关闭"),
    "监控通知累计　等待 " +
      f.notices.pending +
      " · 失败 " +
      f.notices.failed +
      " · 结果未知 " +
      f.notices.unknown,
    "工作中　构建 " +
      f.jobs +
      " · 编排 " +
      f.flows +
      " · 对话生成 " +
      f.generating +
      " · 本机服务 " +
      local.services,
    "需要本人核实的构建　" + f.unconfirmed,
  ].join("\n");
}

/** 只导出本人预览过的那个快照。页面仅回传一次性编号，无法提交任意文件正文。 */
export class DiagnosticPreview {
  private saved?: { ticket: string; report: string; expires: number };
  /** 同一窗口的新预览取代旧版本。 */
  create(f: DiagnosticFacts, local: Local, now: number) {
    const report = formatDiagnostic(f, local),
      ticket = randomUUID();
    this.saved = { report, ticket, expires: now + 600000 };
    return { ticket, report };
  }
  /** 过期后要求重新预览，防止发送已经变化的状态。 */
  read(ticket: string, now: number) {
    if (
      !this.saved ||
      this.saved.ticket !== ticket ||
      now >= this.saved.expires
    )
      throw new Problem("诊断预览已失效，请刷新");
    return this.saved.report;
  }
  /** 只在保存成功后消耗票据。 */
  clear(ticket: string) {
    if (this.saved?.ticket === ticket) this.saved = undefined;
  }
}
