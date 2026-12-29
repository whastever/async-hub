import { useState } from "react";
import type {
  DemandAction,
  DemandTurn,
  DemandView,
} from "../../../../packages/protocol/src";
import { openQuestions } from "../../../../packages/protocol/src/demand-manuscript";

/** 只把勾选的内容交给引擎预览。问题及其回应留在本机，确认决定时明确展示原话。 */
export function Suggestions({
  v,
  turn,
  disabled,
  preview,
}: {
  v: DemandView;
  turn: DemandTurn;
  disabled: boolean;
  preview: (a: DemandAction) => void;
}) {
  const proposal = turn.canvas;
  const [skipped, skip] = useState<string[]>([]);
  const [record, choose] = useState(false);
  const [reason, setReason] = useState(
    proposal?.kind === "待确认" ? (proposal.reason ?? "") : "",
  );
  const [previous, replace] = useState("");
  const [owners, assign] = useState<Record<number, string>>({});
  const [answers, answer] = useState<Record<string, string>>({});
  const [links, link] = useState<Record<string, string>>({});
  if (proposal?.kind !== "待确认") return null;
  const nodes = new Map(v.nodes.map((n) => [n.id, n]));
  const available = new Map(v.nodes.map((n) => [n.id, n.name]));
  const changes = proposal.changes.filter((s, i) => {
    if (skipped.includes("c" + i)) return false;
    if (s.op === "新增") {
      if (!available.has(s.parent)) return false;
      available.set(s.id, s.name);
    } else if (s.op === "删除") available.delete(s.node);
    else if (s.op === "调整" && s.name) available.set(s.node, s.name);
    return true;
  });
  const pending = openQuestions(v.annotations).filter((q) =>
    available.has(q.node),
  );
  const questions = (proposal.questions ?? []).map((q, i) => ({
    ...q,
    i,
    node: owners[i] ?? q.node,
  }));
  /** 已有同节点同内容的疑问不重复记入，仍可将建议改挂到需要它的节点。 */
  const duplicate = (q: { node: string; text: string }) =>
    pending.some((p) => p.node === q.node && p.text === q.text);
  const relevant = questions.filter(
    (q) =>
      available.has(q.node) && !duplicate(q) && !skipped.includes("q" + q.i),
  );
  const marks = v.marks.filter(
    (m) =>
      m.room === turn.room &&
      !m.name &&
      !v.work?.replaced.some((r) => r.previous === m.id),
  );
  const unlinked = Array.from(available).filter(
    ([id]) =>
      id !== v.id &&
      !nodes.get(id)?.requirements?.length &&
      !nodes.get(id)?.binding,
  );
  const replies = pending
    .filter((q) => answers[q.id] != null)
    .map((q) => ({ question: q.id, text: answers[q.id] }));
  const requirements = unlinked
    .filter(([id]) => links[id] != null)
    .map(([node]) => ({ node, title: links[node] }));
  const count =
    changes.length +
    relevant.length +
    replies.length +
    requirements.length +
    Number(record);
  const invalid =
    (record && !reason.trim()) ||
    replies.some((x) => !x.text.trim()) ||
    requirements.some((x) => !x.title.trim());
  /** 取消父项后子项随之暂停，重新选回时保留原选择。 */
  function toggle(key: string) {
    skip((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  }
  /** 回应仅预填本人本轮原话，可在本机改写或取消。 */
  function edit(map: Record<string, string>, key: string, value?: string) {
    const copy = { ...map };
    if (value === undefined) delete copy[key];
    else copy[key] = value;
    return copy;
  }
  return (
    <section className="dm-suggestions" aria-label="讨论建议">
      <details>
        <summary>
          核对建议 · {proposal.changes.length} 项变更
          {questions.length > 0 ? " · " + questions.length + " 个新问题" : ""}
          {pending.length > 0 ? " · " + pending.length + " 项待回应" : ""}
        </summary>
        {proposal.changes.map((s, i) => {
          const key = "c" + i;
          const name =
            s.op === "新增"
              ? s.name
              : s.op === "合并"
                ? s.name
                : nodes.get(s.node)?.name;
          return (
            <label key={key}>
              <input
                type="checkbox"
                checked={changes.includes(s)}
                disabled={s.op === "新增" && !available.has(s.parent)}
                onChange={() => toggle(key)}
              />
              <span>
                {s.op} · {name}
              </span>
            </label>
          );
        })}
        {questions.map((q) => (
          <div key={q.i}>
            <label>
              <input
                type="checkbox"
                checked={relevant.includes(q)}
                disabled={!available.has(q.node) || duplicate(q)}
                onChange={() => toggle("q" + q.i)}
              />
              <span>
                {duplicate(q) ? "已有同名问题" : "待澄清"} ·{" "}
                {available.get(q.node) ?? "需选中所属节点"}
                <br />
                {q.text}
              </span>
            </label>
            <select
              aria-label={"问题归属 · " + q.text}
              value={q.node}
              onChange={(e) => assign({ ...owners, [q.i]: e.target.value })}
            >
              {!available.has(q.node) && (
                <option value={q.node}>请选择所属节点</option>
              )}
              {Array.from(available).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        ))}
        {pending.length > 0 && (
          <p>本轮回答了哪些问题？勾选后核对回应，仅在本机保存。</p>
        )}
        {pending.map((q) => (
          <div key={q.id}>
            <label>
              <input
                type="checkbox"
                checked={answers[q.id] != null}
                onChange={(e) =>
                  answer(
                    edit(
                      answers,
                      q.id,
                      e.target.checked
                        ? turn.audit
                          ? ""
                          : turn.question.slice(0, 4000)
                        : undefined,
                    ),
                  )
                }
              />
              <span>
                回应 · {available.get(q.node)}
                <br />
                {q.text}
              </span>
            </label>
            {answers[q.id] != null && (
              <textarea
                aria-label={"回应 " + q.text}
                maxLength={4000}
                value={answers[q.id]}
                onChange={(e) => answer(edit(answers, q.id, e.target.value))}
              />
            )}
          </div>
        ))}
        {!turn.audit && (
          <>
            <label>
              <input
                type="checkbox"
                checked={record}
                onChange={(e) => choose(e.target.checked)}
              />
              将本轮我的原话记为决定
            </label>
            {record ? (
              <>
                <p>{turn.question}</p>
                <textarea
                  aria-label="决定依据"
                  placeholder="确认这项取舍的理由"
                  maxLength={4000}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
                {!!marks.length && (
                  <select
                    aria-label="保留或替代决定"
                    value={previous}
                    onChange={(e) => replace(e.target.value)}
                  >
                    <option value="">保留已有决定</option>
                    {marks.map((m) => (
                      <option key={m.id} value={m.id}>
                        替代 r{m.revision} · {m.reason?.slice(0, 40) || "决定"}
                      </option>
                    ))}
                  </select>
                )}
              </>
            ) : (
              proposal.reason && <p>建议依据 · {proposal.reason}</p>
            )}
          </>
        )}
        {unlinked.length > 0 && (
          <details>
            <summary>关联原始要求 · {unlinked.length} 项未关联</summary>
            {unlinked.map(([id, name]) => (
              <div key={id}>
                <label>
                  <input
                    type="checkbox"
                    checked={links[id] != null}
                    onChange={(e) =>
                      link(
                        edit(
                          links,
                          id,
                          e.target.checked
                            ? (nodes.get(id)?.goal || name).slice(0, 180)
                            : undefined,
                        ),
                      )
                    }
                  />
                  {name}
                </label>
                {links[id] != null && (
                  <input
                    aria-label={name + " 的原始要求"}
                    maxLength={180}
                    value={links[id]}
                    onChange={(e) => link(edit(links, id, e.target.value))}
                  />
                )}
              </div>
            ))}
          </details>
        )}
      </details>
      <button
        className="btn"
        disabled={disabled || !count || invalid}
        onClick={() =>
          preview({
            kind: "改计划",
            source: { room: turn.room, turn: turn.id },
            changes,
            review: {
              questions: relevant.map((q) => ({ index: q.i, node: q.node })),
              replies,
              requirements,
              decision: record
                ? { reason, previous: previous || undefined }
                : undefined,
            },
          })
        }
      >
        预览画布变更
      </button>
      <small>
        {invalid ? "请补齐所选内容" : "已选 " + count + " 项 · 采纳后生效"}
      </small>
    </section>
  );
}
