import { Loading, PageLoading } from "../shared/loading";
import { NativeSelect } from "../shared/native-select";
import { DraftPreview } from "./draft-preview";
import { Answer } from "../chat/chat-content";
import { createPortal } from "react-dom";
import { CheckCircle2, Pencil, ArrowRight, ChevronRight } from "lucide-react";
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
} from "@orbit/protocol";
const { call } = window.hub;
type Props = {
  dock?: {
    host: HTMLDivElement | null;
    selection: React.ReactNode;
    setGoal: (goal:string)=>void;
    target?:string;
    link:(id:string)=>void;
    confirming:boolean;
  };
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

/** 根据当前可执行操作标出进度，生成期间不提前提示审阅。 */
export function DraftSteps({step,updating,generating}:{
  step:0|1|2|3;
  updating:boolean;
  generating?:boolean;
}) {
  const steps = ["选择讨论","核对发送",generating?"生成中":"审阅草稿",updating?"确认更新":"确认建立"];
  return <div className="draft-steps" aria-label="整理进度">
    {steps.map((label,i)=><span key={i} aria-current={step===i?"step":undefined} data-done={i<step}>
      <b aria-hidden="true">{i<step?"✓":i+1}</b>{label}
    </span>)}
  </div>;
}

/** 保持选区和草稿分离，旧预览不随用户切换接收方或选轮继续有效。 */
export function DiscussionPanel(p: Props) {
  const { thread } = p.selection;
  const { dock } = p;
  const [adjusting, adjust] = useState(true);
  // 预览只在本机准备，确认后才等待模型。两段等待不能共用同一条发送提示。
  const [generating, setGenerating] = useState<DraftGeneration>();
  const [preparing, prepare] = useState(false);
  const [failedGeneration, markFailed] = useState(false);
  const top = useRef<HTMLElement>(null);
  const review = useRef<HTMLElement>(null);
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
    [quote, read] = useState<DiscussionReplies["draftMaterials"][number]>();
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
    markFailed(false);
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
    if(dock && next && next.id!==d?.id) {
      dock.link(next.canvas??"");
      adjust(true);
    }
    reply("");
    set(next?.status === "已放弃" ? undefined : next);
    show(undefined);
    read(undefined);
    confirm(false);
    const rows = await call({ op: "draftIndex", thread });
    list(rows);
    hasMore(rows.length === 30);
  }
  /** 预览阶段等待接收方校验，失败后保留勾选和本轮指令。 */
  async function previewMaterials(args:DraftGeneration) {
    prepare(true);
    try {
      show({args, data:await call({...args,op:"draftPreview"})});
    } finally {
      prepare(false);
    }
  }
  /** 用户确认的是预览中的原始请求，点击后废弃本次票据。 */
  function generate() {
    if (!card) return;
    setGenerating(card.args);
    void run(async () => {
      const result = await call({
        ...card.args,
        op: "draftGenerate",
        ticket: card.data.ticket,
      }).catch(error=>{
        markFailed(true);
        throw error;
      });
      if (result.chatReply) reply(result.chatReply);
      else await open(result);
      if (card.args.follow) write("");
    }).finally(()=>{
      show(undefined);
      setGenerating(undefined);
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
    const { turn, side, start, end, files } = d.sources[i];
    read(undefined);
    void run(async () => {
      const [row] = await call({
        op: "draftMaterials",
        thread,
        parts: [{ turn, side, start, end, files }],
      });
      if (row.source.version !== d.sources[i].version)
        throw Error("来源已变化");
      read(row);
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
  useEffect(()=>{
    if(!dock)return;
    if(card?.args.follow) review.current?.scrollIntoView({block:"start"});
    else if(!dock.confirming) top.current?.scrollIntoView({block:"start"});
  },[card,quote,problem,d?.id,dock?.confirming,generating]);

  const modelPicker = (
          <NativeSelect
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
          </NativeSelect>
  );
  const manual = <>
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
  </>;
  // 草稿指令独立于普通消息。切换输入方式只隐藏原输入框，保留附件与文字。
  const composer = d && <fieldset className={dock?"draft-adjust":"draft-fields"} disabled={blocked || d.status!=="编辑中"}>
    {dock && <nav><strong>调整草稿</strong>{dock.host && <button type="button" className="link" onClick={()=>adjust(false)}>返回普通对话</button>}</nav>}
            <label className="draft-mode">
              <input type="checkbox" checked={chatOnly} onChange={e=>switchMode(e.target.checked)} />
              仅聊天，保留原条目
            </label>
            <label>
              {!dock && "随对话调整草稿"}
              <textarea
                aria-label="调整需求草稿"
                maxLength={2000} placeholder="继续讨论，或告诉我如何修改草稿…"
                value={message}
                onChange={(e) => write(e.target.value)}
              />
            </label>
            <nav>
              <button
                className="btn" title="仅在本机处理"
                disabled={chatOnly || !message.trim()}
                onClick={() => change({ op: "对话", text: message })}
              >
                {dock?"本机调整":"发送调整"}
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
                    await previewMaterials(args);
                  })
                }
              >
                预览与 AI 讨论
              </button>
            </nav>
            <small hidden={!!dock}>
              发送调整仅在本机处理。与 AI
              讨论会另发一次请求，新增建议默认不纳入本期。
            </small>
  </fieldset>;
  /** 没有上一版时禁止回退。 */
  function undoButton(d:DiscussionDraft) {
    return (
              <button
                className="link"
                disabled={!d.history.length}
                onClick={() => change({ op: "撤销", to: d.revision - 1 })}
              >
                撤销本次调整
              </button>
    );
  }
  const rows = d ? outline(d.items) : [];
  // 只重排文档展示，不改变来源索引、父子关系或提交顺序。
  const sections = ["目标","本期范围","约束","决定","暂不包含","待确认","验收建议","下一步"];
  if (dock) rows.sort((a,b)=>{
    const left=sections.indexOf(sectionName(a.item)), right=sections.indexOf(sectionName(b.item));
    return (left<0?sections.length:left)-(right<0?sections.length:right);
  });
  const step = d || generating ? 2 : card ? 1 : 0;
  return (
    <section ref={top} className="draft-panel" hidden={dock?.confirming}>
      {dock && !dock.confirming && d?.status!=="已转正式" && <DraftSteps step={step} updating={!!p.canvas} generating={!!generating&&!d}/>}
      {problem && (
        <p className="warn" role="alert">
          {failedGeneration && (d?"调整失败，原草稿已保留。":"生成失败，已保留选区，请重新预览。")}{problem}
        </p>
      )}
      {!d && generating ? (
        <div className="draft-wait" role="status">
          <Loading size={42} />
          <h3>正在生成需求草稿</h3>
          <span>{generating.choice.model} 正在整理 {generating.parts.length} 轮讨论</span>
          <small>无需操作，完成后会自动显示草稿供你审阅。</small>
        </div>
      ) : !d ? (
        <>
          {dock && !card && <fieldset className="draft-selection" disabled={busy}>{dock.selection}</fieldset>}
          {(!dock || !card) && <>
          {!dock && <h3>从讨论生成画布</h3>}
          {dock ? <label className="draft-option">提炼模型{modelPicker}</label> : <>
            <small>只使用勾选的问答。发送前可核对内容和接收方，生成草稿后再确认建立。</small>
            {modelPicker}
          </>}
          <nav className="draft-next">
            {dock && <small role="status">{preparing?<Loading>正在核对接收方，尚未发送…</Loading>:!p.selection.parts.length?"请至少选择一轮讨论":!choice?"请选择提炼模型":"下一步核对内容，确认后才会发送"}</small>}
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
                  await previewMaterials(args);
                })
              }
            >
              {preparing ? <Loading>准备预览中…</Loading> : "预览所选讨论 · "+p.selection.parts.length+" 轮"}
            </button>
            {!dock && manual}
          </nav>
          {dock && !p.canvas && <details>
            <summary>手动填写目标</summary>
            <input aria-label="需求目标" placeholder="用一句话概括需求目标…" value={p.goal} onChange={e=>dock.setGoal(e.target.value)}/>
            {manual}
          </details>}
          </>}
          {card && (
            <article className="draft-review">
              <DraftPreview data={card.data}/>
              <nav>
                <small>发送后将自动生成草稿</small>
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
          {busy && !preparing && !card && <PageLoading variant="section" label="正在读取或保存草稿" />}
          {dock && !card && menu.some(m=>m.status!=="已放弃") && <h3>已保存的草稿</h3>}
          {(!dock || !card) && menu.map((m) =>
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
          {more && (!dock || !card) && (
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
          {dock && d.status==="编辑中" && <small className="draft-help" role="status">
            {preparing?<Loading>正在准备本轮预览…</Loading>:generating?<Loading>正在等待模型回复…</Loading>:d.proposals?.some(x=>x.state==="待核对")?"请先逐条核对修改建议，再预览变更。":d.canvas?"核对草稿后，点击「预览更新」查看差异。":"可直接编辑或继续讨论。核对后点击「预览建立需求」。"}
          </small>}
          {dock && <nav className="draft-meta">
            <button className="link" onClick={()=>void run(()=>open())} disabled={busy} aria-label="返回草稿列表" title="返回草稿列表">
              {d.canvas ? dock.target??"关联已有需求" : "新建需求"} <ChevronRight size={14}/>
            </button>
            <details><summary>来源 · {d.sources.length} 轮对话</summary>
            {d.sources.map((x,i)=><button className="link" key={x.turn} onClick={()=>source(i)}>第 {x.ordinal} 轮</button>)}
            </details>
          </nav>}

          {!dock && <div className="draft-info">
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
          </div>}
          {dock && d.message && <small role="status">{d.reason}</small>}
          {quote && (
            <article>
              <b>第 {quote.source.ordinal} 轮 · {quote.source.side}</b>
              {quote.question && <div className="draft-question">{quote.question}</div>}
              {quote.answer && <Answer text={quote.answer}/>}
              <button className="link" onClick={() => read(undefined)}>
                收起原话
              </button>
            </article>
          )}
          {!dock && d.status === "已转正式" && (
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
            {rows.map(({ item, depth },index) => (
              <div key={item.id}>
                {dock && item.kind!=="目标" && sectionName(item)!==sectionName(rows[index-1]?.item) &&
                  <h3 className="draft-heading" data-pending={item.kind==="待讨论"}>{sectionName(item)}</h3>}
              <DraftRow
                key={item.id + "-" + d.revision}
                compact={!!dock}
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
              </div>
            ))}
            <details open={!dock} className="draft-add"><summary>添加条目</summary>
            <nav>
              <NativeSelect
                aria-label="新增类别"
                value={kind}
                onChange={(e) => category(e.target.value as typeof kind)}
              >
                {draftKinds.slice(1).map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </NativeSelect>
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
            </details>
            {dock && <details><summary>调整与版本</summary>{modelPicker}{undoButton(d)}
              <button className="link" onClick={()=>confirm(!drop)}>放弃草稿</button>
            </details>}
            {!dock && undoButton(d)}
            {dock && d.status==="编辑中" && !dock.confirming ?
              dock.host ? createPortal(adjusting ? composer :
                <button className="link" onClick={()=>adjust(true)}>切换到调整草稿</button>,dock.host) : composer
              : !dock && composer}
            {answer && <article>仅聊天 · 本轮未改草稿<Answer text={answer}/></article>}
            {card?.args.follow && (
              <article className="draft-review" ref={review}>
                <DraftPreview data={card.data}/>
                <nav>
                  {generating ? <span className="draft-progress" role="status"><Loading>正在讨论草稿…</Loading></span> : <>
                  <button
                    className="btn primary"
                    disabled={message.trim() !== card.args.follow.message}
                    onClick={generate}
                  >
                    确认发送本轮
                  </button>
                  <button className="link" onClick={() => show(undefined)}>
                    取消
                  </button></>}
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
            <nav className="draft-footer" hidden={!!dock && (!!card || d.status!=="编辑中")}>
              {dock && <small>{busy ? <Loading /> : <CheckCircle2 size={15}/>} {busy?"处理中…":d.status==="编辑中"?"草稿已保存":d.status} · r{d.revision}</small>}
              <button
                className="btn primary"
                disabled={p.canvas !== d.canvas || d.proposals?.some(x=>x.state==="待核对")}
                onClick={() => p.preview(discussionAction(d))}
              >
                {dock ? <>{d.canvas?"预览更新":"预览建立需求"} <ArrowRight size={15}/></> : "预览确认需求"}
              </button>
            </nav>
            {!dock && <div className="draft-discard">
              <button className="link" onClick={() => confirm(!drop)}>
                放弃草稿
              </button>
            </div>}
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
/** 按实际纳入状态分段，未确认的模型补充不能显示成本期承诺。 */
function sectionName(item?:DraftItem){
  if(!item)return "";
  if(item.kind==="功能")return item.included?"本期范围":"暂不包含";
  if(item.kind==="待讨论")return "待确认";
  if(item.kind==="暂缓")return "暂不包含";
  return item.kind+(["决定","约束"].includes(item.kind)&&!item.included?" · 未纳入":"");
}

/** 单行只编辑本人选中的条目，移动和重命名保留原身份。 */
function DraftRow({
  compact,
  item,
  depth,
  items,
  change,
  sources,
}: {
  compact:boolean;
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
      data-kind={item.kind}
      data-inner={!!parent}
      style={{ marginInlineStart: Math.min(depth, 5) * 16 }}
    >
      {!compact && <>
      <nav>
        <b>{item.kind}</b>
        <small>
          {parent && parent.text + " / "}
          {item.author}
        </small>
        {sources}
      </nav>
      </>}
      {compact ? <Answer text={item.text}/> : <strong>{item.text}</strong>}
      <details>
        <summary title="编辑条目" aria-label={"编辑 "+item.text}>{compact ? <Pencil size={15}/> : "编辑"+(item.included?" · 已纳入":" · 未纳入")}</summary>
        {compact && <>
      <nav>
        <b>{item.kind}</b>
        <small>
          {parent && parent.text + " / "}
          {item.author}
        </small>
        {sources}
      </nav>
        </>}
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
            <NativeSelect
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
            </NativeSelect>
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
                <NativeSelect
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
                </NativeSelect>
                <button
                  className="link"
                  disabled={!text.includes("、")}
                  onClick={() =>
                    change({ op: "拆分", id, parts: text.split("、") })
                  }
                >
                  按顿号拆分
                </button>
                <NativeSelect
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
                </NativeSelect>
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
