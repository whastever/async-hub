import { randomUUID } from "node:crypto";
import {
  Problem,
  type DiscussionDraft,
  type DiscussionEdit,
  type DraftItem,
} from "../../../packages/protocol/src";

/** 只匹配当前草稿中唯一的功能，指代不清时交给用户指定。 */
function unique(items: DraftItem[], name: string) {
  const found = items.filter((x) => x.kind === "功能" && x.text === name);
  if (found.length !== 1)
    throw new Problem("请在画布中指定「" + name + "」对应的条目");
  return found[0];
}
/** 解析可明确落到条目的本人指令。整组失败则保持原修订。 */
function localEdits(d: DiscussionDraft, text: string) {
  const ops: Exclude<DiscussionEdit, { op: "对话" }>[] = [];
  for (const clause of text.replace(/[。！]$/, "").split(/[，,；]/)) {
    const s = clause.trim().replace(/^(请|帮我|再|把|将)+/, "");
    const move = s.match(/^(.+?)(?:移入|移到|放进|放到)(.+?)(?:下面|下方)?$/);
    const add = s.match(/^(?:加|新增|增加|加上|添加)(?:一个)?(.+)$/);
    const rename = s.match(/^(.+?)(?:改名为|改成|改为)(.+)$/);
    const pause = s.match(/^(?:暂缓|推迟)(.+)$/);
    const remove = s.match(/^(?:删除|移除)(.+)$/);
    if (!s || /[“”「」？?引用]/.test(s.slice(0, 1)) || /[？?]$/.test(s))
      throw new Problem("没有明确的修改，请直接编辑条目");
    const split = s.match(/^(.+?)拆(?:分)?(?:为|成)(.+)$/);
    const merge = s.match(/^(.+?)(?:和|与)(.+?)合并$/);
    if (split) {
      const parts = split[2].split("、").map(x=>x.trim());
      if (parts.length < 2 || parts.length > 20 || parts.some(x=>!x || x.length>180) || new Set(parts).size!==parts.length)
        throw new Problem("请用顿号列出不同的拆分项");
      ops.push({op:"拆分",id:unique(d.items,split[1]).id,parts});
    } else if (merge) {
      ops.push({op:"合并",id:unique(d.items,merge[1]).id,other:unique(d.items,merge[2]).id});
    } else if (move)
      ops.push({
        op: "修改",
        id: unique(d.items, move[1]).id,
        parent: unique(d.items, move[2]).id,
      });
    else if (add) {
      if (
        d.items.some(
          (x) =>
            x.text === add[1] || (x.kind === "暂缓" && add[1].includes(x.text)),
        )
      )
        throw new Problem("该项已存在或暂缓，请先核对范围");
      ops.push({ op: "新增", text: add[1], kind: "功能" });
    } else if (rename)
      ops.push({
        op: "修改",
        id: unique(d.items, rename[1]).id,
        text: rename[2],
      });
    else if (pause)
      ops.push({
        op: "修改",
        id: unique(d.items, pause[1]).id,
        kind: "暂缓",
        included: false,
        parent: null,
      });
    else if (remove)
      ops.push({ op: "删除", id: unique(d.items, remove[1]).id });
    else if (/^允许/.test(s) && ops.at(-1)?.op === "新增")
      ops.push({ op: "新增", kind: "功能", text: s });
    else throw new Problem("尚未调整。请明确条目和操作，或直接在画布编辑");
  }
  return ops;
}
/** 只接受可到达的树，阻止跨草稿引用、循环和孤立子项。 */
function validate(items: DraftItem[]) {
  if (
    items.length > 256 ||
    items[0]?.kind !== "目标" ||
    !items[0].included ||
    items.filter((x) => x.kind === "目标").length !== 1
  )
    throw new Problem("请保留唯一目标且不超过 256 项");
  const index = new Map(items.map((i) => [i.id, i]));
  for (const x of items) {
    const seen = new Set([x.id]);
    let cursor = x;
    while (cursor.parent) {
      const p = index.get(cursor.parent);
      if (
        !p ||
        p.kind !== "功能" ||
        seen.has(p.id) ||
        cursor.kind !== "功能" ||
        (x.included && !p.included)
      )
        throw new Problem("请先核对上级、选中范围及依赖关系");
      seen.add(p.id);
      cursor = p;
    }
  }
}
/** 增量修改保留稳定身份和来源，撤销本身形成一条新的历史。 */
export function applyDiscussionEdit(
  d: DiscussionDraft,
  action: DiscussionEdit,
) {
  const edits = action.op === "对话" ? localEdits(d, action.text) : [action];
  const changes: string[] = [];
  d.message = action.op === "对话" ? action.text : undefined;
  for (const edit of edits) {
    if (edit.op === "撤销") {
      const prev = d.history.find((h) => h.revision === edit.to);
      if (!prev || edit.to >= d.revision) throw new Problem("找不到历史修订");
      d.items = structuredClone(prev.items);
      changes.push("还原 r" + edit.to);
      continue;
    }
    if (edit.op === "放弃") {
      d.items = [];
      d.history = [];
      d.sources = [];
      d.proposals = [];
      d.status = "已放弃";
      d.reason = "放弃";
      return;
    }
    if (edit.op === "新增") {
      d.items.push({
        id: randomUUID(),
        author: "本人编辑",
        refs: [],
        kind: edit.kind,
        text: edit.text,
        parent:
          action.op === "对话" && edit.text.startsWith("允许") && changes.length
            ? d.items.at(-1)?.id
            : edit.parent,
        included: ["功能", "决定", "约束"].includes(edit.kind),
      });
      changes.push("新增 " + edit.text);
      continue;
    }
    if (edit.op === "处理建议") {
      const p = d.proposals?.find(x=>x.id===edit.id);
      if (!p || p.state!=="待核对") throw new Problem("建议已处理或不存在");
      if (edit.accept) {
        const current = d.items.find(x=>x.id===p.target);
        if (!current || current.text!==p.before || p.revision!==d.revision &&
          d.history.some(h=>h.revision>=p.revision && !h.items.some(x=>x.id===p.target && x.text===p.before)))
          throw new Problem("建议目标已变化，请手工核对");
        if (current.kind==="约束" && d.items.some(x=>x.kind==="暂缓" && p.text.includes(x.text)))
          throw new Problem("与暂缓范围冲突，请先手工核对范围");
        current.text=p.text;
        current.author="本人编辑";
      }
      p.state=edit.accept?"已采纳":"已拒绝";
      changes.push(p.state+" · "+p.before+" → "+p.text);
      continue;
    }
    const item = d.items.find((i) => i.id === edit.id);
    if (!item) throw new Problem("条目不存在");
    const before = item.text;
    if (edit.op === "修改") {
      if (edit.parent !== undefined) item.parent = edit.parent ?? undefined;
      if (edit.text !== undefined && edit.text !== item.text) {
        item.text = edit.text;
        item.author = "本人编辑";
      }
      if (edit.included !== undefined) item.included = edit.included;
      if (edit.kind !== undefined) item.kind = edit.kind;
      if (
        item.included &&
        ["暂缓", "待讨论", "下一步", "验收建议"].includes(item.kind)
      )
        throw new Problem("请先将建议改为明确的范围");
      changes.push(
        edit.parent !== undefined
          ? before +
              " 移到 " +
              (d.items.find((i) => i.id === item.parent)?.text ?? "顶层")
          : before +
              " → " +
              item.text +
              " · " +
              item.kind +
              (item.included ? " · 纳入" : " · 保留讨论"),
      );
    } else if (edit.op === "删除") {
      d.items = d.items.filter((i) => i !== item);
      changes.push("删除 " + before);
    } else if (edit.op === "拆分") {
      d.items.splice(
        d.items.indexOf(item),
        1,
        ...edit.parts.map((text, i) => ({
          ...item,
          text,
          id: i ? randomUUID() : item.id,
          author: "本人编辑" as const,
        })),
      );
      changes.push(before + " 拆为 " + edit.parts.join("、"));
    } else if (edit.op === "合并") {
      const other = d.items.find((i) => i.id === edit.other);
      if (!other || other === item || other.kind !== item.kind)
        throw new Problem("请选择两个同类条目");
      item.refs = [...new Set([...item.refs, ...other.refs])];
      item.text += "、" + other.text;
      item.author = "本人编辑";
      d.items = d.items.filter((i) => i !== other);
      for (const x of d.items) if (x.parent === other.id) x.parent = item.id;
      changes.push("合并为 " + item.text);
    }
  }
  validate(d.items);
  d.reason = changes.join(" · ");
}
