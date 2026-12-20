import {
  redact,
  belongs,
  type BriefQuery,
  type BriefData,
  type FlowRun,
  type Material,
  type LocalTodo,
  type PendingItem,
  type SourceRef,
  type SpaceRecord,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
import { stamp } from "./flow-read";

type Action = {
  id: string;
  time: number;
  owner: "本人" | "系统";
  action: string;
  label: string;
  spaces: string[];
  source: SourceRef;
  duration?: number;
  cause?: string;
};
// 临时收集待提交动作。校验失败或事务回滚时，废弃的运行对象不会污染日报。
const pending = new WeakMap<FlowRun, Action[]>();
const personal = new Set([
  "本人举证",
  "独立复核",
  "驳回",
  "重跑",
  "人工接管",
  "签收",
]);
const automatic = new Set([
  "产物核对",
  "证据失效",
  "签收失效",
  "报告生成",
  "复用证据",
  "已超期",
  "阻塞",
]);
/** 只从真实执行分支确认动作发起方。排除试跑、模拟与没有足够依据的旧记录。 */
export function capture(
  run: FlowRun,
  action: string,
  time: number,
  node?: string,
  duration?: number,
) {
  if (
    run.selected ||
    run.trial ||
    (!personal.has(action) && !automatic.has(action))
  )
    return;
  const n = run.plan.nodes.find((x) => x.id === node);
  const step = run.steps.find((s) => s.id === node);
  const reason = run.audit.at(-1)?.note ?? "";
  const cause =
    action === "重跑" || action === "驳回"
      ? "本人" + action
      : action === "证据失效"
        ? reason.includes("过期")
          ? "期限届满"
          : reason.includes("来源")
            ? "来源有变化"
            : "授权或证据有变化"
        : undefined;
  const row: Action = {
    id: stamp([run.id, run.audit.length, action, node]),
    time,
    owner: personal.has(action) ? "本人" : "系统",
    action,
    label: redact(
      [
        run.plan.name + " v" + run.plan.version,
        n?.name,
        action === "产物核对" || action === "独立复核"
          ? step?.current?.grade
          : action === "签收" && run.signed?.exceptions.length
            ? "含例外"
            : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    ).slice(0, 320),
    source: {
      kind: "运行",
      id: run.id,
      key: node,
      version: String(run.plan.version),
    },
    spaces: run.plan.space ? [run.plan.space] : [],
    duration,
    cause,
  };
  const list = pending.get(run) ?? [];
  list.push(row);
  pending.set(run, list);
}
/** 与本次运行和摘要写入同一事务，重复保存不产生新的本人贡献。 */
export function flushActivity(db: Store, run: FlowRun) {
  for (const row of pending.get(run) ?? [])
    db.putRecord("activity", row.id, row);
  pending.delete(run);
}
/** 仅收录显式完成的同一事项版本一次，不保存跟进备注。 */
export function followActivity(
  db: Store,
  x: PendingItem | LocalTodo,
  version: string | undefined,
  time: number,
) {
  const id = stamp(["follow", x.identity, version]);
  if (db.record("activity", id)) return;
  const work = db.records<SpaceRecord>("workspace");
  const build = x.s === 3 ? db.build(x.key) : undefined;
  const spaces = work
    .filter(
      (s) =>
        s.members.includes(x.identity) ||
        ("space" in x && x.space === s.id) ||
        (build && belongs(s, build)),
    )
    .map((s) => s.id);
  const source: SourceRef =
    x.s === 3
      ? { kind: "构建", id: x.key }
      : "space" in x && x.space
        ? { kind: "任务", id: x.space, key: x.key }
        : { kind: "原单", id: x.identity };
  const row: Action = {
    id,
    time,
    owner: "本人",
    action: "标记已跟进",
    source,
    spaces,
    label: redact(x.repo + " · " + x.code).slice(0, 320),
  };
  db.putRecord("activity", id, row);
}
/** 仅对有开始和结束时刻的举证统计自然等待时间，重查按实际动作分类。 */
export function activityFacts(db: Store, q: BriefQuery, spaces: SpaceRecord[]) {
  const samples = db.summaries.activities<Action>(q.from, q.to, q.space);
  const rows = samples.slice(0, 10000),
    me = rows.filter((x) => x.owner === "本人"),
    system = rows.filter((x) => x.owner === "系统");
  const waits = me.flatMap((x) =>
    x.duration !== undefined && x.duration >= 0 ? [x.duration] : [],
  );
  const why = new Map<string, number>();
  for (const x of rows)
    if (x.cause) why.set(x.cause, (why.get(x.cause) ?? 0) + 1);
  const stats: BriefData["stats"] = [
    {
      name: "本人处理",
      value: String(me.length),
      hint: "本机明确操作 · 系统另有 " + system.length + " 条 · 不含试跑",
    },
    {
      name: "平均补证等待",
      value: waits.length
        ? (waits.reduce((a, b) => a + b, 0) / waits.length / 60000).toFixed(1) +
          " 分钟"
        : "未知",
      hint:
        "进入待举证至提交，含离线和暂停。有效 " +
        waits.length +
        " / " +
        me.filter((x) => x.action === "本人举证").length +
        " 次，不能推算工时",
    },
    {
      name: "重查与失效",
      value: String(rows.filter((x) => x.cause).length),
      hint: [...why].map(([k, v]) => k + " " + v).join("，") || "期间没有记录",
    },
  ];
  const items: Material[] = [...me, ...system].slice(0, 500).map((x) => ({
    label: x.owner + " · " + x.action,
    text:
      x.label +
      " · " +
      new Date(x.time).toLocaleTimeString("zh-CN") +
      (x.source.kind === "运行" ? " · 运行 " + x.source.id.slice(0, 8) : ""),
    time: x.time,
    source: x.source,
    group: [
      x.owner === "本人" ? "本人选择的处理" : "系统动作（不计个人贡献）",
      ...spaces.filter((s) => x.spaces.includes(s.id)).map((s) => s.name),
    ].join(" · "),
    owner: x.owner,
    recordId: x.id,
  }));
  return {
    items,
    stats,
    limited: rows.length > 500,
    truncated: samples.length > 10000,
  };
}
