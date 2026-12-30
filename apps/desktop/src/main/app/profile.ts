import { app, dialog, safeStorage as systemStorage } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { Problem } from "@orbit/protocol";
import { isolatedDevelopment } from "@orbit/protocol/data/development-mode";
import { checkDailyPath, checkDevelopmentFile } from "@orbit/protocol/data/development-profile";
import { configureDevelopment, developmentVault } from "./development";

/** 主进程第一次加载就完成目录选择。身份不匹配时不允许回退到日用库或请求日用锁。 */
function selectProfile() {
  try {
    if (isolatedDevelopment) return configureDevelopment(app);
    // 保留日用的凭据服务名、已有用户目录和显式测试目录的优先级。
    const legacyName = "async-hub";
    app.setName(legacyName);
    const parent = app.getPath("appData");
    const current = app.getPath("userData");
    const legacy = join(parent, legacyName);
    const shared =
      !app.commandLine.hasSwitch("user-data-dir") &&
      current !== legacy &&
      !existsSync(join(current, "hub.sqlite"));
    const target = shared ? legacy : current;
    checkDailyPath(parent, target);
    checkDailyPath(parent, join(target, "hub.sqlite"));
    if (shared) {
      mkdirSync(target, { recursive: true });
      app.setPath("userData", target);
    }
  } catch (error) {
    console.error("Orbit 启动已停止", error instanceof Error ? error.message : "数据目录冲突");
    process.exit(1);
  }
}

export const development = selectProfile();
export const safeStorage = development
  ? developmentVault(systemStorage, development)
  : systemStorage;

/** 目录或保存位置由系统对话框给出，应用验明实际位置后才将结果交给业务代码。 */
export function checkSelection(path: string) {
  try {
    if (development) checkDevelopmentFile(development, path);
    else checkDailyPath(app.getPath("appData"), path);
  } catch {
    throw new Problem(
      development
        ? "隔离开发版请在 " + development.files + " 内选择真实位置"
        : "不能使用 Orbit Dev 的数据目录",
    );
  }
}

/** 开发版只授权自己的文件区，文件内容导入仍需用户在系统选择器中逐次指定。 */
export async function openDialog(
  owner: Electron.BrowserWindow | Electron.OpenDialogOptions,
  options?: Electron.OpenDialogOptions,
) {
  let settings = options ?? (owner as Electron.OpenDialogOptions);
  const folder = settings.properties?.includes("openDirectory");
  if (development && folder)
    settings = {
      ...settings,
      defaultPath: development.files,
      properties: settings.properties?.filter((p) => p !== "createDirectory"),
    };
  const result = options
    ? await dialog.showOpenDialog(owner as Electron.BrowserWindow, settings)
    : await dialog.showOpenDialog(settings);
  if (!result.canceled && folder) for (const path of result.filePaths) checkSelection(path);
  return result;
}

/** 校验另存位置，包含尚未创建的末段、软链接与已有文件的硬链接。 */
export async function saveDialog(
  owner: Electron.BrowserWindow,
  settings: Electron.SaveDialogOptions,
) {
  const result = await dialog.showSaveDialog(
    owner,
    development
      ? { ...settings, defaultPath: join(development.files, basename(settings.defaultPath ?? "")) }
      : settings,
  );
  if (!result.canceled && result.filePath) checkSelection(result.filePath);
  return result;
}
