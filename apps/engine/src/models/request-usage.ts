import type { DatabaseSync } from "node:sqlite";
import type {
  AgentReceipt,
  AgentSpec,
  ChatChoice,
  UsageEntry,
  UsageQuery,
  UsageReport,
} from "@orbit/protocol";
import {
  accountLabel,
  metricName,
  priceKey,
  rate,
  RequestMeter,
  tokens,
  type PriceSource,
  type UsageLink,
} from "./request-meter";

// 重试会替换气泡而保留提交单，删除对话时才按线程清除相关明细。
export const usageSchema = `
CREATE TABLE IF NOT EXISTS model_requests(
 id TEXT PRIMARY KEY, thread TEXT REFERENCES chat_threads(id) ON DELETE CASCADE,
 turn TEXT, submission TEXT, action TEXT, pricing TEXT NOT NULL, stamp INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS request_date ON model_requests(stamp DESC);
CREATE INDEX IF NOT EXISTS request_attempt ON model_requests(thread,submission);
CREATE INDEX IF NOT EXISTS request_charge ON model_requests(action);
CREATE INDEX IF NOT EXISTS request_pricing ON model_requests(pricing) WHERE json_extract(data,'$.price') IS NULL;
`;
/** 在引擎内汇总已知分项，缺项不视作已知的零。 */
function add(report: UsageReport, row: UsageEntry) {
  report.count++;
  if (row.total === undefined) report.unknown++;
  if (row.uncertain) report.uncertain++;
  if (row.usd === undefined) report.unpriced++;
  for (const key of ["input", "output", "total", "usd"] as const)
    if (row[key] !== undefined) report[key] = (report[key] ?? 0) + row[key];
}
/** 只从已落定且有用量的旧行动回执补显示，跳过多级预算预留和已观测的同名行动。 */
function legacy(receipt: AgentReceipt, spec: AgentSpec): UsageEntry {
  const usage = receipt.usage!;
  const input = tokens(usage.input),
    output = tokens(usage.output);
  return {
    id: receipt.actionId,
    attempt: receipt.attemptId,
    project: metricName(spec.project),
    purpose: "智能体",
    provider: metricName(spec.model.provider) ?? "unknown",
    account: accountLabel(spec.model.account),
    protocol: metricName(spec.model.protocol) ?? "unknown",
    requested: metricName(spec.model.model) ?? "未知",
    start: receipt.started,
    duration: receipt.ended - receipt.started,
    timing: "回执",
    source: "智能体回执",
    state:
      receipt.status === "success"
        ? "已完成"
        : receipt.status === "failure"
          ? "失败"
          : receipt.status === "cancelled"
            ? "已停止"
            : "中断待核实",
    input,
    output,
    total:
      input !== undefined && output !== undefined
        ? tokens(input + output)
        : undefined,
    budgetMicros: spec.budget.costMicros,
    settledMicros: tokens(usage.costMicros),
    uncertain: true,
  };
}

/** 独立请求台账，统计写入故障不能改变模型发送、原有回执或行动预算。 */
export class RequestUsage {
  private missed = false;
  /** 共享 Store 的连接、外键和迁移事务。 */
  constructor(private db: DatabaseSync) {}
  /** 意外退出时保留已经采集的部分，禁止将未完成请求标为成功。 */
  interrupt() {
    this.db.exec(
      "UPDATE model_requests SET data=json_set(data,'$.state','中断待核实') WHERE json_extract(data,'$.state')='请求中'",
    );
  }
  /** 一条实际发送调用只创建一个观察器，准备阶段不落库。 */
  meter(
    source: PriceSource,
    choice: ChatChoice,
    link: UsageLink,
    now: () => number,
  ) {
    return new RequestMeter(
      source,
      choice,
      link,
      now,
      (row, key) => {
        try {
          this.db
            .prepare(
              "INSERT INTO model_requests(id,thread,turn,submission,action,pricing,stamp,data) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
            )
            .run(
              row.id,
              link.thread ?? null,
              link.turn ?? null,
              link.submission ?? null,
              link.action ?? null,
              key,
              row.start,
              JSON.stringify(row),
            );
        } catch {
          this.missed = true;
        }
      },
      (id) => {
        try {
          this.db.prepare("DELETE FROM model_requests WHERE id=?").run(id);
        } catch {
          this.missed = true;
        }
      },
    );
  }
  /** 保存目录时只补当前接收方和同一凭据下已结束的缺价行。 */
  backfill(provider: PriceSource, time: number) {
    if (provider.protocol === "codex" || !provider.modelOptions?.length) return;
    const key = priceKey(provider);
    const missing = this.db
      .prepare(
        "SELECT data FROM model_requests WHERE pricing=? AND json_extract(data,'$.price') IS NULL AND json_extract(data,'$.state')!='请求中'",
      )
      .all(key);
    const write = this.db.prepare(
      "UPDATE model_requests SET data=? WHERE id=? AND pricing=? AND json_extract(data,'$.price') IS NULL",
    );
    for (const entry of missing) {
      const row: UsageEntry = JSON.parse(String(entry.data));
      if (row.input === undefined || row.output === undefined) continue;
      rate(row, provider.modelOptions, key, time);
      if (row.usd !== undefined) write.run(JSON.stringify(row), row.id, key);
    }
  }
  /** 只查询时间范围或原提交内的轻量明细，避免读取历史正文和附件。 */
  private *entries(range: UsageQuery["range"]) {
    const base =
      "SELECT r.data, json_extract(a.spec,'$.budget.costMicros') budget, json_extract(d.receipt,'$.usage.costMicros') settled,d.id job FROM model_requests r LEFT JOIN agent_dispatch d ON d.id=r.action LEFT JOIN agent_attempts a ON a.id=d.attempt WHERE ";
    const rows =
      "thread" in range
        ? this.db
            .prepare(
              base +
                "r.thread=? AND (r.turn=? OR r.submission IN (SELECT submission FROM chat_delivery WHERE thread=? AND turn=? AND kind!='steer')) ORDER BY r.stamp DESC,r.rowid DESC",
            )
            .iterate(range.thread, range.turn, range.thread, range.turn)
        : this.db
            .prepare(
              base +
                "r.stamp>=? AND r.stamp<? ORDER BY r.stamp DESC,r.rowid DESC",
            )
            .iterate(range.from, range.to);
    const history = this.legacyEntries(range);
    let next = history.next();
    for (const item of rows) {
      const row: UsageEntry = JSON.parse(String(item.data));
      if (item.job) {
        row.budgetMicros = tokens(item.budget) ?? null;
        row.settledMicros = tokens(item.settled);
      }
      while (!next.done && next.value.start > row.start) {
        yield next.value;
        next = history.next();
      }
      yield row;
    }
    while (!next.done) {
      yield next.value;
      next = history.next();
    }
  }
  /** 旧行动按发生时间归并，深分页同样只保留当前页明细。 */
  private *legacyEntries(range: UsageQuery["range"]) {
    if ("thread" in range) return;
    const receipts = this.db
      .prepare(
        "SELECT d.receipt,a.spec FROM agent_dispatch d JOIN agent_attempts a ON d.attempt=a.id WHERE d.stage='settled' AND json_type(d.receipt,'$.usage')='object' AND json_extract(d.receipt,'$.started')>=? AND json_extract(d.receipt,'$.started')<? AND EXISTS(SELECT 1 FROM agent_charges c WHERE c.job=d.id AND c.model=1) AND NOT EXISTS(SELECT 1 FROM model_requests r WHERE r.action=d.id) ORDER BY json_extract(d.receipt,'$.started') DESC,d.id",
      )
      .iterate(range.from, range.to);
    for (const row of receipts)
      yield legacy(
        JSON.parse(String(row.receipt)),
        JSON.parse(String(row.spec)),
      );
  }
  /** 对话详情和日期查询使用同一统计口径，分页只裁切明细。 */
  report(query: UsageQuery): UsageReport {
    const report: UsageReport = {
      rows: [],
      count: 0,
      unknown: 0,
      unpriced: 0,
      uncertain: 0,
      projects: [],
      providers: [],
      models: [],
      missed: this.missed,
    };
    const projects = new Map(
      this.db
        .prepare(
          "SELECT id,json_extract(data,'$.name') name FROM chat_projects",
        )
        .all()
        .map((r) => [String(r.id), String(r.name)]),
    );
    const options = new Set<string>(),
      models = new Set<string>();
    const offset = query.offset ?? 0;
    const page = 30;
    for (const row of this.entries(query.range)) {
      const project = row.project ?? "none",
        model = row.reported ?? row.requested;
      models.add(model);
      options.add(project);
      if (
        (query.project && query.project !== project) ||
        (query.purpose && query.purpose !== row.purpose) ||
        (query.model && query.model !== model)
      )
        continue;
      add(report, row);
      if (report.count > offset && report.rows.length < page)
        report.rows.push(row);
    }
    report.models = [...models].sort();
    report.projects = [...options].map((id) => ({
      id,
      name:
        id === "none"
          ? "未归属项目"
          : (projects.get(id) ?? "项目 " + id.slice(0, 8)),
    }));
    report.providers = this.db
      .prepare(
        "SELECT id,json_extract(data,'$.name') name, json_extract(data,'$.protocol') protocol,json_extract(data,'$.enabled') enabled FROM chat_providers",
      )
      .all()
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        quota: r.protocol === "codex" && !!r.enabled,
      }));
    return report;
  }
}
