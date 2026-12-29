import { useContext, useState, type ReactNode } from "react";
import { DesktopPrefs } from "./desktop-preferences";
import { formatDocumentInput } from "./smart-punctuation";
import { ChevronRight, CircleHelp, FileText, Network } from "lucide-react";
import type {
  DemandAction,
  DemandAnnotation,
  DemandCitation,
  DemandNode,
  DemandView,
} from "../../../../packages/protocol/src";
import {
  outlineFields,
  parseOutline,
  type OutlineItem,
} from "../../../../packages/protocol/src/demand-outline";
import { inheritedScopes, missingClauses } from "../../../../packages/protocol/src/demand-manuscript";
import { Sheet } from "./components";
import { editNode } from "./demand-map";

export type Writing = {
  mode: "文案" | "编辑" | "批注" | "决定";
  origin?: DemandAnnotation;
  node?: DemandNode;
  source?: DemandCitation;
  at?: number;
  text?: string;
  reply?: DemandAnnotation;
  question?: boolean;
};

const example = `# 消息中心
目标：让用户及时看到未读消息
范围：首版只做站内通知
交付：可使用的消息中心
验收：阅读后未读数即时更新
待澄清：已读状态是否跨设备同步？
- 消息列表
  交付：列表页面
  验收：最新消息排在最前
  - 空状态
- 未读提醒`;

/** 预演新层级和当前节点会覆盖的字段，实际提交仍由引擎重新解析。 */
function OutlinePreview({
  rows,
  node,
  inherited,
}: {
  rows: OutlineItem[];
  node?: DemandNode;
  inherited?: string;
}) {
  // 预览按提交后的父子关系核对范围，子项可以沿用上级的约束。
  const scopes:string[] = [];
  const gaps=rows.map((row,index)=>{
    const fields=index ? row : {...node,...row};
    const parent=index ? scopes[row.parent] : inherited;
    scopes.push(fields.scope?.trim() || parent || "");
    return missingClauses(fields,parent);
  });
  return (
    <div className="dm-outline-preview" aria-label="识别结果">
      <strong>
        <Network size={16} /> 将新增 {rows.length - 1} 个子项
      </strong>
      {rows.map((row, index) => (
        <div
          className="dm-outline-item"
          key={index}
          style={{ marginLeft: Math.min(row.depth, 8) * 14 }}
        >
          <b>
            {row.depth > 0 && <ChevronRight size={13} />}
            {row.name || node?.name || row.goal?.split("\n")[0]}
          </b>
          {(["goal", "scope", "delivery", "check"] as const).map(
            (key) =>
              row[key] && (
                <p key={key}>
                  {outlineFields[key]} · {row[key]}
                  {!index && node?.[key] && node[key] !== row[key] && (
                    <em>将替换原{outlineFields[key]}</em>
                  )}
                </p>
              ),
          )}
          {gaps[index].map(label=><em key={String(label)}>待补{label}　</em>)}
          {row.questions.map((q, i) => (
            <p key={i}>
              <CircleHelp size={13} /> {q}
            </p>
          ))}
        </div>
      ))}
    </div>
  );
}

/** 编辑、粘贴文案和本机批注共用原节点与原话定位。返回编辑时保留输入和预览基准。 */
export function DemandWriter({
  writing,
  v,
  project,
  scope,
  card,
  error,
  disabled,
  preview,
  close,
}: {
  writing: Writing;
  v?: DemandView;
  project?: string;
  scope: string;
  card?: ReactNode;
  error: string;
  disabled: boolean;
  preview: (a: DemandAction, immediate?: boolean) => void;
  close: () => void;
}) {
  const { node, mode, source, reply } = writing;
  const { smartPunctuation } = useContext(DesktopPrefs);
  const [body, setBody] = useState(writing.text ?? "");
  const [replacing,toggle]=useState(false),[find,search]=useState(""),[replacement,fill]=useState("");
  const [question, ask] = useState(!!writing.question);
  const [reason, explain] = useState("");
  const [edited, edit] = useState(node);
  const [base, compare] = useState(v?.revision ?? 0);
  const [changed, dirty] = useState(false);
  const current = v?.nodes.find((n) => n.id === node?.id);
  const outdated = !!node && mode !== "批注" && base !== v?.revision;
  const title =
    mode === "文案"
      ? "文案建图"
      : mode === "编辑"
        ? "编辑需求"
        : mode === "决定"
          ? "记录决定"
          : reply
            ? "回应问题"
            : "补充想法";
  let rows: OutlineItem[] = [],
    issue = "";
  if (mode === "文案" && body.trim()) {
    try {
      rows = parseOutline(body, !node, scope);
    } catch (e) {
      issue = e instanceof Error ? e.message : "请检查文案";
    }
  }
  const valid =
    mode === "编辑"
      ? !!edited?.name.trim() &&
        (!!edited.parent || !!edited.goal.trim()) &&
        changed
      : !!body.trim() && !issue;
  /** 只覆盖用户改过的字段，不能把打开弹窗时的执行配置写回新版本。 */
  function submit() {
    if (disabled || !valid || outdated) return;
    if (mode === "文案") {
      preview(
        node
          ? { kind: "整理文稿", node: node.id, outline: body, source }
          : {
              kind: "新建",
              goal: rows[0].goal!,
              scope,
              project,
              outline: body,
            },
      );
    } else if (mode === "决定" && node) {
      preview({
        kind: "记录",
        room: node.id,
        question: body,
        answer: "",
        decision: { annotation: writing.origin?.id, reason },
      });
    } else if (mode === "批注" && node && v) {
      preview(
        {
          kind: "批注",
          category: reply ? "回应" : question ? "待澄清" : "补充",
          node: node.id,
          text: body,
          at: writing.at ?? base,
          replyTo: reply?.id,
          source,
        },
        true,
      );
    } else if (current && edited && node) {
      const merged = { ...current };
      for (const key of Object.keys(
        outlineFields,
      ) as (keyof typeof outlineFields)[])
        if (edited[key] !== node[key]) merged[key] = edited[key];
      preview(editNode(merged));
    }
  }
  return (
    <Sheet
      center
      wide={mode === "文案"}
      title={title}
      dirty={changed && !card}
      close={close}
      foot={
        !card && (
          <>
            <span className="dm-writer-hint">
              {mode === "批注"
                ? "仅存本机，不会发送给模型或更改验收"
                : "只在本机预览，采纳后生效"}
            </span>
            <button
              className="btn primary"
              disabled={disabled || !valid || outdated || (!!node && !current)}
              onClick={submit}
            >
              {mode === "批注"
                ? "保存到节点"
                : mode === "编辑"
                  ? "预览修改"
                  : mode === "决定"
                    ? "预览决定"
                    : "预览建图"}
            </button>
          </>
        )
      }
    >
      <div
        className="dm-writer"
        onInputCapture={smartPunctuation ? formatDocumentInput : undefined}
      >
        <div className="dm-write-target">
          <FileText size={15} />
          {node?.name ?? "建立独立需求"}
          {node && (
            <small>
              r{writing.at ?? base}
              {source && " · 来自" + source.part}
            </small>
          )}
        </div>
        {error && (
          <p className="warn" role="alert">
            {error}
          </p>
        )}
        {card || (
          <>
            {outdated && (
              <p role="alert">
                画布已更新。保留输入，下一步请核对最新差异。{" "}
                <button className="link" onClick={() => compare(v!.revision)}>
                  基于 r{v?.revision} 重新预览
                </button>
              </p>
            )}
            {mode === "文案" ? (
              <div className="dm-outline-grid">
                <div>
                  <label htmlFor="dm-outline">粘贴文案或写下大纲</label>
                  <button className="link" data-replace onClick={()=>toggle(!replacing)}>查找并替换</button>
                  {replacing&&<div className="pref-toolbar">
                    <input autoFocus className="input" aria-label="查找文案" value={find} onChange={e=>search(e.target.value)} />
                    <input className="input" aria-label="替换文案" value={replacement} onChange={e=>fill(e.target.value)} />
                    <button className="btn" disabled={!find||!body.includes(find)} onClick={()=>{dirty(true);setBody(body.replace(find,()=>replacement))}}>替换下一处</button>
                  </div>}
                  <textarea
                    id="dm-outline"
                    autoFocus
                    value={body}
                    placeholder={
                      node
                        ? example.slice(example.indexOf("- 消息列表"))
                        : example
                    }
                    onChange={(e) => {
                      dirty(true);
                      setBody(e.target.value);
                    }}
                  />
                  <p>
                    用「-
                    」列出子项，缩进建立下一级。目标、范围、交付、验收和待澄清可分行写在对应节点下。
                  </p>
                  {node && (
                    <p>
                      首个子项前的正文会更新当前目标。只加子项时，请直接从列表开始。
                    </p>
                  )}
                  {!body && (
                    <button
                      className="link"
                      onClick={() => {
                        dirty(true);
                        setBody(
                          node
                            ? example.slice(example.indexOf("- 消息列表"))
                            : example,
                        );
                      }}
                    >
                      填入示例
                    </button>
                  )}
                </div>
                {issue && (changed || body.trim() !== "-") ? (
                  <p className="warn" role="alert">
                    {issue}
                  </p>
                ) : rows.length ? (
                  <OutlinePreview rows={rows} node={current} inherited={current && v ? inheritedScopes(v.nodes).get(current.id) : undefined} />
                ) : (
                  <div className="dm-outline-empty">
                    <Network size={27} />
                    在这里核对层级与内容
                  </div>
                )}
              </div>
            ) : mode === "编辑" && edited ? (
              <div className="dm-write-fields">
                {(
                  Object.keys(outlineFields) as (keyof typeof outlineFields)[]
                ).map((key) => (
                  <label key={key}>
                    {outlineFields[key]}
                    <textarea
                      aria-label={outlineFields[key]}
                      rows={key === "name" ? 1 : 3}
                      maxLength={key === "name" ? 180 : 4000}
                      value={edited[key]}
                      placeholder={
                        key === "check"
                          ? "如何判断这项需求已经满足？"
                          : "填写" + outlineFields[key]
                      }
                      onChange={(e) => {
                        dirty(true);
                        edit({ ...edited, [key]: e.target.value });
                      }}
                    />
                  </label>
                ))}
              </div>
            ) : mode === "决定" ? (
              <div className="dm-write-fields">
                <label>
                  决定内容
                  <textarea
                    aria-label="决定内容"
                    rows={4}
                    autoFocus
                    maxLength={4000}
                    value={body}
                    placeholder="本次确定了什么？"
                    onChange={(e) => {
                      dirty(true);
                      setBody(e.target.value);
                    }}
                  />
                </label>
                <label>
                  决定依据
                  <textarea
                    aria-label="决定依据"
                    rows={3}
                    maxLength={4000}
                    value={reason}
                    placeholder="为什么这样选择？"
                    onChange={(e) => {
                      dirty(true);
                      explain(e.target.value);
                    }}
                  />
                </label>
                <p>
                  采纳后会向该节点主线追加一轮记录，决定及理由会用于后续讨论和执行。
                </p>
              </div>
            ) : (
              <>
                {reply ? (
                  <blockquote>{reply.text}</blockquote>
                ) : (
                  <div className="dm-segments">
                    <button aria-pressed={!question} onClick={() => ask(false)}>
                      补充
                    </button>
                    <button aria-pressed={question} onClick={() => ask(true)}>
                      待澄清
                    </button>
                  </div>
                )}
                <textarea
                  autoFocus
                  aria-label="批注内容"
                  maxLength={4000}
                  rows={5}
                  value={body}
                  placeholder={
                    reply
                      ? "写下回应，原问题会保留"
                      : question
                        ? "还有什么需要确认？"
                        : "记下想法、限制或新的发现…"
                  }
                  onChange={(e) => {
                    dirty(true);
                    setBody(e.target.value);
                  }}
                />
              </>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
