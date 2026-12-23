import { randomUUID } from "node:crypto";
import { release } from "node:os";
import { z } from "zod";
import {
  Problem,
  type DevelopmentRequest,
  type SkillCard,
  type LabStatus,
} from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";

/** 只读登记固定版本和脚本摘要，绝不从技能说明中解析命令。 */
export function scriptBindings(card: SkillCard) {
  if (card.disabled || card.level !== 4) return [];
  return card.files
    .filter((f) => /^scripts\/.+\.(?:c|m)?js$/.test(f.name))
    .map((f) => ({
      skill: { id: card.id, version: card.version, package: card.hash },
      script: f.name,
      scriptHash: f.hash,
    }));
}
const revision = z.string().trim().min(1).max(120);
export const combination = z.strictObject({
  os: z.enum(["darwin", "win32"]),
  build: revision,
  arch: z.enum(["arm64", "x64"]),
  backend: z.enum(["Virtualization", "Hyper-V"]),
  installer: revision,
  helper: revision,
  image: z.string().regex(/^[a-f0-9]{64}$/),
  guest: z.enum(["arm64", "x64"]),
  policy: revision,
  entry: z.enum(["test", "skill"]),
});
export type Combination = z.infer<typeof combination>;
export type PlatformProof = {
  target: Combination;
  trial: string;
  expires: number;
  checks: Record<string, string>;
  features: string[];
};
const shared = [
  "A34",
  "A42",
  "A43",
  "A44",
  "A47",
  "A48",
  "A49",
  "A50",
  "A51",
  "A52",
  "A53",
  "A54",
];
/** 两个平台分别核对安装和资源回收条件。探测结果不授予执行资格。 */
export function prerequisites(target: Combination, features: string[]) {
  const mac = target.os === "darwin";
  const needs = mac
    ? ["VZ", "虚拟化权限", "辅助程序签名", "虚拟套接字", "同架构镜像"]
    : [
        "系统版本",
        "Hyper-V",
        "服务权限",
        "受管组件",
        "Hyper-V 套接字",
        "来宾内核",
      ];
  const issues = [
    ...needs,
    "安装包",
    "冷启动",
    "升级",
    "销毁",
    "独立监督",
  ].filter((f) => !features.includes(f));
  if (
    target.backend !== (mac ? "Virtualization" : "Hyper-V") ||
    target.arch !== target.guest
  )
    issues.push("后端或架构不匹配");
  return issues;
}
/** 平台登记只存在本次进程。正式桌面没有证据写入接口，验收替身使用独立实例。 */
export class PlatformGate {
  private proofs = new Map<string, PlatformProof>();
  private enabled = new Set<string>();
  private listeners = new Set<() => void>();
  // 新进程不可继承旧进程的启用代次，即使恢复的是同一批证据。
  private epoch = randomUUID();
  private generation = 0;
  /** 检查完整组合与分平台凭证，拒绝拿另一平台安装记录补位。 */
  register(raw: PlatformProof, now: number) {
    const p = structuredClone(raw),
      target = combination.parse(p.target);
    const required = [...shared, target.os === "darwin" ? "A45" : "A46"];
    if (
      !p.trial.trim() ||
      !Number.isSafeInteger(p.expires) ||
      p.expires <= now ||
      prerequisites(target, p.features).length ||
      required.some((c) => !p.checks[c]?.trim())
    )
      throw new Problem("平台条件或安装包实测证据不全");
    this.revoke();
    this.proofs.set(fingerprint(target), p);
  }
  /** 本人启用只对指定组合有效。 */
  enable(target: Combination, now: number) {
    const key = fingerprint(combination.parse(target));
    if ((this.proofs.get(key)?.expires ?? 0) <= now)
      throw new Problem("未登记有效平台证明");
    this.enabled.add(key);
  }
  /** 关闭、恢复或组合变化后，已生成的工作令失效。 */
  revoke() {
    this.generation++;
    this.enabled.clear();
    this.proofs.clear();
    for (const notify of this.listeners) notify();
  }
  /** 发生撤权时停止在途实例。 */
  watch(cancel: () => void) {
    this.listeners.add(cancel);
    return () => this.listeners.delete(cancel);
  }
  /** 返回与许可绑定的当前登记代次，调用方在发令前重新获取。 */
  stamp(target: Combination, now: number) {
    const key = fingerprint(combination.parse(target));
    const p = this.proofs.get(key);
    if (!p || p.expires <= now || !this.enabled.has(key))
      throw new Problem("运行环境未准入、未启用或已过期");
    return fingerprint([this.epoch, this.generation, key, p.trial, p.expires]);
  }
  /** 正式入口只做当前平台预检。没有已批准的辅助程序、镜像和安装包证据，禁止进入替身通道。 */
  desktop(
    m: Extract<
      DevelopmentRequest,
      { op: "labCheck" | "labRequest" | "labRevoke" }
    >,
    card?: SkillCard,
  ): LabStatus {
    if (m.op === "labRevoke") this.revoke();
    const mac = process.platform === "darwin",
      win = process.platform === "win32";
    const reasons = mac
      ? [
          "未登记已签名的虚拟化辅助程序和同架构镜像",
          "缺少 R2、R4、R5 及 A45 安装包证据",
        ]
      : win
        ? [
            "未核实 Hyper-V、服务权限和来宾通道",
            "缺少 R3、R4、R5 及 A46 安装包证据",
          ]
        : ["当前宿主不在验证范围"];
    if (m.op === "labRequest")
      reasons.unshift(
        m.origin +
          " · " +
          (m.entry.kind === "skill" ? "S4 脚本" : "注册测试") +
          "未派发",
      );
    if (
      m.op === "labRequest" &&
      m.entry.kind === "skill" &&
      (!card || !scriptBindings(card).length)
    )
      reasons.push("无有效 S4 脚本登记");
    return {
      host: [process.platform, release(), process.arch].join(" "),
      backend: mac ? "Virtualization" : win ? "Hyper-V" : "无",
      enabled: false,
      reasons,
      trials: [],
    };
  }
}
