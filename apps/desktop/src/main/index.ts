import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  Notification,
  powerMonitor,
  safeStorage,
  session,
  shell,
  utilityProcess,
  type UtilityProcess,
} from "electron";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import {
  request,
  Problem,
  message,
  supportsServiceOrigin,
  type Request,
  type Snapshot,
  type Result,
} from "../../../../packages/protocol/src";

const mac = process.platform === "darwin";
// 发布包仅信任内置页面。开发模式限定到当前启动的 Vite 服务。
const local = pathToFileURL(join(__dirname, "../renderer/index.html")).href;
const ui = (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) || local;
const bootArg = "--login-start";
const database = join(app.getPath("userData"), "hub.sqlite");
let win: BrowserWindow | null = null,
  tray: Tray,
  worker: UtilityProcess | undefined;
let quitting = false,
  online = false,
  started = false,
  crashes = 0,
  hinted = false,
  focusRun: string | undefined;
let refreshTimer: NodeJS.Timeout | undefined;
const jobs = new Map<
  string,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();
const notices = new Map<string, Notification>();
/** 只向活跃的本地页面发送无敏感内容的变更信号。 */
function emit(kind: string, id?: string) {
  if (win && !win.isDestroyed() && !win.webContents.isLoading())
    win.webContents.send("hub:event", { kind, id });
}
/** 将业务请求送入唯一任务进程。主进程负责拒绝断线时的挂起请求。 */
function call<T extends Request>(command: T): Promise<Result<T>> {
  if (!online || !worker)
    return Promise.reject(new Problem("引擎正在恢复，请稍后重试"));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    jobs.set(id, { resolve: (v) => resolve(v as Result<T>), reject });
    worker!.postMessage({ kind: "call", id, command });
  });
}
/** 统一托盘入口；回调在引擎重启期间不可操作。 */
function menu(snapshot?: Snapshot) {
  const paused = snapshot?.prefs.pause || false;
  const n = snapshot?.items.filter((i) => !i.read).length ?? 0;
  tray.setToolTip(
    "Async Hub · " +
      (online ? (paused ? "已暂停" : n + " 条未读") : "引擎离线"),
  );
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "打开工作台" + (n ? " · " + n + " 条未读" : ""),
        click: () => openWindow(),
      },
      {
        label: online ? "立即检查全部启用任务" : "引擎离线",
        enabled: online,
        click: () => void call({ op: "all" }).catch(() => openWindow()),
      },
      {
        label: paused ? "恢复全局调度" : "暂停全局调度",
        enabled: online,
        click: () =>
          void call({ op: "pref", data: { pause: !paused } }).catch(() =>
            openWindow(),
          ),
      },
      { type: "separator" },
      { label: "退出 Async Hub", click: () => app.quit() },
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
      const snapshot = await call({ op: "state" });
      if (quitting) return;
      menu(snapshot);
      hinted = snapshot.prefs.hint;
      emit("refresh");
    } catch {
      if (!quitting) menu();
    }
  }, 60);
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
    title: "Async Hub",
    width: 1390,
    height: 900,
    minWidth: 920,
    minHeight: 640,
    show: false,
    titleBarStyle: mac ? "hiddenInset" : "default",
    ...(mac ? { trafficLightPosition: { x: 18, y: 22 } } : {}),
    backgroundColor: "#f5f7fb",
    autoHideMenuBar: true,
    webPreferences: {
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
  w.once("ready-to-show", () => {
    if (!quitting) w.show();
  });
  w.webContents.on("did-finish-load", () => {
    if (focusRun) {
      emit("navigate", focusRun);
      focusRun = undefined;
    }
  });
  w.on("close", (e) => {
    if (!quitting && !hinted) {
      e.preventDefault();
      const choice = dialog.showMessageBoxSync(w, {
        type: "info",
        buttons: ["关闭到托盘", "取消"],
        cancelId: 1,
        title: "Async Hub",
        message: "关闭窗口后，任务仍会运行",
        detail:
          "从系统托盘重新打开工作台。选择“退出 Async Hub”可停止后台调度。",
      });
      if (choice === 0) {
        hinted = true;
        void call({ op: "pref", data: { hint: true } }).catch(() => {});
        w.destroy();
      }
    }
  });
  w.on("closed", () => {
    if (win === w) win = null;
  });
  void w.loadURL(ui);
}
/** 密钥与地址、服务种类一起加密。阻止替换数据库地址后向新站点发送原令牌。 */
async function vault(
  child: UtilityProcess,
  m: { id: string; host: string; s: number; value: string; action: string },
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
async function notify(id: string, text: string) {
  const source = worker;
  const permission = await authorization();
  if (source !== worker || quitting) return;
  let settled = false;
  // 系统未回执时标记失败，避免每次启动重复发送同一条摘要。
  const timer = setTimeout(() => {
    receipt(false);
    notices.delete(id);
  }, 15000);
  timer.unref();
  /** 把系统通知状态传回引擎，禁止通知失败引起新的查询。 */
  function receipt(ok: boolean) {
    if (settled || source !== worker || quitting) return;
    settled = true;
    clearTimeout(timer);
    source?.postMessage({ kind: "receipt", id, ok });
  }
  if (permission === "已拒绝" || permission === "不支持") {
    receipt(false);
    return;
  }
  try {
    const n = new Notification({ title: "Async Hub", body: text });
    notices.set(id, n);
    n.once("click", () => {
      openWindow(id);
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
    serviceName: "Async Hub Engine",
  });
  worker = child;
  child.on("message", (m) => {
    if (child !== worker || quitting) return;
    switch (m.kind) {
      case "ready": {
        online = true;
        emit("online");
        refresh();
        const hidden =
          process.argv.includes(bootArg) ||
          (mac && app.getLoginItemSettings().wasOpenedAtLogin);
        if (!started && !hidden) openWindow();
        started = true;
        const stable = setTimeout(() => {
          if (child === worker) crashes = 0;
        }, 60000);
        stable.unref();
        break;
      }
      case "refresh":
        refresh();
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
        notify(m.id, m.text);
        break;
      case "open": {
        const url = typeof m.url === "string" ? URL.parse(m.url) : null;
        if (url && supportsServiceOrigin(url) && !url.username && !url.password)
          void shell.openExternal(url.href);
        break;
      }
    }
  });
  child.on("exit", () => {
    if (child !== worker) return;
    worker = undefined;
    online = false;
    for (const job of jobs.values()) job.reject(new Problem("任务引擎已断开"));
    jobs.clear();
    if (quitting) {
      app.quit();
      return;
    }
    emit("offline");
    menu();
    if (++crashes <= 3) setTimeout(spawn, crashes * 1000);
    else
      dialog.showErrorBox(
        "Async Hub",
        "任务引擎反复退出，请检查应用数据目录后重新启动。",
      );
  });
  child.postMessage({ kind: "init", file: database });
}
/** 仅接受当前窗口主框架发起的业务级请求。 */
async function receive(event: Electron.IpcMainInvokeEvent, raw: unknown) {
  try {
    if (
      !win ||
      event.sender !== win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame ||
      new URL(event.senderFrame.url).href !== new URL(ui).href
    )
      throw new Problem("请求来源不受信任");
    const cmd = request.parse(raw);
    if (cmd.op === "permission")
      return {
        data: {
          system: Notification.isSupported(),
          permission: await authorization(),
          encrypted: await safeStorage.isAsyncEncryptionAvailable(),
          boot:
            app.isPackaged &&
            app.getLoginItemSettings(mac ? {} : { args: [bootArg] })
              .openAtLogin,
        },
      };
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
  } catch (e) {
    return { error: message(e) };
  }
}
/** 托盘在无窗口时依旧存在，显式退出时等待引擎持久化。 */
function launch() {
  app.setAppUserModelId("com.asynchub.desktop");
  session.defaultSession.setPermissionRequestHandler((_w, _p, reply) =>
    reply(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
  const icon = nativeImage
    .createFromPath(
      join(
        app.isPackaged ? __dirname : join(app.getAppPath(), "resources"),
        mac ? "trayTemplate.png" : "icon.png",
      ),
    )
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
            label: "退出 Async Hub",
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
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => openWindow());
  app.on("window-all-closed", () => {});
  app.on("before-quit", (e) => {
    if (!worker) return;
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    worker.postMessage({ kind: "stop" });
    setTimeout(() => worker?.kill(), 4000).unref();
  });
  void app.whenReady().then(launch);
}
