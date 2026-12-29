import { createHash } from "node:crypto";
import { z } from "zod";
import {
  skillRef,
  developmentLink,
  launchOrigin,
  patchPath,
  Problem,
  redact,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import { combination } from "./isolation";
import { distinct, validateText } from "../patches/patch-files";

const count = z.int().positive(),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.uuid();
const quota = z.strictObject({
  cpu: count,
  memory: count,
  disk: count,
  processes: count,
  files: count,
  output: count,
  wall: count,
  instances: count,
});
export type Quota = z.infer<typeof quota>;
export const resources = Object.keys(quota.shape) as (keyof Quota)[];
const relative = patchPath.refine(
  (x) => !x.startsWith("-") && !/[\s;&|$`<>]/.test(x),
);
/** 与阶段 3 安装时的脚本摘要使用相同的逐字节口径。 */
export function contentHash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
const entry = z.strictObject({
  skill: skillRef.extend({ package: hash }).optional(),
  kind: z.enum(["test", "skill"]),
  name: z.enum(["node-test", "s4"]),
  version: count,
  script: relative,
  scriptHash: hash,
  args: z.array(relative).max(16),
  cwd: z.union([z.literal("."), relative]),
});
/** 可信调用方在审批和发令前分别提供当前版本；不接受程序名、宿主路径和任意环境变量。 */
const request = z.strictObject({
  link: developmentLink.optional(),
  root: id,
  task: id,
  attempt: id,
  action: id,
  generation: count,
  project: hash,
  baseline: hash,
  target: hash,
  origin: launchOrigin,
  foreground: z.literal(true),
  delegated: z.boolean(),
  entry,
  platform: combination,
  toolchain: hash,
  lock: relative,
  config: relative,
  offline: z.strictObject({
    bundle: hash,
    lock: hash,
    arch: z.enum(["arm64", "x64"]),
    toolchain: hash,
    complete: z.literal(true),
    install: z.literal(false),
  }),
  inputs: z
    .array(z.strictObject({ path: relative, text: z.string().max(131072) }))
    .min(1)
    .max(24),
  selection: z.array(relative).min(1).max(24),
  taskLimit: quota,
  parentLimit: quota,
  hostLimit: quota,
  report: z.literal("report.json"),
  deadline: count,
});
export type RunInput = z.infer<typeof request>;
/** 用户预览与一次性授权共用同一不可变摘要。敏感正文仅进入本次内存副本。 */
export function manifest(raw: RunInput, proof: string) {
  const r = request.safeParse(raw);
  if (!r.success) throw new Problem("缺少离线依赖或输入、路径、策略不合法");
  const m = r.data,
    e = m.entry;
  if (
    (["对话", "节点"].includes(m.origin) &&
      (!m.link?.node || m.link.attempt !== m.attempt)) ||
    m.origin === "自动化" ||
    (m.origin === "委派" && !m.delegated) ||
    e.kind !== m.platform.entry ||
    (e.kind === "skill") !== !!e.skill ||
    (e.skill &&
      (!e.script.startsWith("scripts/") || e.version !== e.skill.version)) ||
    (e.kind === "skill") !== (e.name === "s4") ||
    (m.origin === "S4" && e.kind !== "skill")
  )
    throw new Problem("入口、类别或委派范围未获准");
  distinct(m.inputs.map((i) => i.path));
  distinct(m.selection);
  const files = m.inputs.map((f) => {
    validateText(f.text);
    return {
      path: f.path,
      hash: contentHash(f.text),
      bytes: Buffer.byteLength(f.text),
    };
  });
  if (m.inputs.some((f) => f.path === m.report))
    throw new Problem("输入与受控报告重名");
  const byPath = new Map(files.map((f) => [f.path, f]));
  if (
    m.selection.some((p) => !byPath.has(p)) ||
    !byPath.has(m.config) ||
    byPath.get(e.script)?.hash !== e.scriptHash ||
    e.args.some((x) => !byPath.has(x)) ||
    (e.cwd !== "." &&
      (!e.script.startsWith(e.cwd + "/") ||
        e.script.slice(e.cwd.length + 1).startsWith("-") ||
        e.args.length > 0))
  )
    throw new Problem("选择、脚本或测试配置缺失或版本不符");
  if (
    !/\.(?:c|m)?js$/.test(e.script) ||
    byPath.get(m.lock)?.hash !== m.offline.lock ||
    m.offline.arch !== m.platform.guest ||
    m.offline.toolchain !== m.toolchain
  )
    throw new Problem("锁文件、依赖、入口或工具链不匹配");
  const effective = { ...m.taskLimit };
  for (const k of resources)
    effective[k] = Math.min(effective[k], m.parentLimit[k], m.hostLimit[k]);
  if (
    files.reduce((n, x) => n + x.bytes, 0) > effective.disk ||
    files.length > effective.files
  )
    throw new Problem("冻结输入超出资源限制");
  const { inputs, ...settings } = m;
  // 只允许受管 Node 入口。来宾以独立参数数组调用，宿主没有执行分支。
  const spec = {
    ...settings,
    proof,
    files,
    effective,
    network: false,
    shares: false,
    credentials: false,
    owner: "本人",
    environment: {},
    argv: [
      ...(e.kind === "test" ? ["--test"] : []),
      e.cwd === "." ? e.script : e.script.slice(e.cwd.length + 1),
      ...e.args,
    ],
  };
  return { spec, digest: fingerprint(spec), inputs };
}
export type Manifest = ReturnType<typeof manifest>;
export type Lease = {
  instance: string;
  owner: string;
  action: string;
  digest: string;
  deadline: number;
};
const frame = { instance: id, action: id, digest: hash };
const ready = z.strictObject({
  ...frame,
  seq: z.literal(1),
  type: z.literal("ready"),
  offline: z.literal(true),
  privateDisk: z.literal(true),
  isolatedControl: z.literal(true),
  network: z.literal(false),
  shares: z.literal(false),
  limits: quota,
  toolchain: hash,
  image: hash,
  inputs: hash,
  bundle: hash,
});
/** 由受控通道核对实例、方向、顺序和准备结果，额外字段亦拒绝。 */
export function checkReady(packet: unknown, lease: Lease, p: Manifest) {
  const v = ready.safeParse(packet),
    m = p.spec;
  if (
    !v.success ||
    v.data.instance !== lease.instance ||
    v.data.action !== lease.action ||
    v.data.digest !== lease.digest ||
    v.data.image !== m.platform.image ||
    v.data.bundle !== m.offline.bundle ||
    v.data.inputs !== fingerprint(m.files) ||
    v.data.toolchain !== m.toolchain ||
    fingerprint(v.data.limits) !== fingerprint(m.effective)
  )
    throw new Problem("来宾或配额未核实，未发工作令");
}
const report = z.strictObject({
  passed: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  complete: z.literal(true),
});
const receipt = z.strictObject({
  ...frame,
  seq: z.literal(2),
  type: z.literal("receipt"),
  exit: z.int(),
  elapsed: z.int().nonnegative(),
  usage: quota,
  log: z.string().max(65536),
  originalBytes: z.int().nonnegative(),
  artifact: z.strictObject({
    path: z.literal("report.json"),
    media: z.literal("application/json"),
    data: z.string().max(65536),
    hash,
  }),
});
export type Receipt = {
  outcome: "通过" | "测试失败" | "待核实" | "超限";
  detail: string;
  summary?: {
    passed: number;
    failed: number;
    exit: number;
    bytes: number;
    truncated: boolean;
    hash: string;
  };
};
/** 记录报告统计和摘要，不存放日志、主动内容或报告原文。 */
export function checkReceipt(
  packet: unknown,
  lease: Lease,
  p: Manifest,
): Receipt {
  const parsed = receipt.safeParse(packet);
  if (!parsed.success) throw new Problem("无完整结构化回执");
  const r = parsed.data,
    m = p.spec;
  if (
    r.instance !== lease.instance ||
    r.action !== lease.action ||
    r.digest !== lease.digest ||
    fingerprint(r.artifact.data) !== r.artifact.hash
  )
    throw new Problem("回执来源或摘要不一致");
  for (const k of resources)
    if (r.usage[k] > m.effective[k]) return { outcome: "超限", detail: k };
  const bytes = Buffer.byteLength(r.log);
  if (
    bytes + Buffer.byteLength(r.artifact.data) > m.effective.output ||
    r.originalBytes < bytes
  )
    return { outcome: "超限", detail: "output" };
  if (r.elapsed > m.effective.wall) return { outcome: "超限", detail: "wall" };
  // 受控代理只生成规范 JSON，拒绝重复字段、嵌套载荷或脚本自报的成功文本。
  const parsedReport = report.parse(JSON.parse(r.artifact.data));
  if (JSON.stringify(parsedReport) !== r.artifact.data)
    throw new Problem("报告不是受控格式");
  const { passed, failed } = parsedReport;
  const summary = {
    passed,
    failed,
    exit: r.exit,
    hash: r.artifact.hash,
    bytes: r.originalBytes,
    truncated: r.originalBytes > bytes,
  };
  if ((!passed && !failed) || summary.truncated)
    return { outcome: "待核实", detail: "零用例或输出不完整", summary };
  return {
    outcome: r.exit === 0 && !failed ? "通过" : "测试失败",
    detail: "Linux " + m.platform.guest,
    summary,
  };
}
/** 仅允许另行预览统计。一次拒绝、批准、绑定变化或目标变化都会消费该票据。 */
export class ReportShare {
  private tickets = new Map<
    string,
    { receiver: string; value: string; version: string }
  >();
  /** 原始来宾输出没有外发入口。 */
  preview(ticket: string, receiver: string, version: string, result: Receipt) {
    if (
      !result.summary ||
      result.summary.truncated ||
      !receiver.trim() ||
      redact(receiver) !== receiver ||
      this.tickets.has(ticket)
    )
      throw new Problem("缺少可回传报告或接收方");
    const value = JSON.stringify(result.summary);
    this.tickets.set(ticket, { receiver, value, version });
    return { receiver, value };
  }
  /** 发送适配器仅收到本人已批准的精确投影。 */
  decide(
    ticket: string,
    receiver: string,
    version: string,
    approve: boolean,
    send: (value: string) => void,
  ) {
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!t || t.version !== version || t.receiver !== receiver)
      throw new Problem("回传许可已失效");
    if (approve) send(t.value);
  }
}
