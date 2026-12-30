import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { developmentId, developmentName } from "@orbit/protocol/data/development-mode";
import {
  checkDevelopmentFile,
  prepareDevelopment,
  type DevelopmentProfile,
} from "@orbit/protocol/data/development-profile";

/** 在 Electron 申请锁、创建 Session 和初始化系统凭据之前确定唯一开发身份。 */
export function configureDevelopment(app: Electron.App) {
  const appData = app.getPath("appData");
  if (
    app.isPackaged ||
    process.argv.some((arg) => /^--user-data-dir(?:=|$)/i.test(arg)) ||
    ["user-data-dir", "disk-cache-dir", "log-file", "crash-dumps-dir"].some((key) =>
      app.commandLine.hasSwitch(key),
    )
  )
    throw Error("隔离开发版不接受外部数据、缓存或日志路径，请使用 pnpm dev:isolated");

  const profile = prepareDevelopment(appData, [
    join(app.getPath("home"), ".codex"),
    ...[process.env.CODEX_HOME, process.env.CODEX_SQLITE_HOME].filter((s): s is string => !!s),
  ]);
  app.setName(developmentName);
  app.on("browser-window-created", (_event, window) => {
    // 文档标题会覆盖原生窗口标题，迷你窗和独立浏览器也要保留身份。
    window.on("page-title-updated", (event, title) => {
      event.preventDefault();
      window.setTitle(
        title.startsWith("Orbit")
          ? title.replace(/^Orbit(?: Dev)?/, developmentName)
          : developmentName + " · " + title,
      );
    });
  });
  app.setPath("userData", profile.profile);
  app.setPath("sessionData", profile.sessionData);
  app.setPath("crashDumps", profile.crashDumps);
  app.setPath("temp", profile.temp);
  app.setPath("downloads", profile.downloads);
  app.setAppLogsPath(profile.logs);
  // 本机服务、语音预览也会从主进程继承 HOME、临时目录和认证变量。只修改此进程的副本。
  const env = developmentEnvironment(profile);
  for (const key of Object.keys(process.env))
    if (
      !(key in env) &&
      !/^(ELECTRON_RENDERER_URL|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|HUB_TEST_\w+)$/.test(
        key,
      )
    )
      delete process.env[key];
  Object.assign(process.env, env);
  return profile;
}

/** 工作台的配置导出经由 Blob 下载，不经过系统另存对话框。开发版固定写入独立下载目录。 */
export function restrictDevelopmentDownloads(
  session: Electron.Session,
  profile: DevelopmentProfile,
) {
  session.on("will-download", (event, item) => {
    try {
      if (!item.getURL().startsWith("blob:") || !/^orbit-\d+\.json$/.test(item.getFilename())) {
        event.preventDefault();
        return;
      }
      const path = join(profile.downloads, "orbit-dev-" + randomUUID() + ".json");
      checkDevelopmentFile(profile, path);
      item.setSavePath(path);
    } catch {
      event.preventDefault();
    }
  });
}

/** 仅向引擎及其 CLI 传递运行必需的变量，不继承授权、代理、外部索引库和登录目录。 */
export function developmentEnvironment(profile: DevelopmentProfile, source = process.env) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      /^(PATH|PATHEXT|SystemRoot|ComSpec|ProgramFiles|WINDIR|LANG|LC_\w+|TZ|USER|USERNAME|SHELL)$/i.test(
        key,
      )
    )
      env[key] = value;
  }
  return {
    ...env,
    HOME: profile.home,
    USERPROFILE: profile.home,
    APPDATA: join(profile.home, "AppData", "Roaming"),
    LOCALAPPDATA: join(profile.home, "AppData", "Local"),
    CODEX_HOME: profile.codex,
    TMPDIR: profile.temp,
    TMP: profile.temp,
    TEMP: profile.temp,
  };
}

/** 系统加密外再绑定开发目录代际。即使平台按系统用户共享解密能力，也不接受日用密文。 */
export function developmentVault(storage: Electron.SafeStorage, profile: DevelopmentProfile) {
  const scope = developmentId + "/" + profile.id;
  const prefix = Buffer.from(scope + "\n");
  return {
    /** Linux 的明文后端不能用来保存开发账号。 */
    async isAsyncEncryptionAvailable() {
      return (
        (await storage.isAsyncEncryptionAvailable()) &&
        (process.platform !== "linux" ||
          !["basic_text", "unknown"].includes(storage.getSelectedStorageBackend()))
      );
    },
    /** 浏览器连接也要复核当前后端。 */
    getSelectedStorageBackend() {
      return storage.getSelectedStorageBackend();
    },
    /** 明文内的归属由系统加密保护，外层标记用于解密前拒绝跨环境数据。 */
    async encryptStringAsync(value: string) {
      const body = await storage.encryptStringAsync(JSON.stringify([scope, value]));
      return Buffer.concat([prefix, body]);
    },
    /** 替换外层标记也不能改变凭据或浏览配置的内部归属。 */
    async decryptStringAsync(bytes: Buffer) {
      if (!bytes.subarray(0, prefix.length).equals(prefix)) throw Error("凭据不属于当前开发环境");
      const data = await storage.decryptStringAsync(bytes.subarray(prefix.length));
      const [owner, value] = JSON.parse(data.result);
      if (owner !== scope || typeof value !== "string") throw Error("开发凭据校验失败");
      return { ...data, result: value };
    },
  };
}
