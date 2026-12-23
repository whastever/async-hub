import { NativeSelect } from "./native-select";
import { useState, useEffect } from "react";
import type {
  DemandAction,
  DemandSuggestion,
  DemandView,
  FormalPattern,
  DemandSegment,
} from "../../../../packages/protocol/src";

/** 参数只在目标需求填写，模板库不回显原任务的具体内容。 */
export function PatternPanel({
  v,
  preview,
}: {
  v: DemandView;
  preview: (a: DemandAction) => void;
}) {
  const [list, load] = useState<FormalPattern[]>([]),
    [id, select] = useState(""),
    [ticket,pick] = useState<string>(),
    [updated,update] = useState<Record<string,DemandSuggestion>>({}),
    [segments, show] = useState<DemandSegment[]>([]),
    [saved, save] = useState(""),
    [error, fail] = useState("");
  useEffect(() => {
    void window.hub
      .call({ op: "demandPatterns" })
      .then(load)
      .catch(() => fail("未能读取模板库"));
  }, []);
  /** 转换前重新读取当前修订。分段交接必须留在原画布，不能当作独立计划运行。 */
  async function convert(commit = false) {
    fail("");
    try {
      const parts = await window.hub.call({
        op: "demandSegments",
        canvas: v.id,
        revision: v.revision,
      });
      if (!commit) {
        show(parts);
        return;
      }
      if (parts.length !== 1 || parts[0].links.length) return;
      const plan = await window.hub.call({
        op: "flowSave",
        plan: parts[0].plan,
      });
      save("已另存至工作流 · " + plan.name + " v" + plan.version);
    } catch (e) {
      fail(e instanceof Error ? e.message : "转换失败，原需求保持不变");
    }
  }
  /** 单独处理投递，不改变正式画布。采纳必须走下方模板确认。 */
  async function handleSuggestion(x:DemandSuggestion,state:"待处理"|"拒绝"|"暂缓"){
    try{
      const result=await window.hub.call({op:"demandSuggestion",canvas:v.id,id:x.id,state,serial:x.serial??0});
      update(old=>({...old,[x.id]:result}));
      if(ticket===x.id){pick(undefined);select("")}
      fail("")
    }catch(e){fail(e instanceof Error?e.message:"请刷新建议")}
  }
  const suggestions=v.suggestions?.map(x=>(updated[x.id]?.serial??0)>(x.serial??0)?updated[x.id]:x)??[];
  const pattern = list.find((x) => x.id === id);
  const passed = v.nodes.filter((n) =>
    v.progress.states.some((x) => x.id === n.id && x.passed),
  );
  return (
    <section className="dm-coverage" aria-label="正式路径">
      {error && <p role="alert">{error}</p>}
      <nav>
        <strong>正式路径模板</strong>
        {suggestions.filter(x=>x.state==="待处理").map(x=><span key={x.id}>
          <button className="link" disabled={!list.some(p=>p.id===x.pattern&&p.version===x.version)} onClick={()=>{pick(x.id);select(x.pattern)}}>建议 · {x.name} · {x.kind} · v{x.version}</button>
          <button className="link" onClick={()=>void handleSuggestion(x,"暂缓")}>暂缓</button>
          <button className="link" onClick={()=>void handleSuggestion(x,"拒绝")}>拒绝建议</button>
        </span>)}
        {suggestions.some(x=>x.state!=="待处理")&&<details><summary>建议处理记录</summary>{suggestions.filter(x=>x.state!=="待处理").map(x=><p key={x.id}>{x.name} · {x.state} {x.applied&&"r"+x.applied}
          {x.state==="暂缓"&&<button className="link" onClick={()=>void handleSuggestion(x,"待处理")}>恢复建议</button>}</p>)}</details>}
        <NativeSelect
          aria-label="模板版本"
          value={id}
          onChange={(e) => {pick(undefined);select(e.target.value)}}
        >
          <option value="">从已通过的任务提取</option>
          {list.map((x) => (
            <option key={x.id} value={x.id}>
              路径 {x.id.slice(0, 8)} v{x.version} · {x.steps.length} 步
            </option>
          ))}
        </NativeSelect>
      </nav>
      <button className="btn" onClick={() => void convert()}>
        预览转工作流
      </button>
      {segments.length > 0 && (
        <article>
          <p>
            共 {segments.length}{" "}
            段。保留原需求。跨段交接在原画布逐项确认，草稿不授予执行权限。
          </p>
          {segments.map(({ plan, links }) => (
            <details key={plan.id}>
              <summary>
                {plan.name} · {plan.nodes.length} 节点 · {plan.criteria.length}{" "}
                条验收
              </summary>
              {links.map((x) => (
                <p key={x.from + x.to}>
                  跨段 · {v.nodes.find((n) => n.id === x.from)?.name}{" "}
                  {x.passed ? "v" + x.version : "待验收"} →{" "}
                  {v.nodes.find((n) => n.id === x.to)?.name} ·{" "}
                  {x.fields.join("、") || "全文"} · 待本人开始
                </p>
              ))}
              {plan.nodes.map((x) => (
                <p key={x.id}>
                  {x.name} · {x.check} · {x.required ? "必需" : "参考"}
                </p>
              ))}
              {plan.criteria.map((x) => (
                <p key={x.id}>
                  {x.title} · {x.required ? "必需" : "参考"}
                </p>
              ))}
            </details>
          ))}
          {segments.length === 1 && !saved && (
            <button className="btn" onClick={() => void convert(true)}>
              另存独立工作流草稿
            </button>
          )}
          {saved}
        </article>
      )}
      {!pattern ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            preview({
              kind: "提取路径",
              nodes: new FormData(e.currentTarget)
                .getAll("selected")
                .map(String),
            });
          }}
        >
          <p>
            选择已通过的任务，同时勾选使用的前置和必需子项。保留结构、字段与验证规则，移除原文、授权和签收。
          </p>
          {passed.map((n) => (
            <label key={n.id}>
              <input name="selected" type="checkbox" value={n.id} />
              {n.name} · {n.id.slice(0, 6)}
            </label>
          ))}
          {passed.length ? (
            <button className="btn">预览提取路径</button>
          ) : (
            <p>尚无已通过的正式任务</p>
          )}
        </form>
      ) : (
        <form
          key={ticket??id}
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            preview({
              kind: "套用路径",
              suggestion:ticket,
              parent: v.position.focus,
              pattern: pattern.id,
              version: pattern.version,
              bindings: pattern.steps.map(({ slot }) => ({
                slot,
                name: String(form.get("名称" + slot)),
                goal: String(form.get("目标" + slot)),
                delivery: String(form.get("交付" + slot)),
                check: String(form.get("验收" + slot)),
              })),
            });
          }}
        >
          <p>
            放入「{v.nodes.find((n) => n.id === v.position.focus)?.name}
            」下。请重新指定参数，开始前另选执行目标。
          </p>
          {pattern.steps.map((s) => (
            <div key={s.slot}>
              <strong>
                步骤 {s.slot} · {s.kind} · {s.required ? "必需" : "参考"} · 前置{" "}
                {s.deps.join("、") || "无"}{" "}
                {s.verify && " · 验证步骤 " + s.verify}{" "}
                {s.sign && " · 本人签收"} {s.automatic && " · 自动验证"}
              </strong>
              <p>
                {s.inputs
                  .map((x) => x.from + "." + x.field + " · " + x.type)
                  .join("、")}{" "}
                {s.skills.map((x) => x.id + " v" + x.version).join("、")}
              </p>
              {["名称", "目标", "交付", "验收"].map((k) => (
                <label key={k}>
                  {k}
                  <input
                    name={k + s.slot}
                    required
                    maxLength={k === "名称" ? 180 : 4000}
                    aria-label={"步骤" + s.slot + k}
                  />
                </label>
              ))}
            </div>
          ))}
          <button className="btn">预览套用路径</button>
        </form>
      )}
    </section>
  );
}
