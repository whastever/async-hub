import { memo } from "react";
import { z } from "zod";
import { Answer } from "./chat-content";
import type { DiscussionReplies } from "../../../../packages/protocol/src";

// 只解析票据对应的实际正文。未知结构完整回退，防止新字段在发送前被漏掉。
const material = z.union([
  z.array(z.strictObject({
    编号: z.number(), 提问: z.string().optional(), 回复: z.string().optional(),
  })),
  z.strictObject({
    当前范围: z.array(z.strictObject({
      编号: z.number(), 类别: z.string(), 内容: z.string(),
      纳入: z.boolean(), 上级: z.number().optional(),
    })),
    上轮讨论: z.array(z.string()).optional(),
    模式: z.string(),
    本轮: z.string(),
  }),
]);

/** 按发送顺序展示所选问答和追问材料，不从聊天补回未授权内容。 */
function Materials({input}: {input:string}) {
  let rows;
  try {
    rows = material.parse(JSON.parse(input));
  } catch {
    return <pre>{input}</pre>;
  }
  if (Array.isArray(rows)) return rows.map(row =>
    <section key={row.编号} className="draft-exchange">
      <h4>讨论 {row.编号}</h4>
      {row.提问 !== undefined && <div className="draft-question">{row.提问}</div>}
      {row.回复 !== undefined && <Answer text={row.回复}/>}
    </section>
  );
  return <>
    <h4>本轮 · {rows.模式}</h4>
    <div className="draft-question">{rows.本轮}</div>
    {rows.上轮讨论 && <><h4>上轮讨论</h4>
      {rows.上轮讨论.map((text,i)=><Answer text={text} key={i}/>)}</>}
    <h4>当前范围</h4>
    {rows.当前范围.map(row=><div className="draft-scope" key={row.编号}>
      <small>{row.编号} · {row.类别} · {row.纳入?"已纳入":"未纳入"}{row.上级 && " · 上级 "+row.上级}</small>
      <Answer text={row.内容}/>
    </div>)}
  </>;
}

/** 同一份材料可切换原文核对，整理规则不参与 Markdown 渲染。 */
export const DraftPreview = memo(function DraftPreview({data}:{
  data:DiscussionReplies["draftPreview"];
}) {
  return <div className="draft-preview">
    <h3>核对发送内容</h3>
    <div className="draft-recipient">
      <span>{data.recipient.replace(/^codex:\/\/local · /,"本机 Codex · ")}</span>
      <small>独立请求 · 约 {data.used.toLocaleString()} tokens</small>
    </div>
    <Materials input={data.input}/>
    <details><summary>整理规则</summary><pre>{data.instructions}</pre></details>
    <details><summary>查看发送原文</summary><pre>{data.input}</pre></details>
  </div>;
});
