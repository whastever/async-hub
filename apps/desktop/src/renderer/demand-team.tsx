import { NativeSelect } from "./native-select";
import { useEffect, useState } from "react";
import type {
  DemandView,
  WorkAttempt,
  WorkMove,
  ReviewRole,
  Team,
  DemandAction,
  Assignment,
} from "../../../../packages/protocol/src";
type Props = {
  v: DemandView;
  a: WorkAttempt;
  preview: (x: DemandAction) => void;
  go: (node: string, turn?: string, part?: "提问" | "回复") => void;
};
/** 以动作号核账；消费记录和模型正文分别展示，不把未知费用按零求和。 */
export function teamBill(v: DemandView, t: Team) {
  const ids = new Set(
    [...t.children, ...(t.retired ?? [])].flatMap((x) =>
      x.action ? [x.action] : [],
    ),
  );
  const rows = [...ids].map((id) => v.deliveries?.find((x) => x.action === id));
  const known = rows.reduce((sum, x) => sum + (x?.usage?.costMicros ?? 0), 0);
  return (
    "已预占 " +
    ids.size +
    " / " +
    t.calls +
    " · 已回执 " +
    rows.filter((x) => x?.state === "待复核").length +
    " · 已知费用 " +
    known +
    " 微单位 · 未知 " +
    rows.filter((x) => x?.usage?.costMicros == null).length +
    " 项"
  );
}
/** 角色和来源按本次授权明确选择，未勾选的资料不随委派发送。 */
export function TeamPanel({ v, a, preview, go }: Props) {
  const t = v.work?.teams?.find((x) => x.attempt === a.id),
    node = a.node,
    n = v.nodes.find((x) => x.id === node)!;
  const state = v.progress.states.find((s) => s.id === node)!;
  const [roles, list] = useState<ReviewRole[]>([]),
    [allowed, allow] = useState<string[]>([]),
    [inputs, include] = useState<number[]>([]),
    [calls, budget] = useState(3),
    [parallel, limit] = useState(1),
    [drafts, edit] = useState<Assignment[]>([]),
    [selected, pick] = useState<string[]>([]),
    [reason, why] = useState(""),
    [proof, evidence] = useState(""),
    [role, choose] = useState(""),
    [error, fail] = useState("");
  const active =
    v.work?.attempts.findLast((x) => x.node === node)?.id === a.id &&
    !a.invalid &&
    v.work?.phase === "推进中" &&
    !state.passed;
  const choices = roles.filter((r) =>
    t?.roles.some((x) => x.id === r.id && x.version === r.version),
  );
  useEffect(() => {
    let open = true;
    void window.hub.call({ op: "reviewList" }).then(
      (x) => {
        if (open) list(x.roles);
      },
      () => {
        if (open) fail("无法读取角色");
      },
    );
    return () => {
      open = false;
    };
  }, [a.id, v.revision]);
  /** 逐次使用与任务推进相同的确认卡。 */
  function send(move: WorkMove) {
    preview({ kind: "推进任务", node, move });
  }
  /** 仅冻结身份与修订，不保存角色持有的其他权限。 */
  function ref({ id, version }: ReviewRole) {
    return { id, version };
  }
  /** 保留所选列表顺序。 */
  function toggle<T>(xs: T[], x: T) {
    return xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x];
  }
  /** 修改独立草稿，不连动已经确认的清单。 */
  function patch(id: string, x: Partial<Assignment>) {
    edit(drafts.map((d) => (d.id === id ? { ...d, ...x } : d)));
  }
  const choice = choices.find((r) => r.id === role);
  const eligible = v.messages.filter(
    (m) =>
      m.room === node &&
      m.question &&
      !m.model &&
      !m.source &&
      !m.archived &&
      !m.gap,
  );
  const pending =
    t?.children.filter(
      (c) => !c.action && !c.manual && !t.checks?.some((q) => q.child === c.id),
    ) ?? [];
  const actions = pending
    .filter((c) => selected.includes(c.id))
    .map((c) => c.id);
  if (!t && (!active || a.state !== "运行")) return null;
  return (
    <details aria-label="协作树">
      <summary>
        只读协作 · 第 {a.generation} 代
        {t ? " · " + t.children.length + " 项" : ""}
      </summary>
      {error && <p role="alert">{error}</p>}
      {!t ? (
        <>
          <p>选择可委派角色与输入。每次外发前仍需确认。</p>
          {roles.map((r) => (
            <label key={r.id}>
              <input
                type="checkbox"
                checked={allowed.includes(r.id)}
                onChange={() => allow(toggle(allowed, r.id))}
              />
              {r.name} v{r.version} · {r.choice?.model ?? "仅人工"}
            </label>
          ))}
          {a.inputs?.map((x, i) => (
            <label key={i}>
              <input
                type="checkbox"
                checked={inputs.includes(i)}
                onChange={() => include(toggle(inputs, i))}
              />
              {v.nodes.find((n) => n.id === x.node)?.name} · {x.field}
            </label>
          ))}
          <label>
            总调用
            <input
              type="number"
              min={1}
              value={calls}
              onChange={(e) => budget(+e.target.value)}
            />
          </label>
          <label>
            并行上限
            <input
              type="number"
              min={1}
              max={3}
              value={parallel}
              onChange={(e) => limit(+e.target.value)}
            />
          </label>
          <button
            className="btn"
            disabled={!allowed.length}
            onClick={() =>
              send({
                op: "授权委派",
                depth: 1,
                calls,
                parallel,
                inputs,
                roles: roles.filter((r) => allowed.includes(r.id)).map(ref),
              })
            }
          >
            授权委派
          </button>
        </>
      ) : (
        <>
          <p>
            {a.mode} · 授权 r{t.revision} · 深度 {t.depth} · 并行 {t.parallel}
          </p>
          <small>{teamBill(v, t)}</small>
          {t.roles.map((x) => (
            <p key={x.id}>
              {choices.find((y) => y.id === x.id)?.name ??
                "历史角色 " + x.id.slice(0, 8)}{" "}
              v{x.version}
            </p>
          ))}
          {!t.children.length && active && (
            <>
              {drafts.map((d) => (
                <article key={d.id}>
                  <input
                    aria-label="子项目标"
                    value={d.goal}
                    onChange={(e) => patch(d.id, { goal: e.target.value })}
                  />
                  <input
                    aria-label="子项交付"
                    value={d.delivery}
                    onChange={(e) => patch(d.id, { delivery: e.target.value })}
                  />
                  <NativeSelect
                    aria-label="委派角色"
                    value={d.role.id}
                    onChange={(e) =>
                      patch(d.id, {
                        role: ref(
                          choices.find((r) => r.id === e.target.value)!,
                        ),
                      })
                    }
                  >
                    {choices.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </NativeSelect>
                  <label>
                    <input
                      type="checkbox"
                      checked={d.required}
                      onChange={() => patch(d.id, { required: !d.required })}
                    />
                    必需项
                  </label>
                  {t.inputs.map((i) => (
                    <label key={i}>
                      <input
                        type="checkbox"
                        checked={d.inputs.includes(i)}
                        onChange={() =>
                          patch(d.id, { inputs: toggle(d.inputs, i) })
                        }
                      />
                      输入 · {a.inputs?.[i].field}
                    </label>
                  ))}
                  {[node, ...(n.requirements ?? [])].map((k) => (
                    <label key={k}>
                      <input
                        type="checkbox"
                        checked={d.acceptance.includes(k)}
                        onChange={() =>
                          patch(d.id, { acceptance: toggle(d.acceptance, k) })
                        }
                      />
                      验收 ·{" "}
                      {k === node
                        ? n.check
                        : v.requirements?.find((x) => x.id === k)?.title}
                    </label>
                  ))}
                  <button
                    className="link"
                    onClick={() => edit(drafts.filter((x) => x !== d))}
                  >
                    移除子项
                  </button>
                </article>
              ))}
              <button
                className="btn"
                disabled={!choices.length || drafts.length >= 3}
                onClick={() =>
                  edit([
                    ...drafts,
                    {
                      id: crypto.randomUUID(),
                      parent: a.id,
                      goal: n.goal,
                      delivery: n.delivery,
                      required: true,
                      acceptance: [node, ...(n.requirements ?? [])],
                      inputs: [],
                      role: ref(choices[0]),
                    },
                  ])
                }
              >
                添加子项
              </button>
              <button
                className="btn"
                disabled={!drafts.length}
                onClick={() => send({ op: "委派清单", children: drafts })}
              >
                确认委派清单
              </button>
            </>
          )}
          {t.children.length > 0 && active && (
            <>
              <input
                aria-label="协作核对说明"
                placeholder="复核、改派或接管理由"
                value={reason}
                onChange={(e) => why(e.target.value)}
              />
              <NativeSelect
                aria-label="改派角色"
                value={role}
                onChange={(e) => choose(e.target.value)}
              >
                <option value="">本人接管</option>
                {choices.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </NativeSelect>
              {state.output && (
                <NativeSelect
                  aria-label="子项证据"
                  value={proof}
                  onChange={(e) => evidence(e.target.value)}
                >
                  <option value="">选择采纳后新增的人工记录</option>
                  {eligible.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.question.slice(0, 60)}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </>
          )}
          {[...t.children, ...(t.retired ?? [])].map((c) => {
            const receipt = v.deliveries?.find((x) => x.action === c.action),
              history = t.checks?.filter((x) => x.child === c.id),
              retired = t.retired?.find((x) => x.id === c.id);
            const last = history?.findLast((x) => x.version === state.output);
            return (
              <article key={c.id}>
                <strong>
                  {retired ? "已改派" : c.required ? "必需" : "参考"} · {c.goal}
                </strong>
                <p>
                  {c.delivery} ·{" "}
                  {c.manual
                    ? "本人"
                    : (choices.find((x) => x.id === c.role.id)?.name ??
                        c.role.id.slice(0, 8)) +
                      " v" +
                      c.role.version}{" "}
                  · {receipt?.state ?? "未发出"}
                </p>
                <small>
                  {c.acceptance
                    .map((k) =>
                      k === node
                        ? n.check
                        : v.requirements?.find((x) => x.id === k)?.title,
                    )
                    .join("、")}{" "}
                  · 输入{" "}
                  {c.inputs.map((i) => a.inputs?.[i].field).join("、") || "无"}
                </small>
                {retired && <p>{retired.reason}</p>}
                {receipt && (
                  <details>
                    <summary>子回执 · {receipt.action.slice(0, 8)}</summary>
                    <small>
                      输入 {receipt.usage?.input ?? "未知"} · 输出{" "}
                      {receipt.usage?.output ?? "未知"} · 费用{" "}
                      {receipt.usage?.costMicros ?? "未知"}
                    </small>
                    <pre>{receipt.answer}</pre>
                  </details>
                )}
                {history?.map((x) => (
                  <p key={x.revision}>
                    v{x.version} · {x.result} · {x.reason}{" "}
                    {x.proof && (
                      <button
                        className="link"
                        onClick={() => go(node, x.proof, "提问")}
                      >
                        定位子项证据
                      </button>
                    )}
                  </p>
                ))}
                {!retired && active && (
                  <>
                    {pending.includes(c) && (
                      <label>
                        <input
                          type="checkbox"
                          checked={selected.includes(c.id)}
                          onChange={() => pick(toggle(selected, c.id))}
                        />
                        本次派发
                      </label>
                    )}
                    <nav>
                      <button
                        className="btn"
                        disabled={!reason.trim()}
                        onClick={() =>
                          send({
                            op: "改派子项",
                            child: c.id,
                            role: choice ? ref(choice) : null,
                            reason,
                          })
                        }
                      >
                        {choice ? "改派" : "本人接管子项"}
                      </button>
                      {state.output &&
                        (["通过", "缺证", "不通过", "冲突"] as const).map(
                          (result) => (
                            <button
                              key={result}
                              className="btn"
                              disabled={
                                !reason.trim() || (result === "通过" && !proof)
                              }
                              onClick={() =>
                                send({
                                  op: "复核子项",
                                  child: c.id,
                                  result,
                                  reason,
                                  version: state.output!,
                                  proof: proof || undefined,
                                })
                              }
                            >
                              子项{result}
                            </button>
                          ),
                        )}
                    </nav>
                  </>
                )}
                {!retired && last?.result === "通过" && (
                  <button
                    className="link"
                    onClick={() =>
                      preview({
                        kind: "记录",
                        room: v.id,
                        question: "协作摘要 · " + n.name + " · " + c.goal,
                        answer: last.reason,
                      })
                    }
                  >
                    预览摘要至主对话
                  </button>
                )}
              </article>
            );
          })}
          {!!pending.length && active && (
            <button
              className="btn"
              disabled={!actions.length}
              onClick={() => send({ op: "派发协作", ids: actions })}
            >
              预览派发协作
            </button>
          )}
        </>
      )}
    </details>
  );
}
