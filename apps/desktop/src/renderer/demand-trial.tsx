import { NativeSelect } from "./native-select";
import { useEffect, useRef, useState } from "react";
import type {
  DemandView,
  DebugMove,
  TrialView,
} from "../../../../packages/protocol/src";

/** 释放调试空间，既不切换正式位置也不刷新正式卡片。 */
async function dispose(v: TrialView) {
  await window.hub
    .call({
      op: "demandTrial",
      canvas: v.canvas,
      revision: v.revision,
      serial: v.serial,
      trial: v.id,
      move: { op: "关闭" },
    })
    .catch(() => undefined);
}

/** 仅持有调试请求，正式操作必须返回画布另行预览。 */
export function TrialPanel({ v, close }: { v: DemandView; close: () => void }) {
  const [trial, set] = useState<TrialView>(),
    [busy, lock] = useState(false),
    [error, fail] = useState(""),
    [id, choose] = useState(v.position.focus);
  const current = useRef<TrialView | undefined>(undefined),
    mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (current.current) void dispose(current.current);
    };
  }, []);
  /** 旧请求返回时面板可能已经关闭，及时释放迟到的副本。 */
  async function send(move: DebugMove) {
    if (busy) return;
    lock(true);
    fail("");
    try {
      const r = await window.hub.call({
        op: "demandTrial",
        canvas: v.id,
        revision: v.revision,
        trial: trial?.id,
        serial: trial?.serial ?? 0,
        move,
      });
      if (!mounted.current) {
        void dispose(r);
        return;
      }
      current.current = r;
      set(r);
    } catch (e) {
      fail(e instanceof Error ? e.message : "试跑失败");
    } finally {
      lock(false);
    }
  }
  const n = v.nodes.find((x) => x.id === id)!;
  const sample = trial?.samples.find((x) => x.node === id);
  const fields = [
    ...new Set(
      v.nodes.flatMap((x) =>
        x.inputs.filter((f) => f.from === id).map((f) => f.field),
      ),
    ),
  ];
  return (
    <section aria-label="画布调试" className="dm-coverage">
      <nav>
        <strong>仅模拟 · r{v.revision}</strong>
        <button className="link" onClick={close}>
          关闭试跑
        </button>
      </nav>
      <p>
        请用合成数据。不会调用模型或工具。关闭或原计划更新后丢弃副本。真实执行需返回任务推进重新确认。
      </p>
      {error && <p role="alert">{error}</p>}
      {!trial ? (
        <button
          className="btn"
          disabled={busy}
          onClick={() => void send({ op: "建立" })}
        >
          建立试跑副本
        </button>
      ) : (
        <>
          <nav>
            <strong>
              试跑 {trial.id.slice(0, 8)} · {trial.status}
            </strong>
            {(["单步", "继续", "重置"] as const).map((op) => (
              <button
                key={op}
                className="btn"
                disabled={busy || (!trial.next && op !== "重置")}
                onClick={() => void send({ op })}
              >
                {op === "继续" ? "运行到断点" : op}
              </button>
            ))}
          </nav>
          <label>
            模拟节点
            <NativeSelect
              aria-label="模拟节点"
              value={id}
              onChange={(e) => choose(e.target.value)}
            >
              {v.nodes.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                  {trial.breaks.includes(x.id) ? " · 断点" : ""}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label>
            <input
              type="checkbox"
              disabled={busy}
              checked={trial.breaks.includes(id)}
              onChange={(e) =>
                void send({ op: "断点", node: id, enabled: e.target.checked })
              }
            />
            执行前断点
          </label>
          <form
            key={id}
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              void send({
                op: "模拟",
                node: id,
                required: data.has("required"),
                result: data.get("grade") as "通过" | "不通过" | "缺证",
                body: String(data.get("body")),
                fields: fields.flatMap((key) => {
                  const value = String(data.get("field-" + key)).trim();
                  return value ? [{ key, value }] : [];
                }),
              });
            }}
          >
            <label>
              <input
                type="checkbox"
                name="required"
                defaultChecked={sample?.required ?? n.required}
              />
              副本中必需
            </label>
            <NativeSelect
              name="grade"
              aria-label="模拟结论"
              defaultValue={sample?.result}
            >
              <option>通过</option>
              <option>不通过</option>
              <option>缺证</option>
            </NativeSelect>
            <input
              name="body"
              required
              aria-label="模拟输入"
              defaultValue={sample?.body ?? "模拟 · " + n.name}
            />
            {fields.map((key) => (
              <label key={key}>
                {key}
                <input
                  name={"field-" + key}
                  defaultValue={
                    sample?.fields.find((x) => x.key === key)?.value
                  }
                />
              </label>
            ))}
            <button className="btn" disabled={busy}>
              替换模拟输入并重置
            </button>
          </form>
          {trial.trace.map((x) => (
            <article key={x.node}>
              <strong>
                {x.name} · 模拟{x.result}
              </strong>
              <p>{x.body}</p>
              {x.handoff.map((line, i) => (
                <p key={i}>交接 · {line}</p>
              ))}
            </article>
          ))}
        </>
      )}
    </section>
  );
}
