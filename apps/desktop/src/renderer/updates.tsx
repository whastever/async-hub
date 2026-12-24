import { Loading } from "./loading";
import { useEffect, useState } from "react";
import {
  type ReleaseInfo,
  type UpgradeStatus,
  type CheckResult,
  assetSize,
  releasePage,
} from "../../../../packages/protocol/src";
import { Sheet } from "./components";
import { reason } from "./auth";
const { call } = window.hub;
/** 只主动检查一次正式版。发行信息使用纯文本展示，系统浏览器负责按需下载。 */
export function Updates({ version }: { version: string }) {
  const [open, show] = useState(false),
    [live, status] = useState<UpgradeStatus>(),
    [info, load] = useState<ReleaseInfo>(),
    [result, display] = useState<CheckResult>();
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  /** 每次进入只刷新本地状态。显式点击才请求发布信息。 */
  useEffect(() => {
    if (open)
      void call({ op: "upgradeStatus" }).then(status, (e) => fail(reason(e)));
  }, [open]);
  /** 文件选择和系统浏览器都由主进程处理。 */
  async function act(
    action: "refresh" | "check" | "page" | "download" | "verify",
  ) {
    if (busy) return;
    wait(true);
    fail("");
    try {
      if (action === "page") await call({ op: "updatePage" });
      else if (action === "check") {
        display(undefined);
        load(undefined);
        load(await call({ op: "updateCheck" }));
      } else if (action === "download" && info)
        await call({ op: "updateDownload", ticket: info.ticket });
      else if (action === "verify" && info) {
        display(undefined);
        display(
          (await call({ op: "updateVerify", ticket: info.ticket })) ??
            undefined,
        );
      }
      if (action !== "page") status(await call({ op: "upgradeStatus" }));
    } catch (e) {
      fail(reason(e));
    } finally {
      wait(false);
    }
  }
  const asset = info?.asset;
  return (
    <>
      <button className="btn" onClick={() => show(true)}>
        版本更新与校验
      </button>
      {open && (
        <Sheet
          center
          wide
          title="版本更新与校验"
          close={() => {
            if (!busy) show(false);
          }}
          foot={
            <>
              <button
                className="btn"
                disabled={busy}
                onClick={() => act("page")}
              >
                打开发布页
              </button>
              <span className="flex" />
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => act("check")}
              >
                {busy ? <Loading>处理中…</Loading> : "检查正式版"}
              </button>
            </>
          }
        >
          <div className="portable">
            <h3>本机 v{version} · 手动更新</h3>
            <p>发布来源　{releasePage}</p>
            <small>
              仅在点击后请求公开发布信息。浏览器负责下载，应用不自动安装、重启或提交任务。
            </small>
            {error && (
              <div role="alert" className="warn">
                {error}
              </div>
            )}
            {info && (
              <>
                <h3>
                  {info.newer ? "可更新至" : "最新公开正式版"} v{info.version}
                </h3>
                {!info.newer && <p>没有更高的公开正式版本</p>}
                <details open>
                  <summary>发行说明</summary>
                  <pre>{info.notes || "未提供发行说明，请核对发布页。"}</pre>
                </details>
                {asset ? (
                  <>
                    <p>
                      {asset.name} · {assetSize(asset.size)}
                    </p>
                    {asset.digest ? (
                      <>
                        <small>SHA-256　{asset.digest}</small>
                        <div className="line">
                          {info.newer && (
                            <button
                              className="btn"
                              disabled={busy}
                              onClick={() => act("download")}
                            >
                              浏览器下载
                            </button>
                          )}
                          <button
                            className="btn"
                            disabled={busy}
                            onClick={() => act("verify")}
                          >
                            校验已下载的文件
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="warn">
                        未提供校验摘要，无法核实完整性。请等待可验证的发布。
                      </div>
                    )}
                  </>
                ) : (
                  <p>该版本没有匹配当前系统和架构的安装包。</p>
                )}
                {result && (
                  <div
                    className={
                      result.complete && result.signature === "通过"
                        ? "portable-success"
                        : "warn"
                    }
                  >
                    {result.complete
                      ? "文件大小和 SHA-256 一致"
                      : "文件不匹配或读取期间有变化"}{" "}
                    · 平台签名{result.signature}。
                    {result.complete && result.signature === "通过"
                      ? "安装前仍须核对发布者身份及数据兼容说明。"
                      : "请勿安装，保留当前版本。"}
                  </div>
                )}
              </>
            )}
            <div className="between">
              <h3>升级前检查</h3>
              <button
                className="btn"
                disabled={busy}
                onClick={() => act("refresh")}
              >
                刷新本机状态
              </button>
            </div>
            {live && (
              <>
                <p>
                  数据库 v{live.database} · 快速检查
                  {live.quick ? "通过" : "异常"} ·{" "}
                  {live.backup
                    ? "最近换机包 " +
                      new Date(live.backup).toLocaleString("zh-CN")
                    : "尚无成功换机备份记录"}
                </p>
                <p>
                  检查与排队 {live.checks} · 活跃编排 {live.flows} · 生成中{" "}
                  {live.messages} · 构建跟踪 {live.builds} · 本机服务{" "}
                  {live.services}
                </p>
                {(!live.quick || live.active > 0 || live.unconfirmed > 0) && (
                  <div className="warn">
                    {!live.quick && "请先排查数据库异常。"}
                    {live.active > 0 &&
                      "仍有任务、服务或备份操作，请处理完成后再退出。"}
                    {live.unconfirmed > 0 &&
                      "还有 " +
                        live.unconfirmed +
                        " 份构建提交未确认，先核对 Jenkins，勿重复提交。"}
                  </div>
                )}
              </>
            )}
            <p className="note">
              请先在「设置 → 数据与迁移」备份。退出托盘后再手动安装。保留
              async-hub
              数据目录，升级前核对目标版本说明。旧版无法打开更高版本数据库时，保留原库，使用兼容版本或升级前同机副本恢复。
            </p>
          </div>
        </Sheet>
      )}
    </>
  );
}
