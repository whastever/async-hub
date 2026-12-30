import { EditionButton } from "./delivery-edition";
import { PageLoading } from "../shared/loading";
import { useState, useEffect } from "react";
import {
  label,
  type DeliveryView,
  type DeliveryItem,
  type Snapshot,
} from "@orbit/protocol";
import { reason } from "../connections/auth";
import type { DevProps } from "./work-data";
import { NativeSelect } from "../shared/components";
/** 只按当前工作区与所选版本读取本机交付依据，不在渲染时请求服务。 */
export function useDelivery(state: Snapshot, id?: string, run?: string) {
  const [value, set] = useState<DeliveryView>(),
    [error, fail] = useState("");
  useEffect(() => {
    if (!id) return;
    let live = true;
    void window.hub.call({ op: "workDelivery", id, run }).then(
      (x) => {
        if (live) {
          set(x);
          fail("");
        }
      },
      (e) => {
        if (live) {
          set(undefined);
          fail(reason(e));
        }
      },
    );
    return () => {
      live = false;
    };
  }, [id, run, state]);
  return { value, error };
}
/** 仅对确有本机详情的行提供跳转，无法匹配的历史来源仍显示原因。 */
function Source({ x, dev }: { x: DeliveryItem; dev: DevProps }) {
  const { state, go, follow } = dev;
  return (
    <div className="dev-row">
      <span>
        <b>
          {x.kind} · {x.title}
        </b>
        <small>
          {x.detail || "缺少说明"}
          {x.unknown && " · 未知，需核对"}
        </small>
      </span>
      {x.kind === "仓库" && dev.data.repos.some((r) => r.id === x.id) && (
        <button className="link" onClick={() => go(9, undefined, x.id)}>
          仓库详情
        </button>
      )}
      {(x.kind === "MR" || x.kind === "Bug") &&
        state.checklist?.some((t) => t.identity === x.id) && (
          <button className="link" onClick={() => follow(x.id)}>
            查看单据
          </button>
        )}
      {x.kind === "构建" &&
        [...state.builds, ...(state.followedBuilds ?? [])].some(
          (t) => t.id === x.id,
        ) && (
          <button className="link" onClick={() => go(6, undefined, x.id)}>
            构建详情
          </button>
        )}
    </div>
  );
}
/** 对照当时签收、现在关联的对象与实际证据。原始技术结论始终单列。 */
export function DeliveryCard({ space, dev }: { space: string; dev: DevProps }) {
  const [id, choose] = useState("");
  const { value: x, error } = useDelivery(dev.state, space, id || undefined);
  if (!x)
    return error ? (
      <p className="warn" role="alert">{error}</p>
    ) : (
      <PageLoading variant="section" label="正在整理本机交付清单" />
    );
  const entry = x.reports.find((r) => r.id === x.compared);
  return (
    <section className="dev-card" aria-label="交付清单">
      <div className="dev-row">
        <span>
          <h3>交付清单 · {x.items.length} 项关联</h3>
          <small>
            {x.items.filter((x) => x.kind === "MR").length} 条 MR ·{" "}
            {x.items.filter((x) => x.kind === "构建").length} 次构建 ·{" "}
            {x.items.filter((x) => x.pending).length} 个待验证缺陷 ·{" "}
            {x.items.filter((x) => x.unknown).length} 项未知
          </small>
        </span>
        {x.reports.length > 1 && (
          <NativeSelect
            aria-label="交付对照"
            value={id}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">最新提测</option>
            {x.reports.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} v{r.version} · {r.signed ? "已签收" : r.phase} ·{" "}
                {label(r.time)}
              </option>
            ))}
          </NativeSelect>
        )}
      </div>
      <div className="edition-entry">
        <EditionButton space={space}/>
        {!!x.edition&&<EditionButton space={space} version={x.edition}/>}
      </div>
      {entry && (
        <div className="dev-row">
          <span>
            <b>
              {entry.name} v{entry.version} · {entry.phase} · 当时结论{" "}
              {entry.grade ?? "待验证"}
            </b>
            <small>
              {entry.signed
                ? "签收 " +
                  label(entry.signed) +
                  " · 接受例外 " +
                  entry.accepted +
                  " 项"
                : "未签收"}{" "}
              · {x.current ? "本机范围与记录一致" : "当前交付需核对"}
            </small>
          </span>
          <button
            className="link"
            onClick={() => dev.go(14, undefined, entry.id)}
          >
            查看运行
          </button>
          <button
            className="link"
            onClick={() => dev.go(12, undefined, "run:" + entry.id)}
          >
            重新规划
          </button>
        </div>
      )}
      {x.next && <p className="note">下一步 · {x.next}</p>}
      {x.changes.map((c) => (
        <p key={c} className="warn">
          {c}
        </p>
      ))}
      {x.targets.map((t) => (
        <div className="dev-row" key={t.id}>
          <span>
            <b>{t.name}</b>
            <small>
              审核 {t.review} · 构建 {t.build}
            </small>
            <small>
              预期 {t.expected || "未知"} · 实际 {t.actual}
            </small>
          </span>
          {t.reviewId && (
            <button
              className="link"
              onClick={() =>
                dev.go(14, undefined, x.compared + "/" + t.reviewId)
              }
            >
              审核节点
            </button>
          )}
          {t.buildId && (
            <button
              className="link"
              onClick={() =>
                dev.go(14, undefined, x.compared + "/" + t.buildId)
              }
            >
              构建节点
            </button>
          )}
        </div>
      ))}
      <details className="dev-lines">
        <summary>核对当前关联和缺口</summary>
        <p className="note">
          来自本机最近同步，审批与讨论未实时复查。关联清单含预设最近一次构建，不代表已核实每一项。实际覆盖按提测目标和证据判断。
        </p>
        {x.items.map((item) => (
          <Source key={item.kind + item.id} x={item} dev={dev} />
        ))}
        {!x.items.length && <p>尚未关联 MR、Bug、构建或仓库。</p>}
      </details>
    </section>
  );
}
