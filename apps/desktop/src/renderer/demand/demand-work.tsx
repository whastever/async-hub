import { EditionButton } from "../workspace/delivery-edition";
import { NativeSelect } from "../shared/native-select";
import {TeamPanel} from "./demand-team";
import {ResumeRows} from "../flow/resume-check";
import { useState, useRef, useLayoutEffect } from "react";
import {
  deliveryLabel,projectedFields,
  type DemandView,
  type DemandAction,
  type WorkMove,
  type WorkOutput,
} from "@orbit/protocol";
import { outputs } from "@orbit/protocol/flow/routing";

/** 与讨论共享同一修订。切换推荐只定位，任何正式操作都要经原预览卡确认。 */
export function WorkPanel({
  v,
  hit,
  preview,
  go,
  report,
}: {
  hit?:{version:number; revision:number};
  report:(mode:string,id:string)=>void;
  v: DemandView;
  preview: (a: DemandAction) => void;
  go: (node: string, turn?: string, part?: "提问" | "回复") => void;
}) {
  const selectedVersion=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    if(!hit)return;
    const article=selectedVersion.current;
    const element=article?.querySelector<HTMLElement>("p[aria-current=true]")??article;
    element?.focus({preventScroll:true});
    element?.scrollIntoView({block:"center"});
  },[hit]);
  const w = v.work,
    id = v.position.focus,
    n = v.nodes.find((x) => x.id === id)!,
    s = v.progress.states.find((x) => x.id === id)!,
    attempts = w?.attempts.filter((x) => x.node === id) ?? [],
    a = attempts.at(-1),
    versions = w?.outputs.filter((x) => x.node === id) ?? [],
    current = versions.find((x) => x.version === s.output),
    config = w?.settings.find((x) => x.node === id);
  const [frozen, display] = useState<DemandView>(),
    [error, fail] = useState("");
  /** 冻结版按交付编号读取，不能将旧版作为可编辑头。 */
  async function history(release: number) {
    try {
      fail("");
      display(
        await window.hub.call({ op: "demandRead", canvas: v.id, release }),
      );
    } catch {
      fail("交付快照暂不可用");
    }
  }
  const [name, title] = useState(n.delivery.slice(0, 180)),
    [body, write] = useState(""),
    [fields, setFields] = useState<WorkOutput["fields"]>([]),
    [origin, pick] = useState(""),
    [reason, explain] = useState(""),
    [proof, select] = useState(""),
    [until, expire] = useState(""),
    [target, choose] = useState(""),
    [goal, edit] = useState(""),
    [previous, replace] = useState(""),
    [next, adopt] = useState(""),
    [budget, limit] = useState(String(config?.budget ?? "")),
    [sign, requireSign] = useState(!!n.sign),
    [automatic, auto] = useState(!!config?.automatic),
    [verify, inspect] = useState(!!n.verify);
  // 答复和提问属于同一轮，保存准确的证据位置。
  const records = v.messages
    .filter(
      (x) =>
        x.room === id &&
        current?.adopted &&
        x.revision > Math.max(current.adopted, a?.recheck?.confirmed ?? 0) &&
        !x.model &&
        !x.source &&
        !x.archived &&
        !x.gap &&
        x.question,
    )
    .flatMap((x) =>
      (["提问", "回复"] as const)
        .filter((p) => p === "提问" || x.answer)
        .map((part) => ({
          value: part === "提问" ? x.id : x.id + "-answer",
          ref: { turn: x.id, part },
        })),
    );
  const evidence = records.find((x) => x.value === proof)?.ref;
  const mode = ["人工", "审批"].includes(n.kind)
    ? "人工"
    : n.kind === "智能体"
      ? "智能体"
      : "固定工作流";
  const candidates = v.progress.targets.filter((x) => x.mode === mode),
    selected = candidates.find((x) => x.id === target);
  const active =
      (!w || ["推进中", "草稿"].includes(w.phase)) && w?.confirmed !== false,
    running = a && !a.invalid && !["结束", "取消", "失败"].includes(a.state);
  const marks = v.marks.filter(
    (x) => x.room === id && !w?.replaced.some((y) => y.previous === x.id),
  );
  const decisions = marks.filter((x) => !x.name);
  // 只展示当前状态允许的转换，最终资格仍由引擎按证据与修订核验。
  const transitions: Record<
    NonNullable<DemandView["work"]>["phase"],
    Extract<WorkMove, { op: "需求状态" }>["action"][]
  > = {
    草稿: ["推进", "取消", "归档"],
    推进中: ["准备交付", "暂停", "取消", "归档"],
    待交付: ["交付", "推进", "暂停", "取消", "归档"],
    已交付: ["重新打开", "归档"],
    暂停: ["恢复", "取消"],
    归档: ["恢复"],
    已取消: ["归档"],
  };
  /** 不传执行快照、授权或派发结果。 */
  function button(label: string, move: WorkMove, disabled = false) {
    return (
      <button
        className="btn"
        disabled={disabled}
        onClick={() => preview({ kind: "推进任务", node: id, move })}
      >
        {label}
      </button>
    );
  }
  /** 原话仅从当前可用消息读取。 */
  function quote(turn: string, part: string) {
    const m = v.messages.find((x) => x.id === turn);
    return (
      (part === "提问" ? m?.question : m?.answer)?.slice(0, 65) || "原话不可用"
    );
  }
  return (
    <section className="dm-coverage" aria-label="任务推进">
      <nav>
        <strong>
          {n.name} · {s.stage} · {s.review}
        </strong>
        <NativeSelect
          aria-label="定位正式任务"
          value={id}
          onChange={(e) => go(e.target.value)}
        >
          {v.nodes.map((x, i) => (
            <option key={x.id} value={x.id}>
              {i + 1} · {x.name}{" "}
              {w?.deferred.includes(x.id) ? "（已暂缓）" : ""}
            </option>
          ))}
        </NativeSelect>
        <EditionButton key={id} demand={{canvas:v.id,node:id,revision:v.revision}}/>
        {n.parent && (
          <button className="link" onClick={() => go(n.parent!)}>
            返回父级
          </button>
        )}
      </nav>
      <p>
        交付 · {n.delivery || "待补充"}　验收 · {n.check || "待补充"}
      </p>
      {v.progress.resume&&<ResumeRows rows={v.progress.resume} locate={key=>go(key)}>
        <p>恢复需求不会自动恢复暂停的任务，也不会重发外部请求。请逐项核对原回执。</p>
      </ResumeRows>}
      {s.blocked.length > 0 && <p>{s.blocked.join(" / ")}</p>}
      {n.deps.map((k) => (
        <button key={k} className="link" onClick={() => go(k)}>
          前置 · {v.nodes.find((x) => x.id === k)?.name}
        </button>
      ))}
      {projectedFields(v,n,v.progress.states).map(x=><p key={x.from+"."+x.field}>
        核验输入 · {v.nodes.find(source=>source.id===x.from)?.name} V{x.version} · {x.field}（{x.type}） · {x.value}
      </p>)}
      {n.verify && (
        <p>
          独立验证 · 上级成果 v{n.verify.version} ·{" "}
          {w?.outputs.find(
            (x) => x.node === n.verify?.node && x.version === n.verify?.version,
          )?.body ?? "待产出"}
        </p>
      )}
      {active && (
        <>
          <nav>
            {mode !== "人工" && !!n.inputs.length && <span>此执行方式尚不能映射选定的交接字段，无法开始。可返回计划选择人工核验。</span>}
            {mode !== "人工" && !running && (
              <NativeSelect
                aria-label="执行目标"
                value={target}
                onChange={(e) => choose(e.target.value)}
              >
                <option value="">选择{mode} · 先在原入口保存</option>
                {candidates.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name} v{x.version}
                  </option>
                ))}
              </NativeSelect>
            )}
            {!running &&
              button(
                a ? "明确重试" : "开始任务",
                {
                  op: a ? "重试" : "开始",
                  target: selected && {
                    id: selected.id,
                    version: selected.version,
                  },
                },
                (mode !== "人工" && (!selected || !!n.inputs.length)) || (!a && !s.ready),
              )}
            {!running && current && config?.automatic && selected && mode === "固定工作流" &&
              button("重新验证 v" + current.version, {
                op: "重新验证", version: current.version,
                target: {id: selected.id, version: selected.version},
              })}
            {s.ready && button("暂缓", { op: "暂缓" })}
            {s.ready && button("改选本项", { op: "改选" })}
            {running &&
              a.state === "排队" &&
              button("预览派发", { op: "派发" })}
            {running &&
              button(a.state === "暂停" ? "恢复任务" : "暂停任务", {
                op: a.state === "暂停" ? "恢复任务" : "暂停任务",
              })}
            {running && button("取消任务", { op: "取消任务" })}
            {a && (!a.sent || a.settled) && button("人工接管", { op: "接管" })}
          </nav>
          <details>
            <summary>验收设置与额度</summary>
            <label>
              <input
                type="checkbox"
                checked={sign}
                onChange={(e) => requireSign(e.target.checked)}
              />
              通过后需本人签收
            </label>
            <label>
              <input
                type="checkbox"
                checked={automatic}
                onChange={(e) => auto(e.target.checked)}
              />
              必需自动验证报告
            </label>
            {automatic && (
              <p>
                须由本次固定工作流自动读取并通过至少一项必需检查。人工举证、复用旧证或模型判断无法代替。
              </p>
            )}
            {n.parent && (
              <label>
                <input
                  type="checkbox"
                  checked={verify}
                  onChange={(e) => inspect(e.target.checked)}
                />
                独立验证上级成果
              </label>
            )}
            <label>
              本项及下级总派发次数
              <input
                type="number"
                min="1"
                placeholder="沿用上级额度"
                value={budget}
                onChange={(e) => limit(e.target.value)}
              />
            </label>
            {button("修改验收设置", {
              op: "验收设置",
              sign,
              automatic,
              budget: budget ? Number(budget) : undefined,
              verifier: verify ? n.parent : undefined,
            })}
          </details>
          {a && !a.invalid && ["运行", "结束"].includes(a.state) && (
            <details open={!current}>
              <summary>编辑成果</summary>
              <input
                aria-label="成果名称"
                value={name}
                onChange={(e) => title(e.target.value)}
              />
              <textarea
                aria-label="成果正文"
                value={body}
                onChange={(e) => write(e.target.value)}
              />
              <NativeSelect
                value={origin}
                aria-label="成果原话"
                onChange={(e) => pick(e.target.value)}
              >
                <option value="">独立撰写</option>
                {marks.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name || "决定"} · {quote(x.turn, x.part)}
                  </option>
                ))}
              </NativeSelect>
              <details>
                <summary>结构化交接字段</summary>
                {outputs(n.operation ?? "分析").map((key) => (
                  <label key={key}>
                    {key}
                    <input
                      value={fields.find((f) => f.key === key)?.value ?? ""}
                      onChange={(e) =>
                        setFields([
                          ...fields.filter((x) => x.key !== key),
                          ...(e.target.value
                            ? [{ key, value: e.target.value }]
                            : []),
                        ])
                      }
                    />
                  </label>
                ))}
              </details>
              {button(
                "保存成果草稿",
                {
                  op: "保存成果",
                  name,
                  body,
                  fields,
                  origin: origin || undefined,
                },
                !name.trim() || !body.trim(),
              )}
            </details>
          )}
        </>
      )}
      {active &&
        a &&
        !a.invalid &&
        ["运行", "结束"].includes(a.state) &&
        v.changes
          ?.filter((x) => x.to.includes(id) && ["合并", "拆分"].includes(x.op))
          .flatMap((x) =>
            w?.outputs
              .filter((o) => x.from.includes(o.node))
              .map((o) => (
                <p key={o.node + o.version}>
                  {button("转交 " + o.name + " v" + o.version, {
                    op: "转交成果",
                    from: o.node,
                    version: o.version,
                  })}{" "}
                  · 仅转为草稿
                </p>
              )),
          )}
      {versions.map((x) => (
        <article key={x.version} tabIndex={-1} data-version={x.version}
          ref={hit?.version===x.version?selectedVersion:undefined}
          aria-current={hit?.version===x.version}>
          <strong>
            {x.name} v{x.version} ·{" "}
            {x === current ? "当前版本" : x.adopted ? "历史版本" : "草稿"}
          </strong>
          {x.handoff && (
            <p>
              转交自 {v.nodes.find((n) => n.id === x.handoff?.id)?.name} v
              {x.handoff.version}
            </p>
          )}
          <pre>{x.body}</pre>
          {x.fields.map((f) => (
            <p key={f.key}>
              {f.key} · {f.value}
            </p>
          ))}
          {active && (
            <nav>
              <button
                className="link"
                onClick={() => {
                  title(x.name);
                  write(x.body);
                  setFields(x.fields);
                  pick(x.origin ?? "");
                }}
              >
                复制编辑
              </button>
              {!x.adopted &&
                x.attempt === a?.id &&
                button("采纳版本 v" + x.version, {
                  op: "采纳版本",
                  version: x.version,
                })}
            </nav>
          )}
          {w?.checks
            .filter((y) => y.node === id && y.version === x.version)
            .map((y) => (
              <p key={y.revision} tabIndex={-1} aria-current={hit?.version===x.version && hit.revision===y.revision}>
                r{y.revision} · {y.result} · {y.reason}{" "}
                {y.signed && deliveryLabel(y.signed) + " 本人签收"}{" "}
                {y.until && "有效至 " + new Date(y.until).toLocaleString()}
                {y.proof && (
                  <button
                    className="link"
                    onClick={() => go(id, y.proof!.turn, y.proof!.part)}
                  >
                    查看证据 · {quote(y.proof.turn, y.proof.part)}
                  </button>
                )}
              </p>
            ))}
        </article>
      ))}
      {active && current && (
        <article>
          <strong>本人复核 v{current.version}</strong>
          <p>先在本任务记录采纳后的人工检查结果，再选择作为证据。</p>
          <NativeSelect
            aria-label="验收证据"
            value={evidence ? proof : ""}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">选择人工记录</option>
            {records.map((x) => (
              <option key={x.value} value={x.value}>
                {x.ref.part} · {quote(x.ref.turn, x.ref.part)}
              </option>
            ))}
          </NativeSelect>
          <input
            aria-label="验收理由"
            placeholder="验收理由或待补事项"
            value={reason}
            onChange={(e) => explain(e.target.value)}
          />
          <label>
            有效至（可选）
            <input
              type="datetime-local"
              value={until}
              onChange={(e) => expire(e.target.value)}
            />
          </label>
          <nav>
            {(["缺证", "不通过", "通过"] as const).map((result) => (
              <span key={result}>
                {button(
                  result === "不通过" ? "退回" : result,
                  {
                    op: "验收",
                    version: current.version,
                    result,
                    reason,
                    proof: evidence,
                    until: until ? Date.parse(until) : undefined,
                  },
                  !reason.trim() || (result === "通过" && !evidence),
                )}
              </span>
            ))}
            {s.review === "待签收" && button("本人签收", { op: "签收" })}
          </nav>
        </article>
      )}
      {active && decisions.length > 1 && (
        <details>
          <summary>替代正式决定</summary>
          {[previous, next].map((value, i) => (
            <NativeSelect
              key={i}
              aria-label={i ? "替代内容" : "原决定"}
              value={value}
              onChange={(e) => (i ? adopt : replace)(e.target.value)}
            >
              <option value="">{i ? "替代内容" : "原决定"}</option>
              {decisions.map((m) => (
                <option key={m.id} value={m.id}>
                  r{m.revision} · {quote(m.turn, m.part)}
                </option>
              ))}
            </NativeSelect>
          ))}
          {button(
            "比较替代影响",
            { op: "替代决定", previous, next },
            !previous || !next,
          )}
        </details>
      )}
      {attempts.map(item=><TeamPanel key={item.id} a={item} v={v} go={go} preview={preview}/>)}
      {attempts.map((x) => (
        <p key={x.id}>
          第 {x.generation} 代 · r{x.snapshot} · {x.mode} · {x.state}{" "}
          {x.invalid} {x.run ? <button className="link" onClick={()=>report(x.mode,x.run!)}>原运行 · {x.run.slice(0,8)}</button>:x.mode==="人工"&&!w?.checks.some(c=>c.node===id&&c.proof&&versions.some(o=>o.attempt===x.id&&o.version===c.version))?"人工处理 · 暂无关联验收原话":""}{" "}
          {x.settled && "已核账 · 调用 " + x.calls}
          {x.sent &&
            !x.settled &&
            button("核对原回执", { op: "核对回执", attempt: x.id })}
        </p>
      ))}
      <details>
        <summary>
          需求与交付 · {deliveryLabel(w?.version ?? 1)} · {w?.phase ?? "草稿"}
        </summary>
        <p>{v.coverage.gaps.join(" / ") || "覆盖已齐"}</p>
        <nav>
          {w &&
            w.phase === "推进中" &&
            !w.confirmed &&
            button("确认后继范围", { op: "确认范围" })}
          {transitions[w?.phase ?? "草稿"].map((action) => (
            <span key={action}>
              {button(action, { op: "需求状态", action })}
            </span>
          ))}
        </nav>
        {w?.releases.map((r) => (
          <p key={r.version}>
            {deliveryLabel(r.version)} · 冻结于 r{r.revision} ·{" "}
            {new Date(r.time).toLocaleString()}{" "}
            <button className="link" onClick={() => void history(r.version)}>
              查看冻结版
            </button>
          </p>
        ))}
        {error && <p role="alert">{error}</p>}
        {frozen && (
          <article>
            <strong>
              {deliveryLabel(frozen.work!.version)} · {frozen.original} ·
              冻结记录
            </strong>
            <p>
              按当前可核实来源复查 ·{" "}
              {frozen.coverage.gaps.join(" / ") || "仍有效"}
            </p>
            {frozen.coverage.rows.map((row) => (
              <p key={row.id}>
                {row.title} ·{" "}
                {row.tasks.map((x) => x.name + " r" + x.revision).join("、")}
              </p>
            ))}
            {frozen.work!.checks.map((x) => (
              <details key={x.revision}>
                <summary>
                  {frozen.nodes.find((n) => n.id === x.node)?.name} v{x.version}{" "}
                  · {x.result}{" "}
                  {x.signed === frozen.work!.version && "本人已签收"}
                </summary>
                <pre>
                  {
                    frozen.work!.outputs.find(
                      (o) => o.node === x.node && o.version === x.version,
                    )?.body
                  }
                </pre>
                <p>
                  {x.reason} ·{" "}
                  {frozen.messages.find((m) => m.id === x.proof?.turn)?.[
                    x.proof?.part === "回复" ? "answer" : "question"
                  ] || "当前不可核实"}
                </p>
              </details>
            ))}
          </article>
        )}
        {w?.linked && (
          <button className="link" onClick={() => go(w.linked!)}>
            原需求 · {w.linked.slice(0, 8)}
          </button>
        )}
        <input
          disabled={w?.phase === "归档"}
          aria-label="关联需求目标"
          placeholder="独立的新目标"
          value={goal}
          onChange={(e) => edit(e.target.value)}
        />
        {button(
          "新建关联需求",
          { op: "关联新需求", goal },
          !goal.trim() || w?.phase === "归档",
        )}
      </details>
    </section>
  );
}
