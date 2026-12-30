import {
  attachmentLimit,
  snapshotBytes,
  snapshotExceeded,
  type ChatFile,
} from "@orbit/protocol";

/** 拖放和剪贴板有时不含 MIME。只把特征匹配的位图交给图片组件。 */
function imageType(bytes: Uint8Array) {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(head)) return "image/gif";
  if (head.startsWith("RIFF") && head.endsWith("WEBP")) return "image/webp";
}

/** 优先识别带字节序标记的文本。其余内容须完整通过 UTF-8 解码，二进制保留原字节。 */
function textContent(bytes: Uint8Array) {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : "utf-8";
  try {
    const value = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (value && !value.includes("\0")) return value;
  } catch {
    // 不用替换字符覆盖无法判定编码的原文。
  }
}

/** 从同一份用户交付的字节生成快照，避免二次读取时文件已被替换。 */
function encode(bytes: Uint8Array) {
  // 新版 Chromium 直接编码，旧运行时与测试环境走分块回退。
  if ("toBase64" in bytes && typeof bytes.toBase64 === "function")
    return bytes.toBase64() as string;
  // 分块大小取 3 的倍数，保证仅最后一段带 Base64 填充。
  const chunk = 3 * 8192,
    parts: string[] = [];
  for (let start = 0; start < bytes.length; start += chunk)
    parts.push(
      btoa(String.fromCharCode(...bytes.subarray(start, start + chunk))),
    );
  return parts.join("");
}

/** 选择器、拖放、粘贴和 @ 文件共用。只读取用户选中的文件，不传递本机路径。 */
export async function readAttachment(
  file: File,
  local: boolean,
): Promise<ChatFile> {
  const { name, size } = file;
  if (size > (local ? snapshotBytes : attachmentLimit))
    throw Error(
      local
        ? snapshotExceeded
        : "当前接口的附件上限为 5 MiB，请切换到本地 Codex",
    );
  if (!size && !local) throw Error("当前接口不支持空附件");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = imageType(bytes);
  // 无压缩的 PDF 也能通过 UTF-8 校验，必须保留结构供按页读取。
  if (
    !type &&
    !String.fromCharCode(...bytes.subarray(0, 5)).startsWith("%PDF-")
  ) {
    const data = textContent(bytes);
    if (data) return { name, type: "text", data };
    if (!local)
      throw Error(
        "当前接口仅支持文本和常用图片，请切换到本地 Codex 添加此文件",
      );
  }
  if (4 * Math.ceil(size / 3) > (local ? snapshotBytes : attachmentLimit))
    throw Error(
      local ? snapshotExceeded : "当前接口的附件编码后不能超过 5 MiB",
    );
  return { name, type: type ?? "file", data: encode(bytes) };
}

/** 在预览和只读归档中显示选择时的实际大小，不向页面输出二进制正文。 */
export function fileSummary(file: ChatFile) {
  const bytes =
    (file.data.length * 3) / 4 -
    (file.data.endsWith("==") ? 2 : file.data.endsWith("=") ? 1 : 0);
  const extension = file.name.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toUpperCase();
  const size =
    bytes < 1024
      ? bytes + " 字节"
      : bytes < 1024 * 1024
        ? (bytes / 1024).toFixed(1) + " KiB"
        : (bytes / 1024 / 1024).toFixed(1) + " MiB";
  return (extension ? extension + " 文件" : "文件") + " · " + size;
}

/** 计算可选的连续原文段。用户主动选择缩短时才使用，不改写原稿或来源版本。 */
export function fitReference(text: string, bytes: number, units: number) {
  const limit = Math.min(text.length, Math.max(0, Math.floor(units)));
  let i = 0;
  while (i < limit) {
    const point = text.codePointAt(i)!;
    const size = point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
    const width = size === 4 ? 2 : 1;
    if (size > bytes || i + width > limit) break;
    bytes -= size;
    i += width;
  }
  return text[i-1] === "\r" && text[i] === "\n" ? i - 1 : i;
}
