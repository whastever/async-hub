import { useEffect, useState } from "react";
import {
  enabledModels,
  modelRoute,
  sameDestination,
  type ChatChoice,
  type ModelProvider,
  type HandoffList,
  type HandoffReview,
} from "@orbit/protocol";
import { Sheet, NativeSelect } from "../../shared/components";
import { modelChoice } from "../../settings/models/model-settings";
import { PageLoading } from "../../shared/loading";
import "./chat-handoff.css";

type Props = {
  id: string;
  version?: string;
  providers: ModelProvider[];
  target?: ChatChoice;
  text: string;
  blocked?: string;
  close: () => void;
  sent: (id: string) => void;
};

/** 只展示仍启用的真实目标。选择材料、核对完整正文与实际提交分开，取消不修改源会话。 */
export function ChatHandoff({
  id,
  version,
  providers,
  target,
  text,
  blocked,
  close,
  sent,
}: Props) {
  const destinations = providers
    .filter((p) => p.enabled)
    .flatMap((p) =>
      enabledModels(p).map((model) => ({
        choice: modelChoice(p, model),
        label: [p.name, p.codexAuthName, modelRoute(p, model).name]
          .filter(Boolean)
          .join(" · "),
      })),
    );
  const [selection, select] = useState(target);
  const available = destinations.findIndex(
    (d) =>
      !!selection &&
      sameDestination(d.choice, selection) &&
      d.choice.model === selection.model,
  );
  const [list, setList] = useState<HandoffList>();
  const [review, display] = useState<HandoffReview>();
  const [picks, change] = useState<string[]>([]);
  const [message, write] = useState(text);
  const [attempt, reload] = useState(0);
  const [error, fail] = useState("");
  const [busy, pending] = useState(false);
  const [query, search] = useState("");
  const [limit, more] = useState(24);
  const active = available >= 0;
  useEffect(() => {
    setList(undefined);
    display(undefined);
    change([]);
    fail("");
    more(24);
    if (!selection || !active || blocked) return;
    let live = true;
    let ticket: string | undefined;
    /** 迟到的预览和关闭时留下的凭据一并注销。 */
    function cancel(value: string) {
      void window.hub
        .call({ op: "chatHandoffCancel", ticket: value })
        .catch(() => {});
    }
    void window.hub
      .call({ op: "chatHandoffList", id, version, choice: selection })
      .then(
        (result) => {
          if (!live) return cancel(result.ticket);
          ticket = result.ticket;
          setList(result);
        },
        (e) => {
          if (live) fail(e.message);
        },
      );
    return () => {
      live = false;
      if (ticket) cancel(ticket);
    };
  }, [id, version, selection, attempt, active, blocked]);
  /** 任何改动都会先使核对页失效，确认只提交引擎先前签发的选择。 */
  async function submit() {
    if (busy || !list || blocked) return;
    pending(true);
    fail("");
    const data = { ticket: list.ticket, picks, text: message };
    try {
      if (review) {
        const result = await window.hub.call({
          op: "chatHandoffSend",
          ...data,
          approval: review.approval,
        });
        sent(result);
      } else
        display(await window.hub.call({ op: "chatHandoffCheck", ...data }));
    } catch (e) {
      display(undefined);
      fail((e as Error).message);
    } finally {
      pending(false);
    }
  }
  const rows =
    list?.items.filter((r) =>
      (r.from + r.kind + r.excerpt)
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    ) ?? [];
  return (
    <Sheet
      center
      wide
      title="文字交接"
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          <button className="btn" disabled={busy} onClick={close}>
            取消交接
          </button>
          <span className="flex" />
          {review ? (
            <button
              className="link"
              disabled={busy}
              onClick={() => display(undefined)}
            >
              返回选择
            </button>
          ) : (
            <button
              className="link"
              disabled={!active || busy}
              onClick={() => reload((n) => n + 1)}
            >
              重新核对来源
            </button>
          )}
          <button
            className="btn primary"
            disabled={busy || !list || !message.trim() || !!blocked}
            onClick={() => void submit()}
          >
            {review ? "确认交接并发送" : "预览交接正文"}
          </button>
        </>
      }
    >
      <section className="chat-handoff">
        {review ? (
          <>
            <strong>接收方 · {review.recipient}</strong>
            <p>
              将另起普通对话分段，发送下方全部文字。已选 {picks.length} 项，约{" "}
              {review.tokens.toLocaleString()} tokens。没有额外的模型压缩请求。
            </p>
            <pre aria-label="交接正文">{review.body}</pre>
            <small>
              本次不附加回答偏好、附件、审批或目录授权。若原段正在使用项目目录，确认后会释放原段授权。
            </small>
          </>
        ) : (
          <>
            <label>
              目标账号和模型
              <NativeSelect
                aria-label="交接接收方"
                value={available}
                disabled={busy}
                onChange={(e) =>
                  select(destinations[Number(e.target.value)]?.choice)
                }
              >
                <option value="-1" disabled>
                  请选择可用接收方
                </option>
                {destinations.map((item, i) => (
                  <option key={i} value={i}>
                    {item.label}
                  </option>
                ))}
              </NativeSelect>
            </label>
            {blocked ? (
              <p role="alert">{blocked}</p>
            ) : !active ? (
              <p>请选择已启用的接收方。</p>
            ) : !list && !error ? (
              <PageLoading variant="section" label="核实交接范围" />
            ) : (
              list && (
                <>
                  <small>原接收方 · {list.source}</small>
                  <strong>将交给 · {list.recipient}</strong>
                  <p>
                    只携带本人勾选的文字。附件、工具参数、审批、目录权限、私聊和先前偏好不随之转交。
                    {list.omissions.join("")}
                  </p>
                  <div className="handoff-search">
                    <input
                      type="search"
                      placeholder="筛选轮次或摘录"
                      aria-label="筛选交接材料"
                      value={query}
                      onChange={(e) => {
                        search(e.target.value);
                        more(24);
                      }}
                    />
                    <span>
                      已选 {picks.length} / {list.items.length}
                    </span>
                    <button
                      className="link"
                      disabled={busy || !picks.length}
                      onClick={() => change([])}
                    >
                      清空选择
                    </button>
                  </div>
                  {rows.length ? (
                    <div className="handoff-items" aria-label="可交接材料">
                      {rows.slice(0, limit).map((row) => (
                        <label key={row.key}>
                          <input
                            type="checkbox"
                            checked={picks.includes(row.key)}
                            disabled={busy}
                            onChange={(e) =>
                              change(
                                e.currentTarget.checked
                                  ? [...picks, row.key]
                                  : picks.filter((k) => k !== row.key),
                              )
                            }
                          />
                          <span>
                            <b>
                              {row.from} · {row.kind}
                            </b>{" "}
                            <small>{row.chars.toLocaleString()} 字符</small>
                            <span>{row.excerpt}</span>
                          </span>
                        </label>
                      ))}
                      {limit < rows.length && (
                        <button
                          className="link"
                          onClick={() => more((n) => n + 24)}
                        >
                          继续查看材料
                        </button>
                      )}
                    </div>
                  ) : (
                    <small>
                      {query
                        ? "没有匹配的摘录"
                        : "当前没有可选正文，可仅发送新提问。"}
                    </small>
                  )}
                  <label>
                    本轮提问或手写摘要
                    <textarea
                      aria-label="交接提问"
                      rows={3}
                      value={message}
                      disabled={busy}
                      onChange={(e) => write(e.target.value)}
                    />
                  </label>
                  <small>
                    整理和预览不调用模型。可先精简文字，发送正文最多 100,000
                    字符。
                    {list.priorWindow
                      ? "最近报告的窗口为 " + list.priorWindow + " tokens。"
                      : "目标窗口尚未报告。"}
                  </small>
                </>
              )
            )}
          </>
        )}
        {error && (
          <p role="alert" className="danger">
            {error}
          </p>
        )}
      </section>
    </Sheet>
  );
}
