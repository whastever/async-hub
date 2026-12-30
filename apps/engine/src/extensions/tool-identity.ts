import { createHash } from "node:crypto";
import { Problem, redact, type CodexToolRef } from "@orbit/protocol";

/** 按 JSON 语义比较定义和最终参数，忽略对象键的传输顺序，保留数组顺序，拒绝溢出数字。 */
export function toolDigest(value: unknown) {
  const encoded = JSON.stringify(value, (_k, v) => {
    if (typeof v === "number" && !Number.isFinite(v))
      throw new Problem("工具数值超出范围");
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, v[k]]),
    );
  });
  if (!encoded) throw new Problem("无法核对工具参数");
  return createHash("sha256").update(encoded).digest("hex");
}

/** 固定真实 JSON 快照。审批显示的是最终会交给工具的对象，避免嵌套引用被后续修改。 */
export function argumentSnapshot(value: unknown, max = 100000) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Problem("工具参数必须是 JSON 对象");
  let text: string;
  try {
    text = JSON.stringify(
      value,
      (_key, v) => {
        if (typeof v === "number" && !Number.isFinite(v))
          throw new Problem("工具数值超出范围");
        return v;
      },
      2,
    );
  } catch {
    throw new Problem("工具参数必须是有限的 JSON 数值及文本");
  }
  if (!text || text.length > max || redact(text) !== text)
    throw new Problem("参数过长或含敏感字段，已阻止调用");
  return { text, args: JSON.parse(text) as Record<string, unknown> };
}

/** Codex 工具键含账号、来源、定义及授权策略。逐次授权额外约束本次实际参数。 */
export function toolProof(ref: CodexToolRef, args: unknown) {
  return toolDigest([ref.source, ref.key, ref.name, ref.label, args]);
}
