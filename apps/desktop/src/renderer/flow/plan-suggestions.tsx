import { useMemo, useState } from "react";
import {
  localSuggestion,
  readSuggestions,
  reviewSuggestions,
  suggestionLines,
  suggestionPrompt,
  type AgentConfig,
  type FlowPlan,
  type FlowSkill,
  type ChatChoice,
  type StepChange,
} from "@orbit/protocol";
import { Sheet } from "../shared/components";
import { ModelConsent } from "../settings/models/model-consent";
import { ProposalGraph } from "./plan-starter";
import { reason } from "../connections/auth";
const { call } = window.hub;
/** 单次模型对话只负责提出建议，阅读、勾选、采用、保存和授权是不同操作。 */
export function PlanSuggestions({
  plan,
  base,
  agents,
  book,
  close,
  adopt,
}: {
  plan: FlowPlan;
  base: FlowPlan;
  agents: AgentConfig[];
  book: FlowSkill[];
  close: () => void;
  adopt: (next: FlowPlan) => void;
}) {
  const [source, write] = useState(""),
    [preview, confirm] = useState(false),
    [thread, bind] = useState(""),
    [notice, say] = useState(""),
    [rows, load] = useState<StepChange[]>([]),
    [selected, choose] = useState<string[]>([]);
  const result = useMemo(() => {
    try {
      return {
        view: reviewSuggestions(
          plan,
          rows.filter((r) => selected.includes(r.id)),
          agents,
          book,
        ),
      };
    } catch (e) {
      return { error: reason(e) };
    }
  }, [plan, agents, book, rows, selected]);
  /** 编辑、替换或重新读取文本时清空旧勾选，防止沿用确认。 */
  function setText(text: string) {
    write(text);
    say("");
    load([]);
    choose([]);
  }
  /** 只在用户明确点解析后接纳结构化片段，错误保留输入。 */
  function parse() {
    try {
      load(readSuggestions(source));
      choose([]);
      say("");
    } catch (e) {
      say(reason(e));
    }
  }
  /** 通过原有模型确认页发起不带附件、历史和工具的新对话。 */
  async function send(choice: ChatChoice, text: string) {
    const id = await call({
      op: "chatSendPreview",
      choice,
      text,
    });
    bind(id);
    say("已建立单独会话。生成完成后读取首轮建议，不会自动采纳。");
  }
  /** 明确读取完成的第一轮，后续聊天和未完成的回复均不会被代入。 */
  async function receive() {
    try {
      const turn = (await call({ op: "chatRead", id: thread })).turns[0];
      if (turn?.status !== "已完成") return say(turn?.status ?? "等待模型回复");
      if (source && source !== turn.reply)
        return say("建议输入区已有内容。请保留或清空后再读取回复。");
      setText(turn.reply);
      say("已读取首轮建议，请检查后点解析建议。");
    } catch (e) {
      say(reason(e));
    }
  }
  const view = result.view;
  return (
    <Sheet
      center
      wide
      title="审阅节点变更"
      close={close}
      dirty={!!source}
      foot={
        <>
          <button className="btn" onClick={close}>
            全部退回
          </button>
          <button
            className="btn primary"
            disabled={!view || !selected.length || !!view.blockers.length}
            onClick={() => {
              if (view) adopt(view.plan);
            }}
          >
            采纳所选 · {selected.length}
          </button>
        </>
      }
    >
      <div className="flow-confirm desk-form dev-form">
        <p>
          仅可改动独立人工补充验证。默认不选，勾选后查看新图。采纳只改本机草稿，可在画布撤销。模型调用需单独确认，可能产生费用。
        </p>
        <div className="desk-actions">
          <button
            className="btn"
            disabled={!!source}
            onClick={() =>
              setText(JSON.stringify([localSuggestion(plan)], null, 2))
            }
          >
            载入本地示例
          </button>
          <button className="btn" onClick={() => confirm(true)}>
            预览模型请求
          </button>
          {thread && (
            <button className="btn" onClick={receive}>
              读取首轮建议
            </button>
          )}
        </div>
        <label>
          建议 JSON 数组
          <textarea
            rows={5}
            value={source}
            aria-label="建议 JSON 数组"
            placeholder="粘贴建议，或先载入本地示例。不会自动发送。"
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <div>
          <button className="btn" onClick={parse} disabled={!source.trim()}>
            解析建议
          </button>
        </div>
        {notice && (
          <div role="status" className="note">
            {notice}
          </div>
        )}
        {rows.map((row) => {
          const target = plan.nodes.find((n) => n.id === row.id),
            prior = base.nodes.find((n) => n.id === row.id);
          const modified =
            !!target && JSON.stringify(target) !== JSON.stringify(prior);
          const picked = selected.includes(row.id);
          const basis = plan.seedTrace?.items.find((x) => x.id === row.basis);
          return (
            <section key={row.id} className="flow-box">
              <div className="desk-actions">
                <b>
                  {{ add: "新增", edit: "修改", remove: "移除" }[row.op]} ·{" "}
                  {target?.name ?? row.id}
                </b>
                <button
                  className="btn"
                  aria-pressed={picked}
                  onClick={() =>
                    choose(
                      picked
                        ? selected.filter((id) => id !== row.id)
                        : [...selected, row.id],
                    )
                  }
                >
                  {picked ? "退回此项" : "选入此项"}
                </button>
              </div>
              <p>
                {row.why} · 依据 {row.basis}　
                {row.basis === "goal"
                  ? plan.goal
                  : (basis?.text ?? "未找到原文")}
              </p>
              {modified && (
                <p className="warn">
                  该节点有手工修改，核对以下覆盖内容后再选入。
                </p>
              )}
              {suggestionLines(plan, row).map((line) => (
                <p key={line}>{line}</p>
              ))}
            </section>
          );
        })}
        {result.error && (
          <div className="warn" role="alert">
            {result.error}
          </div>
        )}
        {view?.blockers.map((x, i) => (
          <div className="warn" role="alert" key={i}>
            {x.node} · {x.reason}
          </div>
        ))}
        {view && !!rows.length && (
          <ProposalGraph
            agents={agents}
            issues={view.issues}
            plan={view.plan}
            changed={selected}
          />
        )}
        {preview && (
          <ModelConsent
            close={() => confirm(false)}
            send={send}
            text={suggestionPrompt(plan, agents)}
          />
        )}
      </div>
    </Sheet>
  );
}
