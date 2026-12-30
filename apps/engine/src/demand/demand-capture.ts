import {
  Problem,
  browserLocation,
  type DemandRequest,
  type BrowserLocation,
} from "@orbit/protocol";
import type { Store } from "../store";
import { projectRootAvailable } from "../development/project-folders";
import { sourceDocument } from "../development/project-source";

/** 仅接受截图的 PNG 封装，限制解码尺寸。图片只能按其原生媒体格式展示。 */
export function checkCapture(png: string) {
  const buf = Buffer.from(png, "base64");
  const width = buf.readUInt32BE(16),
    height = buf.readUInt32BE(20);
  if (
    buf.toString("base64") !== png ||
    buf.readUInt32BE(8) !== 13 ||
    buf.toString("ascii", 12, 16) !== "IHDR" ||
    !width ||
    !height ||
    width * height > 20000000 ||
    !buf.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))
  )
    throw new Problem("请重新选择有效且大小合适的截图");
}

/** 仅在本人指定绑定后比对本地开发标记和可见文字。网页不能直接发起查找，也看不到结果。 */
export function matchCapture(
  db: Store,
  raw: BrowserLocation,
  request: Extract<DemandRequest, { op: "demandSourceMatch" }>,
) {
  const { target } = browserLocation.parse(raw);
  if (!target?.source || target.text.length < 2) return null;
  const { file, line } = target.source;
  const root = db
    .chatProjects()
    .find((x) => x.id === request.projectId)
    ?.folders?.find((f) => f.id === request.folderId);
  if (!root || !projectRootAvailable(root))
    throw new Problem("目录授权已变化，请重新选择");
  try {
    const current = sourceDocument(root, file, request.open);
    const label = current.text.split(/\r?\n/)[line - 1]?.replace(/\s+/g, " ");
    if (!label?.includes(target.text) || !projectRootAvailable(root))
      return null;
    const { version } = current;
    return {
      file,
      line,
      version,
      text: request.open ? current.text : undefined,
    };
  } catch {
    return null;
  }
}
