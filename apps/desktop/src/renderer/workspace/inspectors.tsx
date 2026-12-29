import { Loading, PageLoading } from "../shared/loading";
import { NativeSelect } from "../shared/native-select";
import { ReviewLinkActions } from "../review/review-link";
import { openReviews } from "../review/reviews";
import { BriefContext } from "../brief/brief-context";
import { useContext } from "react";
import { useState } from "react";
import {
  label,
  type BuildRun,
  type BuildPreset,
  type BuildInfo,
  type BuildInputs,
  type PendingItem,
  type ReviewInfo,
} from "@orbit/protocol";
import { reason } from "../connections/auth";
const { call } = window.hub;
/** 详情折叠显示来源，长内容可选中复制。 */
function Lines({ title, rows }: { title: string; rows: string[] }) {
  return (
    <details className="dev-lines">
      <summary>
        {title} · {rows.length}
      </summary>
      {rows.map((x, i) => (
        <p key={i}>{x}</p>
      ))}
    </details>
  );
}
/** 用户主动加载单条 MR，显示同一版本覆盖的材料与缺失项目。 */
export function MrInspect({ row }: { row: PendingItem }) {
  const brief = useContext(BriefContext);
  const [value, set] = useState<ReviewInfo>(),
    [loading, busy] = useState(false),
    [error, fail] = useState("");
  /** 读取失败不覆盖已展示的证据。 */
  async function load() {
    busy(true);
    fail("");
    try {
      set(await call({ op: "mrInspect", identity: row.identity }));
    } catch (e) {
      fail(reason(e));
    } finally {
      busy(false);
    }
  }
  return (
    <div className="dev-detail">
      <div className="desk-actions">
        <button
          className="btn"
          onClick={() => openReviews({ source: "mr", identity: row.identity })}
        >
          分配评审
        </button>
        <button className="btn" disabled={loading} onClick={load}>
          {loading ? <Loading>读取中…</Loading> : "读取 MR 详情"}
        </button>
        <button
          className="link"
          onClick={() =>
            call({
              op: "open",
              id: row.task,
              key: row.key,
              change: false,
            }).catch((e) => fail(reason(e)))
          }
        >
          打开原单
        </button>
        {row.sha && (
          <ReviewLinkActions
            key={row.identity + row.sha}
            identity={row.identity}
            sha={row.sha}
            open={() => openReviews({ source: "mr", identity: row.identity })}
          />
        )}
        <button
          className="btn"
          onClick={() =>
            brief({
              kind: "MR 评审",
              identity: row.identity,
              materials: value
                ? [
                    {
                      label: "GitLab 审核信息 · " + value.sha,
                      text:
                        "审核 " +
                        (value.approved === undefined
                          ? "未知"
                          : value.approved
                            ? "通过"
                            : "未通过") +
                        " · " +
                        value.warnings.join("。"),
                      source: {
                        kind: "原单",
                        id: row.identity,
                        version: value.sha,
                      },
                    },
                    ...value.diffs.map((x) => ({
                      label: "差异 " + x.name + " @ " + value.sha,
                      text: x.text,
                      private: true,
                    })),
                    ...value.commits.map((text) => ({
                      label: "提交",
                      text,
                      private: true,
                    })),
                    ...value.notes.map((text) => ({
                      label: "讨论",
                      text,
                      private: true,
                    })),
                  ]
                : [
                    {
                      label: "覆盖限制",
                      text: "未读取文件差异和讨论，不能据此断定变更无风险。",
                    },
                  ],
            })
          }
        >
          辅助评审
        </button>
      </div>
      {error && <p className="warn">{error}</p>}
      {value && (
        <>
          <p>
            GitLab · {label(value.time)} · 当前版本 {value.sha}
          </p>
          <p>
            上次查看 {value.prior || "首次读取"}{" "}
            {value.prior && value.prior !== value.sha ? "· 有新提交" : ""}
          </p>
          {row.sha !== value.sha && (
            <p className="warn">清单与详情版本不同，请刷新检查。</p>
          )}
          <p>
            审核人 {value.reviewers.join("、") || "未知"} ·{" "}
            {value.approved === undefined
              ? "审核结果未知"
              : value.approved
                ? "已批准"
                : "未批准"}{" "}
            · 已审核 {value.approvedBy.join("、") || "未知"}
          </p>
          <Lines
            title="待解决"
            rows={value.notes.filter((x) => x.startsWith("待解决"))}
          />
          <Lines title="全部讨论" rows={value.notes} />
          <Lines title="提交" rows={value.commits} />
          <Lines title="流水线" rows={value.pipelines} />
          <details className="dev-lines">
            <summary>变更文件 · {value.diffs.length}</summary>
            {value.diffs.map((d, i) => (
              <details key={i}>
                <summary>{d.name}</summary>
                <pre>{d.text || "差异不可用"}</pre>
              </details>
            ))}
          </details>
          {!!value.warnings.length && (
            <div className="warn">{value.warnings.join("。")}</div>
          )}
        </>
      )}
    </div>
  );
}
/** 参数逐行比较，本机实际提交、当前预设和远端历史分别展示。 */
export function CiInspect({
  run,
  presets,
  inputs,
}: {
  run: BuildRun;
  presets: BuildPreset[];
  inputs?: BuildInputs | null;
}) {
  const brief = useContext(BriefContext);
  const [value, set] = useState<BuildInfo>(),
    [loading, busy] = useState(false),
    [error, fail] = useState("");
  const options = presets.filter(
    (x) =>
      x.authId === run.authId &&
      x.user === run.user &&
      JSON.stringify(x.job) === JSON.stringify(run.job),
  );
  const [selected, choose] = useState(run.presetId || "");
  const preset = options.find((p) => p.id === selected);
  const names = [
    ...new Set(
      [inputs?.values, preset?.values, value?.previousValues].flatMap((x) =>
        Object.keys(x ?? {}),
      ),
    ),
  ];
  /** 日志联动完全由本次操作决定，不在详情初始化时预取。 */
  async function load(logs: boolean) {
    busy(true);
    fail("");
    try {
      set(await call({ op: "ciInspect", id: run.id, logs }));
    } catch (e) {
      fail(reason(e));
    } finally {
      busy(false);
    }
  }
  return (
    <section className="dev-detail">
      <h3>参数与版本对比</h3>
      <div className="desk-actions">
        <NativeSelect
          aria-label="对比预设"
          value={selected}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">选择同一 Job 预设</option>
          {options.map((p) => (
            <option key={p.id} value={p.id}>
              {p.group} / {p.name}
            </option>
          ))}
        </NativeSelect>
        <button
          className="btn"
          disabled={loading || !run.number}
          onClick={() => load(false)}
        >
          核对版本与阶段
        </button>
        <button
          className="btn"
          disabled={loading || !run.number}
          onClick={() => load(true)}
        >
          读取关键日志
        </button>
        <button
          className="btn"
          onClick={() =>
            brief({
              kind: "构建排障",
              build: run.id,
              materials: [
                {
                  label: "构建版本",
                  text:
                    "SHA " +
                    (value?.sha || "未知") +
                    " · 上次成功 #" +
                    (value?.previous || "未知") +
                    " · " +
                    (value?.previousSha || "版本未知") +
                    " · " +
                    (value?.warnings.join("。") || "请核对日志覆盖范围"),
                  source: { kind: "构建", id: run.id, version: value?.sha },
                },
                ...(value?.stages ?? []).map((text) => ({
                  label: "阶段",
                  text,
                })),
                ...(value?.lines ?? []).map((text) => ({
                  label: "关键错误片段",
                  text,
                  private: true,
                })),
                ...names.map((name) => ({
                  label: "参数 " + name,
                  text:
                    "本次 " +
                    (inputs?.values[name] ?? "未知") +
                    " · 预设 " +
                    (preset?.values[name] ?? "未知") +
                    " · 上次成功 " +
                    (value?.previousValues?.[name] ?? "未知"),
                  private: true,
                })),
              ],
            })
          }
        >
          分析原因
        </button>
      </div>
      {loading && <PageLoading variant="section" label="正在读取 Jenkins" />}
      {error && <p className="warn">{error}</p>}
      <div className="dev-table">
        <b>参数</b>
        <b>本次</b>
        <b>当前预设</b>
        <b>上次成功 {value?.previous ? "#" + value.previous : ""}</b>
        {names.map((name) => (
          <div className="dev-table-row" key={name}>
            <span>{name}</span>
            {[inputs?.values, preset?.values, value?.previousValues].map(
              (src, i) => (
                <span
                  key={i}
                  className={
                    i &&
                    src?.[name] !== undefined &&
                    inputs?.values[name] !== undefined &&
                    src[name] !== inputs.values[name]
                      ? "dev-diff"
                      : ""
                  }
                >
                  {src?.[name] ?? "未知"}
                </span>
              ),
            )}
          </div>
        ))}
      </div>
      {!names.length && <p>暂无可比较的参数</p>}
      {value && (
        <>
          <p>
            分支 {value.branch || "未知"} · 本次 {value.sha || "未知"} ·
            上次成功 {value.previousSha || "未知"}
          </p>
          <Lines title="构建阶段" rows={value.stages} />
          {!!value.lines.length && <pre>{value.lines.join("\n")}</pre>}
          {!!value.warnings.length && (
            <div className="warn">{value.warnings.join("。")}</div>
          )}
        </>
      )}
    </section>
  );
}
