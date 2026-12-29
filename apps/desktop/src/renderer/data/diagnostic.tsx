import { useEffect, useState } from "react";
import {
  diagnosis,
  symptom,
  type Snapshot,
  type Replies,
} from "@orbit/protocol";
import { Sheet } from "../shared/components";
import { reason } from "../connections/auth";
const { call } = window.hub;
/** 本机排查行与实际导出文本分开。仅点复测入口时才跳转，不自动刷新身份。 */
export function Diagnostic({
  close,
  state,
  go,
  log,
}: {
  close: () => void;
  state: Snapshot;
  go: (id: string) => void;
  log: (id: string) => void;
}) {
  const [preview, set] = useState<Replies["diagnosticPreview"]>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [revision, refresh] = useState(0),
    [saved, done] = useState(false);
  useEffect(() => {
    let live = true;
    set(undefined);
    fail("");
    done(false);
    void call({ op: "diagnosticPreview" }).then(
      (x) => {
        if (live) set(x);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [revision]);
  /** 主进程仅按已预览的票据保存。 */
  async function save() {
    if (busy || !preview) return;
    wait(true);
    fail("");
    try {
      done(await call({ op: "diagnosticExport", ticket: preview.ticket }));
    } catch (e) {
      fail(reason(e));
    } finally {
      wait(false);
    }
  }
  const issues = state.tasks.flatMap((t) => {
    const conn = state.conns.find((c) => t.conn === c.id);
    const issue = conn?.active ? symptom(t.error) : "连接未绑定";
    return !t.arch && issue ? [{ t, issue }] : [];
  });
  return (
    <Sheet
      center
      wide
      title="本机诊断与导出"
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          <button
            className="btn"
            disabled={busy}
            onClick={() => refresh(revision + 1)}
          >
            刷新预览
          </button>
          <span className="flex" />
          {saved && <span className="positive">已导出</span>}
          <button
            className="btn primary"
            disabled={!preview || busy || saved}
            onClick={save}
          >
            导出脱敏诊断
          </button>
        </>
      }
    >
      <div className="portable">
        <h3>将导出的完整内容</h3>
        <p className="note">
          仅检查本机数据库和已有状态，不访问远端。以下预览有效 10
          分钟，请核对后再保存。
        </p>
        {preview && <pre>{preview.report}</pre>}
        {error && <div className="warn">{error}</div>}
        <h3>本机排查 · 不随报告导出</h3>
        {!issues.length && (
          <p>当前任务未记录异常。实际连通性请在认证管理中测试。</p>
        )}
        {issues.map(({ t, issue }) => (
          <div key={t.id} className="dev-row">
            <span>
              <b>{t.name}</b> · {issue}
              <small>{diagnosis[issue]}</small>
            </span>
            {t.errorRun && (
              <button className="btn" onClick={() => log(t.errorRun!)}>
                查看执行
              </button>
            )}
            <button className="btn" onClick={() => go(t.conn)}>
              去认证管理
            </button>
          </div>
        ))}
        <p className="note">
          可在设置中单独测试通知。结果未知的构建请先登录 Jenkins
          核对队列和历史记录。
        </p>
      </div>
    </Sheet>
  );
}
