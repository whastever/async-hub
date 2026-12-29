import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { RecoveryView } from "@orbit/protocol";
import { Sheet } from "../../shared/components";
import "../../development/development-diff.css";

/** 入口不依赖当前项目、会话或登录；最后一项完成后仍保留结果，直到用户关窗。 */
export function RecoveryInbox({
  count,
  reminders = 0,
  inline = false,
  afterClose,
}: {
  count: number;
  reminders?: number;
  inline?: boolean;
  afterClose?: () => void;
}) {
  const [opened, setOpened] = useState(false);
  if (!count && !reminders && !opened) return null;
  return (
    <>
      <div
        className={
          inline ? "chat-project-diff-actions" : "chat-recovery-notice"
        }
      >
        <button type="button" className="link" onClick={() => setOpened(true)}>
          {count > 0 && "待恢复回写" + (inline ? "" : " · " + count)}
          {reminders > 0 &&
            (count > 0 ? " / " : "") + "待人工核对 · " + reminders}
        </button>
        {!inline && <span>请先核对中断批次或保留的临时文件。</span>}
      </div>
      {opened &&
        createPortal(
          <RecoveryPanel
            close={() => {
              setOpened(false);
              afterClose?.();
            }}
          />,
          document.body,
        )}
    </>
  );
}

/** 本地恢复只提交批次与操作，系统确认清单及票据由受信进程生成。 */
function RecoveryPanel({ close }: { close: () => void }) {
  const [rows, setRows] = useState<RecoveryView[]>(),
    [message, report] = useState(""),
    [busy, setBusy] = useState(""),
    [reload, refresh] = useState(0);
  useEffect(() => {
    let current = true;
    void window.hub
      .call({ op: "chatRecoveryList" })
      .then((data) => {
        if (current) setRows(data);
      })
      .catch((e) => {
        if (current) {
          setRows([]);
          report(e.message);
        }
      });
    return () => {
      current = false;
    };
  }, [reload]);
  /** 结果无论成功或拒绝都重新读取，不能复用上一次预检。 */
  async function submit(row: RecoveryView) {
    if (busy) return;
    setBusy(row.batch);
    report("");
    try {
      const result = await window.hub.call({
        op: "chatRecoverWrite",
        batch: row.batch,
        action:
          row.status === "保留临时文件"
            ? "archive"
            : row.status === "待清理"
              ? "cleanup"
              : "restore",
      });
      report(result.message);
    } catch (e) {
      report((e as Error).message);
    } finally {
      setBusy("");
      setRows(undefined);
      refresh((n) => n + 1);
    }
  }
  /** 在下一个文件边界停止，保留已落盘证据。 */
  async function stop() {
    try {
      await window.hub.call({ op: "chatRecoveryStop", batch: busy });
      report("已请求停止，等待核对当前文件。");
    } catch (e) {
      report((e as Error).message);
    }
  }
  return (
    <Sheet
      title="待恢复回写"
      center
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="chat-project-diff">
        <div className="chat-project-diff-head">
          <p>
            本机恢复无需登录
            Codex。如要继续写入，请在原对话授权副本开发并打开「查看差异」。
          </p>
          <button
            className="btn"
            disabled={!!busy || !rows}
            onClick={() => {
              setRows(undefined);
              report("");
              refresh((n) => n + 1);
            }}
          >
            重新核对
          </button>
        </div>
        {message && <p role="status">{message}</p>}
        {!rows ? (
          <p>正在核对批次…</p>
        ) : !rows.length && !message ? (
          <p>没有待处理的回写。</p>
        ) : null}
        {rows?.map((row, i) => (
          <section className="chat-project-recovery" key={row.batch + "-" + i}>
            <strong>
              {row.status} · {row.count} 项{" "}
              {row.revision !== undefined && " · v" + row.revision}
            </strong>
            <p>
              <bdi>{row.root ?? "无法定位原目录"}</bdi>
            </p>
            {row.note && <p>{row.note}</p>}
            {row.items && (
              <ul>
                {row.items.map((item) => (
                  <li key={item.path}>
                    {item.state} · <bdi>{item.path}</bdi>
                  </li>
                ))}
              </ul>
            )}
            {row.status === "保留临时文件" && (
              <div className="chat-project-diff-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={!!busy}
                  onClick={() => void submit(row)}
                >
                  已人工核对
                </button>
                <span>仅归档提醒，不删除文件。</span>
              </div>
            )}
            {(row.status === "待恢复" || row.status === "待清理") && (
              <div className="chat-project-diff-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={!!busy}
                  onClick={() => void submit(row)}
                >
                  {row.status === "待清理" ? "完成清理" : "本机恢复"}
                </button>
                {busy === row.batch && (
                  <>
                    <span>等待确认或正在处理…</span>
                    <button
                      type="button"
                      className="link"
                      onClick={() => void stop()}
                    >
                      停止处理
                    </button>
                  </>
                )}
              </div>
            )}
          </section>
        ))}
      </div>
    </Sheet>
  );
}
