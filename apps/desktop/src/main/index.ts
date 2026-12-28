import { Dictation, speechBridge } from "./dictation";
import { MiniWindow } from "./mini-window";
import { NativeDialogs } from "./native-dialog";
import { browserAction, replyFile } from "./reply-actions";
import { Releases, verifyRelease } from "./updates";
import { DiagnosticPreview } from "./diagnostic";
import { listLocalFonts } from "./local-fonts";
import { release } from "node:os";
import { LocalServices, scripts } from "./services";
import { accelerator, redact } from "../../../../packages/protocol/src";
import {
  app,
  globalShortcut,
  clipboard,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  Notification,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
  type UtilityProcess,
} from "electron";
import { spawn as launchLocal } from "node:child_process";
import { describeAction } from "./recent";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import {
  request,
  releasePage,
  Problem,
  message,
  jenkins,
  detectEnvironment,
  mappingKey,
  newerDatabaseExit,
  backupFailedExit,
  migrationFailedExit,
  supportsServiceOrigin,
  type Request,
  type Snapshot,
  type RecentAction,
  type Result,
} from "../../../../packages/protocol/src";

const mac = process.platform === "darwin";
// Electron 在 ready 前按应用名初始化凭据服务。开发版与安装包沿用同一身份，避免找不到旧凭据。
const legacyName = "async-hub";
app.setName(legacyName);
const productName = "Orbit";
const iconDir = app.isPackaged
  ? __dirname
  : join(app.getAppPath(), "resources");
const appIcon = join(iconDir, "icon.png");
// 发布包仅信任内置页面。开发模式限定到当前启动的 Vite 服务。
const local = pathToFileURL(join(__dirname, "../renderer/index.html")).href;
const ui = (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) || local;
const dictation = new Dictation(() =>
  speechBridge(
    join(
      app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "resources"),
      "dictation.node",
    ),
  ),
);
// 引擎异步读取偏好期间若已失焦或取消，迟到的启动请求不再打开麦克风。
let speechGeneration = 0;
/** 确保窗口生命周期、引擎离线与手动取消使用同一条释放路径。 */
function stopDictation() {
  speechGeneration++;
  dictation.cancel();
}
const mini = new MiniWindow(ui, () => call({ op: "desktopPulse" }), openWindow);
const bootArg = "--login-start";
// 开发版和安装包沿用最初的目录名，单实例锁和数据库必须一起定位。显式指定的隔离目录不参与共享。
const sharedProfile = join(app.getPath("appData"), legacyName);
if (
  !app.commandLine.hasSwitch("user-data-dir") &&
  app.getPath("userData") !== sharedProfile &&
  !existsSync(join(app.getPath("userData"), "hub.sqlite"))
) {
  mkdirSync(sharedProfile, { recursive: true });
  app.setPath("userData", sharedProfile);
}
const database = join(app.getPath("userData"), "hub.sqlite");
// 窗口尺寸按本机配置目录隔离，任务引擎退出后主进程仍可保存。
const sizeFile = join(app.getPath("userData"), "window-size.json");
const minWidth = 920;
const minHeight = 640;
let win: BrowserWindow | null = null,
  tray: Tray,
  worker: UtilityProcess | undefined;
let quitting = false,
  online = false,
  crashes = 0,
  hinted = false,
  focusRun: string | undefined;
// 只让首屏快照等待当前引擎打开本机数据库，其他离线命令仍立即失败。
let engineReady = Promise.resolve();
// 应用缩放只影响主窗口，托盘重开时恢复已校验的本机值。
let zoomFactor = 1;
let refreshTimer: NodeJS.Timeout | undefined;
const jobs = new Map<
  string,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();
// 按审批编号取消原生弹窗，避免其他会话的终态关闭当前确认。
const nativeDialogs = new NativeDialogs();
const notices = new Map<string, Notification>();
const services = new LocalServices(() => emit("refresh"));
let acceleratorKey = "关闭",
  shortcutError = "";
/** 保留可用的旧快捷键直到新组合注册成功，禁止接收任意快捷键。 */
function bindShortcut(raw: string) {
  const key = accelerator.parse(raw);
  if (key !== acceleratorKey) {
    if (
      key !== "关闭" &&
      !globalShortcut.register(key, () => openWindow("desk:palette"))
    )
      throw new Problem("快捷键冲突或系统不支持，请更换按键或关闭");
    if (acceleratorKey !== "关闭") globalShortcut.unregister(acceleratorKey);
  }
  acceleratorKey = key;
  shortcutError = "";
}
/** 显示准确范围并默认取消，弹窗返回后重新检查窗口和引擎身份。 */
async function confirmDesktop(title: string, detail: string) {
  const current = win,
    source = worker;
  if (!current || !source) throw new Problem("主窗口不可用");
  const result = await dialog.showMessageBox(current, {
    type: "question",
    message: title,
    detail,
    buttons: ["取消", "确认"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return (
    result.response === 1 &&
    current === win &&
    !current.isDestroyed() &&
    source === worker &&
    !quitting
  );
}
/** 只向活跃的本地页面发送无敏感内容的变更信号。 */
function emit(kind: string, id?: string) {
  if (win && !win.isDestroyed() && !win.webContents.isLoading())
    win.webContents.send("hub:event", { kind, id });
}
// 登录地址和授权预览票据仅在受信进程间传递，页面只能得到最终的业务结果。
type WorkerResult<T extends Request, P> = T extends { op: "codexLogin" }
  ? Result<T> & { url: string }
  : T extends { op: "chatWorktree" | "chatAccessSet" | "chatNativeDecision" | "chatDevelopmentPublish" | "chatRecoverWrite" }
    ? P extends "preview"
      ? { ticket: string; detail: string; direct?: boolean }
      : Result<T>
    : Result<T>;
/** 将业务请求送入唯一任务进程。主进程负责拒绝断线时的挂起请求。 */
function call<T extends Request, const P extends string | string[] | undefined = undefined>(
  command: T,
  selectedPath?: P,
): Promise<WorkerResult<T, P>> {
  if (quitting || !online || !worker)
    return Promise.reject(new Problem("引擎正在恢复，请稍后重试"));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    jobs.set(id, { resolve: (v) => resolve(v as WorkerResult<T, P>), reject });
    worker!.postMessage({ kind: "call", id, command, selectedPath });
  });
}
/** 托盘和顶栏右键共用两项调度操作，离线时都禁止提交。 */
function scheduleItems(paused: boolean): Electron.MenuItemConstructorOptions[] {
  return [
    {
      label: online ? "立即检查全部启用任务" : "引擎离线",
      enabled: online,
      click: () => void perform({ op: "all" }).catch(() => openWindow()),
    },
    {
      label: paused ? "恢复全局调度" : "暂停全局调度",
      enabled: online,
      click: () =>
        void perform({ op: "pref", data: { pause: !paused } }).catch(() =>
          openWindow(),
        ),
    },
  ];
}
/** 统一托盘入口；回调在引擎重启期间不可操作。 */
function menu(snapshot?: { prefs: Snapshot["prefs"]; unread: number }) {
  const paused = snapshot?.prefs.pause || false;
  const n = snapshot?.unread ?? 0;
  tray.setToolTip(
    productName +
      " · " +
      (online ? (paused ? "已暂停" : n + " 条未读") : "引擎离线"),
  );
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "打开工作台" + (n ? " · " + n + " 条未读" : ""),
        click: () => openWindow(),
      },
      ...scheduleItems(paused),
      { type: "separator" },
      { label: "退出 " + productName, click: () => app.quit() },
    ]),
  );
}
/** 合并同一轮的多个变更，避免重复刷新托盘和工作台。 */
function refresh() {
  if (refreshTimer || quitting) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = undefined;
    if (!online) return;
    try {
      const snapshot = await call({ op: "trayState" });
      if (quitting) return;
      menu(snapshot);
      mini.configure(!!snapshot.prefs.keepAwake, snapshot.prefs.miniPinned !== false);
      hinted = snapshot.prefs.hint;
      const nextZoom = Number(snapshot.prefs.zoom ?? "100") / 100;
      if (nextZoom >= 0.9 && nextZoom <= 1.2 && nextZoom !== zoomFactor) {
        zoomFactor = nextZoom;
        if (win && !win.isDestroyed()) win.webContents.setZoomFactor(zoomFactor);
      }
      emit("refresh");
    } catch {
      if (!quitting) menu();
    }
  }, 60);
}
/** 恢复上次的普通窗口尺寸，换到较小屏幕时限制在可用区域内。 */
function windowSize() {
  let width = 1390;
  let height = 900;
  try {
    const saved = JSON.parse(readFileSync(sizeFile, "utf8"));
    if (
      Number.isSafeInteger(saved.width) &&
      Number.isSafeInteger(saved.height) &&
      saved.width >= minWidth &&
      saved.height >= minHeight
    ) {
      width = saved.width;
      height = saved.height;
    }
  } catch {
    // 首次打开或文件损坏时沿用默认尺寸。
  }
  const area = screen.getPrimaryDisplay().workAreaSize;
  return {
    width: Math.max(minWidth, Math.min(width, area.width)),
    height: Math.max(minHeight, Math.min(height, area.height)),
  };
}
/** 关窗时同步保存宽高，避免退出时写入中断或把最大化尺寸当成普通尺寸。 */
function saveWindowSize(window: BrowserWindow) {
  const { width, height } = window.getNormalBounds();
  try {
    writeFileSync(sizeFile, JSON.stringify({ width, height }));
  } catch {
    // 目录不可写时也允许正常关窗和退出。
  }
}
/** 窗口与后台进程分离，收到通知点击时可重建并定位到执行详情。 */
function openWindow(run?: string) {
  if (quitting) return;
  if (run) focusRun = run;
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (run && !win.webContents.isLoading()) {
      emit("navigate", run);
      focusRun = undefined;
    }
    return;
  }
  const w = new BrowserWindow({
    title: productName,
    icon: appIcon,
    ...windowSize(),
    minWidth,
    minHeight,
    show: false,
    titleBarStyle: mac ? "hiddenInset" : "default",
    ...(mac ? { trafficLightPosition: { x: 18, y: 22 } } : {}),
    backgroundColor: "#f5f7fb",
    autoHideMenuBar: true,
    webPreferences: {
      zoomFactor,
      preload: join(__dirname, "../preload/index.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  });
  win = w;
  w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  w.webContents.on("will-navigate", (e) => e.preventDefault());
  w.webContents.on("will-attach-webview", (e) => e.preventDefault());
  w.on("blur", stopDictation);
  w.on("hide", stopDictation);
  w.webContents.on("did-start-navigation", stopDictation);
  w.webContents.on("render-process-gone", stopDictation);
  w.once("ready-to-show", () => {
    if (!quitting) w.show();
  });
  w.webContents.on("did-finish-load", () => {
    w.webContents.setZoomFactor(zoomFactor);
    if (focusRun) {
      emit("navigate", focusRun);
      focusRun = undefined;
    }
  });
  w.on("close", (e) => {
    if (!quitting && !hinted) {
      const choice = dialog.showMessageBoxSync(w, {
        type: "info",
        buttons: ["关闭到托盘", "取消"],
        cancelId: 1,
        title: productName,
        message: "关闭窗口后，任务仍会运行",
        detail: `关闭窗口会中止项目生成并撤销目录授权，保留已保存的开发成果。可从系统托盘重新打开工作台。选择“退出 ${productName}”可停止后台调度。`,
      });
      if (choice !== 0) return e.preventDefault();
      hinted = true;
      void call({ op: "pref", data: { hint: true } }).catch(() => {});
    }
    saveWindowSize(w);
  });
  w.on("closed", () => {
    if (win === w) {
      stopDictation();
      win = null;
      nativeDialogs.close();
      worker?.postMessage({ kind: "releaseProjectAccess" });
    }
  });
  void w.loadURL(ui);
}
/** 密钥与地址、服务种类一起加密。阻止替换数据库地址后向新站点发送原令牌。 */
async function vault(
  child: UtilityProcess,
  m: {
    id: string;
    host: string;
    s: number | string;
    value: string;
    action: string;
  },
) {
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw Error();
    let value: string;
    if (m.action === "seal") {
      const buffer = await safeStorage.encryptStringAsync(
        JSON.stringify([m.host, m.s, m.value]),
      );
      value = buffer.toString("base64");
    } else {
      const info = await safeStorage.decryptStringAsync(
        Buffer.from(m.value, "base64"),
      );
      const [host, s, key] = JSON.parse(info.result);
      if (host !== m.host || s !== m.s || typeof key !== "string")
        throw Error();
      value = key;
    }
    if (worker === child) child.postMessage({ kind: "vault", id: m.id, value });
  } catch {
    if (worker === child)
      child.postMessage({ kind: "vault", id: m.id, error: true });
  }
}
/** macOS 读取系统实际授权，其他环境明确区分支持通知与已获授权。 */
async function authorization(): Promise<string> {
  if (!Notification.isSupported()) return "不支持";
  if (!mac) return "请在系统设置中确认";
  try {
    const path = join(
      app.isPackaged
        ? process.resourcesPath
        : join(app.getAppPath(), "resources"),
      "notifications.node",
    );
    const addon = createRequire(__filename)(path) as {
      read: () => Promise<string>;
    };
    return await addon.read();
  } catch {
    return "未知";
  }
}
/** 记录系统是否接收通知。点击后显示对应检查，未读状态由用户操作决定。 */
async function notify(id: string, text: string, backgroundOnly = false) {
  // 钉钉和构建提醒都没有查询任务执行记录，不写入任务回执。
  const dws = id.startsWith("dws:");
  const build = id.startsWith("ci:");
  const review = id.startsWith("review:");
  const localNotice = id.startsWith("chat:") || id.startsWith("test:");
  const source = worker;
  const permission = await authorization();
  if (source !== worker || quitting || (backgroundOnly && win?.isFocused())) return;
  let settled = false;
  // 未回执不能判定失败。区分结果未知，避免重复发送已展示的摘要。
  const timer = setTimeout(() => {
    receipt(undefined);
    notices.delete(id);
  }, 15000);
  timer.unref();
  /** 把系统通知状态传回引擎，禁止通知失败引起新的查询。 */
  function receipt(ok: boolean | undefined) {
    if (settled || source !== worker || quitting) return;
    settled = true;
    clearTimeout(timer);
    if (!dws && !build && !review && !localNotice) source?.postMessage({ kind: "receipt", id, ok });
  }
  if (permission === "已拒绝" || permission === "不支持") {
    receipt(false);
    return;
  }
  try {
    const n = new Notification({
      title: dws
        ? productName + " · 钉钉"
        : build
          ? productName + " · Jenkins"
          : productName,
      body: text,
    });
    notices.set(id, n);
    n.once("click", () => {
      openWindow(id.startsWith("test:") ? undefined : id);
      notices.delete(id);
    });
    n.once("close", () => notices.delete(id));
    n.once("failed", () => {
      receipt(false);
      notices.delete(id);
    });
    n.once(
      "show",
      () => void authorization().then((state) => receipt(state !== "已拒绝")),
    );
    n.show();
  } catch {
    receipt(false);
  }
}
/** 启动单写入进程并限制连续崩溃重启次数。 */
function spawn() {
  if (quitting) return;
  const child = utilityProcess.fork(join(__dirname, "engine.cjs"), [], {
    serviceName: productName + " Engine",
  });
  worker = child;
  let finishStartup!: () => void;
  engineReady = new Promise<void>((resolve) => {
    finishStartup = resolve;
  });
  child.on("message", (m) => {
    if (child !== worker) return;
    if (quitting) {
      if (m.kind === "stopped") child.postMessage({ kind: "exit" });
      return;
    }
    switch (m.kind) {
      case "ready": {
        online = true;
        finishStartup();
        void call({ op: "shortcutGet" })
          .then((value) => {
            if (!quitting) bindShortcut(value.key);
          })
          .catch(() => {
            shortcutError = "系统快捷键未注册，请检查冲突并重新设置";
          });
        emit("online");
        refresh();
        const stable = setTimeout(() => {
          if (child === worker) crashes = 0;
        }, 60000);
        stable.unref();
        break;
      }
      case "refresh":
        refresh();
        break;
      case "dismissNative":
        nativeDialogs.dismiss(m.nonce);
        break;
      case "hook":
        emit("hook", m.event);
        break;
      case "chat":
        mini.update();
        emit("chat", m.id);
        break;
      case "chatProgress":
        emit(m.kind, m.id);
        break;
      case "vault":
        void vault(child, m);
        break;
      case "reply": {
        const job = jobs.get(m.id);
        jobs.delete(m.id);
        if (m.error) job?.reject(new Problem(m.error));
        else job?.resolve(m.data);
        break;
      }
      case "notify":
        void notify(m.id, m.text, m.backgroundOnly);
        break;
      case "open": {
        const url = typeof m.url === "string" ? URL.parse(m.url) : null;
        if (url && supportsServiceOrigin(url) && !url.username && !url.password)
          void shell.openExternal(url.href);
        break;
      }
    }
  });
  child.on("exit", (code) => {
    if (child !== worker) return;
    finishStartup();
    worker = undefined;
    stopDictation();
    mini.disconnect();
    nativeDialogs.close();
    online = false;
    for (const job of jobs.values()) job.reject(new Problem("任务引擎已断开"));
    jobs.clear();
    if (quitting) {
      app.quit();
      return;
    }
    // 有明确恢复步骤时不反复重试，避免多次复制故障库占满磁盘。
    if (code === backupFailedExit || code === migrationFailedExit) {
      dialog.showErrorBox(
        productName + " 数据升级已停止",
        code === backupFailedExit
          ? "无法创建升级前保护副本，尚未开始迁移。保留整个数据目录，检查磁盘空间和目录写入权限后重新启动。"
          : "数据升级未完成，已保留 hub.sqlite.backup-时间戳 副本。退出后保留整个数据目录。请按操作手册在独立目录核对升级前副本和兼容版本，勿直接覆盖原库。",
      );
      app.quit();
      return;
    }
    if (code === newerDatabaseExit) {
      dialog.showErrorBox(
        "请更新 " + productName,
        "本机配置由较新版本保存，当前版本无法读取。请使用保存配置时的版本或更新版本打开，无需重新配置。",
      );
      app.quit();
      return;
    }
    emit("offline");
    menu();
    if (++crashes <= 3) setTimeout(spawn, crashes * 1000);
    else
      dialog.showErrorBox(
        productName,
        "任务引擎反复退出，请检查应用数据目录后重新启动。",
      );
  });
  child.postMessage({
    kind: "init",
    patchAddon: join(
      app.isPackaged
        ? process.resourcesPath
        : join(app.getAppPath(), "resources"),
      "patch.node",
    ),
    file: database,
    version: app.getVersion(),
  });
}
/** 仅接受当前窗口主框架发起的业务级请求。 */
async function receive(event: Electron.IpcMainInvokeEvent, raw: unknown) {
  try {
    if (mini.owns(event)) return { data: await mini.handle(request.parse(raw), true) };
    if (
      !win ||
      event.sender !== win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame ||
      new URL(event.senderFrame.url).href !== new URL(ui).href
    )
      throw new Problem("请求来源不受信任");
    return await perform(request.parse(raw));
  } catch (e) {
    return { error: message(e) };
  }
}

// 工作台最多保留本次运行的 100 项操作，关窗到托盘仍可查看，退出应用后释放。
const recent: RecentAction[] = [];
const diagnostics = new DiagnosticPreview();
const releases = new Releases(
  app.getVersion(),
  process.platform,
  process.arch,
  (input, init) => fetch(input, init),
);
/** 统一捕获窗口与托盘提交的操作，任务的实际结果另从引擎日志读取。 */
async function perform(cmd: Request) {
  if (cmd.op === "state") {
    if (!online) await engineReady;
    return { data: { ...(await call(cmd)), recent } };
  }
  let reply: { data: unknown } | undefined;
  try {
    reply = await dispatch(cmd);
    return reply;
  } finally {
    const action = describeAction(cmd, reply?.data, !reply);
    if (action) {
      recent.unshift(action);
      if (recent.length > 100) recent.pop();
      emit("refresh");
    }
  }
}
/** 将工作树的创建、清理和执行授权分开说明，完全访问始终突出权限范围。 */
function projectConfirmation(cmd: Extract<Request, { op: "chatWorktree" | "chatAccessSet" }>) {
  if (cmd.op === "chatWorktree")
    return cmd.action.kind === "create" ? "创建独立 Git Worktree？" : "清理整个 Worktree 目录？";
  if (cmd.mode === "direct") {
    if (cmd.approval === "full") return "允许 Codex 完全访问电脑和互联网？";
    if (cmd.worktree) return cmd.setup ? "初始化并授权此 Worktree？" : "授权 Codex 在此 Worktree 开发？";
    return "允许 Codex 直接修改当前工作区？";
  }
  if (cmd.mode === "develop") return "允许 Codex 在独立项目副本中开发？";
  if (cmd.mode === "review") return "允许 Codex 只读审阅已保存的开发版本？";
  return "允许 Codex 读取这个项目快照？";
}

// 截取同时最多保留一帧，禁止渲染端传入窗口标识、桌面来源或任意矩形。
let capturing = false;
/** 只读当前 Orbit 主窗口可见区域。结果直接返回预览，无临时文件，不申请系统录屏权限。 */
async function captureOrbit() {
  const target = win,
    source = worker;
  if (!target || target.isDestroyed() || capturing || target.isMinimized())
    throw new Problem("当前窗口暂不可截取");
  capturing = true;
  try {
    if (!(await call({ op: "trayState" })).prefs.snapshotEnabled)
      throw new Problem("请先启用应用快照");
    if (target !== win || target.isDestroyed() || source !== worker)
      throw new Problem("窗口已变化");
    const image = await target.webContents.capturePage();
    if (
      image.isEmpty() ||
      target !== win ||
      source !== worker ||
      target.isDestroyed() ||
      target.webContents.isLoading()
    )
      throw new Problem("页面已变化，请重新截取");
    const { width, height } = image.getSize();
    const scale = Math.min(1, 1920 / width, 1440 / height);
    const bounded =
      scale < 1
        ? image.resize({ width: Math.max(1, Math.round(width * scale)), quality: "best" })
        : image;
    return bounded.toDataURL({ scaleFactor: 1 });
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw new Problem("无法截取当前页面，请重试");
  } finally {
    capturing = false;
  }
}
/** 桌面权限和通知由主进程处理，其余命令交给引擎。 */
async function dispatch(cmd: Request) {
  if (cmd.op === "voiceAccess" && cmd.action === "status")
    return { data: dictation.access("status") };
  if (cmd.op === "dictation" && cmd.action !== "start") {
    if (cmd.action === "cancel") speechGeneration++;
    return { data: dictation.handle(cmd) };
  }
  if (cmd.op === "voiceAccess" || cmd.op === "dictation") {
    const generation = speechGeneration;
    const { prefs } = await call({ op: "trayState" });
    if (!prefs.voiceInput) throw new Problem("请先在语音设置中启用按键听写");
    if (!win?.isFocused() || quitting || generation !== speechGeneration)
      throw new Problem("请在当前主窗口主动开始听写");
    return {
      data: cmd.op === "voiceAccess" ? dictation.access("request") : dictation.handle(cmd, prefs),
    };
  }
  if (cmd.op === "pref" && cmd.data.voiceInput === false) stopDictation();
  if (cmd.op === "captureOrbit") return { data: await captureOrbit() };
  if (cmd.op === "miniWindow" || cmd.op === "desktopPulse") return { data: await mini.handle(cmd) };
  if (cmd.op === "localFonts") return { data: await listLocalFonts() };
  if (cmd.op === "codexLogin") {
    // 引擎已校验官方域名和回调。授权链接只在主进程消费，不进入页面或最近操作。
    const result = await call(cmd);
    try {
      const url = new URL(result.url);
      if (url.origin !== "https://auth.openai.com" || url.username || url.password)
        throw new Problem("授权地址无效");
      await shell.openExternal(url.href);
      return { data: { code: result.code } };
    } catch {
      await call({ op: "codexAccounts", action: { kind: "cancel", ticket: cmd.ticket } }).catch(() => {});
      throw new Problem("无法打开登录页面，请检查默认浏览器");
    }
  }
  if (cmd.op === "replyBrowse") {
    const action = browserAction(cmd.url, (await call({ op: "trayState" })).prefs);
    if (!(await confirmDesktop(action.title, action.detail))) return { data: false };
    const latest = browserAction(cmd.url, (await call({ op: "trayState" })).prefs);
    if (action.title !== latest.title || action.detail !== latest.detail)
      throw new Problem("浏览器偏好已变化，请重新确认");
    try {
      if (action.copy) clipboard.writeText(action.href);
      else await shell.openExternal(action.href);
    } catch {
      throw new Problem(action.copy ? "无法复制链接" : "无法打开链接，请复制后自行访问");
    }
    return { data: true };
  }
  if (cmd.op === "replyReveal") {
    const root = await call({ op: "repoOpen", id: cmd.repo, app: "目录" });
    const path = await replyFile(root, cmd.file);
    shell.showItemInFolder(path);
    return { data: undefined };
  }
  if (cmd.op === "replySave") {
    const owner = win;
    if (!owner) throw new Problem("请打开主窗口");
    // 代码只按纯文本写出。图片来自画布重新编码，不把模型提供的 SVG 保存成活动文档。
    const ext = cmd.format;
    const data = ext === "png" ? Buffer.from(cmd.content, "base64") : cmd.content;
    if (Buffer.isBuffer(data) && data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a")
      throw new Problem("图片格式无效");
    const name = { txt: "代码", csv: "表格", png: "图片" }[ext];
    const save = await dialog.showSaveDialog(owner, {
      title: cmd.open ? "另存 PNG 并用默认应用打开" : "保存回复中的" + name,
      defaultPath: "Orbit-" + name + "." + ext,
      filters: [{ name, extensions: [ext] }],
    });
    if (save.canceled || !save.filePath) return { data: false };
    if (win !== owner || !save.filePath.toLowerCase().endsWith("." + ext))
      throw new Problem("请选择 ." + ext + " 文件名");
    try {
      writeFileSync(save.filePath, data, { flag: "wx", mode: 0o600 });
    } catch {
      throw new Problem("文件已存在或无法写入，请另选文件名");
    }
    // 仅打开本次由原生保存框选择且已独占创建的 PNG，不接收渲染端路径。
    if (cmd.open && ext === "png") {
      const failed = await shell.openPath(save.filePath).catch(() => "failed");
      if (failed) throw new Problem("图片已保存，但无法用默认应用打开");
    }
    return { data: true };
  }
  if (cmd.op === "patchExport") {
    const owner = win,
      session = worker;
    if (!owner) throw new Problem("请打开主窗口");
    const save = await dialog.showSaveDialog(owner, {
      title: "另存补丁到项目外的空闲位置",
      defaultPath: "Orbit.patch",
      filters: [{ name: "补丁", extensions: ["patch"] }],
    });
    if (save.canceled || !save.filePath) return { data: false };
    const view = await call({ op: "patchInspect", ticket: cmd.ticket });
    if (
      owner !== win ||
      worker !== session ||
      !save.filePath.endsWith(".patch")
    )
      throw new Problem("请重新预览并选择 .patch 文件");
    try {
      writeFileSync(save.filePath, view.diff, { flag: "wx", mode: 0o600 });
    } catch {
      throw new Problem("文件已存在或无法写入，请另选空闲位置");
    }
    return { data: true };
  }
  if (cmd.op === "patchDecide" && cmd.approve) {
    const session = worker;
    const view = await call({ op: "patchInspect", ticket: cmd.ticket });
    if (!view.canWrite || session !== worker)
      throw new Problem("当前无法安全应用，请保留补丁");
    const approved = await confirmDesktop(
      "仅应用以下补丁到工作树？",
      [
        view.project,
        ...view.paths,
        "目标 " + view.target,
        "保留暂存区，不执行测试。中断时可能仅写入部分文件。",
      ].join("\n"),
    );
    if (worker !== session) throw new Problem("引擎已变更，许可失效");
    return {
      data: await call(
        { ...cmd, approve: approved },
        approved ? view.target : undefined,
      ),
    };
  }
  if (cmd.op === "chatDevelopmentPublish" || cmd.op==="chatRecoverWrite") {
    const source = worker, target = win;
    if (!source || !target || target.isDestroyed()) throw new Problem("请打开主窗口");
    const label = cmd.op==="chatRecoverWrite" ? (cmd.action==="archive"?"已人工核对，归档此提醒":cmd.action==="cleanup"?"完成已确认的回写清理":"在本机恢复回写前状态") : cmd.action.kind === "restore" ? "恢复回写前状态" :
      cmd.action.kind === "continue" ? "继续回写" : "写回原项目";
    const data = await nativeDialogs.publish(label, {
      current: () => worker === source && win === target && !target.isDestroyed() && !quitting,
      preview: () => call(cmd, "preview"),
      show: options => dialog.showMessageBox(target, options),
      submit: action => call(cmd, action),
    });
    return { data };
  }
  if (cmd.op === "chatNativeDecision") {
    const source = worker, target = win;
    if (!source || !target || target.isDestroyed()) throw new Problem("审批窗口不可用");
    if (cmd.file === undefined) return { data: await call(cmd, "deny") };
    await nativeDialogs.confirm(cmd.nonce, {
      current: () => worker === source && target === win && !target.isDestroyed() && !quitting,
      preview: () => call(cmd, "preview"),
      show: options => dialog.showMessageBox(target, options),
      submit: action => call(cmd, action),
    });
    return { data: undefined };
  }
  if (cmd.op === "chatStorage") {
    const target = win, source = worker;
    if (!target || !source) throw new Problem("请打开主窗口");
    if (cmd.action === "pick") {
      const result = await dialog.showOpenDialog(target, {
        title: "选择聊天副本的存储位置",
        message: "在所选位置创建 Orbit Sessions，存放已有和新增的聊天、附件与图片副本。",
        properties: ["openDirectory", "createDirectory"],
      });
      if (win !== target || target.isDestroyed() || worker !== source)
        throw new Problem("窗口或引擎已变化，请重新选择存储位置");
      if (result.canceled || !result.filePaths.length)
        return { data: await call({ op: "chatStorage", action: "read" }) };
      return { data: await call(cmd, result.filePaths[0]) };
    }
    const data = await call(cmd);
    if (cmd.action === "open" && await shell.openPath(data.path))
      throw new Problem("无法打开聊天副本目录，请检查目录权限");
    return { data };
  }
  if (cmd.op === "chatFolderReveal") {
    // 页面只传绑定编号。定位前由引擎重新校验所属项目、目录身份及可读性。
    const [project] = await call({ op: "chatFolders", projectId: cmd.projectId });
    const folder = project?.folders.find((f) => f.id === cmd.folderId);
    if (!folder?.available) throw new Problem("源文件夹不可用，请检查项目绑定");
    shell.showItemInFolder(folder.path);
    return { data: undefined };
  }
  if (cmd.op === "chatWorktreeOpen") {
    const path = await call(cmd);
    if (await shell.openPath(path)) throw new Problem("无法打开工作树目录");
    return { data: path };
  }
  if (cmd.op === "chatWorktree" || cmd.op === "chatAccessSet") {
    const source = worker,
      target = win;
    if (!source || !target) throw new Problem("请打开主窗口");
    // 预览票据始终留在两个受信进程之间。窗口没有提交路径和确认状态的接口。
    const preview = await call(cmd, "preview");
    if (worker !== source || target !== win || target.isDestroyed())
      throw new Problem("窗口已变化，请重新授权");
    // 当前工作区的常规审批沿用引擎校验和一次性票据，无需再弹系统确认框。
    const workspace = cmd.op === "chatAccessSet" && cmd.mode === "direct" &&
      !cmd.worktree && cmd.approval !== "full";
    const accepted = workspace || await confirmDesktop(projectConfirmation(cmd), preview.detail);
    if (worker !== source || target !== win || target.isDestroyed())
      throw new Problem("窗口已变化，请重新授权");
    return {
      data: await call(
        cmd,
        (accepted ? "accept:" : "cancel:") + preview.ticket,
      ),
    };
  }
  if (cmd.op === "chatProjectSend") return { data: await call(cmd, "desktop") };
  if (cmd.op === "chatFolderPick") {
    if (!win) throw new Problem("请打开主窗口");
    const target = win, source = worker;
    const result = await dialog.showOpenDialog(target, {
      title: cmd.single ? "重新选择项目源文件夹" : "添加项目源文件夹",
      properties: cmd.single ? ["openDirectory"] : ["openDirectory", "multiSelections"],
    });
    if (result.canceled || !result.filePaths.length) return { data: [] };
    if (win !== target || target.isDestroyed() || worker !== source)
      throw new Problem("窗口或引擎已变化，请重新选择源文件夹");
    // 只有原生对话框可提交路径，页面保存时只回传本次编辑取得的编号。
    return { data: await call(cmd, result.filePaths) };
  }
  if (
    cmd.op === "knowledgeBind" ||
    cmd.op === "capTrust" ||
    (cmd.op === "capPreview" && ["directory", "single"].includes(cmd.from.kind))
  ) {
    if (!win) throw new Problem("请打开主窗口");
    const target = win,
      source = worker;
    let selected: string;
    if (cmd.op === "capTrust") {
      const result = await dialog.showMessageBox(target, {
        type: "warning",
        message: "已独立核对工具实现或只读账号权限？",
        detail: [
          cmd.tool.label,
          cmd.tool.name,
          cmd.tool.key,
          cmd.proof,
          "服务自报只读不能作为依据。此记录不替代逐次调用审批。",
        ].join("\n"),
        buttons: ["取消", "登记核验"],
        defaultId: 0,
        cancelId: 0,
      });
      if (result.response !== 1) throw new Problem("已取消核验");
      selected = "confirmed:" + cmd.tool.key;
    } else {
      const result = await dialog.showOpenDialog(target, {
        title:
          cmd.op === "knowledgeBind"
            ? "授权当前项目本次使用 Markdown 与文本目录"
            : "预览技能来源",
        properties: [
          cmd.op === "capPreview" && cmd.from.kind === "single"
            ? "openFile"
            : "openDirectory",
        ],
      });
      if (result.canceled || !result.filePaths[0]) return { data: null };
      selected = result.filePaths[0];
    }
    if (win !== target || target.isDestroyed() || worker !== source)
      throw new Problem("窗口或引擎已变化");
    return { data: await call(cmd, selected) };
  }
  // 所有构建都经过原生确认，禁止仅靠渲染层传入的标志提交。取消为默认选项。
  // 目录授权只可由原生选择器产生，不接受网页传入的路径。
  if (cmd.op === "portableWrite" || cmd.op === "portableInspect") {
    if (!win) throw new Problem("请打开主窗口");
    const target = win,
      source = worker;
    const result = await dialog.showOpenDialog(
      target,
      cmd.op === "portableWrite"
        ? {
            title:
              cmd.period === "单次"
                ? "选择加密备份目录"
                : "选择首次和周期备份的目录",
            properties: ["openDirectory", "createDirectory"],
          }
        : {
            title: "选择 Orbit 加密备份",
            properties: ["openFile"],
            filters: [{ name: "Orbit 备份", extensions: ["orbit"] }],
          },
    );
    if (result.canceled || !result.filePaths[0]) return { data: null };
    if (win !== target || target.isDestroyed() || worker !== source)
      throw new Problem("窗口或引擎已变化，请重新选择");
    return { data: await call(cmd, result.filePaths[0]) };
  }
  if (cmd.op === "upgradeStatus") {
    const f = await call({ op: "diagnosticFacts" });
    const s = await call({ op: "portableStatus" });
    const local = services.list().filter((x) => services.inUse(x.id)).length;
    return {
      data: {
        database: f.database,
        quick: f.quick,
        checks: f.running + f.queued,
        flows: f.flows,
        messages: f.generating,
        builds: f.jobs,
        services: local,
        unconfirmed: f.unconfirmed,
        backup: s.receipts[0]?.time,
        active:
          local +
          f.running +
          f.queued +
          f.flows +
          f.generating +
          f.jobs +
          Number(s.running),
      },
    };
  }
  if (cmd.op === "updateCheck") return { data: await releases.check() };
  if (cmd.op === "updatePage" || cmd.op === "updateDownload") {
    if (cmd.op === "updateDownload") {
      const item = releases.get(cmd.ticket);
      if (!item.newer) throw new Problem("未发现可升级版本");
      await shell.openExternal(item.url);
    } else await shell.openExternal(releasePage);
    return { data: undefined };
  }
  if (cmd.op === "updateVerify") {
    if (!win) throw new Problem("请打开主窗口");
    const { asset } = releases.get(cmd.ticket);
    const result = await dialog.showOpenDialog(win, {
      title: "选择已下载的 " + asset.name,
      filters: [{ name: "Orbit 安装包", extensions: [mac ? "dmg" : "exe"] }],
      properties: ["openFile"],
    });
    if (result.canceled || !result.filePaths.length) return { data: null };
    releases.get(cmd.ticket);
    return { data: await verifyRelease(result.filePaths[0], asset) };
  }
  if (cmd.op === "diagnosticPreview") {
    const facts = await call({ op: "diagnosticFacts" });
    return {
      data: diagnostics.create(
        facts,
        {
          version: app.getVersion(),
          packaged: app.isPackaged,
          system: process.platform + " " + release() + " " + process.arch,
          runtime: process.versions.electron,
          permission: await authorization(),
          encrypted: await safeStorage.isAsyncEncryptionAvailable(),
          boot:
            app.isPackaged &&
            app.getLoginItemSettings(mac ? {} : { args: [bootArg] })
              .openAtLogin,
          services: services.list().filter((x) => services.inUse(x.id)).length,
        },
        Date.now(),
      ),
    };
  }
  if (cmd.op === "diagnosticExport") {
    if (!win) throw new Problem("请打开主窗口");
    diagnostics.read(cmd.ticket, Date.now());
    const result = await dialog.showSaveDialog(win, {
      title: "导出脱敏诊断",
      defaultPath: "Orbit-diagnostics-" + Date.now() + ".txt",
      filters: [{ name: "文本", extensions: ["txt"] }],
    });
    if (result.canceled || !result.filePath) return { data: false };
    if (!result.filePath.toLowerCase().endsWith(".txt"))
      throw new Problem("请选择 .txt 文件");
    const report = diagnostics.read(cmd.ticket, Date.now());
    try {
      writeFileSync(result.filePath, report, {
        flag: "wx",
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      throw new Problem("导出失败，请更换文件名并核对目录权限");
    }
    diagnostics.clear(cmd.ticket);
    return { data: true };
  }
  if (cmd.op === "shortcutGet")
    return { data: { key: acceleratorKey, error: shortcutError } };
  if (cmd.op === "shortcutSave") {
    const prior = acceleratorKey;
    bindShortcut(cmd.key);
    try {
      await call(cmd);
    } catch (e) {
      bindShortcut(prior);
      throw e;
    }
    return { data: undefined };
  }
  if (cmd.op === "serviceStatus") return { data: services.list() };
  if (cmd.op === "serviceScripts") {
    const path = await call({ op: "repoOpen", id: cmd.id, app: "目录" });
    return { data: await scripts(path) };
  }
  if (cmd.op === "serviceSave" || cmd.op === "serviceRemove") {
    const id = cmd.op === "serviceSave" ? cmd.data.id : cmd.id;
    if (services.inUse(id)) throw new Problem("请先停止此实例");
    return { data: await call(cmd) };
  }
  if (cmd.op === "serviceStart") {
    const spec = await call({ op: "serviceInfo", id: cmd.id });
    await services.start(spec.path, spec.data, async (summary) => {
      if (!(await confirmDesktop("启动本地服务？", summary))) return false;
      if (
        JSON.stringify(spec) !==
        JSON.stringify(await call({ op: "serviceInfo", id: cmd.id }))
      )
        throw new Problem("服务配置已更改，请重新核对");
      return true;
    });
    return { data: undefined };
  }
  if (cmd.op === "serviceStop") {
    services.stop(cmd.id);
    return { data: undefined };
  }
  if (
    cmd.op === "ruleSave" &&
    cmd.enabled &&
    (cmd.data.logs || cmd.data.relay)
  ) {
    const { kind, name, logs, relay, task, space, job } = cmd.data;
    const rows = [
      name + " · " + kind,
      task ? "检查任务 " + task : "所选来源",
      space ? "需求 " + space : "",
      job ? "Job " + job : "",
      logs ? "按失败事件读取阶段与脱敏错误行，仅本机分析" : "",
      relay
        ? "Telegram 机器人 " +
          relay.botId +
          " → 已绑定私聊 " +
          relay.owner +
          "，字段 " +
          relay.fields.join("、")
        : "",
    ];
    if (
      !(await confirmDesktop(
        "启用规则并授予所列权限？",
        redact(rows.filter(Boolean).join("\n")),
      ))
    )
      throw new Problem("已取消，原有规则保持不变");
  }
  if (cmd.op === "briefExport") {
    if (!win) throw new Problem("请打开主窗口");
    const save = await dialog.showSaveDialog(win, {
      title: "导出草稿",
      defaultPath: "Orbit-草稿.md",
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (save.canceled || !save.filePath) return { data: false };
    if (!save.filePath.toLowerCase().endsWith(".md"))
      throw new Problem("请使用 .md 文件名");
    writeFileSync(save.filePath, cmd.text, { encoding: "utf8", mode: 0o600 });
    return { data: true };
  }
  if (cmd.op === "repoGrant") throw new Problem("请通过目录选择器授权");
  if (cmd.op === "repoSelect") {
    if (!win) throw new Problem("请打开主窗口");
    const result = await dialog.showOpenDialog(win, {
      title: "选择仓库或包含多个项目的目录",
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths.length) return { data: [] };
    return { data: await call({ op: "repoGrant", path: result.filePaths[0] }) };
  }
  if (cmd.op === "repoOpen") {
    const path = await call(cmd);
    if (cmd.app === "目录") {
      if (await shell.openPath(path)) throw new Problem("无法打开目录");
    } else {
      const ide = cmd.app === "WebStorm";
      const exe = mac ? "/usr/bin/open" : ide ? "webstorm64.exe" : "wt.exe";
      const args = mac
        ? ["-a", ide ? "WebStorm" : "Terminal", path]
        : ide
          ? [path]
          : ["-d", path];
      await new Promise<void>((resolve, reject) => {
        const child = launchLocal(exe, args, {
          windowsHide: true,
          stdio: "ignore",
          detached: true,
        });
        const fail = () =>
          reject(new Problem("未能打开应用，请检查是否已安装并可从命令行启动"));
        child.once("error", fail);
        if (mac)
          child.once("exit", (code) => (code === 0 ? resolve() : fail()));
        else
          child.once("spawn", () => {
            child.unref();
            resolve();
          });
      });
    }
    return { data: path };
  }
  if (cmd.op === "ciSubmit") {
    const state = await call({ op: "state" });
    const a = state.auths.find(
      (a) => a.id === cmd.authId && a.s === jenkins && a.user === cmd.user,
    );
    if (!a || !win || win.isDestroyed())
      throw new Problem("请重新选择 Jenkins 服务");
    const { prod, name, reason } = detectEnvironment(
      cmd.job,
      cmd.values,
      state.buildMappings?.find((x) => mappingKey(x) === mappingKey(cmd)),
    );
    if (prod && !cmd.production) throw new Problem("请先确认生产环境");
    const source = worker;
    const target = win;
    const { response } = await dialog.showMessageBox(target, {
      type: prod ? "warning" : "question",
      buttons: ["取消", prod ? "确认生产构建" : "确认构建"],
      defaultId: 0,
      cancelId: 0,
      message: prod
        ? "再次确认向生产环境提交构建？"
        : "确认提交 Jenkins 构建？",
      detail: [
        a.name + " · " + a.user,
        name + " · " + reason,
        a.host,
        cmd.job.join(" / "),
        ...Object.entries(cmd.values).map(([k, v]) => k + " = " + v),
      ].join("\n"),
    });
    if (
      response !== 1 ||
      source !== worker ||
      target !== win ||
      target.isDestroyed()
    )
      return { data: null };
    return { data: await call(cmd) };
  }
  if (cmd.op === "dwsNoticeTest" || cmd.op === "noticeTest") {
    const snapshot = await call({ op: "state" });
    if (!snapshot.prefs.alerts) throw new Problem("请先在设置中启用系统通知");
    const permission = await authorization();
    if (permission === "已拒绝" || permission === "不支持")
      throw new Problem("系统通知" + permission);
    await notify(
      (cmd.op === "noticeTest" ? "test:" : "dws:") + randomUUID(),
      "这是一条测试提醒，真实提醒不展示消息正文。",
    );
    return { data: "已请求测试通知，请检查系统通知中心" };
  }
  if (cmd.op === "permission")
    return {
      data: {
        system: Notification.isSupported(),
        permission: await authorization(),
        encrypted: await safeStorage.isAsyncEncryptionAvailable(),
        boot:
          app.isPackaged &&
          app.getLoginItemSettings(mac ? {} : { args: [bootArg] }).openAtLogin,
      },
    };
  if (cmd.op === "scheduleMenu") {
    const owner = win;
    // 按右键时读取最新调度状态，避免沿用托盘延迟刷新前的开关值。
    const paused = online && (await call({ op: "trayState" })).prefs.pause;
    if (owner && owner === win && !owner.isDestroyed())
      Menu.buildFromTemplate(scheduleItems(paused)).popup({ window: owner });
    return { data: null };
  }
  if (cmd.op === "tray") {
    tray.popUpContextMenu();
    return { data: null };
  }
  if (cmd.op === "pref" && cmd.data.auto !== undefined) {
    if (!app.isPackaged) throw new Problem("请使用安装包配置登录自启");
    app.setLoginItemSettings({
      openAtLogin: cmd.data.auto,
      ...(!mac ? { args: [bootArg] } : {}),
    });
    if (
      app.getLoginItemSettings(mac ? {} : { args: [bootArg] }).openAtLogin !==
      cmd.data.auto
    )
      throw new Problem("系统未允许登录自启，请检查系统设置");
  }
  return { data: await call(cmd) };
}
/** 托盘在无窗口时依旧存在，显式退出时等待引擎持久化。 */
function launch() {
  // Electron 启动时用原包名初始化 macOS 凭据服务，等 ready 后再设置菜单与关于面板的名称。
  app.setName(productName);
  app.setAboutPanelOptions({
    applicationName: productName + " by Async",
    applicationVersion: app.getVersion(),
    iconPath: appIcon,
  });
  if (mac && !app.isPackaged) app.dock?.setIcon(appIcon);
  app.setAppUserModelId("com.asynchub.desktop");
  session.defaultSession.setPermissionRequestHandler((_w, _p, reply) =>
    reply(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
  const icon = nativeImage
    .createFromPath(mac ? join(iconDir, "trayTemplate.png") : appIcon)
    .resize({ width: 18, height: 18 });
  if (mac) icon.setTemplateImage(true);
  tray = new Tray(icon);
  if (!mac) tray.on("click", () => openWindow());
  menu();
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(mac ? [{ role: "appMenu" as const }] : []),
      { role: "editMenu" },
      { role: "windowMenu" },
      {
        label: "工作台",
        submenu: [
          {
            label: "显示主窗口",
            accelerator: "CmdOrCtrl+Shift+O",
            click: () => openWindow(),
          },
          {
            label: "退出 " + productName,
            accelerator: "CmdOrCtrl+Q",
            click: () => app.quit(),
          },
        ],
      },
    ]),
  );
  ipcMain.handle("hub:call", receive);
  powerMonitor.on("resume", () => worker?.postMessage({ kind: "resume" }));
  app.on("activate", () => openWindow());
  spawn();
  // 手动启动时窗口与引擎并行准备。登录自启和引擎重启均不弹窗。
  const hidden =
    process.argv.includes(bootArg) ||
    (mac && app.getLoginItemSettings().wasOpenedAtLogin);
  if (!hidden) openWindow();
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => openWindow());
  app.on("window-all-closed", () => {});
  app.on("before-quit", (e) => {
    stopDictation();
    mini.disconnect();
    globalShortcut.unregisterAll();
    services.close();
    if (!worker) return;
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    nativeDialogs.close();
    online = false;
    worker.postMessage({ kind: "stop" });
    setTimeout(() => worker?.kill(), 4000).unref();
  });
  void app.whenReady().then(launch);
}
