import { ChevronLeft, ChevronRight, X } from "lucide-react";
import type { DemandAction } from "../../../../packages/protocol/src";
import { SyncTitles, fields, type Field, type Review } from "./demand-suggestions";

/** 用相同的选中集合展示图上差异及生成最终预览。按步骤索引保留改写，排除后可以重新选回。 */
export function Compare({
  review,
  preview,
  disabled,
  invalid,
}: {
  invalid?: boolean;
  review: Review;
  preview: (action: DemandAction) => void;
  disabled: boolean;
}) {
  const {
    proposal,
    changes,
    stage: i,
    patches,
    revise,
    compare,
    toggle,
    available,
    nodes,
    skip,
    skipped,
    action,
  } = review;
  if (i === undefined) return null;
  const steps = proposal.changes,
    s = steps[i];
  if (!s || s.op === "拆分" || s.op === "合并") return null;
  const old = s.op === "新增" ? undefined : nodes.get(s.node);
  const patch = patches[i];
  const blocked = s.op === "新增" && !available.has(s.parent);
  const keys = (Object.keys(fields) as Field[]).filter(
    (key) => s.op === "新增" || (s.op === "调整" && s[key] !== undefined) || (s.op === "删除" && old?.[key]),
  );
  const title = patch?.name ?? (("name" in s && s.name) || old?.name);
  const checked = changes.includes(s);
  const parent = "parent" in s && s.parent;
  /** 对照面板按正式编号定位旧名称和拟改名。 */
  const name = (id: string) => available.get(id) ?? nodes.get(id)?.name;
  /** 恢复该字段原提案后不再算作人工改写。 */
  function rewrite(key: Field, value: string, original: string) {
    if (i === undefined) return;
    const updated = { ...patches },
      edit = { ...patch, index: i };
    if (value === original) delete edit[key];
    else edit[key] = value;
    if (Object.keys(edit).length === 1) delete updated[i];
    else updated[i] = edit;
    revise(updated);
  }
  return (
    <section inert={disabled} className="dm-compare" aria-label="画布变更对照">
      <header>
        <button aria-label="上一项变更" onClick={() => compare((i + steps.length - 1) % steps.length)}>
          <ChevronLeft size={16} />
        </button>
        <small>
          {i + 1} / {steps.length}
        </small>
        <button aria-label="下一项变更" onClick={() => compare((i + 1) % steps.length)}>
          <ChevronRight size={16} />
        </button>
        <b title={title}>
          {s.op} · {title}
        </b>
        <button disabled={disabled || blocked} onClick={() => toggle("c" + i)}>
          {blocked ? "请先选上级" : checked ? "排除此项" : "选回此项"}
        </button>
        <button aria-label="结束图上预演" onClick={() => compare(undefined)}>
          <X size={15} />
        </button>
      </header>
      <div className="dm-compare-rows" key={i}>
        {old && <SyncTitles review={review} node={old.id} />}
        {parent && (
          <p>
            上级 · {old?.parent ? name(old.parent) + " → " : ""}
            {name(parent)}
          </p>
        )}
        {s.op === "排序" && <p>{s.before ? "移至「" + name(s.before) + "」之前" : "移至同级末尾"}</p>}
        {keys.map((key) => {
          const value = s.op === "新增" || s.op === "调整" ? (s[key] ?? "") : "";
          return (
            <div key={key}>
              <strong>{fields[key]}</strong>
              {old && <del>{old[key] || "未填写"}</del>}
              {s.op !== "删除" && (
                <label>
                  <textarea
                    aria-label={"建议" + fields[key]}
                    rows={key === "name" ? 1 : 2}
                    maxLength={key === "name" ? 180 : 4000}
                    disabled={disabled || !checked}
                    value={patch?.[key] ?? value}
                    onChange={(e) => rewrite(key, e.target.value, value)}
                  />
                  {patch?.[key] !== undefined && (
                    <button className="link" onClick={() => rewrite(key, value, value)}>
                      还原 AI 原文
                    </button>
                  )}
                </label>
              )}
            </div>
          );
        })}
      </div>
      <footer>
        <button disabled={disabled} onClick={() => skip(skipped.filter((k) => !k.startsWith("c")))}>
          全选变更
        </button>
        <button
          disabled={disabled}
          onClick={() =>
            skip([...skipped.filter((k) => !k.startsWith("c")), ...steps.map((_, i) => "c" + i)])
          }
        >
          全部排除
        </button>
        <span className="flex" />
        <small>
          已选 {changes.length} 项
          {review.count > changes.length ? "，另含 " + (review.count - changes.length) + " 项记录" : ""}
        </small>
        <button
          className="btn"
          disabled={disabled || invalid || !review.count || review.invalid}
          onClick={() => preview(action)}
        >
          预览所选
        </button>
      </footer>
    </section>
  );
}
