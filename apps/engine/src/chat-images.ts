import { Problem } from "../../../packages/protocol/src";

/** 只接收协议返回的位图数据，不读取 savedPath 或回复中的链接。 */
export function imageUrl(data: string) {
  const bytes = Buffer.from(data, "base64");
  const mime =
    bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
      ? "png"
      : bytes.subarray(0, 3).toString("hex") === "ffd8ff"
        ? "jpeg"
        : bytes.toString("latin1", 0, 4) === "RIFF" &&
            bytes.toString("latin1", 8, 12) === "WEBP"
          ? "webp"
          : "";
  if (!mime || bytes.toString("base64") !== data)
    throw new Problem("返回的图片格式无效");
  return "data:image/" + mime + ";base64," + data;
}

/** 只接收明确的位图字段，格式与文件头必须一致。忽略无效的可选预览，不中断正文。 */
export function inlineBitmap(value: unknown, mime?: string) {
  if (typeof value !== "string" || !value || value.length > 16 * 1024 * 1024)
    return;
  const prefix = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(value);
  if (mime !== undefined && !/^image\/(?:png|jpeg|webp)$/i.test(mime)) return;
  if (prefix && mime && mime.toLowerCase() !== prefix[1].toLowerCase()) return;
  const expected = mime ?? prefix?.[1];
  try {
    const url = imageUrl(prefix ? value.slice(prefix[0].length) : value);
    if (!expected || url.startsWith("data:" + expected.toLowerCase() + ";"))
      return url;
  } catch {
    // 远程地址、本地路径、损坏数据和非位图均不尝试其他方式读取。
  }
}

/** 不遍历嵌套对象，不解析文本或模型指定的路径，仅从对应协议的图片段读取位图。 */
export function toolBitmaps(
  parts: unknown,
  format: "response" | "dynamic" | "mcp",
) {
  const urls: string[] = [];
  if (!Array.isArray(parts)) return urls;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    let url: string | undefined;
    if (
      format === "mcp" &&
      part.type === "image" &&
      typeof part.mimeType === "string"
    )
      url = inlineBitmap(part.data, part.mimeType);
    if (format === "dynamic" && part.type === "inputImage")
      url = inlineBitmap(part.imageUrl);
    if (format === "response" && part.type === "input_image")
      url = inlineBitmap(part.image_url);
    if (url) urls.push(url);
  }
  return urls;
}
