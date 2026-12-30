import { SignReview } from "../review/sign-review";
import { SavedGuides } from "./flow-skills";
import { SideEvidence } from "./flow-parity";
import { useState } from "react";
import {
  grades,
  expectedResult,
  exceptionPoints,
  stepOf,
  rerunImpact,
  proof,
  type FlowRun,
  type FlowNode,
  type FlowRequest,
  type Grade,
  type Proof,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { reason } from "../connections/auth";
const { call } = window.hub;
type Dialog = {
  run: FlowRun;
  close: () => void;
  updated: (x: FlowRun) => void;
};
type Action =
  Extract<FlowRequest, { op: "flowStep" }>["action"] | "签收" | "复核";
/** 每次人工处理显式标注来源和范围。留空的审核、缺陷与构建信息按缺证处理。 */
export function AddProof({ run, n, close, updated }: Dialog & { n: FlowNode }) {
  const [p, set] = useState<Proof>(() => ({
      citation: "",
      facts: "",
      ...(n.kind === "单端检查"
        ? {
            condition: run.plan.parity?.condition,
            fields: run.plan.parity?.fields.map((name) => ({
              name,
              visible: true,
              required: false,
              initial: "",
            })),
          }
        : {}),
    })),
    [error, fail] = useState(""),
    [saving, busy] = useState(false);
  const s = run.plan.subjects.find((x) => x.id === n.subject);
  /** 只更新本次准备提交的举证内容。 */
  const patch = (q: Partial<Proof>) => set({ ...p, ...q });
  const prior = stepOf(run, n.id).attempts.at(-1);
  /** 由本次提交的字段重新判断，旧证据只供比对不自动回填。 */
  async function save() {
    if (saving) return;
    if (!proof.safeParse(p).success) {
      fail("请填写证据出处并检查各字段长度、数量和格式");
      return;
    }
    busy(true);
    try {
      updated(
        await call({
          op: "flowProof",
          epoch: stepOf(run, n.id).epoch,
          id: run.id,
          node: n.id,
          proof: p,
        }),
      );
      close();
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
      title={"补充证据 · " + n.name}
      dirty={!!p.citation || !!p.facts || Object.keys(p).length > 2}
      close={() => {
        if (!saving) close();
      }}
      foot={
        <button
          className="btn primary"
          disabled={!p.citation.trim() || saving}
          onClick={save}
        >
          提交本次证据
        </button>
      }
    >
      <div className="desk-form dev-form flow-fields">
        <SavedGuides plan={run.plan} node={n} open />
        <div className="flow-box">
          <b>预期　{expectedResult(run.plan, n)}</b>
          <p>
            {run.plan.parity && s
              ? s.name + " · " + s.sha + " · " + s.environment
              : s
                ? s.name +
                  " · " +
                  s.branch +
                  " · " +
                  s.sha +
                  " / " +
                  s.job +
                  " · " +
                  s.environment
                : "产品 " + run.plan.product + " · 需求 " + run.plan.story}
          </p>
          {prior && (
            <p>
              上次　{prior.actual} · {prior.why.join("，")}
            </p>
          )}
        </div>
        {stepOf(run, n.id).received?.map((x) => (
          <p key={x.from + x.field}>
            {x.label}　{x.value}
          </p>
        ))}
        <label>
          证据出处
          <input
            value={p.citation}
            placeholder="原单编号、报告路径或测试记录"
            onChange={(e) => patch({ citation: e.target.value })}
          />
        </label>
        {["审核", "构建", "补充验证", "单端检查"].includes(n.kind) && (
          <label>
            实际提交或版本
            <input
              value={p.version ?? ""}
              onChange={(e) =>
                patch({ version: e.target.value.trim() || undefined })
              }
            />
          </label>
        )}
        {n.kind === "审核" && (
          <>
            <label>
              实际目标分支
              <input
                value={p.branch ?? ""}
                onChange={(e) => patch({ branch: e.target.value })}
              />
            </label>
            <label>
              审核结论
              <NativeSelect
                aria-label="审核结论"
                value={
                  p.approved === undefined
                    ? ""
                    : p.approved
                      ? "已批准"
                      : "未批准"
                }
                onChange={(e) =>
                  patch({
                    approved: e.target.value
                      ? e.target.value === "已批准"
                      : undefined,
                  })
                }
              >
                <option value="">待核实</option>
                <option>已批准</option>
                <option>未批准</option>
              </NativeSelect>
            </label>
            <label>
              未解决讨论数
              <input
                type="number"
                min={0}
                value={p.open ?? ""}
                onChange={(e) =>
                  patch({
                    open: e.target.value ? Number(e.target.value) : undefined,
                  })
                }
              />
            </label>
          </>
        )}
        {n.kind === "构建" && (
          <>
            <label>
              实际 Job
              <input
                value={p.job ?? ""}
                onChange={(e) => patch({ job: e.target.value })}
              />
            </label>
            <div className="dev-pair">
              <label>
                构建号
                <input
                  value={p.number ?? ""}
                  onChange={(e) => patch({ number: e.target.value })}
                />
              </label>
              <label>
                实际环境
                <input
                  value={p.environment ?? ""}
                  onChange={(e) => patch({ environment: e.target.value })}
                />
              </label>
            </div>
            <label>
              构建结果
              <NativeSelect
                aria-label="构建结果"
                value={p.status ?? ""}
                onChange={(e) => patch({ status: e.target.value || undefined })}
              >
                <option value="">待核实</option>
                {["成功", "失败", "不稳定", "已终止", "未构建", "构建中"].map(
                  (x) => (
                    <option key={x}>{x}</option>
                  ),
                )}
              </NativeSelect>
            </label>
          </>
        )}
        {n.kind === "缺陷" && (
          <>
            <div className="dev-pair">
              <label>
                实际产品编号
                <input
                  value={p.product ?? ""}
                  onChange={(e) => patch({ product: e.target.value })}
                />
              </label>
              <label>
                实际需求编号
                <input
                  value={p.story ?? ""}
                  onChange={(e) => patch({ story: e.target.value })}
                />
              </label>
            </div>
            <p>阻塞标准　{run.plan.block.join("、")}</p>
            <label>
              阻塞缺陷编号
              <input
                placeholder="用空格或逗号分隔，确认无阻塞可留空"
                onChange={(e) =>
                  patch({
                    blockers: e.target.value
                      .split(/[,，、\s]+/)
                      .filter(Boolean),
                  })
                }
              />
            </label>
            <label>
              待验证编号
              <input
                onChange={(e) =>
                  patch({
                    pending: e.target.value.split(/[,，、\s]+/).filter(Boolean),
                  })
                }
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={!!p.complete}
                onChange={(e) => patch({ complete: e.target.checked })}
              />
              已核对产品、需求、全部分页及筛选范围
            </label>
            <label>
              <input
                type="checkbox"
                checked={p.unknown === false}
                onChange={(e) =>
                  patch({
                    unknown: !e.target.checked,
                    blockers: p.blockers ?? [],
                  })
                }
              />
              已逐项核实阻塞情况，空列表表示确认无阻塞
            </label>
          </>
        )}
        {n.kind === "单端检查" && (
          <SideEvidence run={run} n={n} p={p} patch={patch} />
        )}
        {["补充验证", "分析", "单端检查"].includes(n.kind) && (
          <label>
            人工结论
            <NativeSelect
              aria-label="人工结论"
              value={p.manual || "待验证"}
              onChange={(e) => patch({ manual: e.target.value as Grade })}
            >
              {grades.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </NativeSelect>
          </label>
        )}
        <label>
          实际情况与差异
          <textarea
            rows={3}
            value={p.facts}
            maxLength={4000}
            onChange={(e) => patch({ facts: e.target.value })}
          />
        </label>
        <small>
          仅提交本机核对所需的事实。不要填入令牌、原始日志或完整接口响应。
        </small>
        {error && (
          <p role="alert" className="warn">
            {error}
          </p>
        )}
      </div>
    </Sheet>
  );
}
/** 拒绝、重查和例外签收必须保留明确的处理说明。 */
export function Decision({
  run,
  n,
  action,
  close,
  updated,
}: Dialog & { n: FlowNode; action: Action }) {
  const [note, explain] = useState(""),
    [by, name] = useState(""),
    [decision, choose] = useState<Grade>("待验证"),
    [ready, allowSigning] = useState(false),
    [adoption, rate] = useState<"采纳" | "需补证">(),
    [remarks, remark] = useState<Record<string, string>>({}),
    [exceptions, select] = useState<string[]>([]);
  const [error, fail] = useState(""),
    [saving, busy] = useState(false);
  const sign = action === "签收",
    review = action === "复核",
    current = stepOf(run, n.id).current;
  const receipt=action==="重跑"||action==="人工接管"?stepOf(run,n.id).outstanding:undefined;
  const [checkedEpoch,acknowledge]=useState<string>();
  const verified=!!receipt&&checkedEpoch===stepOf(run,n.id).epoch;
  const failed = sign ? exceptionPoints(run) : [];
  const affected = rerunImpact(run, [n.id]);
  /** 仅对当前展示的版本处理，签收另行绑定报告生成时间。 */
  async function save() {
    if (saving) return;
    busy(true);
    try {
      const base = { id: run.id, reason: note };
      const result = sign
        ? await call({
            op: "flowSign",
            ...base,
            by,
            at: run.report!.time,
            exceptions: [
              ...new Set(
                failed
                  .filter((x) => exceptions.includes(x.key))
                  .map((x) => x.node),
              ),
            ],
            remarks: failed.map((x) => ({
              key: x.key,
              reason: remarks[x.key]?.trim() || note,
            })),
          })
        : review
          ? await call({
              op: "flowReview",
              epoch: stepOf(run, n.id).epoch,
              ...base,
              node: n.id,
              reviewer: by,
              adoption,
              decision,
            })
          : await call({
              op: "flowStep",
              ...(receipt&&verified?{receipt:receipt.id}:{}),
              epoch: stepOf(run, n.id).epoch,
              ...base,
              node: n.id,
              action,
            });
      updated(result);
      close();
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
      title={action + " · " + (sign ? run.plan.name : n.name)}
      close={() => {
        if (!saving) close();
      }}
      dirty={
        !!note ||
        !!by ||
        !!exceptions.length ||
        !!adoption ||
        Object.values(remarks).some(Boolean)
      }
      foot={
        <button
          className="btn primary"
          disabled={
            saving ||
            !note.trim() ||
            ((sign || review) && !by.trim()) ||
            (sign && !ready) ||
            (!!receipt&&!verified)||
            failed.some((x) => !exceptions.includes(x.key))
          }
          onClick={save}
        >
          确认{action}
        </button>
      }
    >
      <div className="desk-form dev-form flow-fields">
        {!sign && <SavedGuides plan={run.plan} node={n} open />}
        {receipt&&<>
          <p className="warn">上次{receipt.kind}未取得可用回执。请先查看原会话或服务记录，处理说明中写明核对结果。原消耗不退回。{run.phase==="已暂停"?"处置后仍需点继续。":""}</p>
          <label><input type="checkbox" checked={verified} onChange={e=>acknowledge(e.target.checked?stepOf(run,n.id).epoch:undefined)}/>我已核实上次请求，确认可以{action}</label>
        </>}
        {sign ? (
          <>
            <b>
              计划 v{run.plan.version} · {run.report?.grade}
            </b>
            <p>
              签收仅适用这一版。接受例外会保留原始判断，无权触发构建或发布。
            </p>
            <SignReview run={run} ready={allowSigning} />
            {failed.map((x, i) => (
              <div className="flow-box" key={x.key}>
                <label>
                  <input
                    type="checkbox"
                    checked={exceptions.includes(x.key)}
                    onChange={(e) =>
                      select(
                        e.target.checked
                          ? [...exceptions, x.key]
                          : exceptions.filter((id) => id !== x.key),
                      )
                    }
                  />
                  接受例外 · {x.description}
                </label>
                {exceptions.includes(x.key) && (
                  <label>
                    本项意见（留空沿用本次签收理由）
                    <input
                      aria-label={"例外意见 " + (i + 1)}
                      maxLength={4000}
                      value={remarks[x.key] ?? ""}
                      onChange={(e) =>
                        remark({ ...remarks, [x.key]: e.target.value })
                      }
                    />
                  </label>
                )}
              </div>
            ))}
          </>
        ) : (
          <>
            <b>预期　{expectedResult(run.plan, n)}</b>
            <p>
              实际　{current?.actual || stepOf(run, n.id).error || "暂无证据"}
            </p>
            {review ? (
              <>
                <label>
                  复核结果
                  <NativeSelect
                    aria-label="复核结果"
                    value={decision}
                    onChange={(e) => choose(e.target.value as Grade)}
                  >
                    {grades.map((g) => (
                      <option key={g}>{g}</option>
                    ))}
                  </NativeSelect>
                </label>
                <label>
                  证据评价（可选）
                  <NativeSelect
                    aria-label="证据评价"
                    value={adoption ?? ""}
                    onChange={(e) =>
                      rate((e.target.value || undefined) as typeof adoption)
                    }
                  >
                    <option value="">暂不评价</option>
                    <option>采纳</option>
                    <option>需补证</option>
                  </NativeSelect>
                </label>
                <small>
                  评价只用于智能体反馈。业务是否通过由复核结果和原始证据决定。要退回任务请使用「驳回」。
                </small>
              </>
            ) : (
              <p>
                影响范围　
                {run.plan.nodes
                  .filter((x) => affected.includes(x.id))
                  .map((x) => x.name)
                  .join(" → ")}
                。已有签收会失效，已发送的材料无法撤回。
              </p>
            )}
          </>
        )}
        {(sign || review) && (
          <label>
            处理人
            <input
              maxLength={180}
              value={by}
              onChange={(e) => name(e.target.value)}
            />
          </label>
        )}
        <label>
          理由与补验要求
          <textarea
            value={note}
            maxLength={4000}
            onChange={(e) => explain(e.target.value)}
          />
        </label>
        {error && (
          <div role="alert" className="warn">
            {error}
          </div>
        )}
      </div>
    </Sheet>
  );
}
