import { join } from "node:path";
import { jenkins, Problem, type Request } from "@orbit/protocol";
import {
  checkDevelopmentFile,
  type DevelopmentProfile,
} from "@orbit/protocol/data/development-profile";

/** 主进程授权的绝对路径和项目外会话的目录票据都必须留在开发文件区。 */
function checkDestination(profile: DevelopmentProfile, cmd: Request, selected?: string | string[]) {
  try {
    if (cmd.op === "standaloneChat" && cmd.action === "apply") {
      const [parent] = JSON.parse(String(selected));
      checkDevelopmentFile(profile, parent);
      checkDevelopmentFile(profile, join(parent, "Orbit Chats"));
    }
    if (
      (cmd.op === "chatStorage" && cmd.action === "pick") ||
      cmd.op === "portableWrite" ||
      (cmd.op === "dataImport" && cmd.action.kind === "scan") ||
      (cmd.op === "treePolicy" && cmd.action.kind === "home" && selected !== "reset")
    ) {
      if (typeof selected !== "string") throw Error();
      checkDevelopmentFile(profile, selected);
    }
    if (cmd.op === "repoGrant") checkDevelopmentFile(profile, cmd.path);
    if (cmd.op === "chatFolderPick" && Array.isArray(selected))
      for (const path of selected) checkDevelopmentFile(profile, path);
  } catch {
    throw new Problem("隔离开发版只能选择 " + profile.files + " 内的真实目录");
  }
}

/** 独立登录继续由 Codex 管理，不允许本机凭据回退、共享 CLI 或无人值守外发。 */
function checkService(cmd: Request) {
  if (
    (cmd.op === "codexAccounts" && cmd.action.kind === "link") ||
    cmd.op === "chatCodexDirectory" ||
    cmd.op === "chatCodexTools" ||
    cmd.op === "chatToolManual" ||
    ((cmd.op === "chatSaveProvider" || cmd.op === "chatModels" || cmd.op === "chatTest") &&
      cmd.data.protocol === "codex" &&
      !cmd.data.codexAuthId) ||
    ((cmd.op === "nativeMcp" ||
      cmd.op === "nativeProvider" ||
      cmd.op === "hostSettings" ||
      cmd.op === "hostProfile") &&
      cmd.host === "local")
  )
    throw new Problem("隔离开发版仅使用独立登录，请先添加开发专用 Codex 认证");
  if (
    cmd.op.startsWith("telegram") ||
    cmd.op.startsWith("dws") ||
    cmd.op === "bindDws" ||
    cmd.op === "testDws" ||
    cmd.op === "readDws" ||
    cmd.op === "ciSubmit" ||
    (cmd.op === "authenticate" && cmd.data.s === jenkins)
  )
    throw new Problem("隔离开发版已停用本机 DWS、Telegram 和 Jenkins 实际接入");
  if (
    (cmd.op === "ruleSave" && cmd.enabled) ||
    (cmd.op === "save" && cmd.data.on) ||
    (cmd.op === "pref" && (cmd.data.pause === false || cmd.data.alerts)) ||
    (cmd.op === "portableWrite" && cmd.period !== "单次") ||
    (cmd.op === "dataImport" && (cmd.action.kind === "sync" || cmd.action.kind === "check"))
  )
    throw new Problem("隔离开发版不启用后台调度、持续同步或系统通知");
  if (cmd.op === "pref" && cmd.data.preferenceDrafts?.downloadPrompt)
    throw new Problem("隔离开发版只允许下载到已核验的开发目录");
}

/** 在共享协议完成解析之后、分派给具体服务之前应用隔离规则。 */
export function checkDevelopmentRequest(
  profile: DevelopmentProfile,
  command: Request,
  selected?: string | string[],
) {
  checkService(command);
  checkDestination(profile, command, selected);
}
