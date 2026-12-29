import { createContext, useContext, useState, useEffect, useRef } from "react";
import type {
  BrowserCommand,
  BrowserState,
} from "../../../../packages/protocol/src";
import { usePreset } from "./preference-controls";
import { Option } from "./components";

/** 页面只接收已经授权的本机浏览配置。刷新不可覆盖后来的保存请求。 */
export function useBrowserProfile() {
  const [state, set] = useState<BrowserState>(),
    [error, fail] = useState(""),
    [notice, tell] = useState("");
  const ticket = useRef(0);
  /** 提交一条受校验的配置指令，用户取消和失败均保留当前页面。 */
  async function run(data: BrowserCommand) {
    const version = ++ticket.current;
    if (data.action !== "state") {
      fail("");
      tell("");
    }
    try {
      const next = await window.hub.call({ op: "browserControl", data });
      if (ticket.current === version) set(next);
      if (data.action !== "state") tell(next.message ?? "");
      return next;
    } catch (e) {
      if (ticket.current === version) {
        fail((e as Error).message);
        if (data.action === "state") set(undefined);
      }
    }
  }
  useEffect(() => {
    const refresh = () => void run({ action: "state" });
    refresh();
    const stop = window.hub.listen((event) => {
      if (event.kind === "refresh") refresh();
    });
    return () => {
      ticket.current++;
      stop();
    };
  }, []);
  return { state, run, error, notice };
}
export const BrowserContext = createContext<ReturnType<
  typeof useBrowserProfile
> | null>(null);
/** 未连接的浏览器页沿用明确标识的临时预览，不能申请实际权限。 */
export function useBrowser() {
  const control = useContext(BrowserContext);
  if (!control) throw new Error("需要浏览器设置上下文");
  return { ...control, live: control.state?.connected === true };
}
/** 连接是一次显式授权。旧预设或打开设置页本身不加载硬盘资料。 */
export function BrowserConnect() {
  const { state, run, error, notice, live } = useBrowser();
  const { prefs } = usePreset();
  const [url, change] = useState("");
  const enabled = prefs.appliedPreferences?.embedded === true;
  const ready = /^https?:\/\//i.test(url) && !!URL.parse(url);
  return (
    <>
      <Option
        title={live ? "已连接本机浏览配置" : "本机浏览配置未连接"}
        hint={
          live
            ? "同一窗口只保留一页。断开后清除临时网站数据，个人资料加密保留。"
            : "连接后启用隔离网页、权限与本机加密记录。未连接时仅供预览。" +
              (prefs.preferenceDrafts?.embedded && !enabled
                ? "旧预设不会生效，请重新开启内置浏览器。"
                : "")
        }
      >
        <button
          className="btn"
          disabled={!live && !enabled}
          onClick={() => void run({ action: live ? "disconnect" : "connect" })}
        >
          {live ? "断开连接" : "连接本机配置"}
        </button>
      </Option>
      {live && (
        <>
          <div className="pref-toolbar">
            <input
              className="input"
              aria-label="内置浏览地址"
              placeholder="https://example.com"
              type="url"
              maxLength={8192}
              value={url}
              onChange={(e) => change(e.target.value)}
            />
            <button
              className="btn"
              disabled={!ready}
              onClick={() => void run({ action: "open", url, agent: false })}
            >
              浏览网页
            </button>
            <button
              className="btn"
              disabled={!ready || !prefs.appliedPreferences?.browserPlugin}
              onClick={() => void run({ action: "open", url, agent: true })}
            >
              单次浏览工具
            </button>
          </div>
          <button
            className="link"
            onClick={() => void run({ action: "clearCookies" })}
          >
            清除临时网站数据
          </button>
          <p className="note">
            浏览插件提供单站点工具，独立于人工登录。历史和网页文字需单独授权，不自动发给模型。调整站点权限会关闭当前网页。
          </p>
        </>
      )}
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        (notice || state?.message) && (
          <p role="status">{notice || state?.message}</p>
        )
      )}
    </>
  );
}
/** 下载目录由原生选择器提供，不接受页面传入的任意路径。 */
export function BrowserDirectory() {
  const { run, state } = useBrowser();
  return (
    <Option title="下载目录" hint={state?.folder}>
      <button
        className="btn"
        aria-label="更改下载目录"
        onClick={() => void run({ action: "pickFolder" })}
      >
        更改
      </button>
      <button
        className="link"
        aria-label="重置下载目录"
        disabled={!state?.downloads}
        onClick={() => void run({ action: "resetFolder" })}
      >
        重置
      </button>
    </Option>
  );
}
