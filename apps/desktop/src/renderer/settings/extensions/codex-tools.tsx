import { Loading } from "../../shared/loading";
import { useState } from "react";
import type {
  CodexTool,
  CodexToolRef,
  ToolReview,
  Prefs,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../../shared/components";

/** 只保存选择标识，不把工具定义、认证或执行参数带进草稿。 */
function reference({ source, key, name, label }: CodexTool): CodexToolRef {
  return { source, key, name, label };
}

/** 手动和模型调用共用目标、风险标注和逐项参数预览。 */
function Preview({
  tool,
  args,
  readOnly,
}: {
  tool: CodexToolRef;
  args: string;
  readOnly: boolean;
}) {
  return (
    <>
      <strong>
        {tool.label} · {tool.name}
      </strong>
      <span className={readOnly ? "" : "warn"}>
        {readOnly ? "服务标注为只读" : "可能修改外部数据或产生费用"}
      </span>
      <small>来源与定义 · {tool.key.slice(0, 12)}　最终参数</small>
      <pre>{args}</pre>
    </>
  );
}

type Rules = NonNullable<Prefs["codexToolRules"]>[string];
/** 只在用户主动连接时读取本机工具，预览后锁定参数，手动结果不交给模型。 */
export function ToolPanel({
  source,
  choose,
  rules,
  setRule,
}: {
  rules?: Rules;
  setRule?: (key: string, rule: Rules[string]) => void;
  source: string;
  choose?: (tool: CodexToolRef) => void;
}) {
  const [tools, list] = useState<CodexTool[]>(),
    [busy, wait] = useState(false),
    [message, show] = useState(""),
    [changes, compare] = useState<string[]>([]),
    [key, pick] = useState(""),
    [args, edit] = useState("{}"),
    [preview, review] = useState(""),
    [result, display] = useState("");
  const tool = tools?.find((t) => t.key === key) ?? tools?.[0];
  const rule = tool ? (rules?.[tool.ruleKey] ?? "default") : "default";
  /** 切换工具时清理上个目标的参数和结果。 */
  function reset() {
    edit("{}");
    show("");
    review("");
    display("");
  }
  /** 连接本机配置的服务，读取当前可见工具。 */
  async function load() {
    reset();
    wait(true);
    list(undefined);
    pick("");
    try {
      const fresh = await window.hub.call({
        op: "chatCodexTools",
        source,
        manage: !!setRule,
      });
      if (tools) {
        const diff: string[] = [];
        for (const t of fresh) {
          const prior = tools.find((x) => x.name === t.name);
          if (!prior) diff.push("新增 · " + t.name);
          else if (prior.key !== t.key || prior.reusable !== t.reusable)
            diff.push(
              "来源、定义或授权变化 · " +
                t.name +
                " · " +
                (prior.readOnly ? "只读" : "可能写入") +
                " → " +
                (t.readOnly ? "只读" : "可能写入"),
            );
        }
        for (const t of tools)
          if (!fresh.some((x) => x.name === t.name))
            diff.push("已不可用 · " + t.name);
        compare(diff);
      } else compare([]);
      list(fresh);
    } catch (e) {
      show((e as Error).message);
    } finally {
      wait(false);
    }
  }
  /** 预览只接受 JSON 对象，服务端会在执行前再次校验。 */
  function prepare() {
    try {
      const value = JSON.parse(args);
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error();
      show("");
      display("");
      review(JSON.stringify(value, null, 2));
    } catch {
      show("请输入有效的 JSON 对象");
    }
  }
  /** 仅提交预览中的参数，失败后需重新预览。 */
  async function execute() {
    if (!tool || busy || !preview) return;
    wait(true);
    try {
      display(
        await window.hub.call({
          op: "chatToolManual",
          tool: reference(tool),
          arguments: preview,
          confirmed: true,
        }),
      );
    } catch (e) {
      show((e as Error).message);
    } finally {
      review("");
      wait(false);
    }
  }
  return (
    <section className="orbit-tools">
      <small>
        连接可能启动本机配置的程序或访问外部服务。请仅连接可信来源。
      </small>
      <div className="line">
        <button className="btn" disabled={busy || !!preview} onClick={load}>
          {busy ? (
            <Loading>处理中…</Loading>
          ) : tools ? (
            "刷新工具"
          ) : (
            "连接并读取工具"
          )}
        </button>
        {setRule && (
          <button
            className="link"
            disabled={busy}
            onClick={() =>
              window.hub.call({ op: "chatToolRevoke", source }).then(
                () => show("已撤销此来源的会话授权"),
                (e) => show(e.message),
              )
            }
          >
            撤销会话授权
          </button>
        )}
      </div>
      {tools && changes.length > 0 && (
        <details>
          <summary>刷新后 · {changes.length} 项变化</summary>
          {changes.map((c) => (
            <p key={c}>{c}</p>
          ))}
        </details>
      )}
      {tools && !tools.length && (
        <small>没有可用工具，请检查连接及只读限制。</small>
      )}
      {tool &&
        (!preview ? (
          <>
            <NativeSelect
              disabled={busy}
              aria-label="选择工具"
              value={tool.key}
              onChange={(e) => {
                reset();
                pick(e.target.value);
              }}
            >
              {tools?.map((t) => (
                <option value={t.key} key={t.key}>
                  {t.name} · {t.readOnly ? "只读" : "需确认"}
                </option>
              ))}
            </NativeSelect>
            <span>{tool.description}</span>
            {setRule && (
              <label>
                此工具的权限
                <NativeSelect
                  aria-label="此工具的权限"
                  value={rule}
                  onChange={(e) => {
                    reset();
                    setRule(tool.ruleKey, e.target.value as Rules[string]);
                  }}
                >
                  <option value="default">
                    默认 · 调用前确认，符合条件时可授权本对话
                  </option>
                  <option value="ask">始终逐次确认</option>
                  <option value="deny">禁止调用</option>
                </NativeSelect>
              </label>
            )}
            {rule !== "deny" && (
              <>
                {choose && (
                  <button
                    className="btn primary"
                    disabled={busy}
                    onClick={() => choose(reference(tool))}
                  >
                    用于本轮对话
                  </button>
                )}
                <details>
                  <summary>参数说明</summary>
                  <pre>{JSON.stringify(JSON.parse(tool.schema), null, 2)}</pre>
                </details>
                <small>
                  直接调用 · 参数发往目标服务，结果仅在此处显示。请勿填写凭据。
                </small>
                <textarea
                  value={args}
                  rows={4}
                  aria-label="工具参数"
                  onChange={(e) => edit(e.target.value)}
                />
                <button className="btn" onClick={prepare}>
                  预览调用
                </button>
              </>
            )}
          </>
        ) : (
          <>
            <Preview tool={tool} args={preview} readOnly={tool.readOnly} />
            <div className="line">
              <button
                disabled={busy}
                className="btn"
                onClick={() => review("")}
              >
                取消
              </button>
              <button disabled={busy} className="btn primary" onClick={execute}>
                确认调用
              </button>
            </div>
          </>
        ))}
      {message && <span role="status">{message}</span>}
      {result && <pre aria-label="调用结果">{result}</pre>}
    </section>
  );
}

/** 用本轮随机标识回复审批，切换对话或重复点击都不会放行其他请求。 */
export function ToolApproval({
  id,
  review,
}: {
  id: string;
  review: ToolReview;
}) {
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  /** 审批决定由引擎验证并一次性消费。 */
  async function decide(decision: "deny" | "once" | "session") {
    if (busy) return;
    wait(true);
    try {
      await window.hub.call({
        op: "chatToolDecision",
        id,
        turnId: review.turnId,
        nonce: review.nonce,
        decision,
      });
    } catch (e) {
      fail((e as Error).message);
      wait(false);
    }
  }
  return (
    <Sheet center title="允许调用工具？" close={() => decide("deny")}>
      <div className="orbit-tools">
        <Preview
          tool={review.tool}
          args={review.arguments}
          readOnly={review.readOnly}
        />
        <small>
          参数将发往目标服务，返回内容会交给 OpenAI。
          {review.reusable &&
            "允许本对话后，此工具使用不同参数也可直接调用，直到撤销授权或重启 Orbit。"}
        </small>
        <div className="line">
          <button
            disabled={busy}
            className="btn"
            onClick={() => decide("deny")}
          >
            拒绝
          </button>
          {review.reusable && (
            <button
              disabled={busy}
              className="btn"
              onClick={() => decide("session")}
            >
              允许本对话
            </button>
          )}
          <button
            disabled={busy}
            className="btn primary"
            onClick={() => decide("once")}
          >
            仅允许一次
          </button>
        </div>
        {error && <span role="alert">{error}</span>}
      </div>
    </Sheet>
  );
}
