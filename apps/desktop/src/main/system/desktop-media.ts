import type { BrowserWindow } from "electron";
import { saveDialog } from "../app/profile";
import { writeFile } from "node:fs/promises";
import { Problem, type Request } from "@orbit/protocol";

/** 只对用户选择的新副本写入，取消、覆盖或文件被移走时原录音不受影响。 */
export async function saveRecording(
  win: BrowserWindow | null,
  cmd: Extract<Request, { op: "saveRecording" }>,
) {
  if (!win || win.isDestroyed()) throw new Problem("请重新打开主窗口");
  const result = await saveDialog(win, {
    title: "另存录音副本",
    defaultPath: "Orbit-" + Date.now() + "." + cmd.format,
    filters: [{ name: "音频副本", extensions: [cmd.format] }],
  });
  if (result.canceled || !result.filePath || win.isDestroyed()) return false;
  if (!result.filePath.toLowerCase().endsWith("." + cmd.format))
    throw new Problem("请保留原音频扩展名。");
  try {
    await writeFile(result.filePath, cmd.bytes, { mode: 0o600, flag: "wx" });
  } catch {
    throw new Problem("请选择尚不存在且可写入的文件。");
  }
  return true;
}
