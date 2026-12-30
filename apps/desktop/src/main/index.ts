import { development, openDialog, safeStorage, saveDialog } from "./app/profile";
import { developmentEnvironment, restrictDevelopmentDownloads } from "./app/development";
import { verifyDevelopment } from "@orbit/protocol/data/development-profile";
import { developmentId, developmentName, developmentProfileExit } from "@orbit/protocol/data/development-mode";
import {desktopLabels,displayLocale} from "../desktop-language";
import { applyWindowEffects } from "./app/desktop-appearance";
import { DesktopCommands } from "./app/desktop-commands";
import { Frontmost } from "./system/frontmost";
import { saveRecording } from "./system/desktop-media";
import { Dictation, speechBridge } from "./voice/dictation";
import { MiniWindow } from "./app/mini-window";
import { NativeDialogs } from "./system/native-dialog";
import { marketURL } from "@orbit/protocol/extensions/orbit-market";
import { OrbitBrowser } from "./browser/browser-host";
import { runTerminal,terminalSpec,openDocument,spaceAction } from "./system/local-actions";
import { replyFile } from "./app/reply-actions";
import { Releases, verifyRelease } from "./app/updates";
import { releaseIdentity } from "./app/release-signature";
import { ReleaseWatch } from "./app/release-watch";
import { DiagnosticPreview } from "./app/diagnostic";
import { listLocalFonts } from "./system/local-fonts";
import { localVoices, voiceExample } from "./voice/local-voices";
import { release } from "node:os";
import { LocalServices, scripts } from "./system/services";
import { accelerator, redact } from "@orbit/protocol";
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
  screen,
  session,
  shell,
  utilityProcess,
  type UtilityProcess,
} from "electron";
import { spawn as launchLocal } from "node:child_process";
import { describeAction } from "./app/recent";
import { EngineMonitor } from "./app/engine-host";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import {
  request,
  releasePage,
  Problem,
  proxyTargets,
  proxyConsent,
  message,
  engineWriterExit,
  newerDatabaseExit,
  backupFailedExit,
  migrationFailedExit,
  supportsServiceOrigin,
  type Request,
  type Snapshot,
  type RecentAction,
  type Result,
} from "@orbit/protocol";

const mac = process.platform === "darwin";
const productName = development ? developmentName : "Orbit";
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
  dictation.wave("stop");
}
const mini = new MiniWindow(ui, () => call({ op: "desktopPulse" }), openWindow);
const bootArg = "--login-start";
const database = join(app.getPath("userData"), "hub.sqlite");
// 窗口尺寸按本机配置目录隔离，任务引擎退出后主进程仍可保存。
const sizeFile = join(app.getPath("userData"), "window-size.json");
const minWidth = 920;
const minHeight = 640;
let win: BrowserWindow | null = null,
  tray: Tray | undefined,
  worker: UtilityProcess | undefined;
let quitting = false,
  online = false,
  crashes = 0,
  hinted = false,
  focusRun: string | undefined;
// 只让首屏快照等待当前引擎打开本机数据库，其他离线命令仍立即失败。
let engineReady = Promise.resolve();
const engineMonitor=new EngineMonitor();
// 应用缩放只影响主窗口，托盘重开时恢复已校验的本机值。
let zoomFactor = 1;
let refreshTimer: NodeJS.Timeout | undefined;
// 原生回调只可用于主窗口本次发起的登录。过期或取消后禁止继续打开授权页。
let loginAttempt: string | undefined;
const jobs = new Map<
  string,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();
// 按审批编号取消原生弹窗，避免其他会话的终态关闭当前确认。
const nativeDialogs = new NativeDialogs();
const notices = new Map<string, Notification>();
// 等待答复期间只投递一条。用唯一标记防止授权查询结束后撤回的通知又被投递。
const waitingNotices = new Map<string, symbol>();
const frontmost = new Frontmost();
const commands = new DesktopCommands(globalShortcut, (name,hold) => {
  if (!online || quitting) return;
  if (name === "桌面全局唤起") {
    void mini.action("toggle").catch(() => {});
    return;
  }
  if (name === "全局唤起语音聊天" && frontmost.consume(() => win && !win.isDestroyed() && !win.isFocused() ? dictation.frontmost() : undefined)) {
    openWindow();
    return;
  }
  // 其他应用中松开按住键时当前窗口可能收不到 keyup，先聚焦并要求用户重新按住。
  if(hold&&(name==="全局听写"||name==="全局唤起语音聊天")&&!win?.isFocused()){
    openWindow("desk:key:准备听写");
    return;
  }
  openWindow("desk:key:" + name);
}, (key) => dictation.pair(key));
const services = new LocalServices(() => emit("refresh"));
let acceleratorKey = "关闭",
  shortcutError = "";
/** 保留可用的旧快捷键直到新组合注册成功，禁止接收任意快捷键。 */
function bindShortcut(raw: string) {
  const key = accelerator.parse(raw);
  if (development && key !== "关闭") throw new Problem("隔离开发版不占用系统快捷键");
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
type WorkerResult<T extends Request, P> = T extends {op:"ciSubmit"}
  ? P extends "preview" ? {prod:boolean; detail:string; stamp:string} : Result<T>
  : T extends {op:"chatSourceIDE"} ? string : T extends { op:"gitPreparation"|"remoteFile" }
  ? P extends "preview" ? {confirmation:{token:string;detail:string}} : Result<T>
  : T extends { op: "codexLogin" }
  ? Result<T> & { url: string }
  : T extends { op: "chatWorktree" | "chatAccessSet" | "chatNativeDecision" | "chatDevelopmentPublish" | "chatRecoverWrite" | "chatTurnApply" }
    ? P extends "preview"
      ? { ticket: string; detail: string; direct?: boolean; confirmScript?:boolean; confirmFetch?:boolean; confirmSnapshot?:boolean; askCreate?:boolean }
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
// 显式关闭托盘仅隐藏入口，任务、热键和二次启动唤起均保持不变。
let menuLanguage="";
let trayEnabled=true;
let trayMenu:Menu|undefined;
let caption=desktopLabels("zh-CN");
/** 设置切换时重建原生菜单以同步主窗口语言，系统编辑与窗口角色由平台本地化。 */
function setMenus(locale:string) {
  menuLanguage=locale;
  caption=desktopLabels(locale);
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(mac ? [{ role: "appMenu" as const }] : []),
      { role: "editMenu" },
      { role: "windowMenu" },
      {
        label: caption("工作台"),
        submenu: [
          {
            label: caption("显示主窗口"),
            accelerator: "CmdOrCtrl+Shift+O",
            click: () => openWindow(),
          },
          {
            label: caption("退出") + " " + productName,
            accelerator: "CmdOrCtrl+Q",
            click: () => app.quit(),
          },
        ],
      },
    ]),
  );
}
/** 托盘和顶栏右键共用两项调度操作，离线时都禁止提交。 */
function scheduleItems(paused: boolean): Electron.MenuItemConstructorOptions[] {
  return [
    {
      label: caption(online ? "立即检查全部启用任务" : "引擎离线"),
      enabled: online,
      click: () => void perform({ op: "all" }).catch(() => openWindow()),
    },
    {
      label: caption(paused ? "恢复全局调度" : "暂停全局调度"),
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
  const options=snapshot?.prefs.appliedPreferences;
  if(snapshot)trayEnabled=options?.menuBar!==false;
  const locale=snapshot||!menuLanguage?displayLocale(options?.language,app.getLocale()):menuLanguage;
  if(locale!==menuLanguage)setMenus(locale);
  const unread=n+" "+caption("条未读");
  trayMenu=Menu.buildFromTemplate([
    {label:caption("打开工作台")+(n?" · "+unread:""),click:()=>openWindow()},
    ...scheduleItems(paused),
    {type:"separator"},
    {label:caption("退出")+" "+productName,click:()=>app.quit()},
  ]);
  if(!trayEnabled){
    tray?.destroy();
    tray=undefined;
    return;
  }
  if(!tray){
    const icon = nativeImage
      .createFromPath(mac ? join(iconDir, "trayTemplate.png") : appIcon)
      .resize({ width: 18, height: 18 });
    if (mac) icon.setTemplateImage(true);
    tray = new Tray(icon);
    if (!mac) tray.on("click", () => openWindow());
  }
  tray.setToolTip(productName+" · "+(online?(paused?caption("已暂停"):unread):caption("引擎离线")));
  tray.setContextMenu(trayMenu);
}
/** 合并同一轮的多个变更，避免重复刷新托盘和工作台。 */
function refresh() {
  if (refreshTimer || quitting) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = undefined;
    if (!online) return;
    try {
      const source=worker;
      const snapshot = await call({ op: "trayState" });
      if (quitting||worker!==source) return;
      configureUpdates(snapshot.prefs);
      menu(snapshot);
      applyWindowEffects(win, snapshot.prefs, appIcon);
      if (!snapshot.prefs.alerts || (snapshot.prefs.appliedPreferences?.answerNotice === "从不" &&
          (!snapshot.prefs.miniPet || snapshot.prefs.miniPet === "none" ||
           !["始终", "仅在后台"].includes(String(snapshot.prefs.appliedPreferences?.pendingNotice))))) dismissAnswers();
      orbitBrowser.configure(snapshot.prefs);
      mini.configure(
        !!snapshot.prefs.keepAwake,
        snapshot.prefs.miniPinned !== false,
        snapshot.prefs.miniPet && snapshot.prefs.miniPet !== "none"
          ? (snapshot.prefs.petSize ?? 60)
          : 0,
        snapshot.prefs.customPet,
      );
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
    if (development) verifyDevelopment(development.root, development.id);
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
  refresh();
  w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  w.webContents.on("will-navigate", (e) => e.preventDefault());
  w.webContents.on("will-attach-webview", (e) => e.preventDefault());
  w.on("blur", stopDictation);
  w.on("hide", stopDictation);
  w.webContents.on("did-start-navigation", stopDictation);
  w.webContents.on("did-start-navigation", () => frontmost.cancel());
  w.webContents.on("render-process-gone", () => frontmost.cancel());
  w.on("closed", () => frontmost.cancel());
  w.webContents.on("render-process-gone", stopDictation);
  w.webContents.on("did-start-navigation", revokeProxyProbe);
  w.webContents.on("render-process-gone", revokeProxyProbe);
  w.on("closed", revokeProxyProbe);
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
        buttons: [trayEnabled ? "关闭到托盘" : "关闭窗口", "取消"],
        cancelId: 1,
        title: productName,
        message: "关闭窗口后，任务仍会运行",
        detail: `关闭窗口会中止项目生成并撤销目录授权，保留已保存的开发成果。${trayEnabled?"可从系统托盘重新打开工作台。":"再次启动 Orbit 可打开主窗口。"}选择“退出 ${productName}”可停止后台调度。`,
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
      mini.release();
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
  if (development || !Notification.isSupported()) return "不支持";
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
/** 已回答、断开及关闭提醒时立即撤下待答提醒。 */
function dismissAnswers(id?: string) {
  for (const key of id ? [id] : waitingNotices.keys()) {
    waitingNotices.delete(key);
    notices.get(key)?.close();
    notices.delete(key);
  }
}
/** 记录系统是否接收通知。点击后显示对应检查，未读状态由用户操作决定。 */
async function notify(id: string, text: string, backgroundOnly = false) {
  if (development) return;
  // 钉钉和构建提醒都没有查询任务执行记录，不写入任务回执。
  const dws = id.startsWith("dws:");
  const build = id.startsWith("ci:");
  const review = id.startsWith("review:");
  const ticket = waitingNotices.get(id);
  const localNotice = !!ticket || id.startsWith("chat:") || id.startsWith("test:");
  const source = worker;
  const [permission, preferences] = await Promise.all([
    authorization(),
    call({ op: "trayState" }).then((s) => s.prefs, () => undefined),
  ]);
  if (ticket && waitingNotices.get(id) !== ticket) return;
  const sound = !preferences ? "none" : preferences.useNoticeAudio && preferences.noticeAudio
    ? "custom" : preferences.notificationSound ?? "system";
  if (source !== worker || quitting || (backgroundOnly && win?.isFocused())) return;
  let settled = false;
  // 未回执不能判定失败。区分结果未知，避免重复发送已展示的摘要。
  const timer = setTimeout(() => {
    receipt(undefined);
    if (ticket) return;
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
  if (permission === "已拒绝" || permission === "不支持" ||
      (permission === "尚未询问" && preferences?.appliedPreferences?.requestNotice === false)) {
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
      silent: sound !== "system",
    });
    notices.set(id, n);
    n.once("click", () => {
      if (!ticket || waitingNotices.get(id) === ticket)
        openWindow(id.startsWith("test:") ? undefined : id.replace(/^answer:/, "chat:"));
      notices.delete(id);
    });
    n.once("close", () => { if (notices.get(id) === n) notices.delete(id); });
    n.once("failed", () => {
      receipt(false);
      notices.delete(id);
    });
    n.once(
      "show",
      () =>
        void authorization().then((state) => {
          if (
            !settled &&
            source === worker &&
            !quitting &&
            (!ticket || waitingNotices.get(id) === ticket) &&
            state !== "已拒绝" &&
            sound !== "none" &&
            sound !== "system"
          )
            emit("tone", sound);
          receipt(state !== "已拒绝");
        }),
    );
    n.show();
  } catch {
    receipt(false);
  }
}
/** 启动单写入进程并限制连续崩溃重启次数。 */
function spawn() {
  if (quitting||worker) return;
  const child = utilityProcess.fork(join(__dirname, "engine.cjs"), [], {
    serviceName: productName + " Engine",
    ...(development ? { env: developmentEnvironment(development) } : {}),
  });
  worker = child;
  const instance=engineMonitor.start();
  let delayed=false;
  // 只通知警告状态的变化，心跳周期不触发全局快照或打断对话滚动。
  const watch=setInterval(()=>{
    if(child!==worker||quitting)return;
    const next=engineMonitor.status().state==="心跳延迟";
    if(delayed===next)return;
    delayed=next;
    emit("engineHealth");
  },1000).unref();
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
      case "engineBeat":
        if(online)engineMonitor.accept(m.beat);
        break;
      case "ready": {
        if(online||!engineMonitor.accept(m.beat,m.recovered))return;
        online = true;
        finishStartup();
        if (!development) void call({ op: "shortcutGet" })
          .then((value) => {
            if (!quitting) bindShortcut(value.key);
          })
          .catch(() => {
            shortcutError = "系统快捷键未注册，请检查冲突并重新设置";
          });
        if (!development) void call({op:"trayState"}).then(({prefs}) => {
          if (online && !quitting && child === worker) void commands.install(prefs);
        }).catch(() => {});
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
      case "mcpConsent": {
        const attempt = loginAttempt;
        const started = Date.now();
        /** 必须先告知目标服务器和权限范围，再单独核对最终的 OAuth 站点。 */
        async function approveLogin() {
          if (!attempt || !win || win.isDestroyed() || typeof m.detail !== "string") return false;
          const page = typeof m.url === "string" ? URL.parse(m.url) : null;
          if (m.url !== undefined && (!page || page.protocol !== "https:" || page.username || page.password))
            return false;
          const allowed = await confirmDesktop(page ? "在浏览器中打开第三方登录页？" : "向此服务器发起 OAuth 授权？",
            m.detail + "\n" + (page ? "请核对授权站点 · " + page.origin :
              "将请求服务器注册客户端并重新检查连接。登录信息由本机 Codex 管理，不会启用工具或调用工具。"));
          if (!allowed || child !== worker || quitting || loginAttempt !== attempt || Date.now()-started >= 59000)
            return false;
          if (page) await shell.openExternal(page.href);
          return true;
        }
        void approveLogin().catch(() => false).then((ok) => {
          if (worker === child && !quitting) child.postMessage({kind:"mcpConsent", id:m.id, ok});
        });
        break;
      }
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
      case "answerNotice": {
        const key = "answer:" + m.id;
        if (!m.active) dismissAnswers(key);
        else if (!waitingNotices.has(key)) {
          waitingNotices.set(key, Symbol());
          void notify(key, "对话等待你回答问题", m.backgroundOnly);
        }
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
    clearInterval(watch);
    if (child !== worker) return;
    engineMonitor.exit(instance,code);
    releaseWatch.disconnect();
    finishStartup();
    worker = undefined;
    stopDictation();
    mini.disconnect();
    dismissAnswers();
    frontmost.cancel();
    commands.close();
    nativeDialogs.close();
    online = false;
    for (const job of jobs.values()) job.reject(new Problem("任务引擎已断开"));
    jobs.clear();
    if (quitting) {
      app.quit();
      return;
    }
    // 有明确恢复步骤时不反复重试，避免多次复制故障库占满磁盘。
    if(code===engineWriterExit){
      dialog.showErrorBox(productName,"未能独占当前数据目录。请核对原引擎是否仍在运行、目录权限和写入锁文件，勿删除锁文件或重复启动。");
      app.quit();
      return;
    }
    if (development && code === developmentProfileExit) {
      dialog.showErrorBox(productName, "开发库、账号或存储目录与当前开发身份不匹配。已停止打开，请保留原目录并核对路径和链接。");
      app.quit();
      return;
    }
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
    instance,
    patchAddon: join(
      app.isPackaged
        ? process.resourcesPath
        : join(app.getAppPath(), "resources"),
      "patch.node",
    ),
    file: database,
    development: development && { root: development.root, id: development.id },
    version: app.getVersion(),
  });
}
const orbitBrowser = new OrbitBrowser(confirmDesktop, () => emit("refresh"), async () => (await call({ op: "trayState" })).prefs, key=>emit("hook","browser-note:"+key));
/** 仅接受当前窗口主框架发起的业务级请求。 */
async function receive(event: Electron.IpcMainInvokeEvent, raw: unknown) {
  try {
    if (orbitBrowser.owns(event)) {
      const cmd = request.parse(raw);
      if (cmd.op !== "browserToolbar") throw new Problem("只允许浏览器工具栏命令");
      return { data: await orbitBrowser.toolbar(cmd.data) };
    }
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
let releaseWatch:ReleaseWatch;
/** 只使用数据库里已经应用的偏好，不根据尚未保存的选项切换发布源。 */
function configureUpdates(prefs:Snapshot["prefs"]){
  const settings=prefs.appliedPreferences;
  releaseWatch.connect(settings?.updateChannel==="测试版",!!settings?.installIdle);
}
const releases = new Releases(
  app.getVersion(),
  process.platform,
  process.arch,
  (input, init) => fetch(input, init),
);
// 保存当前窗口发起的唯一检测，以便在原生确认、联网两个阶段都能撤销。
let probing: { id: string } | undefined;
/** 关闭或重载后，旧页面的授权不可用于新窗口。 */
function revokeProxyProbe() {
  if (!probing) return;
  const { id } = probing;
  probing = undefined;
  void call({ op: "modelProxyHealth", action: { kind: "cancel", id } }).catch(() => {});
}

/** 原生确认只绑定当前供应商、目标地址和用户选中的本次出口。 */
async function checkProxy(cmd: Extract<Request, { op: "modelProxyHealth" }>) {
  const a = cmd.action;
  if (a.kind === "cancel") {
    if (a.id === probing?.id) revokeProxyProbe();
    return [];
  }
  if (probing) throw new Problem("请先完成或取消当前检测");
  const ticket = probing = { id: a.id };
  const owner = win, source = worker;
  try {
    const [providers, current] = await Promise.all([call({ op: "chatProviders" }), call({ op: "chatProxy" })]);
    const target = proxyTargets(providers).find(t => t.providerId === a.providerId && t.model === a.model);
    if (!target || a.current !== current || probing !== ticket || owner !== win || source !== worker)
      throw new Problem("配置已变化，请重新选择代理和模型");
    const detail = [
      target.name + " · " + target.model, "HEAD " + target.endpoint,
      ...a.addresses.map(address => (address === current ? "当前代理 " : "候选代理 ") + address),
      "每个出口仅匿名检测一次，不发送密钥、模型名或对话。代理可见目标主机及未加密的路径。不会切换代理或重发业务请求。",
    ].join("\n");
    if (!await confirmDesktop("仅检测所选模型出口？", detail) || probing !== ticket)
      throw new Problem("已取消检测");
    return await call(cmd, proxyConsent(a, target, current));
  } finally {
    if (probing === ticket) probing = undefined;
  }
}
// 目录授权只认当前窗口的原生选择结果。
let standaloneChoice:{window:BrowserWindow;path:string;stamp:string}|undefined;
/** 统一捕获窗口与托盘提交的操作，任务的实际结果另从引擎日志读取。 */
async function perform(cmd: Request) {
  if (cmd.op === "modelProxyHealth") return { data: await checkProxy(cmd) };
  if(cmd.op==="engineStatus")return {data:engineMonitor.status()};
  if (cmd.op === "orbitMarket") {
    const a=cmd.action;
    if(a.kind==="add"||a.kind==="refresh"){
      const current=await call({op:"orbitMarket",action:{kind:"read"}});
      const location=a.kind==="add"?a.location:current.catalogs.find(x=>x.id===a.source)?.location;
      if(!location||current.revision!==a.revision)throw new Problem("请先刷新市场");
      if(!await confirmDesktop("本次读取公开市场？",marketURL(location)+"\n将匿名读取这份清单并保存到 Orbit，不拉取仓库、不运行脚本、不会安装或升级插件。"))throw new Problem("已取消市场读取");
      return {data:await call(cmd,"confirmed-market")};
    }
    return {data:await call(cmd)};
  }
  if(cmd.op==="workspaceRuntime"){
    const a=cmd.action;
    if(a.kind==="install"){
      if(!win)throw new Problem("请打开主窗口");
      const selected=await openDialog(win,{title:"选择本机 "+a.runtime+" 可执行文件",properties:["openFile"]});
      if(selected.canceled||!selected.filePaths[0])throw new Problem("已取消，原登记未变化");
      const path=await (await import("node:fs/promises")).realpath(selected.filePaths[0]);
      if(!await confirmDesktop("在此主机登记 "+a.runtime+"？",path+"\n将以本机用户身份运行 --version 并替换此主机的原登记。请仅选择可信程序。"))throw new Problem("已取消，原登记未变化");
      return {data:await call(cmd,path)};
    }
    if(a.kind==="run"){
      const item=(await call({...cmd,action:{kind:"inspect"}})).items.find(i=>i.runtime===a.runtime&&i.valid&&i.stamp===a.stamp);
      if(!item||!await confirmDesktop("以系统用户权限运行脚本？",item.path+"\n工作目录 · 系统临时目录。可修改文件、访问网络，请检查源码。\n"+a.code))throw new Problem("未授权或解释器已变化");
      return {data:await call(cmd,"confirmed-runtime")};
    }
    return {data:await call(cmd)};
  }
  if (cmd.op === "nativeMcp") {
    const a = cmd.action;
    if (a.kind !== "login") {
      if (a.kind === "cancel" && a.attempt === loginAttempt) loginAttempt = undefined;
      return { data: await call(cmd) };
    }
    if (loginAttempt) throw new Problem("已在办理第三方登录");
    loginAttempt = a.attempt;
    try {
      return {data: await call(cmd)};
    } finally {
      if (loginAttempt === a.attempt) loginAttempt = undefined;
    }
  }
  if(cmd.op==="localMcp"&&cmd.action.kind!=="list"){
    const operation={save:"保存或替换本机配置",connect:"重新连接并检查工具",run:"使用指定工具",remove:"卸载本机服务器配置",disconnect:"清除连接结果",reset:"重载扩展并清除工具缓存"}[cmd.action.kind];
    const check=await call(cmd,"preview");
    let accepted=false;
    try {
      accepted=!!check.detail&&await confirmDesktop(operation+"？",check.detail);
    } finally {
      if(!accepted&&check.ticket)await call(cmd,"cancel-mcp:"+check.ticket).catch(()=>{});
    }
    if(!accepted)throw new Problem("操作已取消");
    return {data:await call(cmd,check.ticket?"approved-mcp:"+check.ticket:"confirmed-mcp")};
  }
  if (cmd.op === "nativeProvider") {
    const a = cmd.action;
    if (a.kind === "read") return { data: await call(cmd) };
    if (a.kind === "variable") {
      if (!await confirmDesktop("检查本机环境变量？", a.name+"\n只反馈是否存在，不显示或保存变量内容。")) throw new Problem("已取消检查");
      return { data: await call(cmd, "native-confirmed") };
    }
    const current = await call({op:"nativeProvider",host:cmd.host,action:{kind:"read"}});
    const item = current.entries.find(x=>x.id===a.providerId);
    if(!item||!current.managed||current.revision!==a.revision)throw new Problem("请先选择并刷新独立登录目录");
    let file: string|undefined;
    if(a.kind==="gcp"&&a.file){
      const selected=await openDialog({title:"选择 Google Cloud 凭据文件",properties:["openFile"],filters:[{name:"JSON",extensions:["json"]}]});
      if(selected.canceled||!selected.filePaths[0])throw new Problem("已取消选择");
      file=selected.filePaths[0];
    }
    const detail=a.kind==="directory"?"将连接原生提供商读取模型目录，可能消耗服务额度，不发送聊天消息。"+(a.aws?"本次仅使用已选择的 AWS 标准变量 · "+a.aws:""):
      a.kind==="switch"?"仅更改该目录的原生默认值。重建空闲连接，不终止或改绑已有对话。":
      a.kind==="bedrock"?a.region+" · "+(a.profile||"自动认证"):
      a.kind==="gcp"?a.projectId+" · "+a.location+" · "+(file||"默认凭据"):
      "今后可向 "+item.origin+" 发送 "+a.name+" 的凭据。请核对目标域名。";
    if(!await confirmDesktop(a.kind==="directory"?"确认读取提供商目录？":"更改独立目录的原生提供商？",current.target+"\n"+item.name+" ("+item.id+")\n"+(item.origin||item.summary)+"\n"+detail+"\n运行中会话 "+current.running+" 条"))throw new Problem("已取消");
    return {data:await call(cmd,file??"native-confirmed")};
  }
  if(cmd.op==="standaloneChat"&&cmd.action==="apply"){
    const selected=standaloneChoice;standaloneChoice=undefined;
    if(!selected||selected.window!==win||!await confirmDesktop("设置项目外新对话的文件位置？",selected.path+"/Orbit Chats\n将自动保存项目外新对话、图片和附件副本。已有会话不移动。"))throw new Problem("未更改聊天目录");
    return {data:await call(cmd,JSON.stringify([selected.path,selected.stamp]))};
  }
  if(cmd.op==="hostSettings"&&(cmd.action.kind==="open"||cmd.action.kind==="openHandler")){
    const data=await call(cmd);
    const a=cmd.action;
    const file=a.kind==="openHandler"?data.handlers.find(h=>h.id===a.id&&!h.managed)?.file:data.regular?data.path:undefined;
    if(!file||!["hooks.json","config.toml"].includes((await import("node:path")).basename(file))||!await confirmDesktop("在系统编辑器中打开配置？",file+"\\n可能包含敏感配置，请勿外发。"))throw new Problem("未打开配置文件");
    const fs=await import("node:fs");
    if(!fs.lstatSync(file).isFile()||fs.realpathSync(file)!==file||await shell.openPath(file))throw new Problem("文件不可用或没有关联编辑器");
    return {data};
  }
  if(cmd.op==="hostProfile"&&cmd.action.kind==="write"){
    const before=await call({op:"hostProfile",host:cmd.host,action:{kind:"source"}});
    if(!before.source||before.source.revision!==cmd.action.revision)throw new Problem("指令来源已改变，请重新核对");
    if(!await confirmDesktop("写入所选主机指令？",before.source.path+"\n将"+(before.source.exists?"覆盖":"创建")+"该文件，共 "+cmd.action.text.length+" 字符。此主机上的其他 Codex 对话也可能使用新指令。"))throw new Problem("已取消写入");
    return {data:await call(cmd,"confirmed-agents")};
  }
  if (cmd.op === "state") {
    if (!online) await engineReady;
    return { data: { ...(await call(cmd)), recent } };
  }
  let reply: { data: unknown } | undefined;
  try {
    reply = await dispatch(cmd);
    // 站点和文件授权撤回后不能等托盘异步刷新，下一次请求必须按新配置处理。
    if (cmd.op === "pref" && (cmd.data.preferenceDrafts || cmd.data.trustedSites || cmd.data.browserMode)){
      const {prefs}=await call({op:"trayState"});
      orbitBrowser.configure(prefs);
      configureUpdates(prefs);
    }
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
    return cmd.action.kind === "create" ? "创建独立 Git Worktree？" : cmd.action.kind==="run"?"在工作树中执行本地操作？":cmd.action.excess?"确认清理超出保留上限的工作树？":"清理整个 Worktree 目录？";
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
/** 带等待策略的更新与手动校验共用同一份任务、数据库及待确认构建状态。 */
async function upgradeState() {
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
/** 桌面权限和通知由主进程处理，其余命令交给引擎。 */
async function dispatch(cmd: Request) {
  if (cmd.op === "browserControl") return { data: await orbitBrowser.handle(cmd.data) };
  if (cmd.op === "browserToolbar") throw new Problem("请在浏览窗口中操作");
  if (cmd.op === "keyStatus") return {data:{error: commands.error, input:dictation.inputStatus(),microphones:cmd.inputs?dictation.inputs():[]}};
  if (cmd.op === "voiceApp") {
    if(cmd.action === "cancel") {
      frontmost.cancel(cmd.id);
      return {data:""};
    }
    const { prefs } = await call({ op:"trayState" });
    const key=prefs.desktopKeys?.全局唤起语音聊天;
    if(!mac || !win?.isFocused() || !prefs.appliedPreferences?.appContext || !prefs.voiceInput || !key || commands.error)
      throw new Problem("请在 macOS 上启用语音和本次引用，并先应用全局唤起语音聊天快捷键。");
    return { data:await frontmost.arm(cmd.id,()=>confirmDesktop("仅本次引用前台应用？",
      "确认后 30 秒内切换到目标应用，按 "+key+" 仅读取该应用的名称和标识符。不会截屏、读取窗口内容或输入。返回 Orbit 核对后可移除，加入草稿后仍需手动发送。")) };
  }
  if(cmd.op === "pref" && (cmd.data.desktopKeys || cmd.data.voiceInput===false || cmd.data.preferenceDrafts?.appContext===false)) frontmost.cancel();
  if(cmd.op==="waveLevel"){
    if(cmd.action==="start"&&(!await confirmDesktop("仅分析系统音频音量？","需 macOS 系统录制授权。只接收音频振幅，不请求屏幕图像、麦克风，不存盘或发送。停止或离开窗口即释放。")||!win?.isFocused()))return {data:-1};
    return {data:dictation.wave(cmd.action)};
  }
  if (cmd.op === "saveRecording") return {data:await saveRecording(win,cmd)};
  if (cmd.op === "transcribeRecording") {
    if (!win?.isFocused()) throw new Problem("请在当前主窗口开始本机转录。");
    const {prefs} = await call({op:"trayState"});
    return {data: await dictation.transcribe(cmd.id,cmd.bytes,prefs)};
  }
  if (cmd.op === "pref" && (cmd.data.desktopKeys || cmd.data.bindings ||
      cmd.data.snapshotEnabled !== undefined || cmd.data.voiceInput !== undefined ||
      cmd.data.miniPet !== undefined || cmd.data.preferenceDrafts?.snapshotMode ||
      cmd.data.preferenceDrafts?.inAppKey || cmd.data.preferenceDrafts?.dictationMode)) {
    const {prefs} = await call({op:"trayState"});
    const next = {...prefs,...cmd.data,appliedPreferences:{...prefs.appliedPreferences,...cmd.data.preferenceDrafts}};
    commands.check(next,acceleratorKey);
    if (cmd.data.voiceInput === false) stopDictation();
    if (development && cmd.data.desktopKeys) throw new Problem("隔离开发版不占用系统快捷键");
    return {data: development ? await call(cmd) : await commands.install(next,()=>call(cmd))};
  }
  if (cmd.op === "localVoices") return { data: await localVoices() };
  if (cmd.op === "voiceExample") return { data: await voiceExample(cmd.id) };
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
  if(cmd.op==="miniWindow"&&cmd.action==="snapshotReady"){
    const {prefs}=await call({op:"trayState"});
    if(!prefs.snapshotEnabled||!prefs.miniPet||prefs.miniPet==="none")return {data:false};
    const choice=prefs.appliedPreferences?.snapshotPet;
    if(choice==="应用")return {data:false};
    await mini.action("show");
    mini.offer(choice==="菜单栏"?tray?.getBounds():undefined,choice==="上次位置");
    return {data:true};
  }
  if (cmd.op === "captureOrbit") return { data: await captureOrbit() };
  if (cmd.op === "miniWindow" || cmd.op === "desktopPulse") return { data: await mini.handle(cmd) };
  if (cmd.op === "previewFolder") {
    // 取消或重新选择均使上一张目录凭证失效。
    if(cmd.purpose==="chat")standaloneChoice=undefined;
    const owner = win;
    if (!owner) throw new Problem("请打开主窗口");
    const titles = {
      chat: "项目外聊天文件夹",
      downloads: "下载目录",
      worktrees: "工作树根目录",
      mcp: "MCP 工作目录",
      companions: "自定义伙伴目录",
    };
    const result = await openDialog(owner, {
      title: "选择" + titles[cmd.purpose],
      properties: ["openDirectory"],
    });
    if (owner !== win || owner.isDestroyed()) throw new Problem("窗口已变化，请重新选择");
    if(cmd.purpose==="chat"&&!result.canceled&&result.filePaths[0]){
      const {realpath,lstat}=await import("node:fs/promises");
      const path=await realpath(result.filePaths[0]);
      const st=await lstat(path,{bigint:true});
      if(!st.isDirectory()||owner!==win)throw new Problem("请重新选择实际文件夹");
      standaloneChoice={window:owner,path,stamp:[st.dev,st.ino,st.birthtimeNs].join("/")};
      return {data:path};
    }
    return { data: result.canceled ? null : (result.filePaths[0] ?? null) };
  }
  if (cmd.op === "showSystemSettings") {
    // 只接受固定系统面板，渲染层不能传任意协议、命令或网址。
    const urls = mac
      ? {
          notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
          microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
          input: "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
        }
      : process.platform === "win32"
        ? {
            notifications: "ms-settings:notifications",
            microphone: "ms-settings:privacy-microphone",
            input: "ms-settings:typing",
          }
        : undefined;
    if (!urls) return { data: false };
    await shell.openExternal(urls[cmd.target]);
    return { data: true };
  }
  if (cmd.op === "localFonts") {
    const families = await listLocalFonts();
    // 原有字体查询继续只返回族名和本地名。样式选择器显式请求受限字形枚举。
    return {
      data: cmd.styles ? families : families.map(({ family, label }) => ({ family, label })),
    };
  }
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
  if (cmd.op === "terminalRun") {
    const cwd=cmd.repo?await call({op:"repoOpen",id:cmd.repo,app:"目录"}):app.getPath("temp");
    const spec=terminalSpec((await call({op:"trayState"})).prefs.appliedPreferences,cmd.command);
    if(!await confirmDesktop("执行一条本机命令？",spec.exe+"\n工作目录 · "+cwd+"\n将以系统用户权限运行，可能修改文件、访问网络或启动后台进程。请核对完整命令。\n\n"+cmd.command))
      throw new Problem("已取消执行");
    if ((cmd.repo&&cwd!==await call({op:"repoOpen",id:cmd.repo,app:"目录"}))||JSON.stringify(spec)!==JSON.stringify(terminalSpec((await call({op:"trayState"})).prefs.appliedPreferences,cmd.command)))
      throw new Problem("终端或仓库选择已变化");
    return {data:await runTerminal(spec,cwd)};
  }
  if(cmd.op==="replyOpen"){
    /** 用户核准的实际文件和编辑器必须与操作时相符。 */
    const target=async()=>({
      path:await replyFile(await call({op:"repoOpen",id:cmd.repo,app:"目录"}),cmd.file),
      editor:(await call({op:"trayState"})).prefs.appliedPreferences?.openFile
    });
    const item=await target();
    if (!await confirmDesktop("用"+(item.editor??"系统默认应用")+"打开文件？",item.path+"\n外部应用可读取文件内容。"))throw new Problem("已取消打开");
    if(JSON.stringify(item)!==JSON.stringify(await target()))throw new Problem("文件或打开方式已更改");
    return {data:await openDocument(item.path,String(item.editor??"系统默认应用"),p=>shell.openPath(p))};
  }
  if (cmd.op === "replyBrowse") {
    /** 先由浏览器策略判断是否允许，再使用已应用的文档打开偏好。 */
    const route=async()=>{
      const prefs=(await call({op:"trayState"})).prefs;
      const link=orbitBrowser.destination(cmd.url,prefs,cmd.external);
      const space=!cmd.external&&!link.copy?spaceAction(link.href,prefs.appliedPreferences):undefined;
      if (!space) return link;
      if (space.embedded && !prefs.appliedPreferences?.embedded)
        throw new Problem("请先在设置中启用并连接 Orbit 内置浏览器");
      return { ...link, embedded: !!space.embedded, title: "用" + space.label + "打开文档？",
        detail: link.detail + "\n文档仍需原站点的访问权限。", href: space.target };
    };
    const action=await route();
    if (!(await confirmDesktop(action.title, action.detail))) return { data: false };
    const latest=await route();
    if (action.title !== latest.title || action.detail !== latest.detail || action.href !== latest.href || action.embedded !== latest.embedded)
      throw new Problem("浏览器偏好已变化，请重新确认");
    try {
      if (action.copy) clipboard.writeText(action.href);
      else if (action.embedded) await orbitBrowser.open(action.href, false, true);
      else await shell.openExternal(action.href);
    } catch {
      throw new Problem(action.copy ? "无法复制链接" : action.embedded ? "请检查 Orbit 内置浏览器连接和站点权限" : "无法打开链接，请复制后自行访问");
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
    const save = await saveDialog(owner, {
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
    const save = await saveDialog(owner, {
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
  if (cmd.op === "chatDevelopmentPublish" || cmd.op==="chatRecoverWrite" || cmd.op==="chatTurnApply") {
    const source = worker, target = win;
    if (!source || !target || target.isDestroyed()) throw new Problem("请打开主窗口");
    const label = cmd.op==="chatTurnApply"?(cmd.direction==="undo"?"撤销所选文件的本轮修改":"重做所选文件的本轮修改"):cmd.op==="chatRecoverWrite" ? (cmd.action==="archive"?"已人工核对，归档此提醒":cmd.action==="cleanup"?"完成已确认的回写清理":"在本机恢复回写前状态") : cmd.action.kind === "restore" ? "恢复回写前状态" :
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
      const result = await openDialog(target, {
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
  if(cmd.op==="chatSourceIDE"){
    const owner=win,source=worker;
    const file=await call(cmd);
    if(!owner||!await confirmDesktop("在 "+cmd.editor+" 中打开源码？",file+"\n外部编辑器可读取和修改此文件，请核对来源。"))throw new Problem("已取消打开");
    if(owner!==win||source!==worker||owner.isDestroyed()||file!==await call(cmd))throw new Problem("授权或文件已变化，请重新核对");
    await openDocument(file,cmd.editor,p=>shell.openPath(p));
    return {data:undefined};
  }
  if (cmd.op === "chatFolderReveal") {
    // 页面只传绑定编号。定位前由引擎重新校验所属项目、目录身份及可读性。
    const [project] = await call({ op: "chatFolders", projectId: cmd.projectId });
    const folder = project?.folders.find((f) => f.id === cmd.folderId);
    if (!folder?.available) throw new Problem("源文件夹不可用，请检查项目绑定");
    shell.showItemInFolder(folder.path);
    return { data: undefined };
  }
  if(cmd.op==="remoteFile"){
    if(cmd.action.kind==="list")return {data:await call(cmd)};
    const owner=win,source=worker;
    const {confirmation}=await call(cmd,"preview");
    const title=cmd.action.kind==="remove"?"解除该文件的本机引用？":cmd.action.kind==="preview"?"本次重新读取并核对文件？":"只读并固定此文件版本？";
    if(!owner||!confirmation||!await confirmDesktop(title,confirmation.detail))throw new Problem("已取消，未访问或更改文件");
    if(owner!==win||owner.isDestroyed()||source!==worker)throw new Problem("窗口或引擎已变化，请重新确认");
    return {data:await call(cmd,confirmation.token)};
  }
  if(cmd.op==="gitPreparation"){
    const owner=win,source=worker;
    const {confirmation}=await call(cmd,"preview");
    if(!owner||!confirmation||!await confirmDesktop(cmd.action.kind==="policy"?"本次仅查询合并能力？":cmd.action.kind==="save"?"保存本机请求？":"读取本机仓库引用？",confirmation.detail))
      throw new Problem("已取消");
    if(owner!==win||source!==worker||owner.isDestroyed())throw new Problem("窗口已变化，请重新授权");
    return {data:await call(cmd,confirmation.token)};
  }
  if (cmd.op === "reviewFile") {
    const owner=win, source=worker;
    const t=(await call({op:"reviewList"})).targets.find(t=>t.identity===cmd.identity && t.binding===cmd.binding);
    if(!owner||!t||!await confirmDesktop("从这个仓库读取文件？",
      [t.host+" · "+t.account,t.repo+" / "+cmd.file,t.sha,"只读当前修订，核对账号和文件。不执行指令，不发送给模型。"].join("\n")))
      throw new Problem("未授权读取仓库文件");
    if(owner!==win||source!==worker||owner.isDestroyed())throw new Problem("窗口已变化，请重新授权");
    return {data:await call(cmd,"confirm-review-file")};
  }
  if (cmd.op === "codeNavigation" && !["list","enable","install"].includes(cmd.action.kind)) {
    const owner=win,source=worker;
    if(!owner)throw new Problem("请打开主窗口");
    let mode="preview";
    // 原生选择结果和启动凭证均不经过渲染层。每次连接和查询都需核对程序、项目及作用范围。
    if(cmd.action.kind==="bindServer"){
      const picked=await openDialog(owner,{title:"选择已安装的 "+cmd.action.language+" 语言服务器",properties:["openFile","showHiddenFiles"]});
      if(picked.canceled||!picked.filePaths[0]||owner!==win||source!==worker||owner.isDestroyed())throw new Problem("未选择语言服务器");
      mode="preview-lsp:"+picked.filePaths[0];
    }
    const {confirmation}=await call(cmd,mode);
    const title=cmd.action.kind==="remove"?"删除此语言服务？":cmd.action.kind==="unbindServer"?"解除这个语言服务器的绑定？":cmd.action.kind==="query"?"本次仅在本机搜索所选项目？":"仅本次启动这个本机语言服务器？";
    if(!confirmation||!await confirmDesktop(title,confirmation.detail))
      throw new Problem("已取消");
    if(owner!==win||source!==worker||owner.isDestroyed())throw new Problem("窗口已变化，请重新授权");
    return {data:await call(cmd,confirmation.token)};
  }
  if (cmd.op === "dataImport" &&
      (cmd.action.kind === "scan" || cmd.action.kind === "pull" || cmd.action.kind === "sync")) {
    if (!win) throw new Problem("请打开主窗口");
    const owner = win, source = worker, action = cmd.action;
    /** 元信息、一次性读取和定期同步分别授权，窗口或引擎换代时票据不能沿用。 */
    const active = () => {
      if (owner !== win || source !== worker || owner.isDestroyed())
        throw new Problem("窗口已变化，请重新授权");
    };
    if (action.kind === "pull") {
      const { preview } = await call(cmd, "preview");
      active();
      if (!preview || !await confirmDesktop("仅读取勾选的文件并保存到本机？", preview))
        throw new Problem("已取消本次导入");
      active();
      return {data: await call(cmd, "confirmed")};
    }
    const profile = action.kind === "sync" && action.profile;
    let path: string | undefined;
    if (profile) {
      path = (await call(cmd, "preview")).preview;
    } else {
      const result = await openDialog(owner, {
        title: action.kind === "scan" ? "选择导出、应用或档案目录" : "选择持续同步的档案目录",
        properties: ["openDirectory"],
      });
      if (!result.canceled) path = result.filePaths[0];
    }
    active();
    if (!path) throw new Problem("已取消目录选择");
    if (action.kind === "scan") {
      if (!await confirmDesktop("仅识别这个目录中的应用和档案？",
        path + "\n枚举已知应用、profiles、accounts 和兼容内容子目录的名称与文件大小。不会读取正文、凭据或开启同步。清单 15 分钟内有效。"))
        throw new Problem("已取消识别");
    } else {
      const depth = action.scope
        ? "该目录和适用的 sessions、archived_sessions、skills、agents、commands、plugins 子目录"
        : "该目录第一层";
      if (!await confirmDesktop("允许持续读取这个目录？",
        path + " → Orbit\n每 5 分钟单向读取" + depth + "中的 " + action.categories.join("、") +
        "。将替换已有同步授权，不会读取其他档案或未来新增类别。聊天进入独立归档，其他内容待核对。不会写回或删除，可随时停止。"))
        throw new Problem("未开启同步");
    }
    active();
    return {data: await call(cmd, profile ? "confirmed" : path)};
  }
  if(cmd.op==="treePolicy"&&cmd.action.kind==="home"){
    if(!cmd.action.home)return {data:await call(cmd,"reset")};
    if(!win)throw new Problem("请打开主窗口");
    const target=win,source=worker;
    const selected=await openDialog(target,{title:"确认工作树根目录",defaultPath:cmd.action.home,properties:["openDirectory"]});
    if(target!==win||source!==worker||target.isDestroyed()||selected.canceled||!selected.filePaths[0]) throw new Problem("根目录未更改");
    return {data:await call(cmd,selected.filePaths[0])};
  }
  if(cmd.op==="chatBatch"){
    const owner=win,source=worker,archive=cmd.archive;
    const accepted=await confirmDesktop(archive?"归档所选聊天？":"永久删除所选聊天？",[
      "本机 "+cmd.selected.length+" 条。运行、排队、已变更或受保护的会话将跳过。",
      archive?"归档会清除置顶并撤销项目授权，可在归档列表恢复聊天。":"无法撤销。主库内聊天、消息及附件将删除，副本待同步清理。不会删除原文件或远端历史。"
    ].join("\n"));
    if(!owner||owner!==win||source!==worker||owner.isDestroyed())throw new Problem("窗口已变化，请重新授权");
    return {data:accepted?await call(cmd,"confirmed-batch"):{done:0,skipped:[],cancelled:true}};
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
    if(cmd.op==="chatWorktree"&&cmd.action.kind==="remove"&&!cmd.action.excess&&
      (await call({op:"treePolicy",action:{kind:"read"}})).ask&&
      !await confirmDesktop("要清理此工作树吗？","将核对未提交修改、关联聊天和受保护文件。清理后只能恢复仍存在的提交。通过预查后仍需确认实际目录。"))return {data:null};
    // 预览票据始终留在两个受信进程之间。窗口没有提交路径和确认状态的接口。
    const preview = await call(cmd, "preview");
    if (worker !== source || target !== win || target.isDestroyed())
      throw new Problem("窗口已变化，请重新授权");
    // 当前工作区的常规审批沿用引擎校验和一次性票据，无需再弹系统确认框。
    const workspace = cmd.op === "chatAccessSet" && cmd.mode === "direct" &&
      !cmd.worktree && !cmd.keepChanges && cmd.approval !== "full";
    const needed=!preview.askCreate||await confirmDesktop("本次需要隔离到工作树吗？",preview.detail);
    let accepted = needed && (workspace || await confirmDesktop(projectConfirmation(cmd), preview.detail));
    // 创建或清理目录的许可不能代替联网或执行用户脚本的许可。
    if (accepted && preview.confirmFetch)
      accepted = await confirmDesktop("仅本次联网更新远端引用？", preview.detail);
    if (accepted && preview.confirmSnapshot)
      accepted = await confirmDesktop("允许写入原仓库的本地恢复引用？", preview.detail);
    if (accepted && preview.confirmScript)
      accepted = await confirmDesktop("允许本次执行下列脚本？", preview.detail);
    if (worker !== source || target !== win || target.isDestroyed())
      throw new Problem("窗口已变化，请重新授权");
    return {
      data: await call(
        cmd,
        (accepted ? "accept:" : "cancel:") + preview.ticket,
      ),
    };
  }
  if (cmd.op === "chatProjectSend"||cmd.op==="chatHandoffSend"||cmd.op==="dwsHistory"||
      ((cmd.op==="demandPreview"||cmd.op==="demandDecide")&&"dws" in cmd.action&&cmd.action.dws))
    return { data: await call(cmd, "desktop") };
  if (cmd.op === "knowledgeBuild") {
    const current=win,host=worker;
    const info=await call({op:"knowledgeIndex"});
    const source=info.sources.find(s=>s.id===cmd.id&&s.project===cmd.project&&s.revision===cmd.revision&&s.active);
    const project=info.projects.find(p=>p.key===cmd.project);
    if(!source||!project||!current||current!==win||host!==worker||(source.vector?.token??null)!==cmd.previous)
      throw new Problem("知识来源或索引已变化，请刷新后重试");
    const detail=[
      project.kind+" · "+project.name+" · "+project.key.slice(0,8),
      source.name+" · "+source.id.slice(0,6)+" v"+source.revision,
      "将把此授权目录中可读的 Markdown 和 TXT 脱敏片段交给本机 Ollama（127.0.0.1:11434）。仅在信任本机服务时确认。",
      cmd.model.name+" · "+cmd.model.digest,
      cmd.persistent?"向量将保存在本机数据库。重启后仍须重新选择目录。":"仅在本次引擎中保留，退出或重新授权后释放。",
      source.vector?"成功后替换原索引，包括原来的持久副本。":""
    ].filter(Boolean).join("\n");
    if(!await confirmDesktop("为这个资料目录建立本机向量索引？",detail))
      throw new Problem("已取消建立索引");
    return {data:await call(cmd,"confirm-vector:"+cmd.id)};
  }
  if (cmd.op === "chatFolderPick") {
    if (!win) throw new Problem("请打开主窗口");
    const target = win, source = worker;
    const result = await openDialog(target, {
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
      const result = await openDialog(target, {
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
    const result = await openDialog(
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
  if (cmd.op === "upgradeStatus") return upgradeState();
  if(cmd.op==="updateSchedule"){
    if(cmd.enabled===undefined)return {data:releaseWatch.view()};
    if(cmd.enabled)configureUpdates((await call({op:"trayState"})).prefs);
    return {data:releaseWatch.enable(cmd.enabled)};
  }
  if (cmd.op === "updateCheck" || cmd.op === "updateVerify" || cmd.op === "updateDownload" || cmd.op === "updatePage") {
    const source=worker,target=win;
    const {prefs}=await call({op:"trayState"});
    configureUpdates(prefs);
    const settings = prefs.appliedPreferences;
    const beta = settings?.updateChannel === "测试版";
    if ((cmd.op === "updateCheck" || cmd.op === "updateDownload") && settings?.installIdle) {
      const { data } = await upgradeState();
      if (!data.quick || data.active || data.unconfirmed)
        throw new Problem("更新前有待处理事项，请等待空闲后再试。");
    }
    if(source!==worker||!target||win!==target||target.isDestroyed())throw new Problem("窗口或引擎已变化，请重新检查");
    if (cmd.op === "updateCheck") return { data: await releaseWatch.manual() };
    if (cmd.op === "updatePage" || cmd.op === "updateDownload") {
      if (cmd.op === "updateDownload") {
        const item = releases.get(cmd.ticket, beta);
        if (!item.newer) throw new Problem("未发现可升级版本");
        await shell.openExternal(item.url);
      } else await shell.openExternal(releasePage);
      return { data: undefined };
    }
    if (cmd.op === "updateVerify") {
      if (!win) throw new Problem("请打开主窗口");
      const { asset } = releases.get(cmd.ticket, beta);
      const result = await openDialog(win, {
        title: "选择已下载的 " + asset.name,
        filters: [{ name: "Orbit 安装包", extensions: [mac ? "dmg" : "exe"] }],
        properties: ["openFile"],
      });
      if (result.canceled || !result.filePaths.length) return { data: null };
      // 原生选择和系统签名检查都可能耗时，期间切换通道、窗口、引擎或新检查都会使结果失效。
      if(source!==worker||win!==target||target.isDestroyed())throw new Problem("窗口或引擎已变化，请重新选择");
      releases.get(cmd.ticket,(await call({op:"trayState"})).prefs.appliedPreferences?.updateChannel==="测试版");
      const data=await verifyRelease(result.filePaths[0],asset,path=>releaseIdentity(path,app.isPackaged?process.execPath:undefined));
      if(source!==worker||win!==target||target.isDestroyed())throw new Problem("窗口或引擎已变化，请重新校验");
      releases.get(cmd.ticket,(await call({op:"trayState"})).prefs.appliedPreferences?.updateChannel==="测试版");
      return {data};
    }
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
    const result = await saveDialog(win, {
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
    commands.check((await call({op:"trayState"})).prefs,cmd.key);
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
    return { data: await services.change(id, () => call(cmd)) };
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
    const save = await saveDialog(win, {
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
    const result = await openDialog(win, {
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
    const source = worker, target = win;
    if (!target || target.isDestroyed()) throw new Problem("主窗口不可用");
    const contents = target.webContents;
    // 旧页面的系统弹窗可能晚于重载或退出返回，不能授权新页面提交。
    let stale = false;
    /** 操作只绑定发起预览的这一份页面。 */
    const revoke = () => { stale = true; };
    /** 即使窗口复用也要核对原引擎与页面生命周期。 */
    const active = () => !stale && source === worker && target === win &&
      !target.isDestroyed() && !contents.isDestroyed() && !quitting;
    contents.once("did-start-navigation", revoke);
    contents.once("render-process-gone", revoke);
    try {
      const { prod, detail, stamp } = await call(cmd, "preview");
      if (!active()) return { data: null };
      const { response } = await dialog.showMessageBox(target, {
        type: prod ? "warning" : "question",
        buttons: ["取消", prod ? "确认生产构建" : "确认构建"],
        defaultId: 0,
        cancelId: 0,
        message: prod ? "再次确认向生产环境提交构建？" : "确认提交 Jenkins 构建？",
        detail,
      });
      if (response !== 1 || !active()) return { data: null };
      return { data: await call(cmd, stamp) };
    } finally {
      contents.off("did-start-navigation", revoke);
      contents.off("render-process-gone", revoke);
    }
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
        system: !development && Notification.isSupported(),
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
    if (tray) tray.popUpContextMenu();
    else if (win && !win.isDestroyed()) trayMenu?.popup({window:win});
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
  app.setAppUserModelId(development ? developmentId : "com.asynchub.desktop");
  if (development) restrictDevelopmentDownloads(session.defaultSession, development);
  session.defaultSession.setPermissionRequestHandler((_w, _p, reply) =>
    reply(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
  menu();
  ipcMain.handle("hub:call", receive);
  releaseWatch=new ReleaseWatch(join(app.getPath("userData"),"release-watch.json"),app.getVersion(),releases,async()=>{
    const {data}=await upgradeState();
    if(!data.quick)return "本机数据库快速检查异常，请先排查";
    if(data.active||data.unconfirmed||engineMonitor.status().current?.work.length)return "等待后台工作结束或核对未确认构建";
  },()=>emit("updateStatus"),!!development);
  powerMonitor.on("resume", () => {
    worker?.postMessage({ kind: "resume" });
    void releaseWatch.due();
  });
  app.on("activate", () => openWindow());
  spawn();
  // 手动启动时窗口与引擎并行准备。登录自启和引擎重启均不弹窗。
  const hidden =
    process.argv.includes(bootArg) ||
    (mac && app.getLoginItemSettings().wasOpenedAtLogin);
  if (!hidden) openWindow();
}
if (!app.requestSingleInstanceLock()) {
  // 独立启动器需要区分正常退出和仅唤起了旧版，已有启动入口继续使用原退出语义。
  if (!development && app.commandLine.hasSwitch("orbit-daily-launch")) app.exit(75);
  else app.quit();
} else {
  app.on("second-instance", () => openWindow());
  app.on("window-all-closed", () => {});
  app.on("before-quit", (e) => {
    orbitBrowser.disconnect();
    stopDictation();
    mini.disconnect();
    frontmost.cancel();
    commands.close();
    globalShortcut.unregisterAll();
    services.close();
    engineMonitor.stop();
    releaseWatch?.stop();
    if (!worker) {quitting=true;return}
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
