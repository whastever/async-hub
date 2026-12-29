import { NativeSelect } from "./native-select";
import { useState } from "react";
import { X } from "lucide-react";
import type {
  DemandView,
  DemandAction,
} from "../../../../packages/protocol/src";

/** 对话和全图共用同一份引擎结果。编辑区一次只送出一条变更，不能写入验证状态。 */
export function CoveragePanel({
  v,
  preview,
  locate,
  initial,
  target,
  close,
}: {
  initial: string;
  target?: DemandView["nodes"][number];
  close: () => void;
  v: DemandView;
  preview: (a: DemandAction) => void;
  locate: (id: string) => void;
}) {
  const [selected, select] = useState(
    v.requirements?.some((r) => r.id === initial) ? initial : "",
  );
  const { rows, completed, total, gaps, extra } = v.coverage;
  const current = rows.find((r) => r.id === selected);
  return (
    <section className="dm-coverage" aria-label="原始要求覆盖表">
      <button className="icon" aria-label="收起要求覆盖" onClick={close}><X size={15}/></button>
      <b>原始目标 · {v.original}</b>
      <p>
        {total
          ? "必需叶子已通过 " + completed + " / " + total
          : "待拆解或核对根目标"}
        　{gaps.join("，")}
      </p>
      {!!rows.length && (
        <table>
          <thead>
            <tr>
              <th>要求</th>
              <th>任务与验收</th>
              <th>成果与证据</th>
              <th>覆盖情况</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <button className="link" onClick={() => select(row.id)}>
                    {row.title}
                  </button>
                </td>
                <td>
                  {row.tasks.length
                    ? row.tasks.map((task) => (
                        <div key={task.id}>
                          <button
                            className="link"
                            onClick={() => locate(task.id)}
                          >
                            {task.name} · r{task.revision}
                            {!task.required && " · 选做"}
                          </button>
                          　{task.check || "缺验收"} · {task.review}
                        </div>
                      ))
                    : "尚未分配"}
                </td>
                <td>
                  {row.tasks.map((task) => (
                    <div key={task.id}>
                      {task.output
                        ? "成果 v" + task.output
                        : "草稿 " + task.drafts.length + " 项"}
                      {" · "}
                      {task.evidence.join("、") || "缺证"}
                    </div>
                  ))}
                </td>
                <td>{row.state}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!!extra.length && (
        <p>
          未关联要求　
          {v.nodes
            .filter((n) => extra.includes(n.id))
            .map((n) => (
              <button className="link" key={n.id} onClick={() => locate(n.id)}>
                {n.name} · {n.required ? "必需" : "选做"}
              </button>
            ))}
        </p>
      )}
      <NativeSelect
        aria-label="调整哪条要求"
        value={selected}
        onChange={(e) => select(e.target.value)}
      >
        <option value="">新增要求</option>
        {rows.map((r) => (
          <option key={r.id} value={r.id}>
            {r.title} · {r.id.slice(0, 8)}
          </option>
        ))}
      </NativeSelect>
      <form
        key={selected}
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          preview({
            kind: "调整要求",
            requirement: current?.id,
            title: String(data.get("title")),
            required: data.has("required"),
            nodes: data.getAll("nodes").map(String),
            reason: String(data.get("reason")),
          });
        }}
      >
        <input
          name="title"
          required
          maxLength={180}
          aria-label="要求内容"
          placeholder="原始要求或新增范围"
          defaultValue={current?.title ?? (target && (target.check.length <= 180 ? target.check : target.name))}
        />
        <label>
          <input
            name="required"
            type="checkbox"
            defaultChecked={current?.required ?? target?.required ?? true}
          />
          必需
        </label>
        <fieldset>
          <legend>关联任务 · 远期要求可先留空</legend>
          {v.nodes.map((n) => (
            <label key={n.id}>
              <input
                type="checkbox"
                name="nodes"
                value={n.id}
                defaultChecked={current?.tasks.some((t) => t.id === n.id) || target?.id===n.id}
              />
              {n.name} · {n.id.slice(0, 8)}
            </label>
          ))}
        </fieldset>
        <input
          name="reason"
          required
          maxLength={4000}
          aria-label="调整依据"
          defaultValue={target ? "依据「" + target.name + "」的验收标准 · r" + target.revision : ""}
          placeholder="为何调整范围或分配"
        />
        <button className="btn" type="submit">
          预览覆盖变化
        </button>
      </form>
      {!!v.scopeChanges?.length && (
        <details>
          <summary>范围变更记录</summary>
          {v.scopeChanges.map((s) => (
            <p key={s.revision+":"+s.id}>
              r{s.revision} · {s.title} · {s.required ? "必需" : "选做"} ·{" "}
              {s.reason}
            </p>
          ))}
        </details>
      )}
    </section>
  );
}
