import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ReceiptText } from "lucide-react";
import {
  usagePurposes,
  type UsageQuery,
  type UsageReport,
  type UsageQuota,
  type UsageEntry,
} from "@orbit/protocol";
import { Sheet, NativeSelect } from "../../shared/components";
import "./request-usage.css";

/** 本地日期边界采用相邻的两个午夜，避免把夏令时切换日当作固定 24 小时。 */
function dateRange(day: string) {
  const start = new Date(day + "T00:00:00");
  const from = start.getTime();
  if (!Number.isFinite(from) || from < 0) return;
  return { from, to: start.setDate(start.getDate() + 1) };
}
/** 将今天投影给日期控件，不采用 UTC 日期。 */
function today() {
  const time = new Date();
  return [
    time.getFullYear(),
    String(time.getMonth() + 1).padStart(2, "0"),
    String(time.getDate()).padStart(2, "0"),
  ].join("-");
}
/** 未计量与真实的零始终分开显示。 */
function count(n?: number) {
  return n === undefined ? "未知" : n.toLocaleString();
}
/** 显示美元估算时避免极小的非零费用被四舍五入成免费。 */
function money(n?: number) {
  return n === undefined
    ? "未知"
    : n > 0 && n < 1e-8
      ? "< $0.00000001"
      : "$" + n.toLocaleString("en-US", { maximumFractionDigits: 8 });
}
/** 额度仅在用户点选后读取，切换账号或过期时丢弃显示。 */
function Quota({ providers }: { providers: UsageReport["providers"] }) {
  const [quota, set] = useState<UsageQuota>(),
    [error, fail] = useState(""),
    [loading, busy] = useState(false),
    [current, choose] = useState("");
  const sources = providers.filter((p) => p.quota);
  const provider = sources.find((p) => p.id === current) ?? sources[0];
  useEffect(() => {
    if (!quota) return;
    const resets = quota.windows.flatMap((w) => (w.reset ? [w.reset] : []));
    if (!resets.length) return;
    const timer = setTimeout(
      () => {
        set(undefined);
        fail("额度窗口已重置，请重新读取");
      },
      Math.min(2147483647, Math.max(0, Math.min(...resets) - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [quota]);
  /** 不自动访问供应商，读取失败不保留旧值。 */
  async function load() {
    busy(true);
    set(undefined);
    fail("");
    try {
      set(await window.hub.call({ op: "chatQuota", id: provider.id }));
    } catch {
      fail("无法读取额度，请确认客户端支持并核对登录");
    } finally {
      busy(false);
    }
  }
  return (
    <section className="usage-quota">
      <div className="usage-options">
        <b>供应商额度</b>
        {provider && (
          <>
            <NativeSelect
              aria-label="额度账号"
              value={provider.id}
              disabled={loading}
              onChange={(e) => {
                choose(e.target.value);
                set(undefined);
                fail("");
              }}
            >
              {sources.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name}
                </option>
              ))}
            </NativeSelect>
            <button className="btn" disabled={loading} onClick={load}>
              {loading ? "读取中…" : "读取当前额度"}
            </button>
          </>
        )}
      </div>
      {!quota?.windows.length ? (
        <small>{error || "额度未知 · 不从上下文占用或本机 Token 推算"}</small>
      ) : (
        <>
          <small>
            账号 {quota.account} · {new Date(quota.time).toLocaleString()} 读取
            · 用至 80% 时提示
          </small>
          {quota.windows.map((w) => (
            <p key={w.kind} className={w.used >= 80 ? "warn" : ""}>
              {w.kind}
              {w.minutes ? " · " + w.minutes + " 分钟" : ""} · 已用 {w.used}% ·{" "}
              {w.reset
                ? new Date(w.reset).toLocaleString() + " 重置"
                : "重置时间未知"}
              {w.used >= 100
                ? " · 本窗口额度已用完"
                : w.used >= 80
                  ? " · 剩余额度较低"
                  : ""}
            </p>
          ))}
        </>
      )}
    </section>
  );
}
/** 每项从固定的计量快照展示，预算和已结算金额不混入估算。 */
function Entry({ row, report }: { row: UsageEntry; report: UsageReport }) {
  const owner =
    report.providers.find((p) => p.id === row.provider)?.name ??
    "连接 " + row.provider.slice(0, 8);
  const project = report.projects.find(
    (p) => p.id === (row.project ?? "none"),
  )?.name;
  return (
    <details className="usage-entry">
      <summary>
        <strong>{row.reported ?? row.requested}</strong>
        <span>
          {row.purpose} · {row.state} ·{" "}
          {new Date(row.start).toLocaleTimeString()}
        </span>
        <span>
          {count(row.total)} Token · 估算 {money(row.usd)}
        </span>
      </summary>
      {row.tierNote && <div className="warn">{row.tierNote}</div>}
      <small>
        {owner} · {project} · 账号 {row.account ?? "未知"} · {row.source} /{" "}
        {row.protocol}
      </small>
      <small>
        请求模型 {row.requested} · 回执模型 {row.reported ?? "未知"} · 所选档位{" "}
        {row.selectedTier ?? "跟随配置"} · 回执档位 {row.appliedTier ?? "未知"}
      </small>
      <small>
        输入 {count(row.input)} · 输出 {count(row.output)} · 缓存读{" "}
        {count(row.cacheRead)} · 缓存写 {count(row.cacheWrite)} · 推理{" "}
        {count(row.reasoning)}
      </small>
      <small>
        计价{" "}
        {row.price
          ? "每百万 Token 输入 $" +
            row.price.input +
            "，输出 $" +
            row.price.output +
            " · 版本 " +
            row.price.version +
            (row.price.filled
              ? " · " + new Date(row.price.filled).toLocaleString() + " 补价"
              : "")
          : "未知"}
      </small>
      {row.budgetMicros !== undefined && (
        <small>
          任务预算{" "}
          {row.budgetMicros === null
            ? "未设置金额上限"
            : money(row.budgetMicros / 1e6)}{" "}
          · 行动结算{" "}
          {money(
            row.settledMicros === undefined
              ? undefined
              : row.settledMicros / 1e6,
          )}
        </small>
      )}
      <small>
        {new Date(row.start).toLocaleString()} · {row.timing ?? "请求"}耗时{" "}
        {row.duration === undefined ? "未知" : count(row.duration) + " ms"}
      </small>
      <small>
        请求 {row.id} · 远端编号指纹 {row.remote ?? "未知"} · 尝试 {row.attempt}
      </small>
      {row.uncertain && <small>仅有部分用量或行动级回执，请求覆盖有限。</small>}
    </details>
  );
}

type Scope = { thread: string; turn: string };
/** 两个入口查询同一台账。只在抽屉打开后读取当前页，不把请求列表带回普通对话首屏。 */
function UsageSheet({ scope, close }: { scope?: Scope; close: () => void }) {
  const [day, setDay] = useState(today),
    [filter, choose] = useState<
      Pick<UsageQuery, "model" | "purpose" | "project" | "offset">
    >({}),
    [report, show] = useState<UsageReport>(),
    [error, fail] = useState(""),
    [revision, reload] = useState(0);
  useEffect(() => {
    const range = scope ?? dateRange(day);
    show(undefined);
    if (!range) {
      fail("请选择有效日期");
      return;
    }
    let live = true;
    fail("");
    void window.hub.call({ op: "chatUsage", range, ...filter }).then(
      (result) => {
        if (live) show(result);
      },
      () => {
        if (live) fail("明细读取失败，请重试");
      },
    );
    return () => {
      live = false;
    };
  }, [scope?.thread, scope?.turn, day, filter, revision]);
  const offset = filter.offset ?? 0;
  return (
    <Sheet wide title={scope ? "本轮请求明细" : "用量中心"} close={close}>
      <div className="usage-center">
        <div className="usage-options">
          {!scope && (
            <input
              type="date"
              className="input"
              min="1970-01-01"
              aria-label="统计日期"
              value={day}
              onChange={(e) => {
                setDay(e.target.value);
                choose({});
              }}
            />
          )}
          <NativeSelect
            aria-label="用量项目"
            value={filter.project ?? ""}
            onChange={(e) =>
              choose({
                ...filter,
                project: e.target.value || undefined,
                offset: 0,
              })
            }
          >
            <option value="">全部项目</option>
            {report?.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="用量模型"
            value={filter.model ?? ""}
            onChange={(e) =>
              choose({
                ...filter,
                model: e.target.value || undefined,
                offset: 0,
              })
            }
          >
            <option value="">全部模型</option>
            {report?.models.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="请求用途"
            value={filter.purpose ?? ""}
            onChange={(e) =>
              choose({
                ...filter,
                purpose: (e.target.value as UsageQuery["purpose"]) || undefined,
                offset: 0,
              })
            }
          >
            <option value="">全部用途</option>
            {usagePurposes.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </NativeSelect>
          <button className="btn" onClick={() => reload(revision + 1)}>
            刷新明细
          </button>
        </div>
        {error ? (
          <p role="alert" className="warn">
            {error}
          </p>
        ) : !report ? (
          <p>正在读取明细…</p>
        ) : (
          <>
            <section className="usage-summary">
              <b>
                本机已观察 {report.count} 条 · {count(report.total)} Token
              </b>
              <span>
                已知输入 {count(report.input)} · 输出 {count(report.output)} ·
                用量未知 {report.unknown} 条
              </span>
              <span>
                API 估算 {money(report.usd)} · 未计价 {report.unpriced} 条
              </span>
              <small>
                仅汇总已取得的字段。按本机保存的输入输出单价估算，缓存及推理分项不重复相加，实际费用以账单为准。
              </small>
              <small>
                旧对话统计、分支复制和未发出的请求不补入明细。
                {scope
                  ? "包含同一提交的失败重试及后台追问。"
                  : "智能体旧回执按行动展示，预算单独列示。"}
                {report.uncertain
                  ? "覆盖有限 " + report.uncertain + " 条。"
                  : ""}
              </small>
              {report.missed && (
                <div className="warn">
                  本次运行出现用量写入失败，汇总可能不完整。
                </div>
              )}
            </section>
            {!scope && <Quota providers={report.providers} />}
            {!report.count && <p>此范围没有可核对的请求明细。</p>}
            {report.rows.map((row) => (
              <Entry key={row.id} row={row} report={report} />
            ))}
            {(report.count > 30 || offset > 0) && (
              <div className="usage-options">
                <button
                  className="btn"
                  disabled={!offset}
                  onClick={() =>
                    choose({ ...filter, offset: Math.max(0, offset - 30) })
                  }
                >
                  上一页
                </button>
                第 {offset / 30 + 1} 页
                <button
                  className="btn"
                  disabled={offset + 30 >= report.count}
                  onClick={() => choose({ ...filter, offset: offset + 30 })}
                >
                  下一页
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
/** 以用户动作打开本轮或跨项目的本机明细。 */
export function UsageButton({ scope }: { scope?: Scope }) {
  const [open, set] = useState(false);
  return (
    <>
      {scope ? (
        <button
          className="usage-inline"
          aria-label="本轮请求明细"
          title="本轮请求明细"
          onClick={() => set(true)}
        >
          <ReceiptText size={14} />
        </button>
      ) : (
        <button className="btn" onClick={() => set(true)}>
          用量中心
        </button>
      )}
      {open &&
        createPortal(
          <UsageSheet scope={scope} close={() => set(false)} />,
          document.body,
        )}
    </>
  );
}
