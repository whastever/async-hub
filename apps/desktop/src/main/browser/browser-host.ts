import {
  app,
  BrowserWindow,
  WebContentsView,
  clipboard,
  ClipboardItem,
  shell,
  type IpcMainInvokeEvent,
  type NativeImage,
  type WebContents,
} from "electron";
import { join } from "node:path";
import { openDialog } from "../app/profile";
import {
  Problem,
  type BrowserKey,
  type BrowserCommand,
  type BrowserEffectsReplies,
  type BrowserState,
  type ToolbarInput,
} from "@orbit/protocol";
import { browserAction } from "../app/reply-actions";
import {
  BrowserProfile,
  downloadLocation,
  emptyBrowsing,
} from "./browser-profile";
import { BrowserSession, blockedDevices, permit } from "./browser-session";
import { AnnotationTransfer, captureLongPage } from "./browser-annotation";
import {captureLocation,locateElement,type CaptureSource} from "./browser-location";
import { browserToolbarUrl } from "./browser-toolbar";
import {
  agentPolicy,
  agentDecision,
  administratorBlock,
  agentSummaries,
  mergeBrowserRecords,
  pageExtension,
  routeWeb,
  sitePolicy,
  type BrowserPrefs,
} from "./browser-policy";
import { attachBrowserKeys } from "../app/desktop-commands";

type Active = {
  window: BrowserWindow;
  view: WebContentsView;
  page: WebContents;
  origin: string;
  agent: boolean;
  session: BrowserSession;
  capture?: NativeImage;
  source?: CaptureSource;
  generation?: number;
  pendingCapture?: boolean;
  // 只表示本次主文档遇到受管拦截，下一次导航重新判定。
  blocked?: boolean;
  include?: boolean;
  reading?: boolean;
  status?: string;
};

/** 本机专用浏览窗口。可信工具栏和无 IPC 的网页分别运行，主窗口不能代发工具栏命令。 */
export class OrbitBrowser {
  private annotation = new AnnotationTransfer();
  private profile = new BrowserProfile();
  private prefs: BrowserPrefs = {};
  private human?: BrowserSession;
  private assistant?: BrowserSession;
  private active?: Active;
  private busy = false;
  private error = "";
  // 只有本次连接的授权可继续使用，断开时使所有确认中的操作失效。
  private epoch = 0;
  /** 宿主不得自行读取应用配置或替主窗口作出确认。 */
  constructor(
    private readonly confirm: (
      title: string,
      detail: string,
    ) => Promise<boolean>,
    private readonly emit: () => void,
    private readonly read: () => Promise<BrowserPrefs>,
    private readonly offer: (key: string) => void,
  ) {}
  /** 回收已关闭或权限发生变化的标签，不让旧页继续持有资源。 */
  configure(prefs: BrowserPrefs) {
    this.prefs = prefs;
    if (!prefs.appliedPreferences?.embedded) {
      if (this.profile.connected) this.disconnect();
      return;
    }
    const tab = this.active;
    if (!tab) return;
    try {
      const action = browserAction(tab.origin, prefs);
      if (
        action.copy ||
        (tab.agent &&
          agentPolicy(this.profile.data, prefs, tab.origin, "browse") ===
            "阻止")
      )
        this.close();
      else this.notify();
    } catch {
      this.close();
    }
  }
  /** 与原链接确认流程共用可信域限制。 */
  destination(raw: string, prefs: BrowserPrefs, external?: boolean) {
    this.configure(prefs);
    return routeWeb(raw, prefs, this.profile.connected, external);
  }
  /** 断开即销毁所有浏览分区，已加密的本机书签和规则保留。 */
  disconnect() {
    this.epoch++;
    this.close();
    this.profile.disconnect();
    void this.human?.dispose();
    void this.assistant?.dispose();
    this.human = this.assistant = undefined;
    this.error = "";
  }
  /** 独立页面只能发送工具栏操作，网页和子框架均不匹配。 */
  owns(event: IpcMainInvokeEvent) {
    return (
      this.active?.window.webContents === event.sender &&
      !!event.senderFrame &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame.url === browserToolbarUrl
    );
  }
  /** 只传播无数据事件，浏览信息由授权入口按需查询。 */
  private notify() {
    if (this.active && !this.active.window.isDestroyed())
      this.active.window.webContents.send("hub:event", { kind: "refresh" });
  }
  /** 只在当前浏览配置创建临时分区，自动访问各用新分区。 */
  private makeSession(agent: boolean) {
    return new BrowserSession(
      this.profile,
      () => this.prefs,
      () => this.active,
      agent,
      (message) => {
        if (message) this.error = message;
        this.emit();
        this.notify();
      },
    );
  }
  /** 用户选择关闭时同步释放客体网页，窗口持有的地址栏不复用。 */
  private close() {
    const a = this.active;
    if (!a) return;
    this.annotation.cancel();
    this.active = undefined;
    if (!a.page.isDestroyed()) a.page.close({ waitForBeforeUnload: false });
    if (!a.window.isDestroyed()) a.window.destroy();
    if (a.agent) {
      void this.assistant?.dispose();
      this.assistant = undefined;
    }
  }
  /** 仅允许用户确认后打开的新来源，禁止未知协议和凭据型链接。 */
  private async authorize(raw: string, agent: boolean) {
    const prefs = await this.read();
    this.configure(prefs);
    const action = browserAction(raw, prefs);
    if (
      !this.profile.connected ||
      !prefs.appliedPreferences?.embedded ||
      action.copy
    )
      throw new Problem("请先连接内置浏览器并允许打开网页");
    if (agent) {
      const result = agentDecision(this.profile.data, prefs, raw, "browse");
      if (result.value === "阻止")
        throw new Problem("当前策略禁止浏览工具访问该网站 · " + result.reason);
    }
    return action;
  }
  /** 创建独立浏览器。工具模式单独限制来源、上传、下载、历史与网站工具。 */
  async open(raw: string, agent: boolean, confirmed = false) {
    const epoch = this.epoch;
    const action = await this.authorize(raw, agent);
    const agentAsks =
      agent &&
      agentPolicy(this.profile.data, this.prefs, raw, "browse") === "询问";
    if (
      !confirmed &&
      !(await this.confirm(
        agentAsks
          ? "允许浏览工具访问该站点？"
          : agent
            ? "在隔离浏览工具中打开？"
            : "在 Orbit 内置浏览器中打开？",
        action.detail + (agent ? "\n仅本次页面，工具与文件操作单独核对。" : ""),
      ))
    )
      throw new Problem("已取消打开");
    const check = await this.authorize(raw, agent);
    if (epoch !== this.epoch || check.detail !== action.detail)
      throw new Problem("偏好已变化，请重新确认");
    const origin = new URL(action.href).origin;
    this.close();
    const partition = agent
      ? (this.assistant = this.makeSession(true))
      : this.human;
    if (!partition) throw new Problem("会话已失效");
    const sandbox = {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: false,
    };
    const window = new BrowserWindow({
      title: "Orbit 浏览器",
      width: 1080,
      height: 750,
      minWidth: 700,
      minHeight: 420,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        ...sandbox,
        preload: join(__dirname, "../preload/index.cjs"),
      },
    });
    const view = new WebContentsView({
      webPreferences: {
        ...sandbox,
        session: partition.session,
        javascript:
          sitePolicy(this.profile.data, origin, "JavaScript") === "允许",
        navigateOnDragDrop: false,
        disableDialogs: true,
      },
    });
    const page = view.webContents;
    const tab: Active = {
      window,
      page,
      view,
      origin,
      agent,
      session: partition,
    };
    this.active = tab;
    partition.reset();
    const size = () => {
      const [width, height] = window.getContentSize();
      view.setBounds({ x: 0, y: 72, width, height: Math.max(0, height - 72) });
    };
    window.contentView.addChildView(view);
    size();
    window.on("resize", size);
    window.once("closed", () => {
      if (this.active === tab) this.close();
      this.emit();
    });
    window.webContents.on("will-navigate", (e) => e.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    attachBrowserKeys(window.webContents, (action) => this.command(action));
    attachBrowserKeys(page, (action) => this.command(action));
    this.install(tab);
    try {
      await window.loadURL(browserToolbarUrl);
      if (this.active !== tab) return;
      window.show();
      await page.loadURL(action.href);
    } catch {
      if (this.active === tab) {
        if (window.webContents.getURL() !== browserToolbarUrl) {
          this.close();
          throw new Problem("无法载入浏览工具栏");
        }
        if (!tab.blocked)
          tab.status = "页面未载入，请检查网络、跳转策略或下载记录。";
        this.notify();
      }
    }
  }
  /** 只按用户手选的 mailto 查询程序名称，不读取安装路径、邮件内容或其他协议。 */
  private mailHandler() {
    try {
      return app
        .getApplicationNameForProtocol("mailto:")
        .replace(/[\p{Cc}\p{Cf}]/gu, "")
        .trim();
    } catch {
      return "";
    }
  }
  /** 外部协议只处理已声明的 mailto，永远需人确认，不允许网页修改操作系统的协议注册。 */
  private async externalProtocol(tab: Active, raw: string) {
    const url = URL.parse(raw);
    const labels = this.profile.data.locations["协议处理程序"]?.labels;
    if (
      !url ||
      url.protocol !== "mailto:" ||
      raw.length > 2048 ||
      /[\r\n\\]|%0[ad]/i.test(raw) ||
      tab.agent ||
      sitePolicy(this.profile.data, tab.origin, "协议处理程序") === "阻止"
    )
      return;
    const label = labels?.[tab.origin];
    if (label && label !== "mailto") return;
    const name = this.mailHandler();
    if (!name) {
      tab.status = "没有可核对的 mailto 默认应用，未交付邮件链接。";
      this.notify();
      return;
    }
    if (
      (await permit(
        tab,
        "交给系统邮件应用？",
        name + "\n" + tab.origin + "\n" + url.href,
      )) &&
      this.active === tab
    ) {
      if (
        this.mailHandler() !== name ||
        sitePolicy(this.profile.data, tab.origin, "协议处理程序") === "阻止"
      ) {
        tab.status = "默认邮件应用或站点权限已变化，请重新确认。";
        this.notify();
        return;
      }
      await shell.openExternal(url.href);
    }
  }
  /** 每个来源单独决定弹窗、重定向、静音及扩展，跨来源只重开完整的新页。 */
  private install(tab: Active) {
    const { page, origin } = tab;
    const redirect = (raw: string) => {
      if (this.active !== tab) return;
      if (URL.parse(raw)?.protocol === "mailto:") {
        void this.externalProtocol(tab, raw).catch(() => {});
        return;
      }
      if (
        tab.agent ||
        sitePolicy(this.profile.data, origin, "弹出式窗口和重定向") !== "允许"
      ) {
        tab.status = "已阻止弹窗或跨站跳转，可通过地址栏单独访问。";
        this.notify();
        return;
      }
      void this.open(raw, false).catch(() => {});
    };
    page.setAudioMuted(
      sitePolicy(this.profile.data, origin, "声音") !== "允许",
    );
    page.setWindowOpenHandler(({ url }) => {
      redirect(url);
      return { action: "deny" };
    });
    page.on("will-attach-webview", (e) => e.preventDefault());
    page.on("will-frame-navigate", (e) => {
      const u = URL.parse(e.url);
      if (
        !u ||
        u.username ||
        u.password ||
        !["https:", "http:"].includes(u.protocol) ||
        (e.isMainFrame && u.origin !== origin)
      ) {
        e.preventDefault();
        if (e.isMainFrame) redirect(e.url);
      }
    });
    page.on("will-redirect", (e) => {
      if (e.isMainFrame && URL.parse(e.url)?.origin !== origin) {
        e.preventDefault();
        redirect(e.url);
      }
    });
    page.on("did-fail-load", (_, _code, description, url, main) => {
      if (
        this.active !== tab ||
        !administratorBlock(origin, url, description, main)
      )
        return;
      tab.blocked = true;
      tab.status = "管理员策略阻止了此次页面加载。网站例外无法更改该限制。";
      this.notify();
      this.emit();
    });
    page.on("did-start-navigation", (e) => {
      if (e.isMainFrame) {
        tab.generation=(tab.generation??0)+1;
        if(tab.source)tab.source.expired=true;
        if (tab.blocked) {
          tab.blocked = false;
          this.emit();
        }
        tab.session.reset();
        tab.status = "正在加载";
        this.notify();
      }
    });
    page.on("did-finish-load", () => {
      if (this.active !== tab || URL.parse(page.getURL())?.origin !== origin)
        return;
      if (tab.blocked) return;
      const css = pageExtension(this.profile.data, origin);
      if (css) void page.insertCSS(css, { cssOrigin: "user" }).catch(() => {});
      tab.status = "";
      void this.profile
        .record("历史记录", page.getURL(), page.getTitle(), tab.agent)
        .then(
          () => this.emit(),
          () => {
            tab.status = "本次访问记录未能保存";
            this.notify();
          },
        );
      this.notify();
    });
    page.on("did-navigate-in-page", (_event,_url,main) => {
      if(main&&tab.source)tab.source.expired=true;
      tab.status = "";
      this.notify();
    });
    page.on("render-process-gone", () => {
      if (this.active === tab) {
        this.error = "网页进程已退出";
        this.close();
        this.emit();
      }
    });
  }
  /** 快捷键与工具栏使用同一条命令路径，不接受网页侧调用。 */
  async command(action: BrowserKey): Promise<boolean> {
    const tab = this.active;
    if (!tab) return false;
    const { window, page, capture } = tab;
    if (action === "close") {
      this.close();
      return true;
    }
    if (capture || tab.reading || page.isDestroyed()) return false;
    const history = page.navigationHistory;
    switch (action) {
      case "back":
        if (!history.canGoBack()) return false;
        history.goBack();
        break;
      case "forward":
        if (!history.canGoForward()) return false;
        history.goForward();
        break;
      case "reload":
        page.reload();
        break;
      case "address":
        window.webContents.focus();
        window.webContents.send("hub:event", { kind: "navigate" });
        break;
      case "bookmark":
        if (URL.parse(page.getURL())?.origin !== tab.origin) return false;
        await this.profile.record(
          "书签",
          page.getURL(),
          page.getTitle(),
          tab.agent,
        );
        this.emit();
        break;
    }
    return true;
  }
  /** 可见区和长页截图都只来自当前网页，预览后才能附加到独立对话草稿或剪贴板。 */
  async toolbar(
    cmd: ToolbarInput,
  ): Promise<BrowserEffectsReplies["browserToolbar"]> {
    const tab = this.active;
    if (!tab) throw new Problem("浏览窗口已关闭");
    const { page, view } = tab;
    const address = () =>
      this.prefs.appliedPreferences?.fullUrl &&
      URL.parse(page.getURL())?.origin === tab.origin
        ? page.getURL()
        : tab.origin;
    const answer = { agent: tab.agent, address: address() };
    const detail = (text: string) => ({ ...answer, detail: text });
    if (cmd.action === "state") return detail(this.error || tab.status || "");
    if (cmd.action === "dismiss") {
      if (tab.reading) {
        tab.reading = false;
        view.setVisible(true);
      }
      return answer;
    }
    if (tab.reading) throw new Problem("请先关闭阅读结果");
    if (cmd.action === "open") {
      await this.open(cmd.url, tab.agent);
      return answer;
    }
    if(cmd.action==="locate"){
      const source=tab.source;
      if(!source||!tab.capture)throw new Problem("请先截图并框选");
      source.selected=undefined;
      if(source.page==="长页")return detail("长页仅保留选区和说明。需要定位时请截取可见区域。");
      /** 定位前后都校验当前文档和视口；同站导航或调整窗口后不使用旧坐标。 */
      const valid=()=>{
        const size=view.getBounds();
        return this.active===tab&&tab.source===source&&!source.expired&&!page.isDestroyed()&&!page.isLoading()&&!tab.blocked&&
           URL.parse(page.getURL())?.origin===tab.origin&&source.width===size.width&&source.height===size.height&&
           (!tab.agent||agentPolicy(this.profile.data,this.prefs,tab.origin,"webTools")!=="阻止");
      };
      const unavailable="页面或权限已变化，请重新截图。仍可只使用原选区和说明。";
      if(!valid())return detail(unavailable);
      const description="只读取选区中心的元素角色、可见短文本和本地开发标记，不读取输入值。";
      const granted=tab.agent?await tab.session.approve(tab,"webTools",description):await permit(tab,"定位所选页面元素？",tab.origin+"\n"+description);
      if(!granted||!valid())return detail(unavailable);
      const target=await locateElement(page,cmd.rect,tab.origin).catch(()=>undefined);
      if(!valid())return detail(unavailable);
      if(!target)return detail("无法安全定位此元素，只保留所选截图和说明。");
      source.selected={rect:cmd.rect,target};
      return detail("网页内容 · "+target.role+" · "+(target.text||"无可见短文本")+(target.source?" · 开发标记待核对":" · 无源码映射"));
    }
    if (cmd.action === "capture" || cmd.action === "longPage") {
      if (
        tab.capture ||
        tab.pendingCapture ||
        page.isLoading() ||
        URL.parse(page.getURL())?.origin !== tab.origin
      )
        throw new Problem("请等待网页载入");
      const generation=tab.generation;
      const {width,height}=view.getBounds();
      tab.pendingCapture = true;
      let image: NativeImage;
      try {
        image =
          cmd.action === "longPage"
            ? await captureLongPage(page)
            : await page.capturePage();
      } finally {
        tab.pendingCapture = false;
      }
      if (this.active !== tab || image.isEmpty()||generation!==tab.generation||tab.blocked||URL.parse(page.getURL())?.origin!==tab.origin)
        throw new Problem("无法读取当前网页");
      const always = !!(
        this.prefs.appliedPreferences?.attachment === "始终包含"
      );
      tab.capture = image;
      tab.source={width,height,origin:tab.origin,page:cmd.action==="capture"?"可见区域":"长页",captured:Date.now()};
      tab.include = always;
      view.setVisible(false);
      return {
        ...answer,
        png: "data:image/png;base64," + image.toPNG().toString("base64"),
        always,
        detail: always
          ? "拖选区域，未选择时将附加预览全图。"
          : "拖选区域附图，未选择时只复制文字。",
      };
    }
    if (cmd.action === "cancel" || cmd.action === "annotate") {
      if (cmd.action === "annotate") {
        const image = tab.capture;
        if (!image) throw new Problem("标注已失效");
        const r = cmd.rect;
        let attached: NativeImage | undefined;
        if (r) {
          const { width, height } = image.getSize();
          if (r.x + r.width > 1.000001 || r.y + r.height > 1.000001)
            throw new Problem("选区无效");
          const x = Math.floor(width * r.x),
            y = Math.floor(height * r.y);
          attached = image.crop({
            x,
            y,
            width: Math.min(
              width - x,
              Math.max(1, Math.round(width * r.width)),
            ),
            height: Math.min(
              height - y,
              Math.max(1, Math.round(height * r.height)),
            ),
          });
        } else if (tab.include) attached = image;
        if(cmd.toDemand){
          const source=tab.source;
          if(!source||!r||!attached||cmd.draft)throw new Problem("请先框选需要关联的范围");
          const location=captureLocation(source,r);
          const confirmed=await permit(tab,"送到主窗口核对需求批注？",source.origin+"\n仅传递所选区域、标注和站点来源"+(location.target?"，包括已定位的页面元素":"")+"。请检查敏感信息，选择节点并确认后才会保存到本机。");
          if(!confirmed)throw new Problem("已取消关联");
          if(this.active!==tab||tab.capture!==image||tab.source!==source||(location.target&&source.expired))throw new Problem("页面已变化，请重新核对");
          await this.annotation.submit(cmd.note,attached,this.offer,location);
        }else if (cmd.draft) {
          if (
            !(await permit(
              tab,
              "追加到独立新对话草稿？",
              tab.origin +
                "\n标注文字" +
                (attached ? (r ? "和已选区域" : "和预览全图") : "（不附图）") +
                "将追加至 Orbit 独立新对话，保留已有内容，不会自动发送。请检查图片中的敏感信息。",
            ))
          )
            throw new Problem("已取消添加");
          if (this.active !== tab || tab.capture !== image)
            throw new Problem("页面已变化");
          await this.annotation.submit(cmd.note, attached, this.offer);
        } else if (attached) await copyAnnotation(cmd.note, attached);
        else await clipboard.writeText(cmd.note);
      }
      tab.capture = undefined;
      tab.source=undefined;
      view.setVisible(true);
      tab.status =
        cmd.action === "cancel"
          ? "已取消"
          : cmd.action==="annotate"&&cmd.toDemand?"请在 Orbit 主窗口选择需求和节点，尚未保存。"
          : cmd.action === "annotate" && cmd.draft
            ? "已添加到独立新对话草稿，尚未发送。"
            : "已复制，可粘贴到对话。";
      return detail(tab.status);
    }
    if (cmd.action === "history" || cmd.action === "read") {
      const history = cmd.action === "history";
      if (tab.blocked) throw new Problem("管理员策略阻止了本页加载");
      if (
        !(await tab.session.approve(
          tab,
          history ? "historyAccess" : "webTools",
          history
            ? "读取此站点的本机访问记录"
            : "提取页面中的可见文字（最多 4000 字）",
        )) ||
        this.active !== tab
      ) {
        const result = agentDecision(
          this.profile.data,
          this.prefs,
          tab.origin,
          history ? "historyAccess" : "webTools",
        );
        throw new Problem(
          "此项操作未获允许 · " +
            (result.value === "阻止" ? result.reason : "本次未授权"),
        );
      }
      const before = page.getURL();
      const text = history
        ? this.profile.data.records.历史记录
            .filter((i) => i.origin === tab.origin)
            .slice(0, 20)
            .map((i) => i.title)
            .join("\n") || "没有此站点的访问记录"
        : await page.executeJavaScriptInIsolatedWorld(1201, [
            { code: "document.body?.innerText.slice(0,4000) || ''" },
          ]);
      if (
        this.active !== tab ||
        page.getURL() !== before ||
        agentPolicy(
          this.profile.data,
          this.prefs,
          tab.origin,
          history ? "historyAccess" : "webTools",
        ) === "阻止"
      )
        throw new Problem("访问范围已变化");
      // 网页视图在原生层级高于工具栏。展示读取内容前先隐藏，退出弹窗后恢复。
      tab.reading = true;
      view.setVisible(false);
      return detail(String(text) || "未提取到文字");
    }
    const ok = await this.command(cmd.action);
    return detail(
      !ok
        ? "当前无法执行"
        : cmd.action === "bookmark"
          ? "已收藏（不保留查询或片段）。"
          : "",
    );
  }
  /** 只向主窗口汇报本机已授权配置，不包含 Cookie、设备标识、表单正文或完整页面地址。 */
  private state(message?: string): BrowserState {
    const { data, connected } = this.profile;
    return {
      ...data,
      connected,
      folder: data.downloads ?? app.getPath("downloads"),
      target: !this.active?.agent ? this.active?.origin : undefined,
      devices: Object.fromEntries(
        [...(this.human?.usb ?? [])].map(([origin, values]) => [
          origin,
          [...values.values()],
        ]),
      ),
      blockedMedia: blockedDevices(),
      decisions: Object.fromEntries(
        Object.keys(data.agents).map((site) => [
          site,
          agentSummaries(data, this.prefs, site),
        ]),
      ),
      blockedOrigin: this.active?.blocked ? this.active.origin : undefined,
      message: message || this.error,
    };
  }
  /** 仅在同一主文档、用户复核来源和字段后填充明确声明用途的可见文本框，不提交表单。 */
  private async fill(cmd: Extract<BrowserCommand, { action: "fill" }>) {
    const tab = this.active;
    if (
      !tab ||
      tab.agent ||
      !this.prefs.appliedPreferences?.contacts ||
      tab.origin !== cmd.target
    )
      throw new Problem("请先启用填充并打开对应网页");
    const before = tab.page.getURL();
    if (
      !(await this.confirm(
        "向网页填写联系信息？",
        cmd.target + "\n姓名与地址将对该网页可见，不会自动提交。",
      ))
    )
      return "已取消";
    if (
      this.active !== tab ||
      tab.page.getURL() !== before ||
      !this.prefs.appliedPreferences?.contacts
    )
      throw new Problem("网页已更改，已取消填充");
    const values = JSON.stringify({
      name: cmd.name,
      "street-address": cmd.address,
      "address-line1": cmd.address,
    });
    const count = await tab.page.executeJavaScriptInIsolatedWorld(1202, [
      {
        code:
          "(()=>{if(location.origin!==" +
          JSON.stringify(cmd.target) +
          ")return 0;const fields=" +
          values +
          ";let n=0;for(const [key,value] of Object.entries(fields)){const el=document.querySelector('input[autocomplete='+key+'],textarea[autocomplete='+key+']');if(!el||el.disabled||el.readOnly||el.value||!el.checkVisibility({opacityProperty:true,visibilityProperty:true})||!['text','textarea'].includes(el.type))continue;el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));n++}return n})()",
      },
    ]);
    return "已填写 " + Number(count) + " 个可见空白字段，未提交";
  }
  /** 只接受结构化配置操作。高风险动作在原生选择或确认之后再次核对会话。 */
  async handle(cmd: BrowserCommand): Promise<BrowserState> {
    this.configure(await this.read());
    if (cmd.action === "state") return this.state();
    // 传递标注不需要读取网站记录、下载目录或已连接的设备。
    if (cmd.action === "takeNote" || cmd.action === "noteResult") {
      const envelope = {
        ...emptyBrowsing(),
        connected: this.profile.connected,
        folder: "",
      };
      if (cmd.action === "takeNote")
        return { ...envelope, annotation: this.annotation.take(cmd.key) };
      this.annotation.finish(cmd.key, cmd.result);
      return envelope;
    }
    if (cmd.action === "disconnect") {
      this.disconnect();
      return this.state("已断开，临时网页数据已清除");
    }
    if (this.busy) throw new Problem("请等待浏览操作完成");
    this.busy = true;
    const epoch = this.epoch;
    try {
      if (cmd.action === "connect") {
        if (!this.prefs.appliedPreferences?.embedded)
          throw new Problem("请重新打开「启用内置浏览器」");
        if (this.profile.connected) return this.state();
        if (
          !(await this.confirm(
            "连接本机浏览配置？",
            "本次运行内使用隔离内存会话。书签、历史、下载记录、网站权限与扩展设置将在此设备加密保留。不会读取系统浏览器。",
          ))
        )
          return this.state("已取消");
        if (epoch !== this.epoch) throw new Problem("本次连接已取消");
        await this.profile.connect();
        if (
          !(await this.read()).appliedPreferences?.embedded ||
          epoch !== this.epoch
        ) {
          this.disconnect();
          throw new Problem("偏好已变化");
        }
        this.human = this.makeSession(false);
        return this.state("已连接。断开后清除站点登录状态。");
      }
      if (!this.human || !this.profile.connected)
        throw new Problem("请先连接本机浏览配置");
      this.error = "";
      switch (cmd.action) {
        case "inspectMail": {
          if (
            !(await this.confirm(
              "检查默认邮件应用？",
              "仅读取系统为 mailto 关联的应用名称，不启动程序或更改系统设置。",
            ))
          )
            return this.state("已取消检查");
          if (epoch !== this.epoch || !this.profile.connected)
            throw new Problem("会话已断开");
          return { ...this.state(), mailHandler: this.mailHandler() };
        }
        case "open":
          await this.open(cmd.url, cmd.agent);
          break;
        case "pickFolder": {
          const result = await openDialog({
            title: "选择默认下载目录",
            properties: ["openDirectory", "createDirectory"],
          });
          if (result.canceled) return this.state("已取消");
          const path = await downloadLocation(result.filePaths[0]);
          await this.profile.change((d) => {
            d.downloads = path;
          });
          break;
        }
        case "resetFolder":
          await this.profile.change((d) => {
            delete d.downloads;
          });
          break;
        case "clearDownloads":
          await this.profile.change((d) => {
            d.records.下载记录 = [];
          });
          break;
        case "removeBookmark":
          await this.profile.change((d) => {
            d.records.书签 = d.records.书签.filter(
              (i) =>
                i.origin !== cmd.item.origin ||
                i.title !== cmd.item.title ||
                i.url !== cmd.item.url,
            );
          });
          break;
        case "clearHistory": {
          const ranges = [
            "过去一小时",
            "过去 24 小时",
            "过去 7 天",
            "过去 4 周",
            "所有时间",
          ];
          const cutoff =
            Date.now() - [1, 24, 168, 672, Infinity][cmd.period] * 3600000;
          const before = this.profile.data.records.历史记录;
          const remaining = before.filter(
            (item) => (item.time ?? -Infinity) < cutoff,
          );
          const amount = before.length - remaining.length;
          if (!amount) return this.state("所选范围没有历史记录");
          if (
            !(await this.confirm(
              "永久清除 Orbit 浏览历史？",
              ranges[cmd.period] +
                " · 共 " +
                amount +
                " 条。包括人工、工具和导入记录，不限本页搜索条件。不影响书签、下载文件或系统浏览器。",
            ))
          )
            return this.state("已取消清理");
          await this.profile.change((d) => {
            if (JSON.stringify(d.records.历史记录) !== JSON.stringify(before))
              throw new Problem("访问历史已变更，请重新核对");
            d.records.历史记录 = remaining;
          });
          return this.state("已清除 " + amount + " 条访问记录");
        }
        case "import": {
          const source = cmd.source + " · " + (cmd.profile || "默认个人资料");
          for (const list of Object.values(cmd.records))
            for (const item of list) item.importedFrom = source;
          let count = "";
          await this.profile.change((d) => {
            const { next, added, duplicates } = mergeBrowserRecords(
              d.records,
              cmd.records,
            );
            d.records = next;
            count = "已导入 " + added + " 项，重复 " + duplicates + " 项";
          });
          return this.state(count);
        }
        case "site":
          if (
            cmd.category === "协议处理程序" &&
            Object.entries(cmd.value.labels).some(
              ([site, label]) =>
                label !== "mailto" &&
                label !==
                  this.profile.data.locations["协议处理程序"]?.labels[site],
            )
          )
            throw new Problem("仅支持 mailto");
          await this.profile.change((d) => {
            d.locations[cmd.category] = cmd.value;
          });
          if (cmd.category === "USB 设备") this.human.usb.clear();
          this.close();
          break;
        case "agents":
          await this.profile.change((d) => {
            d.agents = cmd.value;
          });
          if (this.active?.agent) this.close();
          break;
        case "extension":
          if (
            !this.profile.data.records.扩展程序.some(
              (r) => r.origin === cmd.origin,
            )
          )
            throw new Problem("未导入此来源的扩展");
          await this.profile.change((d) => {
            d.extensions[cmd.origin] = cmd.value;
          });
          if (this.active?.origin === cmd.origin) this.close();
          break;
        case "fill":
          return this.state(await this.fill(cmd));
        case "forgetUsb":
          this.human.usb.delete(cmd.origin);
          if (this.active?.origin === cmd.origin) this.close();
          break;
        case "clearCookies":
          if (
            !(await this.confirm(
              "清除内置浏览器本次登录？",
              "关闭当前网页并清除内置会话的临时网站数据，不处理系统浏览器。",
            ))
          )
            return this.state("已取消");
          this.close();
          await this.human.dispose();
          if (epoch !== this.epoch || !this.profile.connected)
            throw new Problem("会话已断开");
          this.human = this.makeSession(false);
          break;
      }
      return this.state("已更新本机浏览配置");
    } catch (e) {
      if (e instanceof Problem) throw e;
      throw new Problem("浏览操作失败，请检查会话、目录与授权。");
    } finally {
      this.busy = false;
    }
  }
}

/** 同一次系统剪贴板写入保留选区图与纯文本两种表示。 */
async function copyAnnotation(note: string, image: NativeImage) {
  await clipboard.write([
    new ClipboardItem({
      "text/plain": note,
      "image/png": new Blob([new Uint8Array(image.toPNG())], {
        type: "image/png",
      }),
    }),
  ]);
}
