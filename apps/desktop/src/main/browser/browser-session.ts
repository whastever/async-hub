import {
  app,
  dialog,
  session,
  systemPreferences,
  type Session,
  type BrowserWindow,
  type WebContents,
  type DownloadItem,
} from "electron";
import { constants, realpathSync, accessSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { isolatedDevelopment } from "@orbit/protocol/data/development-mode";
import { checkSelection } from "../app/profile";
import type {
  SiteCategory,
  BrowserAgentAction,
} from "@orbit/protocol";
import type { BrowserProfile } from "./browser-profile";
import {
  sitePolicy,
  canSynchronize,
  agentPolicy,
  mediaPolicies,
  resourcePolicy,
  stripHeaders,
  stripThirdParty,
  type BrowserPrefs,
} from "./browser-policy";

type Access = {
  window: BrowserWindow;
  page: WebContents;
  origin: string;
  agent: boolean;
};
/** 对仍被系统拒绝的设备不显示「允许」即代表已授权。 */
export function blockedDevices() {
  return process.platform !== "darwin"
    ? []
    : (["camera", "microphone"] as const).flatMap((key, i) =>
        ["denied", "restricted"].includes(
          systemPreferences.getMediaAccessStatus(key),
        )
          ? [i ? "麦克风" : "摄像头"]
          : [],
      );
}
/** 在浏览宿主自身的原生窗体上执行一次性确认，页面切换后原许可不再适用。 */
export async function permit(access: Access, title: string, detail: string) {
  const { window, page } = access;
  if (window.isDestroyed() || page.isDestroyed()) return false;
  const before = page.getURL(),
    frame = page.mainFrame;
  const result = await dialog.showMessageBox(window, {
    message: title,
    detail,
    buttons: ["取消", "确认"],
    cancelId: 0,
    defaultId: 0,
    noLink: true,
  });
  return (
    result.response === 1 &&
    !window.isDestroyed() &&
    !page.isDestroyed() &&
    page.mainFrame === frame &&
    page.getURL() === before
  );
}
/** 两个互不共享存储的内存分区，一个用于人工访问，一个用于受限的单次浏览工具。 */
export class BrowserSession {
  readonly session: Session;
  readonly usb = new Map<string, Map<string, string>>();
  private jobs = new Set<DownloadItem>();
  private revoked = false;
  private status = new Map<string, boolean>();
  /** 每次实例化都分配不可复用的临时分区，避免新旧配置共用登录状态。 */
  constructor(
    private readonly profile: BrowserProfile,
    private readonly prefs: () => BrowserPrefs,
    private readonly current: () => Access | undefined,
    readonly agent: boolean,
    private readonly feedback: (message?: string) => void,
  ) {
    const partition = isolatedDevelopment ? "orbit-dev-web-" : "orbit-web-";
    this.session = session.fromPartition(partition + randomUUID(), {
      cache: false,
    });
    this.installRequests();
    this.installAccess();
    this.installDownloads();
  }
  /** 已关窗、换页或者其他分区发起的请求不能继续使用当前页的授权。 */
  private live(page: WebContents | null | undefined) {
    const active = this.current();
    return !this.revoked &&
      active &&
      active.page === page &&
      !active.page.isDestroyed() &&
      active.page.session === this.session &&
      active.agent === this.agent &&
      this.profile.connected
      ? active
      : undefined;
  }
  /** 新文档的询问不复用上一页的设备批准。 */
  reset() {
    this.status.clear();
  }
  /** 注销后立即禁止访问，清理仍在下载的项目和 Chromium 的临时记录。 */
  async dispose() {
    this.revoked = true;
    for (const job of this.jobs) job.cancel();
    this.jobs.clear();
    this.reset();
    this.usb.clear();
    await Promise.allSettled([
      this.session.closeAllConnections(),
      this.session.clearStorageData(),
      this.session.clearCache(),
    ]);
  }
  /** 同时满足智能体动作策略和站点权限，两者不能相互替代。 */
  async approve(
    active: Access,
    action: BrowserAgentAction,
    description: string,
  ) {
    if (!active.agent) return false;
    const policy = agentPolicy(
      this.profile.data,
      this.prefs(),
      active.origin,
      action,
    );
    if (policy === "阻止") return false;
    if (
      policy === "询问" &&
      !(await permit(
        active,
        "允许本次浏览工具操作？",
        active.origin + "\n" + description,
      ))
    )
      return false;
    return (
      !!this.live(active.page) &&
      agentPolicy(this.profile.data, this.prefs(), active.origin, action) !==
        "阻止"
    );
  }
  /** 页面导航限制与网络层相互独立。请求级再查一次，防止重定向或新框架绕过来源限制。 */
  private installRequests() {
    const web = this.session.webRequest;
    web.onBeforeRequest((d, reply) => {
      const a = this.live(d.webContents);
      if (!a) {
        reply({ cancel: true });
        return;
      }
      const u = URL.parse(d.url);
      if (
        !u ||
        u.username ||
        u.password ||
        !["https:", "http:", "wss:", "ws:"].includes(u.protocol) ||
        (d.resourceType === "mainFrame" && u.origin !== a.origin) ||
        (this.agent &&
          (u.origin !== a.origin ||
            agentPolicy(this.profile.data, this.prefs(), d.url, "browse") ===
              "阻止"))
      ) {
        reply({ cancel: true });
        return;
      }
      const policy = resourcePolicy(
        this.profile.data,
        a.origin,
        d.url,
        d.resourceType,
      );
      if (policy === "阻止") {
        reply({ cancel: true });
        return;
      }
      const upload =
        this.agent &&
        (!["GET", "HEAD", "OPTIONS"].includes(d.method) ||
          !!d.uploadData?.length);
      if (this.agent && upload) {
        // 只允许宿主可识别出文件的表单上传，每份文件均需核对目标和文件名。
        const names = (d.uploadData ?? []).flatMap((part) =>
          part.file ? [basename(part.file)] : [],
        );
        const auth = agentPolicy(
          this.profile.data,
          this.prefs(),
          d.url,
          "upload",
        );
        if (auth === "阻止" || !names.length) {
          reply({ cancel: true });
          return;
        }
        void permit(
          a,
          "允许将文件上传到此站点？",
          u.origin + "\n" + names.join("\n"),
        ).then(
          (ok) =>
            reply({
              cancel:
                !ok ||
                !this.live(a.page) ||
                agentPolicy(
                  this.profile.data,
                  this.prefs(),
                  d.url,
                  "upload",
                ) === "阻止",
            }),
          () => reply({ cancel: true }),
        );
        return;
      }
      if (policy === "询问") {
        void permit(
          a,
          "允许此页加载嵌入内容？",
          a.origin + " → " + u.origin,
        ).then(
          (ok) => reply({ cancel: !ok || !this.live(a.page) }),
          () => reply({ cancel: true }),
        );
        return;
      }
      reply({ cancel: false });
    });
    web.onBeforeSendHeaders((d, reply) => {
      const a = this.live(d.webContents);
      if (!a) {
        reply({ cancel: true });
        return;
      }
      const headers = stripHeaders(
        d.requestHeaders,
        stripThirdParty(this.profile.data, a.origin, d.url, d.resourceType)
          ? ["cookie", "sec-gpc"]
          : ["sec-gpc"],
      );
      if (this.prefs().appliedPreferences?.globalPrivacy)
        headers["Sec-GPC"] = "1";
      reply({ requestHeaders: headers });
    });
    web.onHeadersReceived((d, reply) => {
      const a = this.live(d.webContents);
      if (!a) {
        reply({ cancel: true });
        return;
      }
      const headers = stripHeaders(
        d.responseHeaders ?? {},
        stripThirdParty(this.profile.data, a.origin, d.url, d.resourceType)
          ? ["set-cookie", "set-cookie2"]
          : [],
      );
      if (d.resourceType === "mainFrame" || d.resourceType === "subFrame") {
        const directives = ["object-src 'none'", "worker-src 'none'"];
        const policy = (key: SiteCategory) =>
          sitePolicy(this.profile.data, a.origin, key);
        if (policy("JavaScript") !== "允许")
          directives.push("script-src 'none'");
        if (policy("图像") !== "允许") directives.push("img-src 'none'");
        // 嵌入例外属于目标站点，网络层逐项判定。只有全局禁止且无例外时才加上整页 CSP。
        const frames = this.profile.data.locations["嵌入内容"];
        if (
          frames?.base === "阻止" &&
          Object.values(frames.rules).every((value) => value === "阻止")
        )
          directives.push("frame-src 'self'");
        if (this.agent)
          directives.push(
            "form-action 'self'",
            "connect-src 'self'",
            "frame-src 'self'",
          );
        const csp =
          Object.keys(headers).find(
            (h) => h.toLowerCase() === "content-security-policy",
          ) ?? "Content-Security-Policy";
        headers[csp] = [...(headers[csp] ?? []), directives.join("; ")];
      }
      reply({ responseHeaders: headers });
    });
  }
  /** 操作系统拒绝、跨来源子框架、无设备类别和未知权限均优先拒绝。 */
  private policies(
    active: Access | undefined,
    source: string,
    permission: string,
    media?: string[],
  ) {
    if (!active || this.agent || URL.parse(source)?.origin !== active.origin)
      return [];
    if (permission === "periodic-background-sync") return [];
    if (permission === "background-sync")
      return canSynchronize(
        this.profile.data,
        this.prefs(),
        active.origin,
        this.agent,
      )
        ? ["允许"]
        : [];
    const names = mediaPolicies(permission, media);
    const denied = blockedDevices();
    return names.map((name) =>
      denied.includes(name)
        ? "阻止"
        : sitePolicy(this.profile.data, active.origin, name),
    );
  }
  /** 设备与权限的核对和实际请求使用相同的默认策略与逐站例外。 */
  private installAccess() {
    const ses = this.session;
    ses.setPermissionCheckHandler((wc, permission, origin, details) => {
      const active = this.live(wc);
      if (!active || !details.isMainFrame) return false;
      const values = this.policies(
        active,
        origin,
        permission,
        details.mediaType ? [details.mediaType] : undefined,
      );
      return (
        values.length > 0 &&
        values.every(
          (v) =>
            v === "允许" ||
            (v === "询问" &&
              this.status.has(permission + "-" + (details.mediaType ?? ""))),
        )
      );
    });
    ses.setPermissionRequestHandler((wc, permission, respond, details) => {
      const active = this.live(wc),
        media = "mediaTypes" in details ? details.mediaTypes : undefined;
      const values = this.policies(
        active,
        details.requestingUrl,
        permission,
        media,
      );
      if (
        !active ||
        !details.isMainFrame ||
        !values.length ||
        values.includes("阻止")
      )
        return respond(false);
      if (values.every((v) => v === "允许")) return respond(true);
      if (!values.every((v) => v === "允许" || v === "询问"))
        return respond(false);
      void permit(
        active,
        "允许此页使用" + mediaPolicies(permission, media).join("、") + "？",
        active.origin,
      ).then(
        (ok) => {
          if (!ok || !this.live(wc)) return respond(false);
          for (const name of media ?? [""])
            this.status.set(permission + "-" + name, true);
          respond(true);
        },
        () => respond(false),
      );
    });
    ses.setDevicePermissionHandler((d) => {
      const a = this.current();
      return (
        !!a &&
        !!this.live(a.page) &&
        !this.agent &&
        !a.agent &&
        d.deviceType === "usb" &&
        a.origin === d.origin &&
        sitePolicy(this.profile.data, d.origin, "USB 设备") !== "阻止" &&
        "deviceId" in d.device &&
        this.usb.get(d.origin)?.has(d.device.deviceId) === true
      );
    });
    ses.on("select-usb-device", (e, d, callback) => {
      e.preventDefault();
      const a = this.current();
      if (
        !a ||
        !this.live(a.page) ||
        a.agent ||
        this.agent ||
        d.frame !== a.page.mainFrame ||
        !d.deviceList.length ||
        sitePolicy(this.profile.data, a.origin, "USB 设备") === "阻止"
      ) {
        callback();
        return;
      }
      const frame = a.page.mainFrame;
      const devices = d.deviceList.slice(0, 6),
        names = devices.map(
          (item, i) =>
            item.productName
              ?.replace(/[\p{Cc}\p{Cf}]/gu, "")
              .trim()
              .slice(0, 80) || "USB 设备 " + (i + 1),
        );
      void dialog
        .showMessageBox(a.window, {
          message: "选择要授权的 USB 设备",
          detail: a.origin,
          buttons: ["取消", ...names],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        })
        .then(
          ({ response }) => {
            const device = devices[response - 1];
            if (
              !this.live(a.page) ||
              frame !== a.page.mainFrame ||
              !device ||
              sitePolicy(this.profile.data, a.origin, "USB 设备") === "阻止"
            ) {
              callback();
              return;
            }
            const granted = this.usb.get(a.origin) ?? new Map<string, string>();
            granted.set(device.deviceId, names[response - 1]);
            this.usb.set(a.origin, granted);
            this.feedback();
            callback(device.deviceId);
          },
          () => callback(),
        );
    });
    ses.on("usb-device-revoked", (_, details) => {
      this.usb.get(details.origin ?? "")?.delete(details.device.deviceId);
      this.feedback();
    });
  }
  /** Chromium 的 will-download 必须同步决定路径。每次核实实际下载来源，并以随机文件名避免覆盖。 */
  private installDownloads() {
    this.session.on("will-download", (event, item, wc) => {
      const active = this.live(wc),
        source = URL.parse(item.getURL());
      if (
        !active ||
        !source ||
        source.origin !== active.origin ||
        !["http:", "https:"].includes(source.protocol)
      ) {
        event.preventDefault();
        return;
      }
      const site = sitePolicy(this.profile.data, active.origin, "自动下载"),
        action = active.agent
          ? agentPolicy(
              this.profile.data,
              this.prefs(),
              active.origin,
              "download",
            )
          : "允许";
      if (site === "阻止" || action === "阻止") {
        event.preventDefault();
        this.feedback("下载已被站点或智能体策略阻止");
        return;
      }
      const clean =
        basename(item.getFilename())
          .replace(/[\x00-\x1f\x7f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/g, "_")
          .replace(/^[.\s]+|[.\s]+$/g, "")
          .slice(-120) || "download";
      if (site === "询问" || action === "询问") {
        const result = dialog.showMessageBoxSync(active.window, {
          message: "确认从此站点下载？",
          detail: active.origin + "\n" + clean,
          buttons: ["取消", "确认"],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (result !== 1 || !this.live(wc)) {
          event.preventDefault();
          return;
        }
      }
      const folder = this.profile.data.downloads ?? app.getPath("downloads");
      try {
        if (isolatedDevelopment) checkSelection(folder);
        if (!statSync(folder).isDirectory() || realpathSync(folder) !== folder)
          throw Error();
        accessSync(folder, constants.W_OK);
        if (!isolatedDevelopment && this.prefs().appliedPreferences?.downloadPrompt)
          item.setSaveDialogOptions({ defaultPath: join(folder, clean) });
        else
          item.setSavePath(join(folder, "orbit-" + randomUUID() + "-" + clean));
      } catch {
        event.preventDefault();
        this.feedback("下载目录无效，请重新选择");
        return;
      }
      this.jobs.add(item);
      item.once("done", (_, status) => {
        this.jobs.delete(item);
        if (this.revoked || status !== "completed" || !this.profile.connected)
          return;
        void this.profile
          .record(
            "下载记录",
            source.href,
            basename(item.getSavePath()),
            this.agent,
          )
          .then(
            () => this.feedback(),
            () => this.feedback("文件已下载，记录保存失败"),
          );
      });
    });
  }
}
