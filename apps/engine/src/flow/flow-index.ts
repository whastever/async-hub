import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  FlowPageQuery,
  RunSummary,
  PlanSummary,
} from "@orbit/protocol";

// 表达式索引直接引用同一份摘要。写入、替代、归档和事务回滚时由 SQLite 同步更新。
const flow = "kind='flowSummary'";
const action = flow + " AND json_extract(data,'$.action.rank') IS NOT NULL";
const active = flow + " AND json_extract(data,'$.phase')='运行中'";
const due = flow + " AND json_extract(data,'$.due') IS NOT NULL";
const old =
  flow +
  " AND json_extract(data,'$.deadline') IS NULL AND json_extract(data,'$.unavailable') IS NULL";
const newest = "json_extract(data,'$.updated') DESC,id DESC";
const priority =
  "json_extract(data,'$.action.rank'),json_extract(data,'$.deadline'),json_extract(data,'$.updated') DESC,id";
export const summaryIndexes: Record<string, string> = {
  ...Object.fromEntries(
    ["key", "event", "rule", "run","execution"].map((field) => [
      "orbit_notice_" + field,
      "(json_extract(data,'$." + field + "')) WHERE kind='noticeTrail'",
    ]),
  ),
  orbit_activity_time:
    "(json_extract(data,'$.time') DESC,id DESC) WHERE kind='activity'",
  orbit_flow_feedback:
    "(json_extract(data,'$[0].at') DESC,id DESC) WHERE kind='flowUse' AND json_array_length(data)>0",
  orbit_flow_active: "(" + newest + ") WHERE " + active,
  orbit_flow_due: "(json_extract(data,'$.due')) WHERE " + due,
  orbit_flow_actions:
    "(" + priority + ",json_extract(data,'$.pending')) WHERE " + action,
  orbit_flow_history: "(" + newest + ") WHERE " + flow,
  orbit_flow_space:
    "(json_extract(data,'$.space')," + newest + ") WHERE " + flow,
  orbit_flow_plan: "(json_extract(data,'$.plan')," + newest + ") WHERE " + flow,
  orbit_flow_old: "(id) WHERE " + old,
  orbit_plan_history: "(" + newest + ") WHERE kind='planSummary'",
};
/** 只允许模块内固定片段。搜索词、标识和页码均作为 SQL 参数传入。 */
export class SummaryIndex {
  /** 与运行详情使用同一事务连接。 */
  constructor(private db: DatabaseSync) {}
  /** 只反序列化最终需要传给引擎或页面的数据行。 */
  private rows<T>(query: string, ...args: SQLInputValue[]): T[] {
    return this.db
      .prepare("SELECT data FROM orbit_records " + query)
      .all(...args)
      .map((r) => JSON.parse(String(r.data)));
  }
  /** 日期按本地日界转换后查询，需求范围在截取样本前过滤。 */
  activities<T>(from: number, to: number, space?: string) {
    return this.rows<T>(
      "WHERE kind='activity' AND json_extract(data,'$.time')>=? AND json_extract(data,'$.time')<? " +
        (space
          ? "AND EXISTS(SELECT 1 FROM json_each(orbit_records.data,'$.spaces') WHERE value=?) "
          : "") +
        "ORDER BY json_extract(data,'$.time') DESC,id DESC LIMIT 10001",
      from,
      to,
      ...(space ? [space] : []),
    );
  }
  /** 仅载入使用指定主选或前置技能的当前计划。旧计划和原运行永不在批量升级范围。 */
  usingSkill(ref: import("@orbit/protocol").SkillRef) {
    return this.db
      .prepare(
        `SELECT p.data FROM orbit_records AS s JOIN orbit_records AS p
      ON p.kind='plan' AND p.id=s.id || ':' || json_extract(s.data,'$.version')
      WHERE s.kind='planSummary' AND (EXISTS(SELECT 1 FROM json_each(p.data,'$.skillBook') b WHERE json_extract(b.value,'$.id')=? AND json_extract(b.value,'$.version')=?)
      OR EXISTS(SELECT 1 FROM json_each(p.data,'$.nodes') n, json_each(n.value,'$.skills') a WHERE json_extract(a.value,'$.id')=? AND json_extract(a.value,'$.version')=?)) ORDER BY s.id`,
      )
      .all(ref.id, ref.version, ref.id, ref.version)
      .map(
        (row) =>
          JSON.parse(
            String(row.data),
          ) as import("@orbit/protocol").SavedPlan,
      );
  }
  /** 先排除没有有效节点的组，再取最近的正式反馈，未标注时间的旧数据留供回看。 */
  feedback() {
    return this.rows<import("@orbit/protocol").SkillUsage[]>(
      "WHERE kind='flowUse' AND json_array_length(data)>0 ORDER BY json_extract(data,'$[0].at') DESC,id DESC LIMIT 100",
    );
  }
  /** 仅取早期没有期限的摘要。每批独立提交，异常中断后可以从未处理项恢复。 */
  legacy() {
    return this.rows<RunSummary>(
      "INDEXED BY orbit_flow_old WHERE " + old + " LIMIT 100",
    );
  }
  /** 运行中与超期独立查索引，第二段排除前段，避免重复推进。 */
  active(now?: number) {
    const rows = this.rows<RunSummary>(
      "INDEXED BY orbit_flow_active WHERE " + active + " ORDER BY " + newest,
    );
    if (now !== undefined)
      rows.push(
        ...this.rows<RunSummary>(
          "INDEXED BY orbit_flow_due WHERE " +
            due +
            " AND json_extract(data,'$.due')<=? AND json_extract(data,'$.phase')!='运行中'",
          now,
        ),
      );
    return rows;
  }
  /** 来源换绑只访问目标需求，保留其他需求不变。 */
  forSpace(space: string) {
    return this.rows<RunSummary>(
      "INDEXED BY orbit_flow_space WHERE " +
        flow +
        " AND json_extract(data,'$.space')=? ORDER BY " +
        newest,
      space,
    );
  }
  /** 沿需求索引选最近的正式提测与上次签收，保留旧式摘要供核对，不加载全部报告。 */
  release(space: string, signed = false, editionKey?: string) {
    return this.rows<RunSummary>(
      "INDEXED BY orbit_flow_space WHERE " +
        flow +
        " AND json_extract(data,'$.space')=? AND ifnull(json_extract(data,'$.mode'),'提测')='提测'" +
        " AND json_extract(data,'$.trial') IS NULL AND json_extract(data,'$.unavailable') IS NULL AND json_extract(data,'$.phase')!='已取消'" +
        // 历史清单可回看后来归档的本版签收，工作区总览只取有效运行。
        (editionKey ? "" : " AND json_extract(data,'$.archived') IS NULL") +
        (signed ? " AND json_extract(data,'$.signedAt') IS NOT NULL" : "") +
        (editionKey ? " AND json_extract(data,'$.editionKey')=?" : "") +
        " ORDER BY " +
        newest +
        " LIMIT 1",
      space,
      ...(editionKey ? [editionKey] : []),
    )[0];
  }
  /** 今日行动仅取有明确下一步的运行，首页另设展示上限。 */
  actions(limit?: number) {
    return this.rows<RunSummary>(
      "INDEXED BY orbit_flow_actions WHERE " +
        action +
        " ORDER BY " +
        priority +
        " LIMIT ?",
      limit ?? -1,
    );
  }
  /** 工作台不取全部历史，不拉取角色、计划或报告正文。 */
  home() {
    const total = Number(
      this.db
        .prepare("SELECT count(*) n FROM orbit_records WHERE " + flow)
        .get()?.n,
    );
    const counts = this.db
      .prepare(
        "SELECT count(*) n, sum(json_extract(data,'$.pending')) nodes FROM orbit_records INDEXED BY orbit_flow_actions WHERE " +
          action,
      )
      .get()!;
    return {
      total,
      waiting: Number(counts.n),
      nodes: Number(counts.nodes ?? 0),
      rows: this.actions(4),
    };
  }
  /** 全版本只检索明确列出的元数据。旧运行从对应已存计划补需求号，证据与输入不进入结果。 */
  search(plans: boolean, words: string[], version?: number, limit = 101) {
    const filters = words.map(
      () => "instr(lower(concat_ws(' ',name,story,id,'v'||version)),?)>0",
    );
    const args: SQLInputValue[] = [...words];
    if (version !== undefined) {
      filters.push("version=?");
      args.push(version);
    }
    const query =
      "WITH info AS (SELECT json_extract(s.data,'$.id') id,json_extract(s.data,'$.version') version, json_extract(s.data,'$.updated') updated," +
      "json_extract(s.data,'$.name') name,json_extract(s.data,'$.phase') phase," +
      (plans
        ? "json_extract(s.data,'$.story')"
        : "coalesce(json_extract(s.data,'$.story'),json_extract(p.data,'$.story'))") +
      " story FROM orbit_records s " +
      (plans
        ? "WHERE s.kind='plan'"
        : "LEFT JOIN orbit_records p ON p.kind='plan' AND p.id=json_extract(s.data,'$.plan')||':'||json_extract(s.data,'$.version') WHERE s.kind='flowSummary'") +
      ") SELECT * FROM info " +
      (filters.length ? "WHERE " + filters.join(" AND ") : "") +
      " ORDER BY updated DESC,id,version DESC LIMIT ?";
    return this.db
      .prepare(query)
      .all(...args, limit)
      .map((x) => ({
        id: String(x.id),
        name: String(x.name),
        version: Number(x.version),
        updated: Number(x.updated),
        story: String(x.story ?? ""),
        phase: String(x.phase ?? ""),
      }));
  }
  /** 按更新时刻和不可变 ID 定位。先对全量匹配计数，再按游标取一页加一条。 */
  page(q: FlowPageQuery) {
    const plans = q.scope === "计划";
    const args: SQLInputValue[] = [],
      filters = [plans ? "kind='planSummary'" : flow];
    let index = plans ? "orbit_plan_history" : "orbit_flow_history";
    if (q.space) {
      if (!plans) index = "orbit_flow_space";
      filters.push("json_extract(data,'$.space')=?");
      args.push(q.space);
    }
    if (!plans && q.plan) {
      index = "orbit_flow_plan";
      filters.push("json_extract(data,'$.plan')=?");
      args.push(q.plan);
    }
    if (!plans && q.compare) {
      filters.push(
        "id!=? AND (json_extract(data,'$.grade') IS NOT NULL OR json_extract(data,'$.stale') IS NOT NULL) AND json_extract(data,'$.unavailable') IS NULL",
      );
      args.push(q.compare);
    }
    if (q.query) {
      const fields = plans
        ? "json_extract(data,'$.goal')"
        : "concat_ws(' ',json_extract(data,'$.phase'),json_extract(data,'$.grade'),CASE WHEN json_extract(data,'$.trial') IS NULL THEN '正式' ELSE '试跑' END, CASE WHEN json_extract(data,'$.archived') IS NOT NULL THEN '已归档' END,json_extract(data,'$.action.title'))";
      filters.push(
        "instr(lower(concat_ws(' ',json_extract(data,'$.name'),'v'||json_extract(data,'$.version')," +
          fields +
          ")),lower(?))>0",
      );
      args.push(q.query);
    }
    let clause = "INDEXED BY " + index + " WHERE " + filters.join(" AND ");
    const count = Number(
      this.db
        .prepare("SELECT count(*) n FROM orbit_records " + clause)
        .get(...args)?.n,
    );
    if (q.after) {
      clause += " AND (json_extract(data,'$.updated'),id)<(?,?)";
      args.push(q.after.updated, q.after.id);
    }
    const size = q.size ?? 10;
    const rows = this.rows<PlanSummary | RunSummary>(
      clause + " ORDER BY " + newest + " LIMIT ?",
      ...args,
      size + 1,
    );
    const last = rows[size - 1];
    const next =
      rows.length > size ? { updated: last.updated, id: last.id } : undefined;
    return { count, next, rows: rows.slice(0, size) };
  }
}
