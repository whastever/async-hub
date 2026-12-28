import { BrowserWindow, powerSaveBlocker } from "electron";
import { join } from "node:path";
import { Problem, type Request, type DesktopPulse } from "../../../../packages/protocol/src";

type Action = Extract<Request, { op: "miniWindow" }>["action"];
// 业务编号只在引擎和主进程之间流转，受限窗口永远只获得计数。
type Pulse = DesktopPulse & {
  runningId?: string;
  waitingId?: string;
  failedId?: string;
  checkingId?: string;
  buildsId?: string;
};
/** 迷你窗只看聚合计数。路由由主进程复查执行编号，不接收页面传来的路径或命令。 */
export class MiniWindow {
  private view?: BrowserWindow;
  private blocker?: number;
  private pinned = true;
  private awake = false;
  private version = 0;
  private readonly page: string;

  /** 独立页面标识和会话隔离主窗口的缩放、历史与业务权限。 */
  constructor(
    url: string,
    private pulse: () => Promise<Pulse>,
    private open: (target: string) => void,
  ) {
    const page = new URL(url);
    page.hash = "mini";
    this.page = page.href;
  }
  /** 主框架、地址和专有窗口须同时匹配。 */
  owns(event: Electron.IpcMainInvokeEvent) {
    const sender = this.view?.webContents;
    return (
      sender &&
      event.sender === sender &&
      event.senderFrame === sender.mainFrame &&
      event.senderFrame.url === this.page
    );
  }
  /** 偏好刷新或任务状态变化时只维护一把休眠锁。 */
  configure(awake: boolean, pinned: boolean) {
    this.pinned = pinned;
    this.awake = awake;
    this.view?.setAlwaysOnTop(pinned);
    this.update();
    if (!awake) this.lock(false);
  }
  /** 生成未结束时阻止系统自动休眠，允许屏幕节能。 */
  private lock(needed: boolean) {
    if (needed && this.blocker === undefined)
      this.blocker = powerSaveBlocker.start("prevent-app-suspension");
    if (!needed && this.blocker !== undefined) {
      powerSaveBlocker.stop(this.blocker);
      this.blocker = undefined;
    }
  }
  /** 只在需要时读取计数，丢弃跨引擎或晚到的旧回复。 */
  update() {
    const v = ++this.version;
    if (this.view && !this.view.webContents.isLoading())
      this.view.webContents.send("hub:event", { kind: "refresh" });
    if (!this.awake) return;
    void this.pulse().then(
      (data) => {
        if (v === this.version) this.lock(data.running > 0);
      },
      () => {
        if (v === this.version) this.lock(false);
      },
    );
  }
  /** 引擎退出即释放锁，迷你窗保留离线提示。 */
  disconnect() {
    this.version++;
    this.lock(false);
    this.view?.webContents.send("hub:event", { kind: "offline" });
  }
  /** 迷你窗可请求的操作限定为计数、关闭和定位。 */
  async handle(cmd: Request, limited = false) {
    if (cmd.op === "desktopPulse") {
      const { running, waiting, failed, checking, builds, mode, pinned } = await this.pulse();
      return { running, waiting, failed, checking, builds, mode, pinned };
    }
    if (
      cmd.op !== "miniWindow" ||
      (limited &&
        !["hide", "running", "waiting", "failed", "checking", "builds", "home"].includes(
          cmd.action,
        ))
    )
      throw new Problem("迷你窗仅支持状态查看与定位");
    return this.action(cmd.action);
  }
  /** 外部关闭时不自动重开。显示用非激活方式，点击计数才打开主窗口。 */
  async action(action: Action) {
    if (action === "status") return !!this.view;
    if (action === "hide" || (action === "toggle" && this.view)) {
      this.view?.close();
      return false;
    }
    if (action !== "toggle" && action !== "show") {
      if (action === "home") this.open("mini:home");
      else {
        const data = await this.pulse();
        const id = {
          waiting: data.waitingId,
          running: data.runningId,
          failed: data.failedId,
          checking: data.checkingId,
          builds: data.buildsId,
        }[action];
        if (!id) throw new Problem("状态已变化，请重新选择");
        const route =
          action === "builds"
            ? "ci:"
            : action === "waiting" || action === "running"
              ? "chat:"
              : "mini:task:";
        this.open(route + id);
      }
      return true;
    }
    if (this.view) return true;
    const view = new BrowserWindow({
      title: "Orbit · 迷你窗",
      width: 338,
      height: 174,
      show: false,
      resizable: false,
      frame: false,
      skipTaskbar: true,
      alwaysOnTop: this.pinned,
      fullscreenable: false,
      webPreferences: {
        preload: join(__dirname, "../preload/index.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        partition: "orbit-mini",
      },
    });
    this.view = view;
    view.webContents.session.setPermissionRequestHandler((_wc, _p, reply) => reply(false));
    view.webContents.session.setPermissionCheckHandler(() => false);
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    view.webContents.on("will-navigate", (e) => e.preventDefault());
    view.webContents.on("will-attach-webview", (e) => e.preventDefault());
    view.once("closed", () => {
      if (this.view === view) this.view = undefined;
    });
    view.once("ready-to-show", () => {
      if (this.view === view) view.showInactive();
    });
    try {
      await view.loadURL(this.page);
    } catch {
      if (!view.isDestroyed()) view.close();
      throw new Problem("无法打开迷你窗");
    }
    return true;
  }
}
