import { isAbsolute } from "node:path";
import { z } from "zod";
import { redact, type NativeDecision } from "../../../packages/protocol/src";

type Kind = NativeDecision["kind"];
export type DirectPrompt = { detail: string; result: object; cancel: boolean };
const path = z.string().min(1).refine(isAbsolute);
// 只转交能完整说明的绝对路径和网络范围，不推断特殊根、通配或未来扩展字段。
const extra = z.strictObject({
  network: z.strictObject({ enabled: z.literal(true) }).nullish(),
  fileSystem: z
    .strictObject({
      read: z.array(path).nullish(),
      write: z.array(path).nullish(),
      entries: z
        .array(
          z.strictObject({
            access: z.enum(["read", "write"]),
            path: z.strictObject({ type: z.literal("path"), path }),
          }),
        )
        .nullish(),
      globScanMaxDepth: z.null().optional(),
    })
    .nullish(),
});

/** 在系统弹窗列出实际权限，不能使用模型提供的理由替代真实授权范围。 */
function describe(value: unknown) {
  const result = extra.safeParse(value);
  if (!result.success) return;
  const { network, fileSystem: f } = result.data;
  const reads = new Set(f?.read),
    writes = new Set(f?.write);
  for (const e of f?.entries ?? [])
    (e.access === "read" ? reads : writes).add(e.path.path);
  const lines = [
    ...(network ? ["允许网络访问"] : []),
    ...Array.from(reads, (p) => "读取 " + p),
    ...Array.from(writes, (p) => "写入 " + p),
  ];
  if (lines.length) return { permissions: result.data, lines };
}

/** 只把完整可审核的单次请求保存在引擎。页面不接触命令、文件内容或原始 RPC。 */
export function directPrompt(
  kind: Kind,
  p: Record<string, unknown>,
  files?: string[],
): DirectPrompt | undefined {
  if (p.environmentId != null && p.environmentId !== "local") return;
  const choices = p.availableDecisions;
  if (
    choices != null &&
    (!Array.isArray(choices) ||
      !choices.includes("accept") ||
      !(choices.includes("decline") || choices.includes("cancel")))
  )
    return;
  const cancel = Array.isArray(choices) && !choices.includes("decline");
  let result: object = { decision: "accept" };
  const lines: string[] = [];
  if (kind === "附加权限") {
    const requested = describe(p.permissions);
    if (!requested) return;
    lines.push("本轮内的后续操作也可使用以下权限", ...requested.lines);
    result = { permissions: requested.permissions, scope: "turn" };
  } else if (kind === "文件写入") {
    if (!files?.length || p.grantRoot != null) return;
    lines.push("仅允许本次文件变更。可能覆盖或删除现有内容。", ...files);
  } else {
    if (p.kind != null && p.kind !== "command") return;
    if (kind === "网络访问") {
      const target = z
        .object({ protocol: z.string().min(1), host: z.string().min(1) })
        .safeParse(p.networkApprovalContext);
      if (!target.success) return;
      lines.push(
        "允许访问网络目标（可能包含同一目标的多个等待请求）",
        target.data.protocol + " " + target.data.host,
      );
    } else {
      if (
        typeof p.command !== "string" ||
        !p.command.trim() ||
        typeof p.cwd !== "string" ||
        !isAbsolute(p.cwd)
      )
        return;
      lines.push(
        "本次命令可能在沙箱外执行，可访问项目外文件和网络。",
        "执行目录 " + p.cwd,
        "命令 " + JSON.stringify(p.command),
      );
    }
    if (p.additionalPermissions != null) {
      const more = describe(p.additionalPermissions);
      if (!more) return;
      lines.push(...more.lines);
    }
  }
  if (lines.some((l) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(l))) return;
  const detail = lines.join("\n");
  if (detail.length > 1400 || redact(detail) !== detail) return;
  return { detail, result, cancel };
}

/** 只记录审核状态。无风险评级的拒绝可能来自解析失败，不能当作明确的风险结论。 */
export function autoDecision(
  p: Record<string, unknown>,
): NativeDecision | undefined {
  const r = z
    .object({
      review: z.object({
        status: z.enum(["approved", "denied", "timedOut", "aborted"]),
        riskLevel: z.string().nullish(),
      }),
      action: z.object({ type: z.string() }),
    })
    .safeParse(p);
  if (!r.success) return;
  const { action, review } = r.data;
  return {
    kind:
      action.type === "applyPatch"
        ? "文件写入"
        : action.type === "networkAccess"
          ? "网络访问"
          : action.type === "requestPermissions"
            ? "附加权限"
            : "命令提权",
    decision:
      review.status === "approved"
        ? "自动批准"
        : review.status === "denied" && review.riskLevel
          ? "自动拒绝"
          : "评审未完成",
    time: Date.now(),
    resolved: true,
  };
}
