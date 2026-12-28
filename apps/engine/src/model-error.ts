import { redact } from "../../../packages/protocol/src";

/** 只接受对象字段，不能把整个响应、工具输出或异常栈当成用户提示。 */
function record(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

/** 提取供应商公开错误，保留原文和短错误码，剔除凭据及请求地址。 */
export function modelError(value: unknown, token?: string) {
  const outer = record(value);
  const error = record(outer?.error) ?? outer;
  const message = typeof value === "string" ? value : error?.message;
  const code = error?.code ?? error?.type;
  const label =
    typeof code === "string" || typeof code === "number" ? String(code) : "";
  const safeCode =
    /^[\w.-]{1,80}$/.test(label) &&
    (!token || !label.includes(token)) &&
    redact(label) === label
      ? label
      : undefined;
  if (message == null) return safeCode;
  if (typeof message !== "string" || !message.trim() || message.length > 4096)
    return;
  const text = redact(token ? message.replaceAll(token, "[已隐藏]") : message)
    .replace(/https?:\/\/\S+/gi, "[地址]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (!text || /[{}]|<html|<!doctype|data:.*base64/i.test(text)) return;
  return safeCode && !text.includes(safeCode)
    ? text + " (" + safeCode + ")"
    : text;
}

/** 生图插件可能把 JSON 包装在 HTTP 错误的引号内。只取明确标记的生图错误。 */
function imageOutput(output: unknown) {
  for (const part of Array.isArray(output) ? output : [output]) {
    const item = record(part);
    const text =
      typeof part === "string"
        ? part
        : item?.type === "input_text" && item.text;
    if (typeof text !== "string" || text.length > 16384) continue;
    try {
      const quoted = text.match(/"(\{(?:[^"\\]|\\.)*\})"/);
      const body = quoted
        ? JSON.parse(quoted[0])
        : text.slice(text.indexOf("{"));
      const error = JSON.parse(body)?.error;
      if (error?.type === "image_generation_user_error" && error.message)
        return modelError(error);
    } catch {
      // 网关正文、普通命令输出、残缺 JSON 均不透传。
    }
  }
}

/** 实时通知和原生历史共用本轮调用配对，失败条目与 exec 回执可先后到达。 */
export class ImageFailure {
  private calls = new Set<string>();
  private detail?: string;
  failed = false;

  /** 条目的 failure 可能为空，后续回执仍可补全原因。 */
  fail(value: unknown) {
    this.failed = true;
    this.detail ??= modelError(value);
  }

  /** 仅消费本轮明确调用生图插件的 exec，不读取命令或其他工具的返回内容。 */
  observe(item: Record<string, unknown>) {
    const id = item.call_id;
    if (typeof id !== "string" || !id) return;
    if (
      item.type === "custom_tool_call" &&
      item.name === "exec" &&
      typeof item.input === "string" &&
      item.input.includes("image_gen")
    )
      this.calls.add(id);
    if (item.type === "custom_tool_call_output" && this.calls.delete(id))
      this.detail ??= imageOutput(item.output);
  }

  /** 仅在有真实失败事件时将匹配到的消息作为失败原因。 */
  get message() {
    return this.failed ? this.detail : undefined;
  }
}
