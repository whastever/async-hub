import { BrowserWindow, powerSaveBlocker, screen } from "electron";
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
  private petHeight = 0;
  private petImage?: string;
  private draft = false;
  private last?: { x: number; y: number };
  /** 只把是否存在待查看草稿传给迷你窗。图片和文字留在主窗口。 */
  offer(bounds?: Electron.Rectangle, restore = false) {
    if (!this.view) return;
    const area = bounds && screen.getDisplayMatching(bounds).workArea;
    if (bounds && area)
      this.view.setPosition(Math.round(bounds.x + bounds.width / 2 - 169), area.y);
    else if (restore && this.last) this.view.setPosition(this.last.x, this.last.y);
    this.fit();
    this.draft = true;
    this.update();
  }
  /** 页面卸载后不能由迷你窗恢复已销毁的草稿。 */
  release() {
    this.draft = false;
    this.update();
  }
  /** 伙伴尺寸和屏幕工作区变化时将窗口收回可见范围，不抢占焦点。 */
  private fit = () => {
    if (!this.view || this.view.isDestroyed()) return;
    const bounds = this.view.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    const width = Math.min(area.width, 338),
      height = Math.min(area.height, 174 + this.petHeight);
    const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - width);
    const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - height);
    if (bounds.width !== width || bounds.height !== height || bounds.x !== x || bounds.y !== y)
      this.view.setBounds({ x, y, width, height });
  };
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
  configure(awake: boolean, pinned: boolean, size = 0, image?: string) {
    this.petImage = image;
    if (size !== this.petHeight) {
      this.petHeight = size;
      this.fit();
    }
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
      const { running, waiting, failed, checking, builds, mode, pinned, pet } = await this.pulse();
      return {
        running,
        waiting,
        failed,
        checking,
        builds,
        mode,
        pinned,
        ...(pet && { pet: pet.id === "custom" ? { ...pet, image: this.petImage } : pet }),
        ...(this.draft && { snapshot: true }),
      };
    }
    if (
      cmd.op !== "miniWindow" ||
      (limited &&
        ![
          "hide",
          "snapshotDraft",
          "running",
          "waiting",
          "failed",
          "checking",
          "builds",
          "home",
        ].includes(cmd.action))
    )
      throw new Problem("迷你窗仅支持状态查看与定位");
    return this.action(cmd.action);
  }
  /** 外部关闭时不自动重开。显示用非激活方式，点击计数才打开主窗口。 */
  async action(action: Action) {
    if (action === "snapshotDraft") {
      if (!this.draft) return false;
      this.release();
      this.open("mini:snapshot");
      return true;
    }
    if (action === "snapshotReady") return false;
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
      height: 174 + this.petHeight,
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
    this.fit();
    screen.on("display-removed", this.fit);
    screen.on("display-metrics-changed", this.fit);
    view.webContents.session.setPermissionRequestHandler((_wc, _p, reply) => reply(false));
    view.webContents.session.setPermissionCheckHandler(() => false);
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    view.webContents.on("will-navigate", (e) => e.preventDefault());
    view.webContents.on("will-attach-webview", (e) => e.preventDefault());
    view.on("close", () => {
      const [x, y] = view.getPosition();
      this.last = { x, y };
    });
    view.once("closed", () => {
      screen.off("display-removed", this.fit);
      screen.off("display-metrics-changed", this.fit);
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
