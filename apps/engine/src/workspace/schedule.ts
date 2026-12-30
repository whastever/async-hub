import {
  Problem,
  localDay,
  redact,
  type DemandBoard,
  type WorkView,
  type ScheduleRow,
  type SchedulePeriod,
  type ScheduleChange,
  type WorkSchedule,
  type WorkIndex,
  type DailyAction,
} from "@orbit/protocol";
import type { Store } from "../store";
import { fingerprint } from "../agent/agent-access";
export type ScheduleCanvas = { board: DemandBoard; states: WorkView["states"] };
type Overlay = {
  key: string;
  revision: number;
  period?: SchedulePeriod;
  before: string[];
};
type Sources = { rows: ScheduleCanvas[]; unavailable: number };
type Group = ScheduleRow["projects"][number];

/** 用不同命名空间区分来源。不同需求引用同一原单时，继续使用待办的业务标识去重。 */
function canvasKey(id: string, node: string) {
  return fingerprint(["canvas", id, node]);
}

/** 只保留可校验的自然日。运行期限是本机时间戳，不能解析本地化展示串。 */
function sourceDue(db: Store, a: DailyAction) {
  if (a.category === "编排") {
    const r = db.record<import("@orbit/protocol").RunSummary>(
      "flowSummary",
      a.source.id,
    );
    return r?.deadline ? localDay(r.deadline) : undefined;
  }
  const day = a.due;
  if (!day || !/^[1-9]\d{3}-\d\d-\d\d$/.test(day)) return;
  const time = Date.parse(day + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(day)
    ? day
    : undefined;
}

/** 建立当前归属索引。禅道同一任务可以同时在多个需求内查看，跨需求汇总时仍只有一行。 */
function projectLinks(work: WorkIndex) {
  const groups = new Map<string, Group>();
  const links = new Map<string, Set<string>>();
  /** 重复归属仅登记一次。 */
  function add(key: string, id: string) {
    if (!links.has(key)) links.set(key, new Set());
    links.get(key)!.add(id);
  }
  for (const s of work.spaces) {
    groups.set(s.id, { id: s.id, name: redact(s.number + " · " + s.name) });
    for (const x of s.members) add(x, s.id);
    for (const id of s.runs) add("ci:" + id, s.id);
    for (const id of s.presets) add("preset:" + id, s.id);
  }
  for (const t of work.todos) if (t.space) add(t.identity, t.space);
  return { groups, links };
}

/** 原始材料只取验收摘要、标题与依赖，执行回执的待办归到同一节点，不计成两份工作。 */
function project(db: Store, work: WorkIndex, canvases: Sources) {
  const rows = new Map<string, ScheduleRow>();
  const owners = new Map<string, ScheduleRow>();
  const { groups, links } = projectLinks(work);
  for (const { board: b, states } of canvases.rows) {
    const group = { id: "canvas:" + b.id, name: redact(b.nodes[0].name) };
    const status = new Map(states.map((s) => [s.id, s]));
    const latest = new Map(b.work?.attempts.map((a) => [a.node, a]));
    for (const n of b.nodes) {
      const s = status.get(n.id)!;
      if (s.stage === "已取消") continue;
      const key = canvasKey(b.id, n.id);
      const row: ScheduleRow = {
        key,
        expected: "",
        category: "画布任务",
        canvas: { id: b.id, node: n.id },
        title: redact(n.name),
        projects: [group],
        status: s.stage,
        queue: s.passed
          ? "已通过"
          : b.work?.deferred.includes(n.id)
            ? "稍后处理"
            : "轮到我",
        reason: redact((b.work?.phase ?? "草稿") + " · " + s.review),
        evidence:
          "节点 r" +
          n.revision +
          (s.output ? " · 采纳 v" + s.output : "") +
          " · " +
          s.review,
        blocked: s.passed ? [] : s.blocked.map((x) => redact(x)),
        risks: [],
        dependencies: [
          ...new Set([...n.deps, ...(n.verify ? [n.verify.node] : [])]),
        ].map((id) => canvasKey(b.id, id)),
        before: [],
      };
      rows.set(key, row);
      const attempt = latest.get(n.id);
      if (
        attempt?.mode === "固定工作流" &&
        attempt.run &&
        attempt.id === s.attempt &&
        !attempt.invalid
      )
        owners.set(attempt.run, row);
    }
  }
  for (const a of work.actions) {
    const assigned = new Set(links.get(a.id) ?? []);
    if (a.space) assigned.add(a.space);
    if (a.category === "构建") {
      const preset = db.build(a.source.id)?.presetId;
      if (preset)
        for (const id of links.get("preset:" + preset) ?? []) assigned.add(id);
    }
    const projects = [...assigned].flatMap((id) => groups.get(id) ?? []);
    const due = sourceDue(db, a);
    const owner = a.category === "编排" ? owners.get(a.source.id) : undefined;
    if (owner) {
      owner.action = a.id;
      owner.projects.push(...projects);
      owner.due = due;
      owner.reason += " · " + redact(a.next);
      continue;
    }
    const key = fingerprint(["daily", a.id]);
    rows.set(key, {
      key,
      expected: "",
      action: a.id,
      category: a.category,
      projects,
      queue: a.queue,
      title: redact(a.title),
      status: redact(a.next),
      reason: redact(a.why),
      evidence: a.source.version ? redact(a.source.version) : undefined,
      due,
      blocked: [],
      risks: [],
      dependencies: [],
      before: [],
    });
  }
  return rows;
}

/** 风险只用于排期提示，不推导验收结论或修改本人设置的跟进责任。 */
function analyze(rows: Map<string, ScheduleRow>, today: string) {
  for (const row of rows.values()) {
    row.risks = [];
    if (row.queue === "已通过") continue;
    if (row.due && row.due < today) row.risks.push("来源已逾期");
    if (row.period && row.period.end < today) row.risks.push("本地排期已超期");
    if (row.period && row.due && row.period.end > row.due)
      row.risks.push("预计结束晚于来源截止");
    for (const key of new Set([...row.dependencies, ...row.before])) {
      const dep = rows.get(key);
      if (!dep) {
        row.risks.push("前置来源不可用，请核实");
        continue;
      }
      if (dep.queue === "已通过") continue;
      const end = dep.period?.end ?? dep.due;
      const start = row.period?.start ?? row.due;
      if (end && end < today) row.risks.push("前置已延期 · " + dep.title);
      else if (end && start && end > start)
        row.risks.push("前置晚于开始 · " + dep.title);
      else if (row.before.includes(key))
        row.risks.push("本地前置待核实 · " + dep.title);
    }
  }
  // 按起点扫描最长已占用区间，避免长清单逐对比较。等待他人和已通过项不计入本人冲突。
  const intervals = [...rows.values()]
    .filter((x) => x.period && x.queue === "轮到我")
    .sort((a, b) => a.period!.start.localeCompare(b.period!.start));
  let last: ScheduleRow | undefined;
  const clash = new Set<ScheduleRow>();
  for (const x of intervals) {
    if (last && last.period!.end >= x.period!.start) {
      clash.add(x);
      clash.add(last);
    }
    if (!last || x.period!.end > last.period!.end) last = x;
  }
  for (const x of clash) x.risks.push("个人排期重叠");
}

/** 仅补充只读原依赖之外的排期关系。沿前置方向迭代检测回边，失效来源允许移除但不允许新增。 */
function validate(
  change: ScheduleChange,
  row: ScheduleRow,
  rows: Map<string, ScheduleRow>,
) {
  if (new Set(change.before).size !== change.before.length)
    throw new Problem("同一前置只需选择一次");
  for (const id of change.before) {
    if (!rows.has(id) && !row.before.includes(id))
      throw new Problem("前置已移除，请刷新排期");
    if (row.dependencies.includes(id)) throw new Problem("原任务已包含此前置");
  }
  const wait = [...change.before],
    visited = new Set<string>();
  while (wait.length) {
    const id = wait.pop()!;
    if (id === row.key) throw new Problem("本地排期依赖不能形成循环");
    if (visited.has(id)) continue;
    visited.add(id);
    const current = rows.get(id);
    if (current) wait.push(...current.dependencies, ...current.before);
  }
}

/** 每次读写都按当前来源重建。只在本地记录日期与前置标识，清空后保留修订以避免旧编辑覆盖新值。 */
export function workSchedule(
  db: Store,
  work: WorkIndex,
  canvases: Sources,
  now: number,
  change?: ScheduleChange,
): WorkSchedule {
  const rows = project(db, work, canvases);
  const overlays = new Map(
    db.records<Overlay>("schedule").map((o) => [o.key, o]),
  );
  const today = localDay(now);
  /** 版本指纹包含业务来源变化及个人排期修订，关联对象不能仅按标题猜测。 */
  function overlay(row: ScheduleRow, o?: Overlay) {
    row.period = o?.period;
    row.before = o?.before ?? [];
    row.expected = fingerprint([
      { ...row, risks: [], expected: "" },
      o?.revision ?? 0,
    ]);
  }
  for (const row of rows.values()) overlay(row, overlays.get(row.key));
  if (change) {
    const row = rows.get(change.key);
    if (!row || row.expected !== change.expected)
      throw new Problem("原事项或日期已变化，请刷新排期后重新核对");
    validate(change, row, rows);
    const old = overlays.get(row.key);
    const next: Overlay = {
      key: row.key,
      revision: (old?.revision ?? 0) + 1,
      before: change.before,
      period: change.period ?? undefined,
    };
    db.tx(() => {
      if (db.record<Overlay>("schedule", row.key)?.revision !== old?.revision)
        throw new Problem("排期已被更新，请刷新后重试");
      db.putRecord("schedule", row.key, next);
    });
    overlay(row, next);
  }
  analyze(rows, today);
  return { today, rows: [...rows.values()], unavailable: canvases.unavailable };
}
