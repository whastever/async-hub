import { useUpdateWatch } from "./update-watch";
import { Loading } from "../shared/loading";
import { useContext, useEffect, useState } from "react";
import { displayLocale } from "../../desktop-language";
import { DesktopPrefs } from "./desktop-preferences";
import type { ChatSession } from "../chat/chat";
import {
  type ReleaseInfo,
  type UpgradeStatus,
  type CheckResult,
  assetSize,
  releasePage,
} from "@orbit/protocol";
import { Sheet } from "../shared/components";
import { reason } from "../connections/auth";
const { call } = window.hub;
/** 离开更新窗口即取消排队。只执行用户已经选择的单次操作，不自动安装和退出。 */
export function Updates({
  version,
  chatSession,
}: {
  version: string;
  chatSession?: ChatSession;
}) {
  const settings = useContext(DesktopPrefs).appliedPreferences;
  const schedule = useUpdateWatch();
  const [saving, setSaving] = useState(false);
  const channel = settings?.updateChannel === "测试版" ? "测试版" : "正式版";
  const [queued, queue] = useState<"check" | "download">();
  const idle = !!settings?.installIdle;
  /** 待发文字、附件和问答卡不能被关窗或安装流程丢弃。 */
  function hasDraft() {
    return (
      !!chatSession?.questionDrafts?.size ||
      [...(chatSession?.drafts.values() ?? [])].some(
        (d) => d.text.trim() || d.files.length,
      )
    );
  }
  const [open, show] = useState(false),
    [live, status] = useState<UpgradeStatus>(),
    [info, load] = useState<ReleaseInfo>(),
    [result, display] = useState<CheckResult>();
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  /** 只更改定期检查的联网选择，安装和浏览器下载不在此路径中。 */
  async function toggle(enabled: boolean) {
    if (saving) return;
    setSaving(true);
    fail("");
    try {
      await call({ op: "updateSchedule", enabled });
    } catch (e) {
      fail(reason(e));
    } finally {
      setSaving(false);
    }
  }
  /** 每次进入只刷新本机状态，定期检查由独立开关控制。 */
  useEffect(() => {
    if (open)
      void call({ op: "upgradeStatus" }).then(status, (e) => fail(reason(e)));
  }, [open]);
  useEffect(() => {
    queue(undefined);
    display(undefined);
    load(undefined);
    fail("");
  }, [channel, idle, open]);
  useEffect(() => {
    if (!queued || !open || !idle) return;
    let closed = false,
      timer = 0;
    /** 只轮询本机任务。排队时不访问发布站点，只有窗口可见才完成订阅的操作。 */
    async function poll() {
      try {
        const local = await call({ op: "upgradeStatus" });
        if (closed) return;
        status(local);
        if (!local.quick) {
          queue(undefined);
          fail("数据库快速检查异常，请先排查。");
          return;
        }
        if (
          local.active ||
          local.unconfirmed ||
          hasDraft() ||
          document.hidden
        ) {
          timer = window.setTimeout(() => void poll(), 2000);
          return;
        }
        queue(undefined);
        void act(queued!, true);
      } catch (e) {
        if (!closed) {
          queue(undefined);
          fail(reason(e));
        }
      }
    }
    void poll();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [open, queued, channel, idle]);
  /** 文件选择和系统浏览器都由主进程处理。 */
  async function act(
    action: "refresh" | "check" | "page" | "download" | "verify",
    ready = false,
  ) {
    if (busy || (queued && !ready)) return;
    if (idle && !ready && (action === "check" || action === "download")) {
      fail("");
      queue(action);
      return;
    }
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
  const recent = schedule?.last;
  const clear =
    live?.quick && live.active === 0 && live.unconfirmed === 0 && !hasDraft();
  const consistent =
    result?.complete &&
    result.signature === "通过" &&
    result.publisher === "与本机一致";
  const locale = displayLocale(settings?.language, navigator.language);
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
                disabled={busy || !!queued}
                onClick={() => act("page")}
              >
                打开发布页
              </button>
              <span className="flex" />
              <button
                className="btn primary"
                disabled={busy || !!queued}
                onClick={() => act("check")}
              >
                {busy ? <Loading>处理中…</Loading> : "检查" + channel}
              </button>
            </>
          }
        >
          <div className="portable">
            <h3>本机 v{version} · 手动安装</h3>
            <p>
              发布来源　{releasePage} · {channel}
            </p>
            {queued && (
              <div role="status" className="line">
                等待空闲后{queued === "check" ? "检查更新" : "打开浏览器下载"}
                {hasDraft() ? " · 存在未发送的聊天草稿或问答" : ""}
                <button className="btn" onClick={() => queue(undefined)}>
                  取消等待
                </button>
              </div>
            )}
            <label className="portable-ack">
              <input
                type="checkbox"
                checked={schedule?.enabled ?? false}
                disabled={!schedule || !!schedule.unavailable || saving || busy}
                aria-label="每天检查新版本"
                onChange={(e) => void toggle(e.target.checked)}
              />
              <span>
                <b>每天检查新版本</b>
                <br />
                <small>
                  开启后立即匿名读取 GitHub 公开清单，之后每 24 小时检查一次。
                  {idle ? "后台工作繁忙时顺延。" : ""}
                  关闭窗口后仍可检查，退出后停止。不会自动下载、安装或重启。
                </small>
              </span>
            </label>
            {schedule?.unavailable && <small>{schedule.unavailable}</small>}
            {schedule?.enabled && (
              <div role="status">
                {schedule.running
                  ? "正在检查" + channel + "…"
                  : schedule.waiting || (
                      <>
                        {recent && (
                          <p>
                            上次{recent.automatic ? "定期" : "手动"}检查 ·{" "}
                            {new Date(recent.at).toLocaleString(locale)}
                            {recent.version &&
                              " · " +
                                (recent.newer ? "发现新版本" : "公开版本") +
                                " v" +
                                recent.version}
                          </p>
                        )}
                        {recent?.issue &&
                          recent.issue !== error &&
                          recent.issue !== info?.blocked && (
                            <p className="warn">{recent.issue}</p>
                          )}
                        {schedule.next && (
                          <small>
                            下次检查 ·{" "}
                            {new Date(schedule.next).toLocaleString(locale)}
                            。下载或核验前请手动检查获取最新信息。
                          </small>
                        )}
                      </>
                    )}
              </div>
            )}
            {error && (
              <div role="alert" className="warn">
                {error}
              </div>
            )}
            {info && (
              <>
                <h3>
                  {info.newer
                    ? info.blocked
                      ? "发现新版本"
                      : "可更新至"
                    : "最新公开" + channel}{" "}
                  v{info.version}
                </h3>
                {!info.newer && <p>没有更高的公开{channel}</p>}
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
                              disabled={busy || !!queued}
                              onClick={() => act("download")}
                            >
                              浏览器下载
                            </button>
                          )}
                          <button
                            className="btn"
                            disabled={busy || !!queued}
                            onClick={() => act("verify")}
                          >
                            校验已下载的文件
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="warn">
                        {info.blocked ??
                          "未提供校验摘要，无法核实完整性。请等待可验证的发布。"}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="warn">
                    {info.blocked ?? "该版本没有匹配当前系统和架构的安装包。"}
                  </p>
                )}
                {result && (
                  <div
                    role="status"
                    className={
                      consistent && clear ? "portable-success" : "warn"
                    }
                  >
                    <span>
                      {result.complete
                        ? "文件大小和 SHA-256 一致"
                        : "文件不匹配"}{" "}
                      · 平台签名{result.signature} · 发布者{result.publisher}。
                      {result.reason && result.reason + "。"}
                      {!consistent
                        ? "请勿安装，保留当前版本。"
                        : !clear
                          ? "还有未处理的任务、草稿或本机检查项，请先核对。"
                          : "请独立确认发布来源、备份和兼容说明，再手动安装。"}
                    </span>
                  </div>
                )}
              </>
            )}
            <div className="between">
              <h3>升级前检查</h3>
              <button
                className="btn"
                disabled={busy || !!queued}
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
                      new Date(live.backup).toLocaleString(
                        displayLocale(settings?.language, navigator.language),
                      )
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
