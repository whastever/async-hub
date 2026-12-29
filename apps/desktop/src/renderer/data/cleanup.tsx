import { useState, useEffect } from "react";
import {
  assetSize,
  cleanupKinds,
  cleanupNames,
  type CleanupKind,
  type CleanupPreview,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { reason } from "../connections/auth";
const { call } = window.hub;
const policy: Record<CleanupKind, string> = {
  checks:
    "保留最近一次、未完成、通知待核对、重试来源与仍有关联变化的记录。可先处理已读变化。",
  updates:
    "未读变化以及有跟进、工作区、简报或规则引用的记录保留。不会重置任务基准。",
  ci: "保留未确认、失败、不稳定和跟踪中构建，以及工作区、预设、跟进和编排引用。其他可清理记录的提交参数副本会一并移除。",
  trials:
    "只处理已结束或已取消的独立试跑。保留正式运行、签收、进行中和被后续证据引用的试跑。",
  attachments:
    "按消息轮次清理。仅处理已归档、非置顶、无引用、有问题文字的旧消息附件，正文保留。会影响以后的会话上下文。",
  archive:
    "仅清理从换机包恢复的只读资料，含旧报告、证据、跟进、消息和附件。以资料原时间计算，缺少时间的资料保留。",
};
/** 展示保留期外的实际候选和保护原因。变更类别、天数或取消时立即撤销上次票据。 */
export function Cleanup({ close }: { close: () => void }) {
  const [kind, choose] = useState<CleanupKind>("checks"),
    [days, edit] = useState("90"),
    [preview, show] = useState<CleanupPreview>();
  const [busy, wait] = useState(false),
    [agreed, agree] = useState(false),
    [error, fail] = useState(""),
    [result, note] = useState("");
  useEffect(
    () => () => {
      if (preview)
        void call({ op: "cleanupCancel", ticket: preview.ticket }).catch(
          () => {},
        );
    },
    [preview],
  );
  /** 任何筛选变化都要重新确认范围。 */
  function reset() {
    show(undefined);
    agree(false);
    note("");
    fail("");
  }
  /** 预览只统计。实际清理只提交票据，不能从页面指定数据库行。 */
  async function run(apply: boolean) {
    if (busy) return;
    wait(true);
    fail("");
    note("");
    try {
      if (apply && preview && agreed) {
        const info = await call({ op: "cleanupApply", ticket: preview.ticket });
        reset();
        note(
          "已清理 " +
            info.count +
            " 条。" +
            (info.protectedAt
              ? "保护副本时间 " +
                new Date(info.protectedAt).toLocaleString("zh-CN")
              : ""),
        );
      } else {
        agree(false);
        show(await call({ op: "cleanupInspect", kind, days: Number(days) }));
      }
    } catch (e) {
      reset();
      fail(reason(e));
    } finally {
      wait(false);
    }
  }
  const valid =
    Number.isInteger(Number(days)) &&
    Number(days) >= 1 &&
    Number(days) <= 36500;
  return (
    <Sheet
      center
      wide
      title="按类别清理历史"
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          <button className="btn" onClick={close} disabled={busy}>
            取消
          </button>
          <span className="flex" />
          <button
            className="btn"
            disabled={busy || !valid}
            onClick={() => void run(false)}
          >
            预览影响
          </button>
          <button
            className="btn danger"
            disabled={busy || !agreed || !preview?.count}
            onClick={() => void run(true)}
          >
            确认清理
          </button>
        </>
      }
    >
      <div className="portable">
        <div className="portable-pair">
          <label>
            资料类别
            <NativeSelect
              value={kind}
              disabled={busy}
              onChange={(e) => {
                reset();
                choose(e.target.value as CleanupKind);
              }}
            >
              {cleanupKinds.map((k) => (
                <option key={k} value={k}>
                  {cleanupNames[k]}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label>
            保留最近多少天
            <input
              type="number"
              min={1}
              max={36500}
              step={1}
              value={days}
              disabled={busy}
              onChange={(e) => {
                reset();
                edit(e.target.value);
              }}
            />
          </label>
        </div>
        <p>{policy[kind]}</p>
        <p className="note">
          按每 24
          小时一天计算。清理前在数据库旁保存保护副本，需留出空间。下方体积估算只计业务数据，磁盘文件可能不会立即缩小。
        </p>
        {!valid && <p className="warn">请输入 1 至 36500 之间的整数</p>}
        {error && (
          <div className="warn" role="alert">
            {error}
          </div>
        )}
        {result && (
          <div className="portable-success" role="status">
            {result}
          </div>
        )}
        {preview && (
          <>
            <h3>
              可清理 {preview.count} 条 · 约 {assetSize(preview.bytes)}
            </h3>
            <small>
              仅统计 {new Date(preview.cutoff).toLocaleString("zh-CN")}{" "}
              之前的资料，预览有效 10 分钟。
            </small>
            {preview.from && preview.to && (
              <p>
                候选范围　{new Date(preview.from).toLocaleString("zh-CN")} 至{" "}
                {new Date(preview.to).toLocaleString("zh-CN")}
              </p>
            )}
            {!!preview.kept.length && (
              <div>
                <b>受保护的旧资料</b>
                {preview.kept.map((x) => (
                  <div className="dev-row" key={x.reason}>
                    <span>{x.reason}</span>
                    {x.count} 条
                  </div>
                ))}
              </div>
            )}
            {preview.count > 0 && (
              <>
                <details className="portable-log">
                  <summary>候选示例 · 最多展示 30 条</summary>
                  {preview.sample.map((item, i) => (
                    <div className="dev-row" key={i}>
                      <span>{item.name}</span>
                      <small>
                        {new Date(item.time).toLocaleDateString("zh-CN")}
                      </small>
                    </div>
                  ))}
                </details>
                <label className="portable-ack">
                  <input
                    type="checkbox"
                    checked={agreed}
                    onChange={(e) => agree(e.target.checked)}
                  />
                  我已核对范围，同意清理以上全部 {preview.count}{" "}
                  条候选。应用内不能直接撤销；源文件夹绑定和磁盘原件不受影响。
                </label>
              </>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
