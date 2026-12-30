import { useState } from "react";
import {
  label,
  type DeliveryCheck,
  type DeliveryEdition,
} from "@orbit/protocol";
import { reason } from "../connections/auth";
import { DeliveryBuildActions } from "./delivery-build";

/** 仅由本人请求时检查已登记的本机目录。更换历史版本时由父组件重建，不混用上一份结果。 */
export function EditionCheck({ data }: { data: DeliveryEdition }) {
  const [view, show] = useState<DeliveryCheck>(),
    [error, fail] = useState(""),
    [busy, working] = useState(false);
  /** 每次预检都从原始清单开始，不持久化检查结果或向外发起请求。 */
  async function check() {
    working(true);
    fail("");
    show(undefined);
    try {
      show(
        await window.hub.call({
          op: "deliveryCheck",
          id: data.space,
          version: data.version,
        }),
      );
    } catch (e) {
      fail(reason(e));
    } finally {
      working(false);
    }
  }
  return (
    <section className="dev-detail edition-list" aria-label="版本预检">
      <div className="dev-row">
        <span>
          <b>清单 v{data.version} · 版本预检</b>
          <small>
            按当前工作树和本机同步记录比较，不访问远端。「一致」只说明选定的版本证据相符。
          </small>
        </span>
        <button
          type="button"
          className="btn"
          onClick={() => void check()}
          disabled={busy}
        >
          {busy ? "核对中…" : view ? "重新预检" : "只读预检"}
        </button>
      </div>
      {error && (
        <p role="alert" className="warn">
          {error}
        </p>
      )}
      {view && (
        <>
          <small role="status">
            {label(view.time)} ·{" "}
            {view.rows.filter((r) => r.state === "一致").length} /{" "}
            {view.rows.length} 个工作树一致
          </small>
          {view.summary && (
            <Summary view={view.summary} version={view.version} />
          )}
          {view.rows.map((row) => (
            <article
              className="dev-card"
              key={row.id}
              aria-label={row.name + " 预检"}
            >
              <h3>
                {row.name}{" "}
                <span className="edition-state" data-state={row.state}>
                  {row.state}
                </span>
              </h3>
              <small>
                计划提交 {data.trees.find((t) => t.id === row.id)?.head}
              </small>
              {row.checks.map((c, i) => (
                <div className="edition-finding" key={i}>
                  <b>
                    {c.name} · {c.state}
                  </b>
                  <small>{c.detail}</small>
                  {c.next && <div>{c.next}</div>}
                </div>
              ))}
              {row.tracking && <small>{row.tracking}</small>}
              <DeliveryBuildActions
                data={data}
                row={row}
                presets={view.presets}
                refresh={check}
              />
            </article>
          ))}
        </>
      )}
    </section>
  );
}

/** 可整段选取的本机摘要，按固定版本区分历史签收与当前缺口，不自动转发。 */
function Summary({
  view,
  version,
}: {
  view: NonNullable<DeliveryCheck["summary"]>;
  version: number;
}) {
  const { run } = view;
  const groups = [
    [
      "关联 Bug",
      view.bugs?.map((b) => b.title + " · " + b.status) ?? ["未记录"],
    ],
    ["未覆盖与待复核", view.gaps],
    ["已接受例外", view.exceptions],
    ["版本证据", view.evidence],
  ] as const;
  return (
    <details className="dev-card edition-release">
      <summary>
        提测摘要 v{version} · {run?.signed ? "本版有历史签收" : "本版未签收"} ·{" "}
        {view.gaps.length} 项待核对
      </summary>
      <p>
        {run
          ? run.name +
            " · 计划 v" +
            run.plan +
            " · " +
            run.phase +
            " · " +
            (run.grade ?? "暂无结论")
          : "本版尚无正式提测记录"}
      </p>
      {run?.signed && (
        <p>
          签收于 {label(run.signed)} · {run.by} · 只适用于当时的版本和范围
        </p>
      )}
      {groups.map(([name, lines]) => (
        <div key={name} className="edition-finding">
          <b>
            {name} · {lines.length}
          </b>
          {lines.map((line, i) => (
            <small key={i}>{line}</small>
          ))}
        </div>
      ))}
    </details>
  );
}
