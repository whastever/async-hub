import { Loading } from "../shared/loading";
import { SavedGuides } from "./flow-skills";
import { useState } from "react";
import {
  label,
  mrText,
  impacted,
  reuseSelection,
  reviewRequired,
  type FlowRun,
  type Preview,
} from "@orbit/protocol";
import { Sheet } from "../shared/components";
import { reason } from "../connections/auth";
const { call } = window.hub;
/** 本机节点始终随计划确认，其他账号、人工或模型动作均逐项选择，补授权只选变化项。 */
export function FlowConfirm({
  value,
  close,
  open,
  renew,
}: {
  value: Preview;
  close: () => void;
  open: (x: FlowRun) => void;
  renew?: FlowRun;
}) {
  const { plan, permissions, token, issues } = value;
  const [picked, pick] = useState<string[]>(() =>
    renew
      ? []
      : permissions
          .filter((p) => !p.error && ["本机规则", "人工举证"].includes(p.tool))
          .map((p) => p.node),
  );
  const [fresh, requestFresh] = useState<string[]>([]);
  const [logs, allow] = useState<string[]>([]),
    [error, fail] = useState(""),
    [loading, busy] = useState(false);
  const refused = permissions.filter(
    (p) =>
      !picked.includes(p.node) &&
      (!renew || !renew.steps.find((s) => s.id === p.node)?.grant),
  );
  const affect = impacted(
    plan,
    refused.map((x) => x.node),
  );
  const selectable = permissions.filter(
    (p) => !p.error && p.tool !== "本机规则" && p.tool !== "模型",
  );
  const grants = picked.map((id) => ({
    id,
    logs: logs.includes(id),
    refresh: fresh.includes(id),
  }));
  const reuse = reuseSelection(value, grants);
  const calls = permissions.filter(
    (p) =>
      p.tool === "模型" &&
      picked.includes(p.node) &&
      !reuse.keep.includes(p.node),
  ).length;
  /** 用计划中的任务名解释复用和重查清单。 */
  const name = (id: string) => plan.nodes.find((n) => n.id === id)?.name || id;
  /** 一次性令牌和计划版本由引擎复核，失败后不按新身份自动重发。 */
  async function confirm() {
    if (loading) return;
    busy(true);
    fail("");
    try {
      open(
        await call({
          op: "flowStart",
          token,
          grants,
        }),
      );
    } catch (e) {
      fail(reason(e));
    } finally {
      busy(false);
    }
  }
  return (
    <Sheet
      center
      wide
      title={renew ? "补充本次授权" : "核对本次运行"}
      close={() => {
        if (!loading) close();
      }}
      foot={
        <>
          <span className="flow-grow">
            {picked.length} 项 · 预计模型调用 {calls} 次
          </span>
          <button className="btn" disabled={loading} onClick={close}>
            返回
          </button>
          <button
            className="btn primary"
            disabled={loading || !picked.length || !!issues.length}
            onClick={confirm}
          >
            {loading && <Loading />}
            {renew ? "确认补充授权" : "确认授权并运行"}
          </button>
        </>
      }
    >
      <div className="dev-detail flow-confirm">
        <h3>
          {plan.name} · v{plan.version}
        </h3>
        <b>{plan.goal}</b>
        <p>{plan.scope}</p>
        {!!plan.mrs?.length && (
          <section className="flow-box">
            <b>本版 MR 范围</b>
            {plan.mrs.map((x) => (
              <p key={x.identity}>{mrText(x)}</p>
            ))}
          </section>
        )}
        {plan.seedTrace && (
          <section className="flow-box">
            <b>
              任务草稿 · 修订 {plan.seedTrace.revision} · 原始要求{" "}
              {plan.seedTrace.items.length} 项
            </b>
            <p>约束　{plan.seedTrace.constraints || "未提供"}</p>
            {plan.seedTrace.review && <p>处理说明　{plan.seedTrace.review}</p>}
            {plan.exclusions?.map((e) => (
              <p className="warn" key={e.id}>
                本版排除 {e.id} · {e.reason}
              </p>
            ))}
            <details>
              <summary>核对全部原始要求</summary>
              {plan.seedTrace.items.map((r) => (
                <p key={r.id}>
                  {r.id} · {r.text}
                </p>
              ))}
            </details>
          </section>
        )}
        <p>
          本次授权到 {label(value.expires)}。每项最多 {plan.limits.attempts}{" "}
          次尝试，模型总计最多 {plan.limits.calls} 次。
          {plan.limits.cost != null
            ? "当前模型无法保证金额上限，外发将被阻止。"
            : "模型费用未知，发送前另行确认。"}
          预览最长有效 10 分钟。
        </p>
        {!!value.delivery?.length && (
          <details className="dev-lines">
            <summary>本机交付范围 · {value.delivery.length} 项</summary>
            <small>仅作范围对照，不为这些对象新增读取授权。</small>
            {value.delivery.map((x) => (
              <p key={x.kind + x.id}>
                {x.kind} · {x.title} · {x.detail}
                {x.unknown ? " · 待核实" : ""}
              </p>
            ))}
          </details>
        )}
        <details className="dev-lines">
          <summary>目标、验收条件与输入</summary>
          {plan.subjects.map((s) => (
            <p key={s.id}>
              {s.name} {s.mrLabel}{" "}
              {s.sharedBuild &&
                " · 共享 " +
                  (plan.subjects.find((x) => x.id === s.sharedBuild)?.mrLabel ??
                    s.sharedBuild) +
                  " 的构建"}{" "}
              · {s.branch} · {s.sha} → {s.job} / {s.environment}
              {s.mergeSha
                ? " · 合并 " + s.mergeSha + " 依据 " + s.mergeProof
                : ""}
            </p>
          ))}
          {plan.criteria.map((c) => (
            <p key={c.id}>
              {c.required ? "必需" : "参考"} · {c.title}
            </p>
          ))}
          <pre>{plan.inputs || "无额外输入"}</pre>
        </details>
        {!!issues.length && (
          <div className="warn">
            {issues.map((x, i) => (
              <p key={i}>{x.reason}</p>
            ))}
          </div>
        )}
        {!!value.impact.length && !renew && (
          <div className="flow-box">
            重新核对　
            {permissions
              .filter((x) => !reuse.keep.includes(x.node))
              .map((x) => name(x.node))
              .join("、")}
            <p>
              可复用　{reuse.keep.map(name).join("、") || "无"}
              {reuse.until && " · 有效期最早到 " + label(reuse.until)}
              。需重新同意使用对应材料，日志授权缩小时重新采集。
            </p>
          </div>
        )}
        {renew ? (
          <p>
            仅勾选需要新增或变更的授权。未勾选的既有授权保持不变。撤销请返回节点操作。
          </p>
        ) : (
          <div className="desk-actions">
            <button
              className="btn"
              onClick={() =>
                pick([
                  ...new Set([...picked, ...selectable.map((x) => x.node)]),
                ])
              }
            >
              选择列出的只读检查和人工举证
            </button>
            <button
              className="link"
              onClick={() => {
                pick(
                  permissions
                    .filter((x) => x.tool === "本机规则")
                    .map((x) => x.node),
                );
                allow([]);
                requestFresh([]);
              }}
            >
              只留本机规则
            </button>
          </div>
        )}
        {!!value.groups?.length && (
          <section className="flow-box flow-groups">
            <b>按账号与资源选择只读检查</b>
            <small>
              组内每个对象列在下方，可逐项调整。选择整组不包含失败日志、模型或外发。
              {renew ? "取消勾选不撤销既有授权。" : ""}
            </small>
            {value.groups.map((group, i) => {
              const all = group.nodes.every((x) => picked.includes(x)),
                some = group.nodes.some((x) => picked.includes(x));
              return (
                <div key={i}>
                  <label>
                    <input
                      type="checkbox"
                      aria-label={"只读组 " + (i + 1) + " " + group.purpose}
                      ref={(el) => {
                        if (el) el.indeterminate = some && !all;
                      }}
                      checked={all}
                      onChange={(e) => {
                        if (e.target.checked)
                          pick([...new Set([...picked, ...group.nodes])]);
                        else {
                          pick(
                            picked.filter((id) => !group.nodes.includes(id)),
                          );
                          allow(logs.filter((id) => !group.nodes.includes(id)));
                          requestFresh(
                            fresh.filter((id) => !group.nodes.includes(id)),
                          );
                        }
                      }}
                    />
                    {group.purpose} ·{" "}
                    {group.nodes.filter((x) => picked.includes(x)).length}/
                    {group.nodes.length}
                  </label>
                  <small>
                    {group.identity} · {group.resource}
                  </small>
                  {group.nodes.map((id) => (
                    <small key={id}>
                      {name(id)} ·{" "}
                      {permissions.find((x) => x.node === id)?.scope}
                    </small>
                  ))}
                </div>
              );
            })}
          </section>
        )}
        {permissions.map((p) => {
          const node = plan.nodes.find((n) => n.id === p.node)!;
          const info = value.reuseDetails?.find((x) => x.node === p.node);
          const active = picked.includes(p.node),
            old = renew?.steps.find((s) => s.id === p.node);
          return (
            <section className="flow-grant" key={p.node}>
              <label>
                <input
                  type="checkbox"
                  aria-label={p.title}
                  disabled={p.tool === "本机规则" || !!p.error}
                  checked={active}
                  onChange={(e) => {
                    pick(
                      e.target.checked
                        ? [...picked, p.node]
                        : picked.filter((id) => id !== p.node),
                    );
                    allow(logs.filter((id) => id !== p.node));
                    requestFresh(fresh.filter((id) => id !== p.node));
                  }}
                />
                <b>{p.title}</b>
                <span className="flow-tag">{p.tool}</span>
                {reviewRequired(plan, node) && (
                  <span className="flow-tag">需本人复核</span>
                )}
                {p.changed && <span className="flow-tag risk">权限变化</span>}
              </label>
              <p>
                {p.identity} → {p.recipient}
              </p>
              <p>
                {p.scope} · {p.fields.join("、")}
              </p>
              {value.changes
                ?.find((x) => x.node === p.node)
                ?.details.map((x, i) => (
                  <p key={i} className="grant-delta">
                    {x}
                  </p>
                ))}
              {info && (
                <p className="flow-evidence-note">
                  {reuse.keep.includes(p.node)
                    ? "本次复用"
                    : p.tool === "本机规则"
                      ? "本机重算"
                      : active
                        ? "需重新取证"
                        : "未授权"}
                  　{reuse.reasons.get(p.node) ?? info.reason}
                </p>
              )}
              {info?.until !== undefined && active && (
                <label>
                  <input
                    type="checkbox"
                    aria-label={"重新取证 " + p.title}
                    checked={fresh.includes(p.node)}
                    onChange={(e) =>
                      requestFresh(
                        e.target.checked
                          ? [...fresh, p.node]
                          : fresh.filter((x) => x !== p.node),
                      )
                    }
                  />
                  即使原证据有效，本次也重新取证
                </label>
              )}
              <SavedGuides plan={plan} node={node} />
              {p.error ? (
                <div className="warn">{p.error}</div>
              ) : (
                ["GitLab", "Jenkins", "禅道"].includes(p.tool) && (
                  <small>
                    账号已配置，资源读取权在执行时核对。仅本次只读。
                  </small>
                )
              )}
              {old && (
                <p>
                  原状态　{old.state} · {old.grant?.identity || "未授权"}
                  {old.grant?.logs ? " · 含失败日志" : ""}
                </p>
              )}
              {p.logs && (
                <label>
                  <input
                    type="checkbox"
                    disabled={!active}
                    checked={logs.includes(p.node)}
                    onChange={(e) =>
                      allow(
                        e.target.checked
                          ? [...logs, p.node]
                          : logs.filter((id) => id !== p.node),
                      )
                    }
                  />
                  另行同意读取此构建的失败日志片段
                </label>
              )}
            </section>
          );
        })}
        {!!refused.length && (
          <p className="warn">
            以下分支可能缺少证据，报告会保留缺口。
            {affect
              .filter((id) => permissions.some((p) => p.node === id))
              .map(name)
              .join("、")}
          </p>
        )}
        {error && (
          <div role="alert" className="warn">
            {error}。请返回重新预览。
          </div>
        )}
      </div>
    </Sheet>
  );
}
