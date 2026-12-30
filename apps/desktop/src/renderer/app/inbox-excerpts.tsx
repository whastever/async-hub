import { useEffect, useState } from "react";
import { Sheet, NativeSelect } from "../shared/components";
import { openDemands } from "../demand/demands";
import {
  dwsState,
  type DemandChange,
  type DemandDocument,
  type DemandPreview,
  type DemandReplies,
  type DwsAuth,
  type DwsMessage,
  type Snapshot,
} from "@orbit/protocol";
import "./inbox-excerpts.css";

type Preview = { req: DemandChange; data: DemandPreview };
type Props = {
  selected: string[];
  state: Snapshot;
  existing: boolean;
  close: (saved?: boolean) => void;
};

/** 临时预览只在对话框内选摘。新建和追加沿用需求的同一预览、修订和确认票据。 */
export function InboxExcerpts({ selected, state, existing, close }: Props) {
  const [title, name] = useState("");
  const [index, list] = useState<DemandReplies["demandIndex"]>();
  const [canvas, pick] = useState("");
  const [doc, load] = useState<DemandDocument>();
  const [target, node] = useState("");
  const [parts, choose] = useState<Record<string, string>>({});
  const [review, show] = useState<Preview>();
  const [error, fail] = useState("");
  const [busy, block] = useState(false);
  const items = selected
    .map((id) => state.dwsMessages.find((m) => m.id === id))
    .filter((m): m is DwsMessage => !!m);
  const missing = items.length !== selected.length;
  const dws = items.map((m) => ({
    id: m.id,
    text: (parts[m.id] ?? m.preview).trim(),
  }));
  const valid = dws.every(
    (x, i) => x.text && items[i].preview.includes(x.text),
  );
  useEffect(() => {
    if (!existing) return;
    let active = true;
    void window.hub.call({ op: "demandIndex" }).then(
      (i) => {
        if (active) list(i);
      },
      (e) => {
        if (active) fail(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [existing]);
  useEffect(() => {
    if (!canvas) return;
    let active = true;
    void window.hub.call({ op: "demandDocument", canvas }).then(
      (d) => {
        if (active) {
          load(d);
          node(d.id);
        }
      },
      (e) => {
        if (active) fail(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [canvas]);
  /** 选区以输入框的 UTF-16 偏移截取原文，提交前由引擎再次匹配。 */
  function select(id: string) {
    const input = document.getElementById(
      "excerpt-" + id,
    ) as HTMLTextAreaElement | null;
    if (!input || input.selectionStart === input.selectionEnd) {
      fail("先在消息预览中选中一段连续文字");
      return;
    }
    fail("");
    choose({
      ...parts,
      [id]: input.value.slice(input.selectionStart, input.selectionEnd),
    });
  }
  /** 取消或修改不落库。引擎确认的同一回执可重试，成功后打开实际保存的批注。 */
  async function submit() {
    if (missing || busy || !valid) return;
    block(true);
    fail("");
    try {
      if (review) {
        const result = await window.hub.call({
          ...review.req,
          op: "demandDecide",
          ticket: review.data.ticket,
          accept: true,
        });
        if (result.status !== "已采纳") throw Error("需求未保存，请重新核对");
        close(true);
        openDemands({
          canvas: result.canvas,
          note: {
            node: existing ? target : result.canvas,
            annotation: review.req.requestId,
          },
        });
      } else {
        if (existing && (!doc || doc.id !== canvas || !target)) return;
        const req: DemandChange = {
          op: "demandPreview",
          canvas: existing ? canvas : crypto.randomUUID(),
          requestId: crypto.randomUUID(),
          revision: doc?.revision ?? 0,
          action: existing
            ? {
                kind: "批注",
                category: "补充",
                node: target,
                at: doc!.revision,
                text: dws.map((x) => x.text).join("\n\n"),
                dws,
              }
            : { kind: "新建", goal: title.trim(), scope: "", dws },
        };
        const data = await window.hub.call(req);
        if (
          data.excerpts?.length !== dws.length ||
          data.excerpts.some((r, i) => r.text !== dws[i].text)
        )
          throw Error("摘录发生变化，请重新选择");
        show({ req, data });
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      block(false);
    }
  }
  return (
    <Sheet
      center
      wide
      title={existing ? "补充到已有节点" : "建立需求草稿"}
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          <button className="btn" disabled={busy} onClick={() => close()}>
            取消
          </button>
          <span className="flex" />
          {review && (
            <button
              className="link"
              disabled={busy}
              onClick={() => {
                show(undefined);
                fail("");
              }}
            >
              返回选择
            </button>
          )}
          <button
            className="btn primary"
            disabled={
              busy ||
              missing ||
              !valid ||
              !!review?.data.previewOnly ||
              (existing ? !target : !title.trim())
            }
            onClick={() => void submit()}
          >
            {review ? "确认保存摘录" : "核对摘录"}
          </button>
        </>
      }
    >
      <fieldset disabled={busy} className="inbox-excerpts">
        {missing ? (
          <p role="alert">有消息已不在收件箱中，请返回重新选择。</p>
        ) : review ? (
          <>
            <strong>
              {existing
                ? "补充到 " +
                  doc?.nodes.find((n) => n.id === target)?.name +
                  " · r" +
                  doc?.revision
                : "新建本机需求 · " + title.trim()}
            </strong>
            <p>
              以下摘录将长期保存在需求批注与修订中。组织、账号、会话和发送人仅供本次核对。摘录不会自动进入模型上下文。
            </p>
            {review.data.excerpts?.map(({ label, text }, i) => (
              <article key={i}>
                <small>{label}</small>
                <p>{text}</p>
              </article>
            ))}
            {review.data.previewOnly && (
              <strong role="alert">{review.data.previewOnly}</strong>
            )}
          </>
        ) : (
          <>
            {existing ? (
              <>
                <label>
                  目标需求
                  <NativeSelect
                    aria-label="目标需求"
                    value={canvas}
                    onChange={(e) => {
                      pick(e.target.value);
                      load(undefined);
                      node("");
                      fail("");
                    }}
                  >
                    <option value="">
                      {!index
                        ? "正在读取需求"
                        : index.length
                          ? "选择已有需求"
                          : "暂无需求，请先建立草稿"}
                    </option>
                    {index?.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.goal} · {b.id.slice(0, 8)}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
                {doc && (
                  <label>
                    目标节点 · r{doc.revision}
                    <NativeSelect
                      aria-label="目标节点"
                      value={target}
                      onChange={(e) => node(e.target.value)}
                    >
                      {doc.nodes.map((n, i) => (
                        <option key={n.id} value={n.id}>
                          {i + 1} · {n.name}
                        </option>
                      ))}
                    </NativeSelect>
                  </label>
                )}
              </>
            ) : (
              <label>
                需求标题
                <input
                  maxLength={180}
                  value={title}
                  placeholder="填写目标，消息只作为本机批注"
                  onChange={(e) => name(e.target.value)}
                />
              </label>
            )}
            <p>
              共 {items.length}{" "}
              条。默认保留可见预览，可选中一段原文后点「仅保留选区」。确认保存前不会建立需求、调用模型或回复消息。
            </p>
            {items.map((m, i) => {
              const a = state.dwsAuths.find((x) => x.id === m.authId);
              return (
                <article key={m.id}>
                  <small>
                    {a?.org} · {a?.name} · {a?.user} · {m.conversationLabel} ·{" "}
                    {m.sender} · {new Date(m.time).toLocaleString()}
                  </small>
                  <textarea
                    id={"excerpt-" + m.id}
                    aria-label={"消息预览 " + (i + 1)}
                    readOnly
                    rows={2}
                    value={m.preview}
                  />
                  <div>
                    <small>
                      {m.truncated
                        ? "截断预览 · 仅保存可见选区"
                        : "仅限本机预览"}
                    </small>
                    <button className="link" onClick={() => select(m.id)}>
                      仅保留选区
                    </button>
                    {parts[m.id] !== undefined && (
                      <button
                        className="link"
                        onClick={() => choose({ ...parts, [m.id]: m.preview })}
                      >
                        恢复预览
                      </button>
                    )}
                  </div>
                  {parts[m.id] !== undefined && <p>将保存「{dws[i].text}」</p>}
                </article>
              );
            })}
          </>
        )}
        {error && (
          <p className="danger" role="alert">
            {error}
          </p>
        )}
      </fieldset>
    </Sheet>
  );
}

/** 仅在本人点击后执行一次历史查询。标明已覆盖的窗口和无法确认的部分。 */
export function InboxHistory({
  auth,
  state,
}: {
  auth: DwsAuth;
  state: Snapshot;
}) {
  const [until, input] = useState("");
  const [busy, start] = useState(false);
  const [error, fail] = useState("");
  const report = state.dwsHistory?.[auth.id];
  /** 留空时由引擎决定当前整秒，手动时间按本机时区转换。 */
  async function load() {
    start(true);
    fail("");
    try {
      await window.hub.call({
        op: "dwsHistory",
        id: auth.id,
        end: until ? new Date(until).getTime() : undefined,
      });
    } catch (e) {
      fail((e as Error).message);
    } finally {
      start(false);
    }
  }
  return (
    <div className="inbox-history-row">
      <strong>
        {auth.org} · {auth.name} · {auth.user}
      </strong>
      <small>
        {dwsState(auth)} ·{" "}
        {[auth.inbox?.direct ? "私聊" : "", auth.inbox?.mention ? "@我" : ""]
          .filter(Boolean)
          .join(" / ")}
      </small>
      <div>
        <label>
          截止时间
          <input
            type="datetime-local"
            value={until}
            onChange={(e) => input(e.target.value)}
          />
        </label>
        <button
          className="btn small"
          disabled={busy || report?.state === "补查中"}
          onClick={() => void load()}
        >
          补查前 30 分钟
        </button>
      </div>
      {report && (
        <p role="status">
          {new Date(report.start).toLocaleString()} 至{" "}
          {new Date(report.end).toLocaleString()} · {report.state} · 新增{" "}
          {report.added} 条{report.reason && " · " + report.reason}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
