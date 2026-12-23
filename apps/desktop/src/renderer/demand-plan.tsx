import { NativeSelect } from "./native-select";
import { useState } from "react";
import type {
  DemandView,
  DemandStep,
  DemandAction,
} from "../../../../packages/protocol/src";
import { demandSuggestions } from "../../../../packages/protocol/src/demand-suggestions";

type Entry = { step: DemandStep; selected: boolean;rejected?:boolean };

/** 从当前节点本人已记录的顺序要求形成待选候选，后项引用前项的真实编号。 */
export function discussionSteps(text:string,parent:string):Entry[]{
  const match=text.trim().match(/^[^，,。？！?\n]{0,24}?[，,]?先(?:做)?([^，,。？！?\n]{1,80})[，,]再(?:做)?([^，,。？！?\n]{1,80})[。]?$/);
  if(!match||/不要|不做|先不|暂缓|引用|「|」|“|”/.test(text))return [];
  const first=crypto.randomUUID();
  return match.slice(1).map((name,i)=>({selected:false,step:{op:"新增",id:i?crypto.randomUUID():first,parent,why:i?"在前一步通过后继续":"按当前讨论优先处理",name,goal:name,required:true,delivery:name+"的结果与依据",check:"核实"+name+"满足当前需求，记录验证过程和未决问题",deps:i?[first]:[]}}))
}

/** 从当前任务或本轮答复整理候选，明确勾选后才向引擎请求差异。 */
export function PlanPanel({
  interfaceFirst,
  v,
  preview,
}: {
  interfaceFirst?:boolean;
  v: DemandView;
  preview: (a: DemandAction) => void;
}) {
  const focus = v.nodes.find((n) => n.id === v.position.focus)!;
  const msg = v.messages.find((m) => m.id === v.position.turn);
  const peers = v.nodes.filter(
    (n) => n.parent === focus.parent && n.id !== focus.id,
  );
  const [op, setOp] = useState("新增");
  const [entries, setEntries] = useState<Entry[]>(()=>interfaceFirst?discussionSteps('先做接口，再做联调',focus.id):msg&&msg.room===focus.id&&v.position.room===focus.id&&!msg.archived&&!msg.source?discussionSteps(msg.question,focus.id):[]);
  const [source, setSource] = useState<{ room: string; turn: string }|undefined>(()=>!interfaceFirst&&entries.length&&msg?{room:msg.room,turn:msg.id}:undefined);
  const [error, fail] = useState("");
  const chosen = entries.filter((e) => e.selected).map((e) => e.step);
  const draft = v.marks.findLast(
    (m) =>
      m.name &&
      m.room === focus.id &&
      v.messages.some((x) => x.id === m.turn && x.question && !x.archived),
  );
  /** 只生成可编辑的人工核对项，不将未经核实的结论当成证据。 */
  function suggest() {
    const gap = v.coverage.rows.find((r) => r.state === "未覆盖");
    const why = draft
      ? "核实成果 r" + draft.revision + " 的依据"
      : gap
        ? "原始要求尚未覆盖"
        : "补充交付前核对";
    setEntries([
      ...entries,
      {
        selected: false,
        step: {
          op: "新增",
          id: crypto.randomUUID(),
          parent: focus.id,
          why,
          name: (draft
            ? "核对成果 · " + draft.name
            : gap?.title || "核对交付依据"
          ).slice(0, 180),
          required: true,
          goal: gap && !draft ? gap.title : focus.goal,
          delivery: "复核记录",
          check: "逐项列明依据及仍需确认的差异",
          deps: [],
        },
      },
    ]);
  }
  /** 只有明确选择解析时才读取所选回复，保持原文不变。 */
  function parse() {
    if (!msg) return;
    try {
      const steps = demandSuggestions(msg.answer, v, focus.id);
      setEntries(steps.map((step) => ({ step, selected: false })));
      setSource({ room: v.position.room, turn: msg.id });
      fail("");
    } catch (e) {
      fail(e instanceof Error ? e.message : "无法解析");
    }
  }
  return (
    <section className="dm-coverage" aria-label="计划调整">
      <b>
        计划调整 · {focus.name} · r{v.revision}
      </b>
      <nav>
        <button className="btn" onClick={suggest}>
          建议下一步
        </button>
        {msg?.answer && !msg.archived && (
          <button className="btn" disabled={!!entries.length} onClick={parse}>
            读取所选回复的建议
          </button>
        )}
        <button
          className="link"
          onClick={() => {
            setEntries([]);
            setSource(undefined);
            fail("");
          }}
        >
          清空候选
        </button>
      </nav>
      {error && <p role="alert">{error}</p>}
      <form
        key={op}
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const why = String(f.get("why")).trim();
          const name = String(f.get("name") || "").trim();
          const node = focus.id;
          let step: DemandStep;
          if (op === "拆分")
            step = {
              op,
              node,
              names: name
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean),
              why,
            };
          else if (op === "合并")
            step = {
              op,
              name,
              nodes: [node, ...f.getAll("peer").map(String)],
              why,
            };
          else if (op === "排序")
            step = {
              op,
              node,
              before: String(f.get("before") || "") || undefined,
              why,
            };
          else if (op === "删除") step = { op, node, why };
          else if (op === "调整")
            step = { op, node, name, check: String(f.get("check")), why };
          else
            step = {
              op: "新增",
              parent: node,
              id: crypto.randomUUID(),
              name,
              why,
              goal: "",
              delivery: "",
              check: String(f.get("check")),
              required: true,
              deps: [],
            };
          if (
            !why ||
            (step.op === "合并" && step.nodes.length < 2) ||
            (step.op === "拆分" && step.names.length < 2)
          ) {
            fail("请填写原因，拆分或合并至少需要两项");
            return;
          }
          setEntries([...entries, { step, selected: false }]);
          fail("");
          e.currentTarget.reset();
        }}
      >
        <NativeSelect
          aria-label="计划操作"
          value={op}
          onChange={(e) => setOp(e.target.value)}
        >
          {(focus.parent
            ? ["新增", "拆分", "合并", "排序", "调整", "删除"]
            : ["新增"]
          ).map((x) => (
            <option key={x}>{x}</option>
          ))}
        </NativeSelect>
        {op === "拆分" ? (
          <textarea
            name="name"
            aria-label="拆分名称"
            placeholder="每行一个子项"
            required
          />
        ) : (
          op !== "删除" &&
          op !== "排序" && (
            <input
              name="name"
              aria-label="计划任务名"
              placeholder="任务名称"
              defaultValue={op === "调整" ? focus.name : ""}
              required
              maxLength={180}
            />
          )
        )}
        {(op === "新增" || op === "调整") && (
          <input
            name="check"
            placeholder="验收条件"
            defaultValue={op === "调整" ? focus.check : ""}
          />
        )}
        {op === "合并" &&
          peers.map((n) => (
            <label key={n.id}>
              <input type="checkbox" name="peer" value={n.id} />
              {n.name} · {n.id.slice(0, 6)}
            </label>
          ))}
        {op === "排序" && (
          <NativeSelect name="before" aria-label="移到哪一项前面">
            <option value="">移至最后</option>
            {peers.map((n) => (
              <option key={n.id} value={n.id}>
                移到 {n.name} 前
              </option>
            ))}
          </NativeSelect>
        )}
        <input
          name="why"
          aria-label="调整计划原因"
          placeholder="改动原因"
          required
          maxLength={1000}
        />
        <button type="submit" className="btn">
          加入候选
        </button>
      </form>
      {entries.map(({ step, selected,rejected }, i) => (
        <div key={i}>
          <label>
            <input
              type="checkbox"
              checked={selected}
              onChange={() =>
                setEntries(
                  entries.map((x, j) =>
                    i === j ? { ...x, selected: !selected,rejected:false } : x,
                  ),
                )
              }
            />
            {step.op} · {step.why}
          </label>
          {!selected&&<button className="link" onClick={()=>setEntries(entries.map((x,j)=>i===j?{...x,rejected:!x.rejected}:x))}>{rejected?"撤销拒绝":"拒绝此项"}</button>}
          {"name" in step && (
            <input
              aria-label={"候选名称 " + (i + 1)}
              value={step.name ?? ""}
              onChange={(e) =>
                setEntries(
                  entries.map((x, j) =>
                    j === i
                      ? { ...x, step: { ...step, name: e.target.value } }
                      : x,
                  ),
                )
              }
            />
          )}
          {step.op==="新增"&&<>
          {(["goal","delivery","check"] as const).map((field,j)=><label key={field}>{["目标","交付","验收"][j]}
          <input aria-label={"候选"+["目标","交付","验收"][j]+" "+(i+1)} value={step[field]} onChange={e=>setEntries(entries.map((x,k)=>k===i?{...x,step:{...step,[field]:e.target.value}}:x))}/></label>)}
          <label>输入与范围<input aria-label={"候选输入 "+(i+1)} value={step.scope??""} onChange={e=>setEntries(entries.map((x,k)=>k===i?{...x,step:{...step,scope:e.target.value}}:x))}/></label>
          {step.deps.length>0&&<small>等待前置 · {step.deps.map(id=>entries.findIndex(e=>e.step.op==="新增"&&e.step.id===id)+1||v.nodes.find(n=>n.id===id)?.name).join("、")}</small>}
          </>}
          <small>
            {"node" in step && v.nodes.find((n) => n.id === step.node)?.name}
            {"names" in step && step.names.join("、")}
            {"nodes" in step &&
              step.nodes
                .map((id) => v.nodes.find((n) => n.id === id)?.name)
                .join("、")}
            {"check" in step && step.check && " · 验收 " + step.check}
          </small>
        </div>
      ))}
      {chosen.some(x=>x.op==="新增" && x.deps.some(id=>!v.nodes.some(n=>n.id===id) &&
        !chosen.some(y=>y.op==="新增" && y.id===id))) && <small role="alert">请先选中必需前置项</small>}
      <button
        className="btn"
        disabled={!chosen.length || chosen.some(x=>x.op==="新增" && x.deps.some(id=>
          !v.nodes.some(n=>n.id===id) && !chosen.some(y=>y.op==="新增" && y.id===id)))}
        onClick={() => preview({ kind: "改计划", changes: chosen, source,feedback:entries.map(x=>x.selected?"采纳":x.rejected?"拒绝":"待处理") })}
      >
        预览已选改动
      </button>
      {!!v.changes?.length && (
        <details>
          <summary>已采纳的计划改动</summary>
          {v.changes.map((c, i) => (
            <p key={i}>
              r{c.revision} · {c.op} · {c.why}
            </p>
          ))}
        </details>
      )}
    </section>
  );
}
