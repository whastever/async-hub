import { useEffect, useState, useRef } from "react";
import {
  discussionAction,
  draftKinds,
  type DraftGeneration,
  type DraftItem,
  type DiscussionDraft,
  type DiscussionEdit,
  type DiscussionReplies,
  type DraftSelection,
  type ChatChoice,
  type DemandAction,
} from "../../../../packages/protocol/src";
const { call } = window.hub;
type Props = {
  selection: DraftSelection;
  models: ChatChoice[];
  goal: string;
  project?: string;
  canvas?: string;
  base?: number;
  preview: (a: DemandAction) => void;
  disabled: boolean;
  recipient?: ChatChoice;
};

/** 仅调整展示顺序，避免移动后条目仍远离父项。协议中的编号与引用保持不变。 */
function outline(
  items: DraftItem[],
  parent?: string,
  depth = 0,
): { item: DraftItem; depth: number }[] {
  return items
    .filter((i) => i.parent === parent)
    .flatMap((item) => [
      { item, depth },
      ...outline(items, item.id, depth + 1),
    ]);
}

/** 保持选区和草稿分离，旧预览不随用户切换接收方或选轮继续有效。 */
export function DiscussionPanel(p: Props) {
  const { thread } = p.selection;
  // 当前窗口的未发送输入按草稿隔离。不同草稿即使同名也不能继承对方的输入。
  const pending=useRef(new Map<string,{message:string;text:string;kind:DraftItem["kind"];chatOnly:boolean}>());
  const [d, set] = useState<DiscussionDraft>(),
    [menu, list] = useState<DiscussionReplies["draftIndex"]>([]),
    [model, choose] = useState(""),
    [message, write] = useState(""),
    [chatOnly, switchMode] = useState(false),
    [answer, reply] = useState(""),
    [problem, fail] = useState(""),
    [busy, lock] = useState(false);
  const [card, show] = useState<{
      args: DraftGeneration;
      data: DiscussionReplies["draftPreview"];
    }>(),
    [quote, read] = useState("");
  const [text, describe] = useState(""),
    [kind, category] = useState<DraftItem["kind"]>("功能"),
    [drop, confirm] = useState(false);
  const signature = JSON.stringify([
    p.selection,
    chatOnly,
    p.project,
    p.canvas,
    p.base,
    model,
    p.models,
  ]);
  useEffect(() => {
    show(undefined);
  }, [signature]);
  useEffect(() => {
    let active = true;
    void call({ op: "draftIndex", thread }).then(
      (rows) => {
        if (active) {
          list(rows);
          hasMore(rows.length === 30);
        }
      },
      () => {
        if (active) fail("无法读取草稿");
      },
    );
    return () => {
      active = false;
    };
  }, [thread]);
  /** 同一面板一次只提交一个明确动作，失败保留编辑内容。 */
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    lock(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      lock(false);
    }
  }
  /** 回到草稿时按持久化后的修订恢复，不自动调用模型。 */
  async function open(next?: DiscussionDraft) {
    if(d?.id!==next?.id || next?.status==="已放弃"){
      if(d && d.status==="编辑中")pending.current.set(d.id,{message,text,kind,chatOnly});
      if(next?.status==="已放弃")pending.current.delete(next.id);
      const input=next && pending.current.get(next.id);
      write(input?.message??"");
      describe(input?.text??"");
      category(input?.kind??"功能");
      switchMode(input?.chatOnly??false);
    }
    reply("");
    set(next?.status === "已放弃" ? undefined : next);
    show(undefined);
    read("");
    confirm(false);
    const rows = await call({ op: "draftIndex", thread });
    list(rows);
    hasMore(rows.length === 30);
  }
  /** 用户确认的是预览中的原始请求，点击后废弃本次票据。 */
  function generate() {
    if (!card) return;
    show(undefined);
    void run(async () => {
      const result = await call({
        ...card.args,
        op: "draftGenerate",
        ticket: card.data.ticket,
      });
      if (result.chatReply) reply(result.chatReply);
      else await open(result);
      if (card.args.follow) write("");
    });
  }
  /** 所有编辑和对话指令按草稿及基准修订提交。 */
  function change(edit: DiscussionEdit) {
    if (!d) return;
    void run(async () => {
      const result = await call({
        op: "draftChange",
        thread,
        id: d.id,
        revision: d.revision,
        edit,
        requestId: crypto.randomUUID(),
      });
      await open(result);
      if (edit.op === "对话") write("");
      if (edit.op === "新增") describe("");
    });
  }
  /** 原文按当前权限重读，不在组件中持久化整个会话。 */
  function source(i: number) {
    if (!d) return;
    const { turn, side, start, end, files, ordinal } = d.sources[i];
    read("");
    void run(async () => {
      const [row] = await call({
        op: "draftMaterials",
        thread,
        parts: [{ turn, side, start, end, files }],
      });
      if (row.source.version !== d.sources[i].version)
        throw Error("来源已变化");
      read(
        ["第 " + ordinal + " 轮 · " + side, row.question, row.answer].join(
          "\n",
        ),
      );
    });
  }
  const [more, hasMore] = useState(false);
  const preferred = p.models.findIndex(
    (x) =>
      x.providerId === p.recipient?.providerId && x.model === p.recipient.model,
  );
  const destination = model || String(preferred < 0 ? "" : preferred);
  const choice = destination === "" ? undefined : p.models[Number(destination)];
  const target = { project: p.project, canvas: p.canvas, base: p.base };
  const blocked = p.disabled || busy;
  return (
    <section className="draft-panel">
      {problem && (
        <p className="warn" role="alert">
          {problem}
        </p>
      )}
      {!d ? (
        <>
          <h3>从讨论生成画布</h3>
          <small>
            只使用勾选的问答。发送前可核对内容和接收方，生成草稿后再确认建立。
          </small>
          <select
            aria-label="提炼模型"
            disabled={busy}
            value={destination}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">选择接收方</option>
            {p.models.map((x, i) => (
              <option key={i} value={i}>
                {x.model} · {x.host === "codex://local" ? "本机 Codex" : x.host}{" "}
                {p.models.filter(
                  (m) => m.host === x.host && m.model === x.model,
                ).length > 1
                  ? x.providerId.slice(0, 6)
                  : ""}
              </option>
            ))}
          </select>
          <nav>
            <button
              className="btn primary"
              disabled={blocked || !choice || !p.selection.parts.length}
              onClick={() =>
                void run(async () => {
                  if (!choice) return;
                  const args = {
                    ...p.selection,
                    ...target,
                    choice,
                    requestId: crypto.randomUUID(),
                  };
                  show({
                    args,
                    data: await call({ ...args, op: "draftPreview" }),
                  });
                })
              }
            >
              预览所选讨论 · {p.selection.parts.length} 轮
            </button>
            {!p.canvas && (
              <button
                className="link"
                disabled={blocked || !p.goal.trim()}
                onClick={() =>
                  void run(async () =>
                    open(
                      await call({
                        op: "draftManual",
                        thread,
                        goal: p.goal,
                        ...target,
                        requestId: crypto.randomUUID(),
                      }),
                    ),
                  )
                }
              >
                只用目标保存草稿
              </button>
            )}
          </nav>
          {card && (
            <article>
              <b>{card.data.recipient}</b>
              <p>独立请求 · 预计输入 {card.data.used} tokens</p>
              <pre>{card.data.input}</pre>
              <details>
                <summary>整理规则</summary>
                {card.data.instructions}
              </details>
              <nav>
                <button
                  className="btn primary"
                  disabled={blocked}
                  onClick={generate}
                >
                  确认发送并生成草稿
                </button>
                <button className="link" onClick={() => show(undefined)}>
                  取消
                </button>
              </nav>
            </article>
          )}
          {menu.map((m) =>
            m.status === "已放弃" ? null : (
              <button
                key={m.id}
                className="dm-result"
                disabled={busy || !m.title}
                onClick={() =>
                  void run(async () =>
                    open(await call({ op: "draftRead", id: m.id, thread })),
                  )
                }
              >
                {m.title} · {m.status} · r{m.revision}
              </button>
            ),
          )}
          {more && (
            <button
              className="link"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const rows = await call({
                    op: "draftIndex",
                    thread,
                    offset: menu.length,
                  });
                  list([
                    ...menu,
                    ...rows.filter((row) => !menu.some((m) => m.id === row.id)),
                  ]);
                  hasMore(rows.length === 30);
                })
              }
            >
              更早的草稿
            </button>
          )}
        </>
      ) : (
        <>
          <nav>
            <strong>需求草稿 · r{d.revision}</strong>
            <button
              className="link"
              disabled={busy}
              onClick={() => void run(() => open())}
            >
              返回草稿列表
            </button>
          </nav>
          <small role="status">
            {d.message && (
              <span>
                你 · {d.message}
                <br />
              </span>
            )}
            {d.reason} · 已保存在本机
          </small>
          {quote && (
            <article>
              <pre>{quote}</pre>
              <button className="link" onClick={() => read("")}>
                收起原话
              </button>
            </article>
          )}
          {d.status === "已转正式" && (
            <nav>
              已确认，本版只读
              {d.sources.map((s, i) => (
                <button
                  key={s.turn}
                  className="link"
                  disabled={busy}
                  onClick={() => source(i)}
                >
                  第 {s.ordinal} 轮
                </button>
              ))}
            </nav>
          )}
          {d.history.some((h) => h.message) && (
            <details>
              <summary>查看调整对话</summary>
              {d.history
                .filter((h) => h.message)
                .map((h) => (
                  <article key={h.revision}>
                    r{h.revision} · 你 · {h.message}
                    <p>{h.reason}</p>
                  </article>
                ))}
            </details>
          )}
          <fieldset
            disabled={blocked || d.status !== "编辑中"}
            className="draft-fields"
          >
            {d.proposals?.map(x=><article key={x.id}>
              <strong>r{x.revision} · {x.state}</strong>
              <p>{x.before} → {x.text}</p>
              {x.state==="待核对" && <nav>
                <button className="link" onClick={()=>change({op:"处理建议",id:x.id,accept:false})}>拒绝此建议</button>
                <button className="link" onClick={()=>change({op:"处理建议",id:x.id,accept:true})}>采纳此建议</button>
              </nav>}
            </article>)}
            {outline(d.items).map(({ item, depth }) => (
              <DraftRow
                key={item.id + "-" + d.revision}
                {...{ item, depth, items: d.items, change }}
                sources={item.refs.map((i) => (
                  <button
                    type="button"
                    className="link"
                    key={i}
                    onClick={() => source(i)}
                  >
                    第 {d.sources[i].ordinal} 轮
                  </button>
                ))}
              />
            ))}
            <nav>
              <select
                aria-label="新增类别"
                value={kind}
                onChange={(e) => category(e.target.value as typeof kind)}
              >
                {draftKinds.slice(1).map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
              <input
                aria-label="新条目"
                maxLength={180}
                value={text}
                onChange={(e) => describe(e.target.value)}
              />
              <button
                className="btn"
                disabled={!text.trim()}
                onClick={() => change({ op: "新增", kind, text })}
              >
                添加
              </button>
            </nav>
            <label>
              <input type="checkbox" checked={chatOnly} onChange={e=>switchMode(e.target.checked)} />
              仅聊天，保留原条目
            </label>
            <label>
              随对话调整草稿
              <textarea
                aria-label="调整需求草稿"
                placeholder="例如，已读管理放进消息管理，再加消息设置"
                value={message}
                onChange={(e) => write(e.target.value)}
              />
            </label>
            <nav>
              <button
                className="btn"
                disabled={chatOnly || !message.trim()}
                onClick={() => change({ op: "对话", text: message })}
              >
                发送调整
              </button>
              <button
                className="link"
                disabled={!message.trim() || !choice}
                onClick={() =>
                  void run(async () => {
                    if (!choice) return;
                    const args = {
                      thread,
                      parts: [],
                      canvas: d.canvas,
                      project: d.project,
                      base: d.base,
                      choice,
                      requestId: crypto.randomUUID(),
                      follow: { id: d.id, revision: d.revision, message, chatOnly },
                    };
                    show({
                      args,
                      data: await call({ ...args, op: "draftPreview" }),
                    });
                  })
                }
              >
                预览与 AI 讨论
              </button>
              <button
                className="link"
                disabled={!d.history.length}
                onClick={() => change({ op: "撤销", to: d.revision - 1 })}
              >
                撤销本次调整
              </button>
            </nav>
            <small>
              发送调整仅在本机处理。与 AI
              讨论会另发一次请求，新增建议默认不纳入本期。
            </small>
            {answer && <article>仅聊天 · 本轮未改草稿<p>{answer}</p></article>}
            {card?.args.follow && (
              <article>
                <b>
                  {card.data.recipient} · {card.data.used} tokens
                </b>
                <pre>{card.data.input}</pre>
                <details>
                  <summary>整理规则</summary>
                  {card.data.instructions}
                </details>
                <nav>
                  <button
                    className="btn primary"
                    disabled={message.trim() !== card.args.follow.message}
                    onClick={generate}
                  >
                    确认发送本轮
                  </button>
                  <button className="link" onClick={() => show(undefined)}>
                    取消
                  </button>
                </nav>
              </article>
            )}
            <details>
              <summary>查看差异与历史</summary>
              <small>
                当前 r{d.revision} · {d.reason}
              </small>
              {[...d.history].reverse().map((h) => (
                <article key={h.revision}>
                  r{h.revision} · {h.message} {h.reason}
                  <p>{h.items.map((x) => x.text).join(" / ")}</p>
                  <button
                    className="link"
                    onClick={() => change({ op: "撤销", to: h.revision })}
                  >
                    还原此版
                  </button>
                </article>
              ))}
            </details>
            <nav>
              <button
                className="btn primary"
                disabled={p.canvas !== d.canvas || d.proposals?.some(x=>x.state==="待核对")}
                onClick={() => p.preview(discussionAction(d))}
              >
                预览确认需求
              </button>
              <button className="link" onClick={() => confirm(!drop)}>
                放弃草稿
              </button>
            </nav>
            {d.canvas !== p.canvas && (
              <small>
                请在左侧选择原目标 {d.canvas?.slice(0, 8) ?? "新建独立需求"}
              </small>
            )}
            {drop && (
              <p>
                将清除本草稿和修改记录，原聊天保留。
                <button className="btn" onClick={() => change({ op: "放弃" })}>
                  确认放弃
                </button>
              </p>
            )}
          </fieldset>
        </>
      )}
    </section>
  );
}
/** 单行只编辑本人选中的条目，移动和重命名保留原身份。 */
function DraftRow({
  item,
  depth,
  items,
  change,
  sources,
}: {
  item: DraftItem;
  depth: number;
  items: DraftItem[];
  change: (e: DiscussionEdit) => void;
  sources: React.ReactNode;
}) {
  const [text, set] = useState(item.text),
    [other, merge] = useState("");
  const id = item.id,
    others = items.filter((x) => x.id !== id && x.kind === item.kind);
  const parent = items.find((i) => i.id === item.parent);
  return (
    <article
      className="draft-row"
      data-inner={!!parent}
      style={{ marginInlineStart: Math.min(depth, 5) * 16 }}
    >
      <nav>
        <b>{item.kind}</b>
        <small>
          {parent && parent.text + " / "}
          {item.author}
        </small>
        {sources}
      </nav>
      <strong>{item.text}</strong>
      <details>
        <summary>编辑{item.included ? " · 已纳入" : " · 未纳入"}</summary>
        <input
          aria-label={"条目 " + item.text}
          value={text}
          maxLength={180}
          onChange={(e) => set(e.target.value)}
        />
        <button
          className="btn"
          disabled={!text.trim() || text === item.text}
          onClick={() => change({ op: "修改", id, text })}
        >
          保存修改
        </button>
        {item.kind !== "目标" && (
          <>
            <select
              aria-label="条目类别"
              value={item.kind}
              onChange={(e) =>
                change({
                  op: "修改",
                  id,
                  kind: e.target.value as DraftItem["kind"],
                  included: false,
                  parent: null,
                })
              }
            >
              {draftKinds.slice(1).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
            {["功能", "约束", "决定"].includes(item.kind) && (
              <label>
                <input
                  type="checkbox"
                  checked={item.included}
                  onChange={(e) =>
                    change({ op: "修改", id, included: e.target.checked })
                  }
                />
                纳入本期
              </label>
            )}
            {item.kind === "功能" && (
              <>
                <select
                  aria-label="移动至"
                  value={item.parent ?? ""}
                  onChange={(e) =>
                    change({ op: "修改", id, parent: e.target.value || null })
                  }
                >
                  <option value="">顶层</option>
                  {others.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.text}
                    </option>
                  ))}
                </select>
                <button
                  className="link"
                  disabled={!text.includes("、")}
                  onClick={() =>
                    change({ op: "拆分", id, parts: text.split("、") })
                  }
                >
                  按顿号拆分
                </button>
                <select
                  aria-label="合并对象"
                  value={other}
                  onChange={(e) => merge(e.target.value)}
                >
                  <option value="">选择合并对象</option>
                  {others.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.text}
                    </option>
                  ))}
                </select>
                <button
                  className="link"
                  disabled={!other}
                  onClick={() => change({ op: "合并", id, other })}
                >
                  合并
                </button>
              </>
            )}
            <button className="link" onClick={() => change({ op: "删除", id })}>
              删除
            </button>
          </>
        )}
      </details>
    </article>
  );
}
