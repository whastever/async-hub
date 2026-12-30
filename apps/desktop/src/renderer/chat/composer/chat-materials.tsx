import { useEffect, useState } from "react";
import {
  assetSize,
  attachmentLimit,
  httpAttachmentCount,
  snapshotBytes,
  type ChatFile,
  type ChatMaterials,
  type ChatRequest,
  type MaterialRow,
} from "@orbit/protocol";
import { MentionPreview } from "./chat-mentions";
import { Sheet } from "../../shared/components";
import { PageLoading } from "../../shared/loading";
import "./chat-materials.css";

type Query = Extract<ChatRequest, { op: "chatMaterials" }>;
type Props = {
  query: Query;
  close: () => void;
  send: (stamp: string) => void;
  change: (files: ChatFile[]) => void;
  needsGrant?: boolean;
  blocked?: string;
};

/** 对话与需求预览共用同一组状态、版本和范围标签。摘要只渲染为本机纯文本。 */
export function MaterialRows({
  rows,
  action,
}: {
  rows: MaterialRow[];
  action?: (i: number) => React.ReactNode;
}) {
  return (
    <div className="material-rows">
      {rows.map((row, i) => (
        <article key={i} data-state={row.state}>
          <div>
            <strong>{row.title}</strong>
            <b>{row.state}</b>
          </div>
          <small>
            {row.scope} · {row.version} ·{" "}
            {row.bytes === undefined ? "大小未知" : assetSize(row.bytes)}
            {row.validUntil !== undefined &&
              (row.validUntil
                ? " · 有效至 " + new Date(row.validUntil).toLocaleString()
                : " · 长期")}
          </small>
          <p>{row.reason}</p>
          {row.file !== undefined && action?.(row.file)}
          {row.excerpt && (
            <details>
              <summary>查看摘录</summary>
              <p>{row.excerpt}</p>
            </details>
          )}
        </article>
      ))}
    </div>
  );
}

/** 只读核对不授权也不创建会话。确认时仅送回一次性标识，由引擎按真实输入重新核验。 */
export function MaterialSheet({
  query,
  close,
  send,
  needsGrant,
  change,
  blocked,
}: Props) {
  const [data, show] = useState<ChatMaterials>();
  const [error, fail] = useState("");
  const [revision, refresh] = useState(0);
  const [editing, edit] = useState<number>();
  useEffect(() => {
    let live = true;
    show(undefined);
    fail("");
    void window.hub.call(query).then(
      (result) => {
        if (live) show(result);
      },
      (e) => {
        if (live) fail(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [query, revision]);
  const stop =
    blocked ||
    (needsGrant
      ? "主目录尚未授权。请返回，在工作方式中确认目录或切换为普通对话，再核对实际权限段。"
      : "");
  const sending = data?.rows.filter((r) => r.state === "新增发送") ?? [];
  const omitted = data?.rows.filter((r) => r.state === "不发送") ?? [];
  const conditional =
    data?.rows.filter((r) => r.state !== "新增发送" && r.state !== "不发送") ??
    [];
  const files = query.input.files;
  const budget = data?.budget;
  const total = budget && (budget.prior ?? 0) + budget.textTokens;
  if (editing !== undefined && files[editing] && !blocked)
    return (
      <MentionPreview
        file={files[editing]}
        close={() => edit(undefined)}
        choose={(item) => {
          if (item.data !== files[editing].data)
            change(files.map((f, i) => (i === editing ? item : f)));
          edit(undefined);
        }}
      />
    );
  /** 所有调整均作用于当前草稿，改动后由引擎生成新的核对标识。 */
  function actions(i: number) {
    const f = files[i];
    if (!f || !!blocked || (f.slot && !f.chip)) return null;
    return (
      <div className="material-actions">
        {f.type === "text" && (
          <button className="link" onClick={() => edit(i)}>
            缩减选区
          </button>
        )}
        <button
          className="link"
          onClick={() => change(files.filter((_, index) => i !== index))}
        >
          从草稿移除
        </button>
      </div>
    );
  }
  return (
    <Sheet
      title="本轮发送材料"
      close={close}
      foot={
        <>
          <button className="link" onClick={() => refresh((v) => v + 1)}>
            重新核对
          </button>
          <span className="flex" />
          <button className="btn" onClick={close}>
            返回编辑
          </button>
          <button
            className="btn primary"
            disabled={!data?.stamp || !!stop}
            onClick={() => data?.stamp && send(data.stamp)}
          >
            核对后发送
          </button>
        </>
      }
    >
      {stop && <p role="alert">{stop}</p>}
      {error ? (
        <p role="alert" className="danger">
          {error}
        </p>
      ) : !data ? (
        <PageLoading variant="section" label="核对本轮资料" />
      ) : (
        <div className="material-report">
          <small>
            本轮接收方 · {data.project ?? "独立对话"} · {data.mode}
          </small>
          <h3>{data.recipient}</h3>
          <p>
            以下条目共用此接收方。体积按文字或附件编码估算，未计封装和服务端隐藏内容。摘录仅供核对。
          </p>
          {budget && (
            <div className="material-budget">
              <strong>本轮材料预算</strong>
              <div>
                {budget.encoded === undefined
                  ? budget.count +
                    " 项 · 本机副本 " +
                    assetSize(budget.snapshot) +
                    " / " +
                    assetSize(snapshotBytes)
                  : budget.count +
                    " / " +
                    httpAttachmentCount +
                    " 项 · 编码 " +
                    budget.encoded.toLocaleString() +
                    " / " +
                    attachmentLimit.toLocaleString() +
                    " 单元"}
              </div>
              <div>
                新增文字约 {budget.textTokens.toLocaleString()} tokens
                {budget.prior !== undefined
                  ? " · 上次上下文 " + budget.prior.toLocaleString()
                  : ""}
                {budget.window
                  ? " · 上次窗口 " + budget.window.toLocaleString()
                  : " · 模型窗口未知"}
              </div>
              <small>
                仅按可见文本估算，图片、工具与服务端实际计量可能不同。
              </small>
              {budget.window && total && total > budget.window ? (
                <p role="alert">
                  预计超过上次窗口。可缩减引用、移除附件或返回编辑摘要，继续将保留当前选择。
                </p>
              ) : null}
            </div>
          )}
          {data.issues.map((issue, i) => (
            <p key={i} role="alert" className="danger">
              {issue}
            </p>
          ))}
          <h4>
            本次新增 · {sending.length} 项 · 约{" "}
            {assetSize(sending.reduce((n, row) => n + (row.bytes ?? 0), 0))}
          </h4>
          <MaterialRows rows={sending} action={actions} />
          {!!conditional.length && (
            <>
              <h4>依赖本轮运行时 · {conditional.length} 项</h4>
              <MaterialRows rows={conditional} action={actions} />
            </>
          )}
          {!!omitted.length && (
            <>
              <h4>未加入 · {omitted.length} 项</h4>
              <MaterialRows rows={omitted} action={actions} />
            </>
          )}
        </div>
      )}
    </Sheet>
  );
}
