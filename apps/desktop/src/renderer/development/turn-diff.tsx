import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type {
  ChatReadAccess,
  ChatTurn,
  TurnChangeSummary,
  TurnDifference,
  ChatRequest,
} from "@orbit/protocol";
import { Sheet } from "../shared/components";
import {SourceLauncher} from "./source-browser";
import { Compare } from "./development-diff";

type Target = Omit<
  Extract<ChatRequest, { op: "chatTurnDiff" }>,
  "op" | "detail"
>;
type List = Extract<TurnDifference, { kind: "list" }>;

/** 只显示原轮次的真实计数。前端先隐藏不匹配的入口，引擎再校验账号和物理目录。 */
export function TurnDiff({
  turn,
  counts,
  access,
}: {
  turn: ChatTurn;
  counts: TurnChangeSummary;
  access?: ChatReadAccess;
}) {
  const [open, show] = useState(false);
  const { confirmed, observed, incomplete, limited, interrupted } = counts;
  const total = confirmed + observed + incomplete;
  const original = turn.snapshot;
  const matches =
    access?.id &&
    original &&
    access.folderId === original.folderId &&
    access.worktree === original.worktree &&
    (original.direct ? !!access.direct : !!access.development);
  return (
    <div className="chat-changes">
      <details className="chat-decisions">
        <summary>
          {interrupted
            ? "变更采集中断 · 请核对实际文件"
            : "本轮改动 " +
              confirmed +
              " · 期间观察到 " +
              observed +
              " · 不完整 " +
              incomplete +
              (limited ? " · 范围受限" : "")}
        </summary>
        <div>
          {original?.direct ? "工作区" : "开发副本"} ·
          本轮改动已核对文件事件和前后内容。期间观察到的变化可能来自命令或你的编辑。
        </div>
        {limited && (
          <div>
            部分路径、文件大小或采集数量超出可核对范围，未计入的文件仍可能发生变化。
          </div>
        )}
        {!!total && !matches && (
          <div>请重新授权原项目的同一目录、工作树及账号后查看。</div>
        )}
      </details>
      {!!total && matches && (
        <button className="link" onClick={() => show(true)}>
          查看 {total} 个文件
        </button>
      )}
      {open &&
        matches &&
        access?.id &&
        createPortal(
          <Review
            key={access.version+":"+turn.id}
            target={{
              id: access.id,
              projectId: access.projectId,
              version: access.version,
              turn: turn.id,
            }}
            turn={turn}
            close={() => show(false)}
          />,
          document.body,
        )}
    </div>
  );
}

/** 切换轮次、重开授权或撤权都会卸载，旧响应不能重新填充清单。 */
function Review({
  target,
  turn,
  close,
}: {
  target: Target;
  turn: ChatTurn;
  close: () => void;
}) {
  const [list, set] = useState<List>();
  const [error, fail] = useState("");
  const [index, pick] = useState(0);
  const [busy, wait] = useState(false);
  const { id, projectId, turn: turnId, version } = target;
  useEffect(() => {
    let active = true;
    void window.hub
      .call({ op: "chatTurnDiff", id, projectId, turn: turnId, version })
      .then((data) => {
        if (active && data.kind === "list") set(data);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [id, projectId, turnId, version]);
  return (
    <Sheet
      title="本轮文件差异"
      wide
      center
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="chat-project-diff">
        {error ? (
          <p role="alert">{error}</p>
        ) : !list ? (
          <p role="status">正在核对授权和轮次…</p>
        ) : (
          <>
            <div className="chat-project-diff-head">
              <div>
                <strong>
                  {turn.snapshot?.name} · {new Date(turn.time).toLocaleString()}{" "}
                  · {list.files.length} 个文件
                </strong>
                <p>
                  {list.copy
                    ? turn.status === "已完成"
                      ? "副本 v" +
                        turn.snapshot?.development?.revision +
                        " · 回写状态请在开发差异中核对"
                      : "临时副本 · 本轮未保存"
                    : turn.snapshot?.worktree
                      ? "独立工作树"
                      : "直接开发"}{" "}
                  · {list.kept ? "保留本地快照" : "仅在原授权期间临时缓存"} ·
                  仅比较轮次当时的内容
                </p>
              </div>
            </div>
            <div className="chat-project-diff-columns">
              <nav aria-label="本轮文件">
                {list.files.map((f, i) => (
                  <button
                    key={i}
                    disabled={busy}
                    aria-current={index === i}
                    onClick={() => pick(i)}
                  >
                    <bdi>
                      {f.path}
                      {f.to && " → " + f.to}
                    </bdi>
                    <small data-state={f.issue ? "待核实" : undefined}>
                      {f.evidence} · {f.kind}
                    </small>
                  </button>
                ))}
              </nav>
              {list.files[index] && (
                <Detail
                  key={index}
                  target={target}
                  list={list}
                  index={index}
                  busy={busy}
                  wait={wait}
                />
              )}
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}

/** 单文件按需读取，防止后点的路径显示前一文件的代码。复用副本差异的行号、分页与主题。 */
function Detail({
  target,
  list,
  index,
  busy,
  wait,
}: {
  busy: boolean;
  wait: (busy: boolean) => void;
  target: Target;
  list: List;
  index: number;
}) {
  const file = list.files[index];
  const [result, report] = useState("");
  const [refresh, update] = useState(0);
  const { id, projectId, turn, version } = target;
  const [pair, choose] = useState<"turn" | "existing" | "staged">("turn");
  const [data, show] = useState<Extract<TurnDifference, { kind: "detail" }>>();
  const [error, fail] = useState("");
  useEffect(() => {
    if (file.evidence === "不完整") return;
    let active = true;
    void window.hub
      .call({
        op: "chatTurnDiff",
        id,
        projectId,
        turn,
        version,
        detail: { pair, index, attempt: list.attempt },
      })
      .then((d) => {
        if (active && d.kind === "detail") show(d);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [
    id,
    projectId,
    turn,
    version,
    index,
    pair,
    list.attempt,
    file.evidence,
    refresh,
  ]);
  /** 每次原生确认后重新读取可用方向，取消或失败均不在本地乐观翻转。 */
  async function apply() {
    if (!data?.restore || busy || pair !== "turn") return;
    wait(true);
    report("");
    try {
      const response = await window.hub.call({
        op: "chatTurnApply",
        ...target,
        attempt: list.attempt,
        index,
        direction: data.restore,
      });
      report(response.message);
    } catch (e) {
      report((e as Error).message);
    } finally {
      wait(false);
      show(undefined);
      update((n) => n + 1);
    }
  }
  return (
    <section aria-label="本轮文件内容">
      <strong>
        <bdi>
          {file.path}
          {file.to && " → " + file.to}
        </bdi>
      </strong>
      <small>
        {file.source} · {file.evidence}{" "}
        {file.staged && " · 轮前已暂存 " + file.staged}
        {file.working &&
          (file.working === "?"
            ? " · 轮前未跟踪"
            : " · 轮前工作区已有修改 " + file.working)}
        {file.indexChanged && " · 轮内索引有变化"}
      </small>
      {!list.copy&&file.kind!=="删除"&&<SourceLauncher file={file.to??file.path} version={target.version}/>}
      {file.issue && <p className="chat-project-diff-warning">{file.issue}</p>}
      {file.evidence !== "不完整" && (
        <>
          <div className="chat-project-diff-tabs">
            {(["turn", "staged", "existing"] as const).map(
              (k) =>
                (k === "turn" || list.git) && (
                  <button
                    key={k}
                    disabled={busy}
                    aria-pressed={pair === k}
                    onClick={() => {
                      if (k !== pair) {
                        show(undefined);
                        fail("");
                        choose(k);
                      }
                    }}
                  >
                    {k === "turn"
                      ? "轮前 → 轮后"
                      : k === "staged"
                        ? "HEAD → 轮前暂存"
                        : "轮前暂存 → 工作区"}
                  </button>
                ),
            )}
          </div>
          {pair === "turn" && data?.restore && (
            <div className="chat-project-diff-actions">
              <button
                className="btn"
                onClick={() => void apply()}
                disabled={busy}
              >
                {data.restore === "undo"
                  ? "撤销此文件的本轮修改"
                  : "重做此文件的本轮修改"}
              </button>
              <small>
                {busy ? "正在等待确认或核对结果…" : "仅此文件 · 需系统确认"}
              </small>
            </div>
          )}
          {data?.blocked && (
            <p className="chat-project-diff-warning">{data.blocked}</p>
          )}
          {result && <p role="status">{result}</p>}
          {error ? (
            <p role="alert">{error}</p>
          ) : data ? (
            <Compare key={pair} before={data.before} after={data.after} />
          ) : (
            <p role="status">正在读取文件…</p>
          )}
        </>
      )}
    </section>
  );
}
