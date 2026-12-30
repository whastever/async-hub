import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CircleHelp,
  FilePenLine,
  GitBranch,
  History,
  MessageSquarePlus,
  MessagesSquare,
  Network,
  Quote,
} from "lucide-react";
import type {
  DemandCitation,
  DemandDocument,
  DemandEvent,
  DemandView,
} from "@orbit/protocol";
import {
  documentSections,
  manuscriptMarkdown,
  nodeHistory,
  openQuestions,
} from "@orbit/protocol/demand/demand-manuscript";
import type { Writing } from "./demand-writer";
import { WebEvidence } from "./demand-capture";
import { CopyButton } from "../chat/reply/reply-tools";
import { reason } from "../connections/auth";

export type DocumentPage = {
  revision?: number;
  node?: string;
  annotation?: string;
};
type DocumentProps = {
  v: DemandView;
  page: DocumentPage;
  show: (page?: DocumentPage) => void;
  write: (draft: Writing) => void;
  discuss: (id: string, turn?: string, part?: DemandCitation["part"]) => void;
  locate: (id: string) => void;
  work: (id: string) => void;
  coverage: (node?: string) => void;
  bring: (node: string, text: string) => void;
  disabled: boolean;
};

/** 图上结论和文稿共用实时校验过的投影，未打开时不请求其他节点的决定。 */
export function useManuscript(
  canvas: string,
  revision?: number,
  historical = false,
) {
  const [doc, set] = useState<DemandDocument>();
  const [error, fail] = useState("");
  useEffect(() => {
    if (!revision) {
      set(undefined);
      return;
    }
    let live = true,
      pending = false;
    /** 轮次撤权未必产生新修订，因此文稿打开期间也要重新核对依据。 */
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const next = await window.hub.call({
          op: "demandDocument",
          canvas,
          revision: historical ? revision : undefined,
        });
        if (live) {
          set(next);
          fail("");
        }
      } catch (e) {
        if (live) {
          set(undefined);
          fail(reason(e));
        }
      } finally {
        pending = false;
      }
    }
    void load();
    const interval = setInterval(load, 3000);
    return () => {
      live = false;
      clearInterval(interval);
    };
  }, [canvas, revision, historical]);
  return {
    doc: doc?.id === canvas && doc.revision === revision ? doc : undefined,
    error,
  };
}

/** 历史页与当前讨论分开，不将旧修订设为写入基准。 */
export function DocumentPane(props: DocumentProps) {
  const { v, page } = props;
  const { doc, error } = useManuscript(
    v.id,
    page.revision ?? v.revision,
    page.revision !== undefined,
  );
  return (
    <section className="dm-document" aria-label="需求文稿">
      {doc ? (
        <DocumentBody {...props} doc={doc} />
      ) : (
        <p role="status">{error || "正在读取文稿…"}</p>
      )}
    </section>
  );
}

/** 修订导航只在文稿内移动，并允许直接输入较早的修订号。 */
function RevisionNav({
  v,
  doc,
  show,
  page,
}: Pick<DocumentProps, "v" | "show" | "page"> & { doc: DemandDocument }) {
  /** 保留从哪个节点进入历史，回到最新时仍定位该节点。 */
  function go(revision?: number) {
    show({ revision, node: page.node });
  }
  return (
    <form
      className="dm-revision-nav"
      onSubmit={(e) => {
        e.preventDefault();
        const revision = Number(new FormData(e.currentTarget).get("revision"));
        if (
          Number.isInteger(revision) &&
          revision > 0 &&
          revision <= v.revision
        )
          go(revision);
      }}
    >
      <button
        type="button"
        className="icon"
        aria-label="上一修订"
        disabled={doc.revision <= 1}
        onClick={() => go(doc.revision - 1)}
      >
        <ArrowLeft size={14} />
      </button>
      <label>
        r
        <input
          name="revision"
          key={doc.revision}
          type="number"
          aria-label="修订号"
          defaultValue={doc.revision}
          min={1}
          max={v.revision}
        />
      </label>
      <button
        type="button"
        className="icon"
        aria-label="下一修订"
        disabled={doc.revision >= v.revision}
        onClick={() => go(doc.revision + 1)}
      >
        <ArrowRight size={14} />
      </button>
      <button type="button" className="link" onClick={() => go()}>
        回到最新
      </button>
    </form>
  );
}

/** 独立翻阅节点相关修订，不改变讨论的消息窗口、滚动位置与写入基准。 */
function NodeHistory({
  v,
  node,
  show,
}: Pick<DocumentProps, "v" | "show"> & { node: string }) {
  const [earlier, set] = useState<DemandEvent[]>([]);
  const [loading, wait] = useState(false);
  const [error, fail] = useState("");
  const first = (earlier[0] ?? v.events[0])?.revision;
  /** 历史沿用全局分页权限，只加载事件编号和操作类型。 */
  async function older() {
    if (loading || !first || first <= 1) return;
    wait(true);
    try {
      const page = await window.hub.call({
        op: "demandHistory",
        canvas: v.id,
        beforeRevision: first,
      });
      if (page.revision === v.revision) set([...page.events, ...earlier]);
      fail("");
    } catch (e) {
      fail(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <div className="dm-node-history" aria-label="节点相关修订">
      {nodeHistory(v, node, earlier).map((item) => (
        <button
          key={item.revision}
          className="link"
          onClick={() => show({ revision: item.revision, node })}
        >
          r{item.revision} · {item.label}
        </button>
      ))}
      {first > 1 && (
        <button className="link" onClick={older} disabled={loading}>
          加载 r{first} 之前的记录
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

/** 所有跳转以节点和轮次的原始身份为准，历史中已移除的内容只能回看。 */
function DocumentBody({
  v,
  page,
  doc,
  show,
  write,
  discuss,
  locate,
  work,
  coverage,
  bring,
  disabled,
}: DocumentProps & { doc: DemandDocument }) {
  const ref = useRef<HTMLDivElement>(null);
  const historical = page.revision !== undefined;
  const rows = useMemo(() => documentSections(doc), [doc]);
  // 每次重新打开或从原话跳转都先显示完整文稿，不能让上次筛选遮住目标。
  const [selection, choose] = useState<{ page: DocumentPage; label: string }>();
  const [history, expand] = useState<string>();
  const filter = selection?.page === page ? selection.label : "全部";
  const available = new Map(v.nodes.map((n) => [n.id, n]));
  const editable =
    !disabled && !historical && ["草稿", "推进中"].includes(doc.phase);
  const pending = openQuestions(doc.annotations);
  const active = doc.decisions.filter((d) => d.state === "有效");
  const counts = [
    ["待澄清", pending.length],
    ["待完善", rows.filter((r) => r.missing.length).length],
    ["决定", active.length],
    ["可开始", rows.filter((r) => r.state.ready).length],
  ] as const;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const target = historical
      ? undefined
      : page.annotation
        ? el.querySelector('[data-annotation="' + page.annotation + '"]')
        : page.node
          ? el.querySelector('[data-section="' + page.node + '"]')
          : undefined;
    if (target) target.scrollIntoView({ block: "start" });
    else if (el.parentElement) el.parentElement.scrollTop = 0;
  }, [page, filter]);
  /** 旧修订里被撤下的轮次仍能在当时的修订中查看，不改写当前主线。 */
  function cite(c: DemandCitation & { revision: number }) {
    if (v.rooms.some((r) => r.id === c.room && r.turns.includes(c.turn)))
      discuss(c.room, c.turn, c.part);
    else show({ revision: c.revision });
  }
  return (
    <div ref={ref} className="dm-paper">
      <div className="dm-doc-heading">
        <div className="dm-doc-line">
          <span>
            {historical ? "历史文稿" : "需求文稿"} · {doc.phase} · r
            {doc.revision}
          </span>
          {historical ? (
            <RevisionNav {...{ doc, v, show, page }} />
          ) : (
            <button
              className="link"
              onClick={() => show({ revision: doc.revision })}
            >
              <History size={14} />
              回看修订
            </button>
          )}
          <CopyButton
            label="复制完整文稿为 Markdown"
            text={manuscriptMarkdown(doc)}
          />
        </div>
        <h2>{doc.nodes[0].name}</h2>
        {doc.original !== doc.nodes[0].name && (
          <p className="dm-first-idea">最初想法 · {doc.original}</p>
        )}
        {historical && (
          <div className="dm-revision-diff">
            <b>
              {doc.event?.operation ?? doc.event?.kind ?? "记录"} ·{" "}
              {doc.event
                ? new Date(doc.event.time).toLocaleString()
                : "历史修订"}
            </b>
            {doc.edits.map((edit, i) => (
              <p key={i}>
                {edit.label}　{edit.before && <del>{edit.before}</del>}
                {edit.before && edit.after && " → "}
                {edit.after && <strong>{edit.after}</strong>}
              </p>
            ))}
            {doc.quote && (
              <details>
                <summary>当时的原话</summary>
                <p>{doc.quote.question}</p>
                <p>{doc.quote.answer}</p>
              </details>
            )}
            {page.node && doc.nodes.some((n) => n.id === page.node) && (
              <button
                className="link"
                onClick={() =>
                  ref.current
                    ?.querySelector('[data-section="' + page.node + '"]')
                    ?.scrollIntoView({ block: "start" })
                }
              >
                定位当时的节点
              </button>
            )}
            <small>内容来自当时的修订。来源和证据按现在的可用性核对。</small>
          </div>
        )}
        <nav aria-label="文稿筛选">
          <button
            aria-pressed={filter === "全部"}
            onClick={() => choose(undefined)}
          >
            全部 {rows.length}
          </button>
          {counts.map(([label, count]) => (
            <button
              key={label}
              aria-pressed={filter === label}
              disabled={!count && filter !== label}
              onClick={() =>
                choose(filter === label ? undefined : { page, label })
              }
            >
              {label} {count}
            </button>
          ))}
        </nav>
        <div className="dm-doc-coverage">
          <span>
            {doc.coverage.total
              ? "必需子项通过 " +
                doc.coverage.completed +
                " / " +
                doc.coverage.total
              : "待拆解或核对根目标"}
          </span>
          {!historical && (
            <button className="link" onClick={() => coverage()}>
              核对要求覆盖
            </button>
          )}
          {doc.coverage.gaps[0] && <small>{doc.coverage.gaps[0]}</small>}
          {!historical && !!rows.filter(r=>r.missing.length).length && <small>可在讨论栏用「AI 核对」逐项补齐</small>}
        </div>
      </div>
      {rows
        .filter(
          (r) =>
            filter === "全部" ||
            (filter === "待澄清" && r.notes.some((n) => n.pending)) ||
            (filter === "待完善" && r.missing.length) ||
            (filter === "决定" &&
              r.decisions.some((d) => d.state === "有效")) ||
            (filter === "可开始" && r.state.ready),
        )
        .map(
          ({
            node: n,
            path,
            status,
            state,
            deps,
            decisions,
            sources,
            notes,
            missing,
            inheritedScope,
          }) => {
            const node = available.get(n.id);
            return (
              <section
                className="dm-doc-section"
                key={n.id}
                data-section={n.id}
                data-selected={page.node === n.id}
              >
                <div className="dm-doc-line">
                  <h3>
                    <span>{path || "总览"}</span>
                    {n.name}
                  </h3>
                  <button
                    className="link"
                    title="查看节点最近修改"
                    onClick={() => show({ revision: n.revision, node: n.id })}
                  >
                    r{n.revision}
                  </button>
                  <small data-ready={state.passed || state.ready}>
                    {!n.required && "选做 · "}
                    {status}
                  </small>
                </div>
                <dl>
                  <dt>目标</dt>
                  <dd>{n.goal || <em>待明确</em>}</dd>
                  <dt>范围</dt>
                  <dd>{n.scope || (inheritedScope ? "沿用上级 · "+inheritedScope : <em>待明确</em>)}</dd>
                  {!!deps.length && (
                    <>
                      <dt>前置</dt>
                      <dd>{deps.join("、")}</dd>
                    </>
                  )}
                  <dt>交付</dt>
                  <dd>{n.delivery || <em>待明确</em>}</dd>
                  <dt>验收</dt>
                  <dd>{n.check || <em>待明确</em>}</dd>
                  {state.output && (
                    <>
                      <dt>成果</dt>
                      <dd>
                        v{state.output} · {state.review}
                      </dd>
                    </>
                  )}
                </dl>
                {!state.ready && !state.passed && !!state.blocked.length && (
                  <details className="dm-doc-blocked">
                    <summary>推进前需核对 {state.blocked.length} 项</summary>
                    {state.blocked.map((block, i) => (
                      <p key={i}>{block}</p>
                    ))}
                  </details>
                )}
                {decisions.map((d) => (
                  <div
                    key={d.id}
                    className="dm-doc-decision"
                    data-state={d.state}
                  >
                    <b>
                      <Quote size={13} />{" "}
                      {d.state === "有效" ? "决定" : d.state} · r{d.revision}
                    </b>
                    {d.text && (
                      <>
                        <p>{d.text}</p>
                        {d.reason && <small>依据 · {d.reason}</small>}
                        {d.annotation && (
                          <button
                            className="link"
                            onClick={() =>
                              show({ node: d.node, annotation: d.annotation })
                            }
                          >
                            查看原批注
                          </button>
                        )}
                        <button className="link" onClick={() => cite(d)}>
                          回到原话
                        </button>
                      </>
                    )}
                  </div>
                ))}
                {notes.map(({ note, reply, pending }) => (
                  <div
                    key={note.id}
                    data-annotation={note.id}
                    className="dm-doc-note"
                    data-pending={pending}
                  >
                    <div className="dm-doc-line">
                      {pending ? (
                        <CircleHelp size={14} />
                      ) : reply ? (
                        <CheckCircle2 size={14} />
                      ) : (
                        <MessageSquarePlus size={14} />
                      )}
                      <b>{reply ? "已回应" : note.kind}</b>
                      <button
                        className="link"
                        onClick={() => show({ revision: note.at, node: n.id })}
                      >
                        针对 r{note.at}
                      </button>
                      {note.source && (
                        <button
                          className="link"
                          onClick={() =>
                            cite({ ...note.source!, revision: note.revision })
                          }
                        >
                          原话
                        </button>
                      )}
                    </div>
                    {note.dws?.map((item,i)=><div className="meta" key={item.key}>
                      钉钉摘录 {i+1} · {item.kind==="direct"?"私聊":"@我"} · {new Date(item.time).toLocaleString()}
                      {item.truncated?" · 截断预览":""} · {doc.availableMessages?.includes(item.key)?"原预览可核对":"原预览已不可用"}
                    </div>)}
                    <p>{note.text}</p>
                    {note.web&&<WebEvidence key={doc.id+":"+doc.revision+":"+note.id} doc={doc} note={note}/>}
                    {reply && (
                      <p data-annotation={reply.id}>
                        回应 · {reply.text}{" "}
                        <button
                          className="link"
                          onClick={() => show({ revision: reply.revision })}
                        >
                          r{reply.revision}
                        </button>
                      </p>
                    )}
                    {node && !historical && (
                      <div className="dm-doc-line">
                        {pending && (
                          <button
                            disabled={disabled}
                            className="link"
                            onClick={() =>
                              write({ mode: "批注", node, reply: note })
                            }
                          >
                            回应问题
                          </button>
                        )}
                        {editable && (
                          <button
                            className="link"
                            onClick={() =>
                              bring(
                                node.id,
                                reply
                                  ? note.text + "\n" + reply.text
                                  : note.text,
                              )
                            }
                          >
                            带入讨论
                          </button>
                        )}
                        {editable &&
                          v.work?.confirmed !== false &&
                          !pending &&
                          !node.binding &&
                          !decisions.some(
                            (d) => d.annotation === (reply ?? note).id,
                          ) && (
                            <button
                              className="link"
                              onClick={() =>
                                write({
                                  mode: "决定",
                                  node,
                                  origin: reply ?? note,
                                  text: (reply ?? note).text,
                                })
                              }
                            >
                              转为决定
                            </button>
                          )}
                      </div>
                    )}
                  </div>
                ))}
                {sources.length > 0 && (
                  <div className="dm-doc-sources">
                    {sources.map((s, i) => (
                      <button className="link" key={i} onClick={() => cite(s)}>
                        <GitBranch size={12} />
                        {s.label} · r{s.revision} {s.part}
                      </button>
                    ))}
                  </div>
                )}
                {node && (
                  <nav aria-label={n.name + " 的文稿操作"}>
                    {editable && (
                      <button
                        disabled={!!node.binding}
                        onClick={() => write({ mode: "编辑", node })}
                      >
                        <FilePenLine size={14} />
                        {missing.length ? "完善内容" : "编辑"}
                      </button>
                    )}
                    <button
                      disabled={disabled}
                      onClick={() =>
                        write({ mode: "批注", node, at: doc.revision })
                      }
                    >
                      <MessageSquarePlus size={14} />
                      {historical ? "批注此版本" : "补充"}
                    </button>
                    {editable &&
                      v.work?.confirmed !== false &&
                      !node.binding && (
                        <button onClick={() => write({ mode: "决定", node })}>
                          记录决定
                        </button>
                      )}
                    {editable &&
                      !node.binding &&
                      n.check.trim() &&
                      !doc.coverage.rows.some((row) =>
                        row.tasks.some((t) => t.id === n.id),
                      ) && (
                        <button onClick={() => coverage(n.id)}>关联要求</button>
                      )}
                    {!historical && (
                      <>
                        <button onClick={() => discuss(n.id)}>
                          <MessagesSquare size={14} />
                          讨论
                        </button>
                        <button onClick={() => locate(n.id)}>
                          <Network size={14} />
                          图上查看
                        </button>
                        <button
                          aria-expanded={history === n.id}
                          onClick={() =>
                            expand(history === n.id ? undefined : n.id)
                          }
                        >
                          <History size={14} />
                          节点历史
                        </button>
                        <button onClick={() => work(n.id)}>
                          {state.passed ? "查看验收" : "推进任务"}
                        </button>
                      </>
                    )}
                  </nav>
                )}
                {history === n.id && !historical && (
                  <NodeHistory v={v} node={n.id} show={show} key={v.revision} />
                )}
              </section>
            );
          },
        )}
      <div className="dm-doc-end">
        <b>要求覆盖</b>
        {doc.coverage.rows.map((r) => (
          <p key={r.id}>
            {r.title} · {r.state} ·{" "}
            {r.tasks.map((t) => t.name).join("、") || "未分配"}
          </p>
        ))}
        {doc.coverage.gaps.map((gap, i) => (
          <p key={i}>{gap}</p>
        ))}
        {!historical && (
          <button className="link" onClick={() => coverage()}>
            核对覆盖与证据
          </button>
        )}
      </div>
    </div>
  );
}
